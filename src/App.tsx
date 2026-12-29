import {
  BarChart3,
  FileText,
  LayoutDashboard,
  MessageSquare,
  MessagesSquare,
  Moon,
  PanelLeft,
  PanelTop,
  Plus,
  RefreshCw,
  Sun,
  UserRound,
  Users,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  getMessageTabs,
  getModels,
  refreshModels,
  setAppTheme,
  openMessages,
  openModelSession,
  selectMessageTab,
  setMessageBarPlacement,
  setNotificationsOpen,
  setEmojiPickerOpen,
  insertChatEmoji,
  type MessageBarPlacement,
  type MessageTabsState,
} from "./api";
import {
  isManager,
  modelExternalKey,
  recordSale,
  signOut,
  subscribeMyAssignments,
  type AgencyProfile,
} from "./agency";
import { AuthGate } from "./AuthGate";
import { AnalyticsView } from "./AnalyticsView";
import { ResponseReports } from "./reports/ResponseReports";
import { DashboardView } from "./DashboardView";
import { FanInsightsPanel } from "./FanInsights";
import { MessagesTabBar } from "./MessagesTabBar";
import { ModelsView } from "./ModelsView";
import { TeamChatView } from "./TeamChatView";
import { TeamsView } from "./TeamsView";
import { NotificationCenter } from "./components/NotificationCenter";
import { TeamEmojiPicker } from "./components/TeamEmojiPicker";
import { Topbar } from "./components/Topbar";
import { HolidayPicker, WinterScene } from "./holiday/Holiday";
import { useNotifications, type IncomingCfNotification } from "./hooks/useNotifications";
import { useTeamChat } from "./hooks/useTeamChat";
import { formatUnreadBadge } from "./teamChat";
import {
  AppUpdaterProvider,
  MandatoryUpdateModal,
  SidebarUpdateControl,
  UpdateBanner,
  WhatsNewModal,
} from "./Updater";
import { syncDropperShiftRecords } from "./reports/data";
import { ScriptsManager } from "./messages/scripts/ScriptsManager";
import { avatarColor, initials, modelLabel, type Model } from "./types";

type Section = "dashboard" | "teams" | "models" | "messages" | "team-chat" | "analytics";

const NAV: { id: Section; label: string; icon: typeof LayoutDashboard }[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "teams", label: "Equipos y Roles", icon: Users },
  { id: "models", label: "Modelos", icon: UserRound },
  { id: "messages", label: "Messages", icon: MessageSquare },
  { id: "team-chat", label: "Chat Interno", icon: MessagesSquare },
  { id: "analytics", label: "Analytics", icon: BarChart3 },
];

/* ── Dark-mode hook ───────────────────────────────────────────────── */
function useDarkMode(): [boolean, () => void] {
  const [dark, setDark] = useState(() => {
    const stored = localStorage.getItem("cf-theme");
    if (stored) return stored === "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("cf-theme", dark ? "dark" : "light");
  }, [dark]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listen<boolean>("theme-changed", (event) => {
      setDark((current) => (current === event.payload ? current : Boolean(event.payload)));
    }).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    });
    const onStorage = (event: StorageEvent) => {
      if (event.key !== "cf-theme" || !event.newValue) return;
      const next = event.newValue === "dark";
      setDark((current) => (current === next ? current : next));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      alive = false;
      stop();
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return [dark, () => setDark((d) => !d)];
}

