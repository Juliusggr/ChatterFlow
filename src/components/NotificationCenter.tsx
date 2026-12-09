import {
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Coins,
  Copy,
  Download,
  FileText,
  MessageSquare,
  RefreshCw,
  ShoppingBag,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { errorMessage, getNotificationLogPath, getNotificationLogs } from "../api";
import type { NotificationEventType, NotificationItem } from "../hooks/useNotifications";
import { avatarColor, initials, modelLabel, type Model } from "../types";

type FilterMode = "all" | "unread" | "revenue";

type NotificationCenterProps = {
  models: Model[];
  notifications: NotificationItem[];
  unreadCount: number;
  soundEnabled: boolean;
  alertsMuted: boolean;
  embedded?: boolean;
  canOpenMessages: boolean;
  isFanMuted: (modelId: string, fanId: string) => boolean;
  onToggleSound: () => void;
  onToggleAlertsMuted: () => void;
  onMarkAsRead: (id: string) => void;
  onMarkAllAsRead: () => void;
  onClearNotifications: () => void;
  onToggleMuteFan: (modelId: string, fanId: string) => Promise<boolean>;
  onOpenModelChat: (modelId: string) => void;
  onClose?: () => void;
};

const rtf =
  typeof Intl !== "undefined" && typeof Intl.RelativeTimeFormat === "function"
    ? new Intl.RelativeTimeFormat("es", { numeric: "auto" })
    : null;

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 15) return "ahora";
  if (diffSec < 60) {
    return rtf ? rtf.format(-diffSec, "second") : `hace ${diffSec} s`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return rtf ? rtf.format(-diffMin, "minute") : `hace ${diffMin} min`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return rtf ? rtf.format(-diffHours, "hour") : `hace ${diffHours} h`;
  }
  const diffDays = Math.floor(diffHours / 24);
  return rtf ? rtf.format(-diffDays, "day") : `hace ${diffDays} d`;
}

function formatMoney(amount: number | null): string | null {
  if (amount == null || !Number.isFinite(amount) || amount <= 0) return null;
  return `$${amount.toFixed(2)}`;
}

function eventMeta(eventType: NotificationEventType, amount: number | null) {
  const money = formatMoney(amount);
  if (eventType === "tip") {
    return {
      label: money ? `Propina ${money}` : "Propina",
      icon: Coins,
      style: {
        background: "var(--success-bg)",
        color: "var(--success-text)",
      },
      fallbackText: "Envió una propina",
    };
  }
  if (eventType === "purchase") {
    return {
      label: money ? `Compra PPV ${money}` : "Compra PPV",
      icon: ShoppingBag,
      style: {
        background: "color-mix(in srgb, var(--accent-amber) 22%, transparent)",
        color: "var(--text-primary)",
      },
      fallbackText: "Desbloqueó contenido PPV",
    };
  }
  return {
    label: "Mensaje",
    icon: MessageSquare,
    style: {
      background: "var(--bg-pill)",
      color: "var(--text-secondary)",
    },
    fallbackText: "Nuevo mensaje en el chat",
  };
}

function buildLogFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `creatorfloww-notifications-${stamp}.log`;
}