/* ── Entry point ──────────────────────────────────────────────────── */
export function App() {
  const [dark, toggleDark] = useDarkMode();
  if (window.__CF_VIEW__ === "messages-emoji") {
    return <MessagesEmojiPickerPane dark={dark} />;
  }
  const isChildView = Boolean(window.__CF_VIEW__);
  const content = (
    <AuthGate>
      {(profile) => {
        if (window.__CF_VIEW__ === "messages-tabs") {
          return <MessagesTabBar />;
        }
        if (window.__CF_VIEW__ === "messages-notifications") {
          return <MessagesNotificationsPane />;
        }
        const embeddedModelId = window.__CF_VIEW__ === "insights" ? window.__CF_MODEL_ID__ : undefined;
        if (embeddedModelId) {
          return <FanInsightsPanel modelId={embeddedModelId} />;
        }
        return <AppShell profile={profile} dark={dark} toggleDark={toggleDark} />;
      }}
    </AuthGate>
  );

  if (isChildView) {
    return content;
  }

  return (
    <AppUpdaterProvider>
      <MandatoryUpdateModal />
      <WhatsNewModal />
      {content}
    </AppUpdaterProvider>
  );
}

declare global {
  interface Window {
    __CF_VIEW__?: string;
    __CF_MODEL_ID__?: string;
    __CF_PARTITION_ID__?: string;
  }
}

/* ── MessagesEmojiPickerPane ──────────────────────────────────────── */
function MessagesEmojiPickerPane({ dark }: { dark: boolean }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        void setEmojiPickerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <main className="h-screen w-screen overflow-hidden" style={{ background: "var(--bg-surface)" }}>
      <TeamEmojiPicker
        dark={dark}
        width="100%"
        height="100%"
        onClickOutside={() => {
          void setEmojiPickerOpen(false);
        }}
        onSelect={(emoji) => {
          void insertChatEmoji(emoji);
        }}
      />
    </main>
  );
}

/* ── MessagesNotificationsPane ────────────────────────────────────── */
function MessagesNotificationsPane() {
  const [models, setModels] = useState<Model[]>([]);
  const modelsRef = useRef<Model[]>([]);
  modelsRef.current = models;

  useEffect(() => {
    let alive = true;
    const load = () => {
      void getModels()
        .then((list) => {
          if (alive) setModels(list);
        })
        .catch(() => undefined);
    };
    load();
    let stop: (() => void) | null = null;
    void listen("models-changed", load)
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (stop) stop();
    };
  }, []);

  const modelIds = useMemo(() => models.map((m) => m.id), [models]);
  const {
    notifications,
    unreadCount,
    soundEnabled,
    alertsMuted,
    toggleSound,
    toggleAlertsMuted,
    markAsRead,
    markAllAsRead,
    clearNotifications,
    isFanMuted,
    toggleMuteFan,
  } = useNotifications(modelIds, { playSound: false });

  return (
    <NotificationCenter
      embedded
      models={models}
      notifications={notifications}
      unreadCount={unreadCount}
      soundEnabled={soundEnabled}
      alertsMuted={alertsMuted}
      canOpenMessages
      isFanMuted={isFanMuted}
      onToggleSound={toggleSound}
      onToggleAlertsMuted={() => {
        void toggleAlertsMuted();
      }}
      onMarkAsRead={markAsRead}
      onMarkAllAsRead={markAllAsRead}
      onClearNotifications={clearNotifications}
      onToggleMuteFan={toggleMuteFan}
      onOpenModelChat={(modelId) => {
        void setNotificationsOpen(false);
        void selectMessageTab(modelId);
      }}
      onClose={() => {
        void setNotificationsOpen(false);
      }}
    />
  );
}

/* ── AppShell ─────────────────────────────────────────────────────── */
function AppShell({
  profile,
  dark,
  toggleDark,
}: {
  profile: AgencyProfile;
  dark: boolean;
  toggleDark: () => void;
}) {
  const canManage = isManager(profile.role);
  const canOpenMessages = profile.role !== "dropper";
  const [section, setSection] = useState<Section>("dashboard");
  const [navOpen, setNavOpen] = useState(() => window.innerWidth >= 1100);
  const [models, setModels] = useState<Model[]>([]);
  const modelsRef = useRef<Model[]>([]);
  modelsRef.current = models;
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [barPlacement, setBarPlacement] = useState<MessageBarPlacement>("top");
  const [startupSync, setStartupSync] = useState<{ syncing: boolean; completed: number; total: number } | null>(null);
  const modelIds = useMemo(() => models.map((m) => m.id), [models]);
  const {
    notifications,
    unreadCount,
    soundEnabled,
    alertsMuted,
    toggleSound,
    toggleAlertsMuted,
    markAsRead,
    markAllAsRead,
    clearNotifications,
    isFanMuted,
    toggleMuteFan,
  } = useNotifications(modelIds);
  const teamChat = useTeamChat(profile.id, section === "team-chat");

  const reload = useCallback(async () => {
    try {
      const [visible, tabsState] = await Promise.all([getModels(), getMessageTabs()]);
      setModels(visible);
      setBarPlacement(tabsState.barPlacement ?? "top");
      setSelectedModelId((current) =>
        current != null && visible.some((model) => model.id === current) ? current : null,
      );
      setError(null);
      setLoaded(true);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  useEffect(() => {
    if ((!canManage && section === "teams") || (!canOpenMessages && section === "messages")) {
      setSection("dashboard");
    }
  }, [canManage, canOpenMessages, section]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listen<{ syncing: boolean; completed: number; total: number }>("startup-sync-status", (event) => {
      if (!alive || !event.payload) return;
      setStartupSync(event.payload.syncing ? event.payload : null);
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop();
    };
  }, []);

  useEffect(() => {
    if (profile.role === "dropper") return;
    let alive = true;
    let stop: (() => void) | null = null;
    void listen<IncomingCfNotification>("cf-notification", (event) => {
      if (!alive || !event.payload) return;
      const item = event.payload;
      if ((item.eventType !== "purchase" && item.eventType !== "tip") || item.amount == null || item.amount <= 0) {
        return;
      }
      const model = modelsRef.current.find((candidate) => candidate.id === item.modelId);
      if (!model) return;
      const gross = item.amount;
      const net = gross * 0.8;
      const tsMs = item.createdAtUnix > 0 ? item.createdAtUnix * 1000 : Date.now();
      void recordSale({
        externalKey: modelExternalKey(model),
        fanPlatformId: item.fanId,
        amountGross: gross,
        amountNet: net,
        category: item.eventType === "purchase" ? "ppv" : "tip",
        recordedAt: new Date(tsMs).toISOString(),
        sourceId: `${item.modelId}:${item.eventType}:${item.msgId}`,
      }).catch(() => undefined);
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (stop) stop();
    };
  }, [profile.role]);

  useEffect(() => {
    if (profile.role !== "dropper" && !canManage) return;
    void syncDropperShiftRecords();
    let alive = true;
    let stop = () => {};
    void listen("dropper-activity-changed", () => {
      if (alive) void syncDropperShiftRecords();
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop();
    };
  }, [profile.role, canManage]);

  useEffect(() => {
    void setAppTheme(dark);
  }, [dark]);

  useEffect(() => {
    const pull = () => {
      void refreshModels(true).catch(() => undefined);
    };
    const stop = subscribeMyAssignments(pull);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") pull();
    }, 600_000);
    return () => {
      stop();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const stops: Array<() => void> = [];

    void listen("models-changed", () => {
      if (alive) void reload();
    })
      .then((stop) => {
        if (alive) stops.push(stop);
        else stop();
      })
      .catch(() => undefined);

    void listen<MessageTabsState>("message-tabs-changed", (event) => {
      if (!alive || !event.payload) return;
      if (event.payload.barPlacement) {
        setBarPlacement(event.payload.barPlacement);
      }
    })
      .then((stop) => {
        if (alive) stops.push(stop);
        else stop();
      })
      .catch(() => undefined);

    void listen<Model>("model-login-completed", (event) => {
      if (!alive || !event.payload) return;
      void reload();
    })
      .then((stop) => {
        if (alive) stops.push(stop);
        else stop();
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      stops.forEach((s) => s());
    };
  }, [reload]);

  const handleOpenModelChat = useCallback((modelId: string) => {
    if (!canOpenMessages) return;
    setSelectedModelId(modelId);
    setSection("messages");
    void openMessages(modelId).catch((caught) => setError(errorMessage(caught)));
  }, [canOpenMessages]);

  const handleOpenWaitingChat = useCallback(async (modelId: string, fanId: string) => {
    if (!canOpenMessages) return;
    setSelectedModelId(modelId);
    await openMessages(modelId, fanId);
  }, [canOpenMessages]);

  const handleChangeBarPlacement = useCallback((next: MessageBarPlacement) => {
    setBarPlacement(next);
    void setMessageBarPlacement(next)
      .then((updated) => {
        setBarPlacement(updated.barPlacement);
      })
      .catch((caught) => setError(errorMessage(caught)));
  }, []);

  const sectionTitle = NAV.find((item) => item.id === section)?.label ?? "";

  return (
    <div
      className="flex h-full w-full min-h-0 overflow-hidden"
      style={{ background: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      {/* Model Rail */}
      <ModelRail
        models={models}
        selectedModelId={selectedModelId}
        onOpenModels={() => setSection("models")}
        onSelect={(id) => {
          setSelectedModelId(id);
          const open =
            canOpenMessages && section === "messages" ? openMessages(id) : openModelSession(id);
          void open.catch((caught) => setError(errorMessage(caught)));
        }}
      />

      {/* Sidebar nav */}
      <aside
        className={`flex h-full min-h-0 shrink-0 flex-col transition-[width] duration-200 ease-out ${navOpen ? "w-60" : "w-[4.5rem]"}`}
        style={{
          background: "var(--bg-sidebar)",
          borderRight: "1px solid var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        {/* Logo / toggle */}
        <div
          className={`flex h-14 shrink-0 items-center px-3 ${navOpen ? "justify-between gap-2" : "justify-center"}`}
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-pill)] hover:text-[var(--text-primary)]"
              style={{ color: "var(--text-secondary)" }}
              aria-expanded={navOpen}
              aria-controls="app-nav"
              aria-label={navOpen ? "Contraer menú" : "Expandir menú"}
              onClick={() => setNavOpen((open) => !open)}
            >
              {/* Hamburger SVG */}
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <line x1="2" y1="5" x2="16" y2="5"/>
                <line x1="2" y1="9" x2="16" y2="9"/>
                <line x1="2" y1="13" x2="16" y2="13"/>
              </svg>
            </button>
            {navOpen && (
              <span className="truncate text-sm font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
                CreatorFloww
              </span>
            )}
          </div>
        </div>

        {/* Nav items */}
        <nav id="app-nav" aria-label="Secciones" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
          {NAV.filter((item) => (canManage || item.id !== "teams") && (canOpenMessages || item.id !== "messages")).map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            const chatBadge =
              item.id === "team-chat" && teamChat.totalUnread > 0
                ? formatUnreadBadge(teamChat.totalUnread)
                : "";
            return (
              <button
                key={item.id}
                type="button"
                title={chatBadge ? `${item.label} (${chatBadge} sin leer)` : item.label}
                aria-label={chatBadge ? `${item.label} (${chatBadge} sin leer)` : item.label}
                aria-current={active ? "page" : undefined}
                className={`relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${navOpen ? "" : "justify-center px-0"} ${
                  active
                    ? "cf-nav-active font-medium"
                    : "hover:bg-[var(--bg-surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
                style={active ? undefined : { color: "var(--text-secondary)" }}
                onClick={() => setSection(item.id)}
              >
                <Icon size={17} strokeWidth={active ? 2 : 1.75} />
                {navOpen ? <span className="min-w-0 flex-1 truncate">{item.label}</span> : null}
                {chatBadge ? (
                  <span
                    aria-hidden="true"
                    className={`flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums text-white ${
                      navOpen ? "" : "absolute right-1.5 top-1 h-4 min-w-4 px-1 text-[9px]"
                    }`}
                    style={{
                      background: "var(--accent-terracotta)",
                      boxShadow: navOpen ? undefined : "0 0 0 2px var(--bg-sidebar)",
                    }}
                  >
                    {chatBadge}
                  </span>
                ) : null}
              </button>
            );
          })}
          <WinterScene />
        </nav>

        {/* Footer: sync, version, user, theme toggle */}
        <div
          className={`flex flex-col gap-1 p-2 pb-3 ${navOpen ? "px-3" : "items-center"}`}
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          {startupSync?.syncing ? (
            <div
              className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs tabular-nums ${navOpen ? "" : "justify-center px-0"}`}
              style={{ color: "var(--text-muted)" }}
              title={`Sincronizando cuentas (${startupSync.completed}/${startupSync.total})`}
            >
              <RefreshCw size={13} className="shrink-0 animate-spin" />
              {navOpen ? (
                <span className="truncate">
                  Sincronizando ({startupSync.completed}/{startupSync.total})…
                </span>
              ) : null}
            </div>
          ) : null}
          <HolidayPicker compact={!navOpen} />
          <SidebarUpdateControl navOpen={navOpen} />
          <div className={`flex items-center ${navOpen ? "justify-between gap-2" : "flex-col gap-1"}`}>
            <button
              type="button"
              className={`flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-pill)] hover:text-[var(--text-primary)] ${navOpen ? "" : "justify-center px-0"}`}
              style={{ color: "var(--text-secondary)" }}
              title="Cerrar sesión"
              onClick={() => void signOut()}
            >
              {navOpen ? <span className="truncate font-medium">{profile.username}</span> : null}
              <span className="shrink-0" style={{ color: "var(--text-muted)" }}>Salir</span>
            </button>
            <button
              type="button"
              onClick={toggleDark}
              aria-label={dark ? "Modo claro" : "Modo oscuro"}
              title={dark ? "Modo claro" : "Modo oscuro"}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-pill)] hover:text-[var(--text-primary)]"
              style={{ color: "var(--text-secondary)" }}
            >
              {dark ? <Sun size={16} strokeWidth={1.75} /> : <Moon size={16} strokeWidth={1.75} />}
            </button>
          </div>
        </div>
      </aside>

      {/* Main column: global topbar + content */}
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <Topbar
          title={sectionTitle}
          userId={profile.id}
          syncing={startupSync?.syncing ? { completed: startupSync.completed, total: startupSync.total } : null}
          notifications={
            <NotificationCenter
              models={models}
              notifications={notifications}
              unreadCount={unreadCount}
              soundEnabled={soundEnabled}
              alertsMuted={alertsMuted}
              canOpenMessages={canOpenMessages}
              isFanMuted={isFanMuted}
              onToggleSound={toggleSound}
              onToggleAlertsMuted={() => {
                void toggleAlertsMuted();
              }}
              onMarkAsRead={markAsRead}
              onMarkAllAsRead={markAllAsRead}
              onClearNotifications={clearNotifications}
              onToggleMuteFan={toggleMuteFan}
              onOpenModelChat={handleOpenModelChat}
            />
          }
        />
        <main
          className={
            section === "team-chat"
              ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              : "min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
          }
        >
          <UpdateBanner />
          {section === "team-chat" ? (
            <TeamChatView
              myUserId={profile.id}
              dark={dark}
              overview={teamChat.overview}
              overviewLoading={teamChat.overviewLoading}
              overviewRefreshing={teamChat.overviewRefreshing}
              overviewError={teamChat.overviewError}
              activePeerKey={teamChat.activePeerKey}
              activeThread={teamChat.activeThread}
              sending={teamChat.sending}
              soundEnabled={teamChat.soundEnabled}
              connectionStatus={teamChat.connectionStatus}
              onSelectPeer={teamChat.selectPeer}
              onLoadOlder={teamChat.loadOlder}
              onSendMessage={teamChat.sendMessage}
              onToggleSound={teamChat.toggleSound}
              onRefresh={teamChat.manualRefresh}
              onAtBottomChange={teamChat.setAtBottom}
              onRetryThread={teamChat.retryActiveThread}
            />
          ) : loaded && section === "analytics" ? (
            <AnalyticsView canManage={canManage} canDeleteShifts={profile.role === "owner"} />
          ) : (
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-8">
            {error ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm"
                style={{
                  background: "var(--status-danger-bg)",
                  border: "1px solid var(--danger-border)",
                  color: "var(--status-danger)",
                }}
              >
                <p>{error}</p>
                <button
                  type="button"
                  className="cf-btn-secondary text-xs"
                  onClick={() => void reload()}
                >
                  Reintentar
                </button>
              </div>
            ) : null}

            {!loaded && !error ? (
              <div className="flex flex-col gap-4">
                <div className="cf-skeleton h-8 w-48" />
                <div className="cf-skeleton h-32 w-full" />
                <div className="grid gap-4 lg:grid-cols-3">
                  {[0,1,2].map(i => <div key={i} className="cf-skeleton h-40" />)}
                </div>
              </div>
            ) : null}

            {loaded && section === "dashboard" ? <DashboardView canDeleteShifts={profile.role === "owner"} onOpenAnalytics={() => setSection("analytics")} /> : null}
            {loaded && section === "dashboard" && canManage && (
              <ResponseReports
                live
                onOpenChat={canOpenMessages ? handleOpenWaitingChat : undefined}
              />
            )}
            {loaded && section === "teams" && canManage ? (
              <TeamsView models={models} currentUserId={profile.id} currentUserRole={profile.role} />
            ) : null}
            {loaded && section === "models" ? (
              <ModelsView
                models={models}
                canManage={canManage}
                selectedModelId={selectedModelId}
                onChanged={reload}
                onSelect={setSelectedModelId}
                onOpenMessages={canOpenMessages ? handleOpenModelChat : undefined}
              />
            ) : null}
            {loaded && canOpenMessages && section === "messages" ? (
              <MessagesSection
                models={models}
                canManageScripts={canOpenMessages}
                barPlacement={barPlacement}
                onChangePlacement={handleChangeBarPlacement}
                onOpen={handleOpenModelChat}
              />
            ) : null}
          </div>
          )}
        </main>
      </div>
    </div>
  );
}

/* ── MessagesSection ──────────────────────────────────────────────── */
function MessagesSection({
  models,
  canManageScripts,
  barPlacement,
  onChangePlacement,
  onOpen,
}: {
  models: Model[];
  canManageScripts: boolean;
  barPlacement: MessageBarPlacement;
  onChangePlacement: (placement: MessageBarPlacement) => void;
  onOpen: (modelId: string) => void;
}) {
  const [tab, setTab] = useState<"accounts" | "scripts">("accounts");

  return (
    <section className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
            Messages
          </h1>
          <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
            {tab === "scripts"
              ? "Crea carpetas y scripts prearmados para que los chatters los inserten o envíen desde el chat con Tab."
              : barPlacement === "sidebar"
                ? "Las cuentas se muestran en una barra lateral izquierda dentro de la ventana de mensajes."
                : "Las cuentas se muestran en la barra superior de pestañas dentro de la ventana de mensajes."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="Secciones de Messages" className="cf-seg">
            <button type="button" role="tab" aria-selected={tab === "accounts"} onClick={() => setTab("accounts")}>
              <MessageSquare size={14} strokeWidth={2} />
              Cuentas
            </button>
            <button type="button" role="tab" aria-selected={tab === "scripts"} onClick={() => setTab("scripts")}>
              <FileText size={14} strokeWidth={2} />
              Scripts / Plantillas
            </button>
          </div>

          {tab === "accounts" ? (
            <div role="group" aria-label="Posición del selector de cuentas en Mensajes" className="cf-seg">
              <button type="button" aria-pressed={barPlacement === "top"} onClick={() => onChangePlacement("top")}>
                <PanelTop size={14} strokeWidth={2} />
                Barra de arriba
              </button>
              <button type="button" aria-pressed={barPlacement === "sidebar"} onClick={() => onChangePlacement("sidebar")}>
                <PanelLeft size={14} strokeWidth={2} />
                Barra lateral
              </button>
            </div>
          ) : null}
        </div>
      </header>
      {tab === "scripts" ? (
        <ScriptsManager models={models} canManage={canManageScripts} />
      ) : models.length === 0 ? (
        <div className="cf-card flex max-w-sm flex-col items-center justify-center gap-3 py-16 text-center">
          <MessageSquare size={32} strokeWidth={1.25} style={{ color: "var(--text-disabled)" }} />
          <p className="text-sm font-medium" style={{ color: "var(--text-secondary)" }}>
            No hay modelos disponibles.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {models.map((model) => {
            const label = modelLabel(model);
            return (
              <li key={model.id}>
                <button
                  type="button"
                  className="cf-card cf-card-hover flex w-full items-center gap-3 p-4 text-left"
                  onClick={() => onOpen(model.id)}
                >
                  <span
                    className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-semibold text-white"
                    style={{ backgroundColor: avatarColor(model.id) }}
                  >
                    <AvatarFace model={model} label={label} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                      {label}
                    </span>
                    <span className="block truncate text-xs" style={{ color: "var(--text-muted)" }}>
                      {model.username ? `@${model.username}` : "Sin username"}
                    </span>
                  </span>
                  <MessageSquare size={16} strokeWidth={2} style={{ color: "var(--text-secondary)" }} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ── ModelRail ────────────────────────────────────────────────────── */
function ModelRail({
  models,
  selectedModelId,
  onOpenModels,
  onSelect,
}: {
  models: Model[];
  selectedModelId: string | null;
  onOpenModels: () => void;
  onSelect: (id: string) => void;
}) {
  return (
    <aside
      className="flex h-full min-h-0 w-14 shrink-0 flex-col items-center gap-1 px-2 py-3"
      style={{
        background: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-subtle)",
      }}
    >
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto pb-2">
        {models.map((model) => {
          const label = modelLabel(model);
          const selected = model.id === selectedModelId;
          const online = Boolean(model.window_open && model.of_user_id);
          return (
            <div key={model.id} className="relative">
              <button
                type="button"
                title={label === "Unknown" ? "Unknown" : `@${model.username || label}`}
                aria-label={label}
                aria-pressed={selected}
                className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-semibold text-white transition-all"
                style={{
                  backgroundColor: avatarColor(model.id),
                  border: selected ? "2px solid var(--text-primary)" : "2px solid transparent",
                  opacity: selected ? 1 : 0.85,
                }}
                onClick={() => onSelect(model.id)}
              >
                <AvatarFace model={model} label={label} />
              </button>
              {online ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full"
                  style={{
                    background: "var(--status-success)",
                    boxShadow: "0 0 0 2px var(--bg-sidebar)",
                  }}
                />
              ) : null}
            </div>
          );
        })}

        <button
          type="button"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-dashed transition-colors hover:text-[var(--text-primary)] hover:border-[var(--text-primary)]"
          style={{
            borderColor: "var(--border-strong)",
            color: "var(--text-secondary)",
          }}
          aria-label="Ir a Modelos"
          title="Modelos"
          onClick={onOpenModels}
        >
          <Plus size={16} strokeWidth={2} />
        </button>
      </div>
    </aside>
  );
}

function AvatarFace({ model, label }: { model: Model; label: string }) {
  const [failed, setFailed] = useState(false);
  const url = model.avatar_url?.trim() ?? "";
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        className="h-full w-full object-cover"
        onError={() => setFailed(true)}
      />
    );
  }
  return <span aria-hidden="true">{initials(label)}</span>;
}