export function NotificationCenter({
  models,
  notifications,
  unreadCount,
  soundEnabled,
  alertsMuted,
  embedded = false,
  canOpenMessages,
  isFanMuted,
  onToggleSound,
  onToggleAlertsMuted,
  onMarkAsRead,
  onMarkAllAsRead,
  onClearNotifications,
  onToggleMuteFan,
  onOpenModelChat,
  onClose,
}: NotificationCenterProps) {
  const popoverId = useId();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<FilterMode>("all");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mutingKey, setMutingKey] = useState<string | null>(null);

  // Diagnostics / logs state
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsContent, setLogsContent] = useState("");
  const [logsPath, setLogsPath] = useState("");
  const [logsError, setLogsError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const modelById = useMemo(() => {
    const map = new Map<string, Model>();
    for (const model of models) {
      map.set(model.id, model);
    }
    return map;
  }, [models]);

  useEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const handleToggle = (event: Event) => {
      const nextOpen = (event as ToggleEvent).newState === "open";
      setOpen(nextOpen);
      if (nextOpen) {
        setNowMs(Date.now());
      }
    };
    el.addEventListener("toggle", handleToggle);
    return () => {
      el.removeEventListener("toggle", handleToggle);
    };
  }, []);

  useEffect(() => {
    if (!open && !embedded) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, embedded]);

  useEffect(() => {
    if (!embedded || !onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embedded, onClose]);

  const closePanel = useCallback(() => {
    if (embedded) {
      onClose?.();
      return;
    }
    const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (el && typeof el.hidePopover === "function") {
      try {
        el.hidePopover();
      } catch {
        setOpen(false);
      }
    } else {
      setOpen(false);
    }
  }, [embedded, onClose]);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      const [content, path] = await Promise.all([
        getNotificationLogs(500),
        getNotificationLogPath(),
      ]);
      setLogsContent(content);
      setLogsPath(path);
    } catch (caught) {
      setLogsError(errorMessage(caught));
    } finally {
      setLogsLoading(false);
    }
  }, []);

  const handleToggleLogs = useCallback(() => {
    setLogsOpen((prev) => {
      const next = !prev;
      if (next) {
        void loadLogs();
      }
      return next;
    });
  }, [loadLogs]);

  const handleCopyLogs = useCallback(async () => {
    try {
      const text = logsContent || (await getNotificationLogs(500));
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (caught) {
      setLogsError(errorMessage(caught));
    }
  }, [logsContent]);

  const handleDownloadLogs = useCallback(async () => {
    try {
      const text = logsContent || (await getNotificationLogs(500));
      const blob = new Blob([text || "# notifications.log está vacío\n"], {
        type: "text/plain;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = buildLogFilename();
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (caught) {
      setLogsError(errorMessage(caught));
    }
  }, [logsContent]);

  const revenueCount = useMemo(
    () =>
      notifications.reduce(
        (acc, item) => acc + (item.eventType === "tip" || item.eventType === "purchase" ? 1 : 0),
        0,
      ),
    [notifications],
  );

  const visibleNotifications = useMemo(() => {
    if (filter === "unread") {
      return notifications.filter((item) => !item.read);
    }
    if (filter === "revenue") {
      return notifications.filter(
        (item) => item.eventType === "tip" || item.eventType === "purchase",
      );
    }
    return notifications;
  }, [filter, notifications]);

  const handleNotificationClick = (item: NotificationItem) => {
    onMarkAsRead(item.id);
    if (!embedded) {
      closePanel();
    }
    if (canOpenMessages) {
      onOpenModelChat(item.modelId);
    }
  };

  const handleMuteToggle = async (item: NotificationItem) => {
    const key = `${item.modelId}:${item.fanId}`;
    if (!item.fanId || mutingKey === key) return;
    setMutingKey(key);
    try {
      await onToggleMuteFan(item.modelId, item.fanId);
    } finally {
      setMutingKey((current) => (current === key ? null : current));
    }
  };

  const badgeText = unreadCount > 99 ? "99+" : String(unreadCount);

  const panelContent = (
    <>
      {/* Header */}
      <header
        className="flex shrink-0 items-center justify-between gap-2 px-4 py-3"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Notificaciones
          </h2>
          {unreadCount > 0 ? (
            <span className="cf-badge cf-badge-brand">{unreadCount} nuevas</span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onToggleAlertsMuted}
            aria-pressed={alertsMuted}
            title={alertsMuted ? "Activar notificaciones" : "Silenciar notificaciones"}
            aria-label={alertsMuted ? "Activar notificaciones" : "Silenciar notificaciones"}
            className="cf-notif-focus flex h-7 w-7 items-center justify-center rounded-md transition-colors"
            style={{
              color: alertsMuted ? "var(--danger)" : "var(--text-primary)",
              background: alertsMuted ? "var(--danger-bg)" : "var(--bg-pill)",
            }}
          >
            {alertsMuted ? <BellOff size={15} /> : <Bell size={15} />}
          </button>

          <button
            type="button"
            onClick={onToggleSound}
            aria-pressed={soundEnabled}
            title={soundEnabled ? "Sonido en app activado" : "Sonido en app desactivado"}
            aria-label={soundEnabled ? "Desactivar sonido en app" : "Activar sonido en app"}
            className="cf-notif-focus flex h-7 w-7 items-center justify-center rounded-md transition-colors"
            style={{
              color: soundEnabled ? "var(--text-primary)" : "var(--text-tertiary)",
              background: soundEnabled ? "var(--bg-pill)" : "transparent",
            }}
          >
            {soundEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
          </button>

          <button
            type="button"
            onClick={onMarkAllAsRead}
            disabled={unreadCount === 0}
            title="Marcar todas como leídas"
            aria-label="Marcar todas como leídas"
            className="cf-notif-focus flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            style={{ color: "var(--text-secondary)" }}
          >
            <CheckCheck size={15} />
          </button>

          <button
            type="button"
            onClick={onClearNotifications}
            disabled={notifications.length === 0}
            title="Limpiar lista de la sesión"
            aria-label="Limpiar lista de la sesión"
            className="cf-notif-focus flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            style={{ color: "var(--text-secondary)" }}
          >
            <Trash2 size={14} />
          </button>

          <button
            type="button"
            onClick={closePanel}
            title="Cerrar"
            aria-label="Cerrar notificaciones"
            className="cf-notif-focus flex h-7 w-7 items-center justify-center rounded-md transition-colors"
            style={{ color: "var(--text-secondary)" }}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      {alertsMuted ? (
        <p
          className="shrink-0 px-4 py-2 text-xs leading-relaxed"
          style={{
            background: "var(--danger-bg)",
            color: "var(--text-secondary)",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          Notificaciones silenciadas. No salen avisos del sistema ni suena la app. Los eventos siguen quedando en esta lista.
        </p>
      ) : null}

      {/* Filter bar */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 px-4 py-2"
        style={{
          background: "var(--bg-subtle)",
          borderBottom: "1px solid var(--border-muted)",
        }}
      >
        <div className="cf-seg" role="group" aria-label="Filtro de notificaciones">
          {(
            [
              { id: "all", label: `Todas (${notifications.length})` },
              { id: "unread", label: `Sin leer (${unreadCount})` },
              { id: "revenue", label: `Propinas/PPV (${revenueCount})` },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(tab.id)}
                className="cf-notif-focus !px-2.5 !py-1 !text-xs"
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        {unreadCount > 0 ? (
          <button
            type="button"
            onClick={onMarkAllAsRead}
            className="cf-notif-focus text-[11px] font-medium hover:underline"
            style={{ color: "var(--text-secondary)" }}
          >
            Marcar leídas
          </button>
        ) : null}
      </div>

      {/* Notifications list */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {visibleNotifications.length === 0 ? (
          <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 text-center">
            <div
              className="mb-3 flex h-11 w-11 items-center justify-center rounded-full"
              style={{ background: "var(--bg-subtle)", color: "var(--text-tertiary)" }}
            >
              <Bell size={20} strokeWidth={1.6} />
            </div>
            <p className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
              {filter === "unread"
                ? "No tienes notificaciones sin leer"
                : filter === "revenue"
                  ? "Sin propinas ni compras PPV en esta sesión"
                  : "Sin notificaciones en esta sesión"}
            </p>
            <p className="mt-1 max-w-[280px] text-xs" style={{ color: "var(--text-tertiary)" }}>
              Los mensajes, propinas y compras PPV de las sesiones activas aparecerán aquí en tiempo real.
            </p>
          </div>
        ) : (
          <ul className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {visibleNotifications.map((item) => {
              const liveModel = modelById.get(item.modelId);
              const resolvedModelName = liveModel ? modelLabel(liveModel) : item.modelName;
              const resolvedAvatar = liveModel?.avatar_url ?? item.modelAvatar;
              const meta = eventMeta(item.eventType, item.amount);
              const EventIcon = meta.icon;
              const muted = isFanMuted(item.modelId, item.fanId);
              const muteBusy = mutingKey === `${item.modelId}:${item.fanId}`;

              return (
                <li
                  key={item.id}
                  className="group relative transition-colors"
                  style={{
                    background: item.read ? "transparent" : "var(--bg-surface-subtle)",
                  }}
                >
                  <div className="flex items-start gap-3 px-4 py-3">
                    <button
                      type="button"
                      onClick={() => handleNotificationClick(item)}
                      className="cf-notif-focus flex min-w-0 flex-1 items-start gap-3 rounded-md text-left"
                    >
                      {/* Model avatar + unread indicator */}
                      <div className="relative mt-0.5 shrink-0">
                        {resolvedAvatar ? (
                          <img
                            src={resolvedAvatar}
                            alt={resolvedModelName}
                            className="h-9 w-9 rounded-full object-cover"
                          />
                        ) : (
                          <span
                            className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-semibold text-white"
                            style={{ background: avatarColor(item.modelId) }}
                          >
                            {initials(resolvedModelName)}
                          </span>
                        )}
                        {!item.read ? (
                          <span
                            aria-label="Sin leer"
                            className="absolute -left-0.5 -top-0.5 h-2.5 w-2.5 rounded-full"
                            style={{
                              background: "var(--accent-terracotta)",
                              boxShadow: "0 0 0 2px var(--bg-surface)",
                            }}
                          />
                        ) : null}
                      </div>

                      {/* Content */}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="inline-flex max-w-[130px] items-center truncate rounded px-1.5 py-0.5 text-[11px] font-semibold"
                            style={{
                              background: "var(--bg-subtle)",
                              border: "1px solid var(--border)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {resolvedModelName}
                          </span>

                          <span
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium"
                            style={meta.style}
                          >
                            <EventIcon size={11} strokeWidth={2.1} />
                            {meta.label}
                          </span>

                          <span
                            className="ml-auto shrink-0 text-[11px]"
                            style={{ color: "var(--text-tertiary)" }}
                            title={new Date(item.timestamp).toLocaleString("es")}
                          >
                            {formatRelativeTime(item.timestamp, nowMs)}
                          </span>
                        </div>

                        <p
                          className="mt-1 truncate text-xs font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {item.fanName}
                        </p>
                        <p
                          className="mt-0.5 line-clamp-2 break-words text-xs leading-relaxed"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {item.text || meta.fallbackText}
                        </p>
                      </div>
                    </button>

                    {/* Mute fan button */}
                    {item.fanId ? (
                      <button
                        type="button"
                        disabled={muteBusy}
                        onClick={() => void handleMuteToggle(item)}
                        title={
                          muted
                            ? `Desilenciar a ${item.fanName}`
                            : `Silenciar a ${item.fanName}`
                        }
                        aria-label={
                          muted
                            ? `Desilenciar a ${item.fanName}`
                            : `Silenciar a ${item.fanName}`
                        }
                        aria-pressed={muted}
                        className="cf-notif-focus mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                        style={{
                          color: muted ? "var(--danger)" : "var(--text-tertiary)",
                          background: muted ? "var(--danger-bg)" : "transparent",
                        }}
                      >
                        <BellOff size={14} />
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Diagnostic / Log export panel */}
      <footer
        className="shrink-0"
        style={{
          borderTop: "1px solid var(--border)",
          background: "var(--bg-subtle)",
        }}
      >
        <div className="flex items-center justify-between gap-2 px-4 py-2.5">
          <button
            type="button"
            onClick={handleToggleLogs}
            aria-expanded={logsOpen}
            className="cf-notif-focus inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium transition-colors"
            style={{ color: "var(--text-secondary)" }}
          >
            <FileText size={14} />
            <span>Exportar / Ver logs de notificaciones</span>
          </button>

          <span className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
            Últimas {notifications.length}/100
          </span>
        </div>

        {logsOpen ? (
          <div
            className="flex flex-col gap-2 px-4 pb-3 pt-1"
            style={{ borderTop: "1px solid var(--border-muted)" }}
          >
            {logsPath ? (
              <p
                className="truncate font-mono text-[10px]"
                style={{ color: "var(--text-tertiary)" }}
                title={logsPath}
              >
                {logsPath}
              </p>
            ) : null}

            {logsError ? (
              <p className="text-xs" style={{ color: "var(--danger)" }}>
                {logsError}
              </p>
            ) : null}

            <pre
              className="max-h-44 overflow-auto rounded-md p-2.5 font-mono text-[11px] leading-snug whitespace-pre-wrap break-all"
              style={{
                background: "var(--bg)",
                border: "1px solid var(--border)",
                color: "var(--text-secondary)",
              }}
            >
              {logsLoading
                ? "Cargando últimas 500 líneas de notifications.log…"
                : logsContent.trim()
                  ? logsContent
                  : "Todavía no hay registros en notifications.log."}
            </pre>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDownloadLogs()}
                disabled={logsLoading}
                className="cf-btn-primary !h-7 !px-2.5 !text-xs"
              >
                <Download size={13} />
                Descargar .log
              </button>

              <button
                type="button"
                onClick={() => void handleCopyLogs()}
                disabled={logsLoading}
                className="cf-btn-secondary !h-7 !px-2.5 !text-xs"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? "Copiado" : "Copiar"}
              </button>

              <button
                type="button"
                onClick={() => void loadLogs()}
                disabled={logsLoading}
                className="cf-btn-secondary !h-7 !px-2.5 !text-xs"
              >
                <RefreshCw size={13} className={logsLoading ? "animate-spin" : ""} />
                Recargar
              </button>
            </div>
          </div>
        ) : null}
      </footer>
    </>
  );

  if (embedded) {
    return (
      <aside
        aria-label="Centro de notificaciones"
        className="flex h-screen min-h-0 w-screen min-w-0 flex-col overflow-hidden"
        style={{
          background: "var(--bg-elevated)",
          color: "var(--text-primary)",
          borderRight: "1px solid var(--border)",
        }}
      >
        {panelContent}
      </aside>
    );
  }

  return (
    <>
      <button
        type="button"
        popoverTarget={popoverId}
        aria-label={
          alertsMuted
            ? "Notificaciones silenciadas"
            : unreadCount > 0
              ? `Notificaciones (${unreadCount} sin leer)`
              : "Notificaciones"
        }
        title={
          alertsMuted
            ? "Notificaciones silenciadas"
            : unreadCount > 0
              ? `Notificaciones (${unreadCount} sin leer)`
              : "Notificaciones"
        }
        className={`cf-notif-focus relative flex h-9 w-9 items-center justify-center rounded-xl transition-colors`}
        style={{
          color: open ? "var(--text-primary)" : "var(--text-secondary)",
          background: open ? "var(--bg-pill)" : "var(--bg-surface)",
          border: "1px solid var(--border-subtle)",
        }}
        onMouseEnter={(e) => {
          if (!open) {
            e.currentTarget.style.borderColor = "var(--border-strong)";
            e.currentTarget.style.color = "var(--text-primary)";
          }
        }}
        onMouseLeave={(e) => {
          if (!open) {
            e.currentTarget.style.borderColor = "var(--border-subtle)";
            e.currentTarget.style.color = "var(--text-secondary)";
          }
        }}
      >
        {alertsMuted ? <BellOff size={17} strokeWidth={1.85} /> : <Bell size={17} strokeWidth={1.85} />}
        {unreadCount > 0 ? (
          <span
            className="absolute -right-1 -top-1 flex h-[16px] min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums text-white"
            style={{
              background: "var(--accent-terracotta)",
              boxShadow: "0 0 0 2px var(--bg-canvas)",
            }}
          >
            {badgeText}
          </span>
        ) : null}
      </button>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        aria-label="Centro de notificaciones"
        className="cf-notif-popover"
      >
        {panelContent}
      </div>
    </>
  );
}
