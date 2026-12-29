import {
  ArrowDown,
  ChevronLeft,
  Hash,
  Loader2,
  RefreshCw,
  Search,
  Send,
  Smile,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { errorMessage } from "./api";
import { roleLabel } from "./agency";
import { TeamEmojiPicker } from "./components/TeamEmojiPicker";
import type { TeamChatThreadState } from "./hooks/useTeamChat";
import { useReportTimeZone } from "./reports/useReportTimeZone";
import {
  GENERAL_PEER_KEY,
  TEAM_CHAT_HISTORY_DAYS,
  TEAM_CHAT_MAX_LENGTH,
  codePointLength,
  formatUnreadBadge,
  memberDisplayName,
  sortTeammates,
  validateTeamMessageBody,
  type TeamChatMember,
  type TeamChatMessage,
  type TeamChatOverview,
  type TeamChatRole,
} from "./teamChat";
import { avatarColor, initials } from "./types";

const ROLE_STYLES: Record<TeamChatRole, { bg: string; color: string }> = {
  owner: {
    bg: "color-mix(in srgb, var(--accent-terracotta) 14%, transparent)",
    color: "var(--accent-terracotta)",
  },
  admin: {
    bg: "color-mix(in srgb, var(--accent-amber) 22%, transparent)",
    color: "var(--text-primary)",
  },
  chatter: {
    bg: "var(--bg-pill)",
    color: "var(--text-secondary)",
  },
  dropper: {
    bg: "var(--bg-pill)",
    color: "var(--text-secondary)",
  },
};

function dayKeyInTz(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

function formatDayLabel(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const todayKey = dayKeyInTz(new Date().toISOString(), timeZone);
  const yesterdayKey = dayKeyInTz(new Date(Date.now() - 86_400_000).toISOString(), timeZone);
  const targetKey = dayKeyInTz(iso, timeZone);
  if (targetKey === todayKey) return "Hoy";
  if (targetKey === yesterdayKey) return "Ayer";
  try {
    return new Intl.DateTimeFormat("es", {
      day: "numeric",
      month: "short",
      timeZone,
    }).format(date);
  } catch {
    return targetKey;
  }
}

function formatTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("es", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone,
    }).format(date);
  } catch {
    return "";
  }
}

function formatPreviewTime(iso: string | null, timeZone: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const todayKey = dayKeyInTz(new Date().toISOString(), timeZone);
  const targetKey = dayKeyInTz(iso, timeZone);
  if (targetKey === todayKey) return formatTime(iso, timeZone);
  const yesterdayKey = dayKeyInTz(new Date(Date.now() - 86_400_000).toISOString(), timeZone);
  if (targetKey === yesterdayKey) return "Ayer";
  try {
    return new Intl.DateTimeFormat("es", {
      day: "numeric",
      month: "short",
      timeZone,
    }).format(date);
  } catch {
    return "";
  }
}

function normalizeSearch(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function clipboardHasImageFile(event: ClipboardEvent<HTMLTextAreaElement>): boolean {
  const files = event.clipboardData?.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      if (files[i].type.startsWith("image/")) return true;
    }
  }
  const items = event.clipboardData?.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].kind === "file" && items[i].type.startsWith("image/")) return true;
    }
  }
  return false;
}

type TeamChatViewProps = {
  myUserId: string;
  dark: boolean;
  overview: TeamChatOverview | null;
  overviewLoading: boolean;
  overviewRefreshing: boolean;
  overviewError: string | null;
  activePeerKey: string;
  activeThread: TeamChatThreadState;
  sending: boolean;
  soundEnabled: boolean;
  connectionStatus: string;
  onSelectPeer: (peerKey: string) => void;
  onLoadOlder: (peerKey: string) => Promise<void>;
  onSendMessage: (peerKey: string, text: string) => Promise<void>;
  onToggleSound: () => void;
  onRefresh: () => Promise<void>;
  onAtBottomChange: (atBottom: boolean) => void;
  onRetryThread: () => void;
};

export function TeamChatView({
  myUserId,
  dark,
  overview,
  overviewLoading,
  overviewRefreshing,
  overviewError,
  activePeerKey,
  activeThread,
  sending,
  soundEnabled,
  connectionStatus,
  onSelectPeer,
  onLoadOlder,
  onSendMessage,
  onToggleSound,
  onRefresh,
  onAtBottomChange,
  onRetryThread,
}: TeamChatViewProps) {
  const [timeZone] = useReportTimeZone();
  const [search, setSearch] = useState("");
  const [draftByPeer, setDraftByPeer] = useState<Record<string, string>>({});
  const [composerError, setComposerError] = useState<string | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [mobileShowThread, setMobileShowThread] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const textareaId = useId();
  const searchId = useId();
  const emojiButtonRef = useRef<HTMLButtonElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const jumpButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevScrollRef = useRef<{ peerKey: string; firstId: number | null; lastId: number | null; height: number; top: number }>({
    peerKey: activePeerKey,
    firstId: null,
    lastId: null,
    height: 0,
    top: 0,
  });

  const draft = draftByPeer[activePeerKey] ?? "";
  const draftCodePoints = useMemo(() => codePointLength(draft), [draft]);
  const isGeneral = activePeerKey === GENERAL_PEER_KEY;

  const memberById = useMemo(() => {
    const map = new Map<string, TeamChatMember>();
    for (const member of overview?.members ?? []) {
      map.set(member.id, member);
    }
    return map;
  }, [overview?.members]);

  const dmByPeer = useMemo(() => {
    const map = new Map((overview?.dms ?? []).map((dm) => [dm.peer_id, dm]));
    return map;
  }, [overview?.dms]);

  const sortedTeammates = useMemo(
    () => sortTeammates(overview?.members ?? [], overview?.dms ?? [], myUserId),
    [myUserId, overview?.dms, overview?.members],
  );

  // Include inactive peers only if they still have a DM within the last 15 days.
  const inactiveDmPeers = useMemo(() => {
    const activeIds = new Set((overview?.members ?? []).map((m) => m.id));
    return (overview?.dms ?? []).filter((dm) => !activeIds.has(dm.peer_id));
  }, [overview?.dms, overview?.members]);

  const filteredTeammates = useMemo(() => {
    const q = normalizeSearch(search);
    if (!q) return sortedTeammates;
    return sortedTeammates.filter((member) => {
      const hay = normalizeSearch(`${member.full_name} ${member.username} ${member.role}`);
      return hay.includes(q);
    });
  }, [search, sortedTeammates]);

  const activeMember = isGeneral ? undefined : memberById.get(activePeerKey);
  const activePeerInactive = !isGeneral && !activeMember && overview != null && !overviewLoading;
  const activeUnread = isGeneral
    ? overview?.general.unread_count ?? 0
    : dmByPeer.get(activePeerKey)?.unread_count ?? 0;

  // Reset inline composer errors and close emoji picker on conversation switch.
  useEffect(() => {
    setComposerError(null);
    setEmojiOpen(false);
    setIsAtBottom(true);
    onAtBottomChange(true);
  }, [activePeerKey, onAtBottomChange]);

  // Escape handler for emoji picker (outside mousedown handled by TeamEmojiPicker ref).
  useEffect(() => {
    if (!emojiOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setEmojiOpen(false);
        emojiButtonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [emojiOpen]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setIsAtBottom(true);
    onAtBottomChange(true);
  }, [onAtBottomChange]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 72;
    setIsAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
    onAtBottomChange(nearBottom);
  }, [onAtBottomChange]);

  // Keep focus inside the message log if the jump-to-bottom button hides while focused.
  useEffect(() => {
    if (isAtBottom && document.activeElement === jumpButtonRef.current) {
      scrollerRef.current?.focus();
    }
  }, [isAtBottom]);

  // Preserve scroll offset when prepending older messages; auto-scroll on open or own/near-bottom messages.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    const msgs = activeThread.messages;
    const firstId = msgs.length > 0 ? msgs[0].id : null;
    const lastId = msgs.length > 0 ? msgs[msgs.length - 1].id : null;
    const prev = prevScrollRef.current;

    if (prev.peerKey !== activePeerKey) {
      el.scrollTop = el.scrollHeight;
      setIsAtBottom(true);
      onAtBottomChange(true);
    } else if (
      prev.firstId !== null &&
      firstId !== null &&
      firstId < prev.firstId &&
      lastId === prev.lastId
    ) {
      // Older page prepended: anchor view to the previously top message.
      el.scrollTop = el.scrollHeight - prev.height + prev.top;
    } else if (prev.lastId === null && lastId !== null) {
      el.scrollTop = el.scrollHeight;
      setIsAtBottom(true);
      onAtBottomChange(true);
    } else if (lastId !== null && prev.lastId !== null && lastId > prev.lastId) {
      const newest = msgs[msgs.length - 1];
      const wasNearBottom = prev.height - prev.top - el.clientHeight <= 96;
      if (newest.sender_id === myUserId || wasNearBottom) {
        el.scrollTop = el.scrollHeight;
        setIsAtBottom(true);
        onAtBottomChange(true);
      }
    }

    prevScrollRef.current = {
      peerKey: activePeerKey,
      firstId,
      lastId,
      height: el.scrollHeight,
      top: el.scrollTop,
    };
  }, [activePeerKey, activeThread.messages, myUserId, onAtBottomChange]);

  const handleSelectPeer = (peerKey: string) => {
    onSelectPeer(peerKey);
    setMobileShowThread(true);
  };

  const setCurrentDraft = (value: string) => {
    setDraftByPeer((prev) => ({ ...prev, [activePeerKey]: value }));
    if (composerError) setComposerError(null);
  };

  const insertEmoji = (emoji: string) => {
    const el = textareaRef.current;
    const current = draftByPeer[activePeerKey] ?? "";
    if (!el) {
      setCurrentDraft(`${current}${emoji}`);
      return;
    }
    const start = el.selectionStart ?? current.length;
    const end = el.selectionEnd ?? current.length;
    const next = `${current.slice(0, start)}${emoji}${current.slice(end)}`;
    setCurrentDraft(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const caret = start + emoji.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!clipboardHasImageFile(event)) return;
    const plainText = event.clipboardData.getData("text/plain");
    if (!plainText) {
      event.preventDefault();
      setComposerError("Solo se permite texto o emojis; no se permiten imágenes.");
      return;
    }
    // Strip image attachment when pasting rich content, keep plain text only.
    event.preventDefault();
    const el = event.currentTarget;
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    setCurrentDraft(`${draft.slice(0, start)}${plainText}${draft.slice(end)}`);
  };

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
    }
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      event.preventDefault();
      setComposerError("Solo se permite texto o emojis; no se permiten archivos ni imágenes.");
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      // IME-safe check (also covers Safari WebKit bug 165004 via keyCode 229).
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      formRef.current?.requestSubmit();
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending || activePeerInactive) return;
    const checked = validateTeamMessageBody(draft);
    if (!checked.ok) {
      setComposerError(checked.error);
      return;
    }
    const targetPeer = activePeerKey;
    const previousDraft = draft;
    setComposerError(null);
    setDraftByPeer((prev) => ({ ...prev, [targetPeer]: "" }));
    setEmojiOpen(false);
    try {
      await onSendMessage(targetPeer, checked.body);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (caught) {
      setDraftByPeer((prev) => (prev[targetPeer] ? prev : { ...prev, [targetPeer]: previousDraft }));
      setComposerError(errorMessage(caught));
    }
  };

  const handleLoadOlderClick = () => {
    const el = scrollerRef.current;
    if (el) {
      prevScrollRef.current = {
        ...prevScrollRef.current,
        height: el.scrollHeight,
        top: el.scrollTop,
      };
    }
    void onLoadOlder(activePeerKey);
  };

  const connectionWarning =
    connectionStatus === "CHANNEL_ERROR" || connectionStatus === "TIMED_OUT";
  const onlineCount = (overview?.members ?? []).filter((m) => m.is_clocked_in).length;
  const totalMembers = overview?.members.length ?? 0;

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden"
      style={{ background: "var(--bg-canvas)" }}
    >
      {/* ── Conversation Sidebar ── */}
      <aside
        aria-label="Canales y compañeros"
        className={`h-full min-h-0 shrink-0 flex-col md:flex md:w-72 lg:w-80 ${
          mobileShowThread ? "hidden" : "flex w-full"
        }`}
        style={{
          background: "var(--bg-surface)",
          borderRight: "1px solid var(--border-subtle)",
        }}
      >
        <div
          className="flex shrink-0 flex-col gap-3 px-4 py-3.5"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Equipo
              </h2>
              <p className="text-[11px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                {overviewLoading
                  ? "Cargando..."
                  : `${onlineCount} en turno · ${totalMembers} activos`}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={onToggleSound}
                title={soundEnabled ? "Silenciar sonido del chat" : "Activar sonido del chat"}
                aria-label={soundEnabled ? "Silenciar sonido del chat" : "Activar sonido del chat"}
                aria-pressed={soundEnabled}
                className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-pill)]"
                style={{ color: soundEnabled ? "var(--text-primary)" : "var(--text-muted)" }}
              >
                {soundEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
              </button>
              <button
                type="button"
                onClick={() => void onRefresh()}
                disabled={overviewRefreshing}
                title="Actualizar chat"
                aria-label="Actualizar chat"
                className="flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-pill)] disabled:opacity-50"
                style={{ color: "var(--text-secondary)" }}
              >
                <RefreshCw size={15} className={overviewRefreshing ? "animate-spin" : undefined} />
              </button>
            </div>
          </div>

          <div className="relative">
            <label htmlFor={searchId} className="sr-only">
              Buscar compañero por nombre o rol
            </label>
            <Search
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
              style={{ color: "var(--text-muted)" }}
            />
            <input
              id={searchId}
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar compañero..."
              className="cf-input h-9 text-xs"
              style={{ paddingLeft: "2.125rem", paddingRight: "0.75rem" }}
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5">
          {overviewError ? (
            <div
              role="alert"
              className="mx-1 mb-2 rounded-xl px-3 py-2 text-xs"
              style={{
                background: "var(--status-danger-bg)",
                border: "1px solid var(--danger-border)",
                color: "var(--status-danger)",
              }}
            >
              {overviewError}
            </div>
          ) : null}

          {/* Pinned #General channel */}
          <p className="cf-th px-2 pb-1.5 text-[10px]">Canal grupal</p>
          <GeneralChannelRow
            selected={isGeneral}
            overview={overview}
            memberById={memberById}
            myUserId={myUserId}
            timeZone={timeZone}
            onSelect={() => handleSelectPeer(GENERAL_PEER_KEY)}
          />

          {/* Direct messages */}
          <p className="cf-th px-2 pb-1.5 pt-4 text-[10px]">Mensajes directos</p>
          {overviewLoading && sortedTeammates.length === 0 ? (
            <div className="flex flex-col gap-1.5 px-1">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="cf-skeleton h-12 w-full rounded-xl" />
              ))}
            </div>
          ) : filteredTeammates.length === 0 ? (
            <p className="px-3 py-4 text-xs" style={{ color: "var(--text-muted)" }}>
              {search.trim()
                ? "No hay compañeros que coincidan con la búsqueda."
                : "No hay otros miembros activos."}
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {filteredTeammates.map((member) => {
                const dm = dmByPeer.get(member.id);
                const selected = activePeerKey === member.id;
                const name = memberDisplayName(member);
                const unread = dm?.unread_count ?? 0;
                const preview = dm
                  ? dm.last_sender_id === myUserId
                    ? `Tú: ${dm.last_preview}`
                    : dm.last_preview
                  : member.is_clocked_in
                    ? "En turno ahora"
                    : `@${member.username}`;
                return (
                  <li key={member.id}>
                    <button
                      type="button"
                      onClick={() => handleSelectPeer(member.id)}
                      aria-current={selected ? "true" : undefined}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        selected ? "cf-nav-active" : "hover:bg-[var(--bg-surface-subtle)]"
                      }`}
                    >
                      <span className="relative flex h-9 w-9 shrink-0 items-center justify-center">
                        <span
                          className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-semibold text-white"
                          style={{ backgroundColor: avatarColor(member.id) }}
                        >
                          {initials(name)}
                        </span>
                        {member.is_clocked_in ? (
                          <span
                            title="En turno"
                            aria-hidden="true"
                            className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full"
                            style={{
                              background: "var(--status-success)",
                              boxShadow: "0 0 0 2px var(--bg-surface)",
                            }}
                          />
                        ) : null}
                      </span>

                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span
                            className="truncate text-sm font-medium"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {name}
                          </span>
                          {dm ? (
                            <span
                              className="shrink-0 text-[10px] tabular-nums"
                              style={{ color: unread > 0 ? "var(--accent-terracotta)" : "var(--text-muted)" }}
                            >
                              {formatPreviewTime(dm.last_at, timeZone)}
                            </span>
                          ) : null}
                        </span>

                        <span className="mt-0.5 flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <RoleChip role={member.role} compact />
                            <span
                              className="truncate text-xs"
                              style={{ color: unread > 0 ? "var(--text-primary)" : "var(--text-muted)" }}
                            >
                              {preview}
                            </span>
                          </span>
                          {unread > 0 ? (
                            <span
                              className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums text-white"
                              style={{ background: "var(--accent-terracotta)" }}
                            >
                              {formatUnreadBadge(unread)}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Inactive peers with recent (<15d) DM history */}
          {!search.trim() && inactiveDmPeers.length > 0 ? (
            <>
              <p className="cf-th px-2 pb-1.5 pt-4 text-[10px]">Historial reciente</p>
              <ul className="flex flex-col gap-0.5">
                {inactiveDmPeers.map((dm) => {
                  const selected = activePeerKey === dm.peer_id;
                  return (
                    <li key={dm.peer_id}>
                      <button
                        type="button"
                        onClick={() => handleSelectPeer(dm.peer_id)}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          selected ? "cf-nav-active" : "hover:bg-[var(--bg-surface-subtle)]"
                        }`}
                      >
                        <span
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
                          style={{ background: "var(--bg-pill)", color: "var(--text-muted)" }}
                        >
                          ?
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium" style={{ color: "var(--text-secondary)" }}>
                            Usuario inactivo
                          </span>
                          <span className="block truncate text-xs" style={{ color: "var(--text-muted)" }}>
                            {dm.last_preview}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </div>

        <div
          className="shrink-0 px-4 py-2.5 text-[11px]"
          style={{ borderTop: "1px solid var(--border-subtle)", color: "var(--text-muted)" }}
        >
          Solo texto y emojis · Historial de {TEAM_CHAT_HISTORY_DAYS} días
        </div>
      </aside>

      {/* ── Active Conversation Panel ── */}
      <section
        aria-label={isGeneral ? "Chat General" : `Conversación con ${memberDisplayName(activeMember)}`}
        className={`relative min-h-0 min-w-0 flex-1 flex-col ${
          mobileShowThread ? "flex" : "hidden md:flex"
        }`}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        {/* Thread header */}
        <header
          className="flex h-16 shrink-0 items-center justify-between gap-3 px-5"
          style={{
            background: "var(--bg-canvas)",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileShowThread(false)}
              aria-label="Volver a la lista"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--bg-pill)] md:hidden"
              style={{ color: "var(--text-secondary)" }}
            >
              <ChevronLeft size={18} />
            </button>

            {isGeneral ? (
              <span
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
                style={{ background: "var(--bg-pill)", color: "var(--text-primary)" }}
              >
                <Hash size={17} strokeWidth={2} />
              </span>
            ) : (
              <span className="relative flex h-9 w-9 shrink-0 items-center justify-center">
                <span
                  className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-semibold text-white"
                  style={{ backgroundColor: activeMember ? avatarColor(activeMember.id) : "var(--text-muted)" }}
                >
                  {activeMember ? initials(memberDisplayName(activeMember)) : "?"}
                </span>
                {activeMember?.is_clocked_in ? (
                  <span
                    aria-hidden="true"
                    className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full"
                    style={{
                      background: "var(--status-success)",
                      boxShadow: "0 0 0 2px var(--bg-canvas)",
                    }}
                  />
                ) : null}
              </span>
            )}

            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                  {isGeneral ? "Chat General" : memberDisplayName(activeMember)}
                </h2>
                {!isGeneral && activeMember ? <RoleChip role={activeMember.role} /> : null}
              </div>
              <p className="truncate text-xs" style={{ color: "var(--text-muted)" }}>
                {isGeneral
                  ? `Todos los roles · ${totalMembers} activos`
                  : activeMember
                    ? activeMember.is_clocked_in
                      ? `En turno · @${activeMember.username}`
                      : `Fuera de turno · @${activeMember.username}`
                    : "Cuenta desactivada"}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {connectionWarning ? (
              <span
                className="rounded-lg px-2.5 py-1 text-[11px] font-medium"
                style={{
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger)",
                }}
              >
                Reconectando…
              </span>
            ) : null}
            <span className="cf-badge cf-badge-neutral tabular-nums">
              {TEAM_CHAT_HISTORY_DAYS} días
            </span>
          </div>
        </header>

        {/* Scrollable message stream */}
        <div
          ref={scrollerRef}
          tabIndex={-1}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto px-5 py-4 outline-none"
        >
          {activeThread.error ? (
            <div
              role="alert"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 text-xs"
              style={{
                background: "var(--status-danger-bg)",
                border: "1px solid var(--danger-border)",
                color: "var(--status-danger)",
              }}
            >
              <span>{activeThread.error}</span>
              <button type="button" className="cf-btn-secondary h-7 px-3 text-xs" onClick={onRetryThread}>
                Reintentar
              </button>
            </div>
          ) : null}

          {activeThread.loading && !activeThread.loaded ? (
            <div className="flex h-full flex-col justify-end gap-3">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className={`cf-skeleton h-12 rounded-2xl ${i % 2 === 0 ? "w-56 self-start" : "w-64 self-end"}`}
                />
              ))}
            </div>
          ) : (
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-1">
              {activeThread.hasMore ? (
                <div className="mb-3 flex justify-center">
                  <button
                    type="button"
                    disabled={activeThread.loadingOlder}
                    onClick={handleLoadOlderClick}
                    className="cf-btn-secondary h-8 rounded-full px-4 text-xs"
                  >
                    {activeThread.loadingOlder ? (
                      <>
                        <Loader2 size={13} className="animate-spin" />
                        Cargando…
                      </>
                    ) : (
                      "Cargar mensajes anteriores"
                    )}
                  </button>
                </div>
              ) : activeThread.messages.length > 0 ? (
                <p className="mb-4 text-center text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Mostrando mensajes de los últimos {TEAM_CHAT_HISTORY_DAYS} días.
                </p>
              ) : null}

              {activeThread.loaded && activeThread.messages.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                  <span
                    className="flex h-12 w-12 items-center justify-center rounded-2xl"
                    style={{ background: "var(--bg-pill)", color: "var(--text-muted)" }}
                  >
                    {isGeneral ? <Hash size={22} /> : <Smile size={22} />}
                  </span>
                  <p className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                    {isGeneral
                      ? "Aún no hay mensajes en Chat General"
                      : `Sin mensajes con ${memberDisplayName(activeMember)}`}
                  </p>
                  <p className="max-w-xs text-xs" style={{ color: "var(--text-muted)" }}>
                    {isGeneral
                      ? `Envía el primer mensaje o emoji. El historial se conserva por ${TEAM_CHAT_HISTORY_DAYS} días.`
                      : `Escribe un mensaje de texto o emoji para iniciar la conversación.`}
                  </p>
                </div>
              ) : (
                <MessageList
                  messages={activeThread.messages}
                  myUserId={myUserId}
                  isGeneral={isGeneral}
                  memberById={memberById}
                  timeZone={timeZone}
                />
              )}
            </div>
          )}
        </div>

        {/* Floating scroll-to-bottom control */}
        {!isAtBottom && activeThread.messages.length > 0 ? (
          <div className="pointer-events-none absolute bottom-24 right-6 z-10 flex justify-end">
            <button
              ref={jumpButtonRef}
              type="button"
              onClick={() => scrollToBottom("smooth")}
              className="pointer-events-auto inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-transform hover:scale-[1.02]"
              style={{
                background: activeUnread > 0 ? "var(--accent-terracotta)" : "var(--bg-surface)",
                color: activeUnread > 0 ? "#ffffff" : "var(--text-primary)",
                border: activeUnread > 0 ? "1px solid transparent" : "1px solid var(--border-strong)",
              }}
            >
              <ArrowDown size={14} />
              {activeUnread > 0 ? `${formatUnreadBadge(activeUnread)} nuevo(s)` : "Ir al final"}
            </button>
          </div>
        ) : null}

        {/* Composer */}
        <footer
          className="relative shrink-0 px-5 pb-4 pt-3"
          style={{
            background: "var(--bg-canvas)",
            borderTop: "1px solid var(--border-subtle)",
          }}
        >
          <div className="mx-auto w-full max-w-4xl">
            {composerError ? (
              <p
                role="alert"
                className="mb-2 rounded-xl px-3 py-2 text-xs"
                style={{
                  background: "var(--status-danger-bg)",
                  border: "1px solid var(--danger-border)",
                  color: "var(--status-danger)",
                }}
              >
                {composerError}
              </p>
            ) : null}

            {emojiOpen ? (
              <div
                role="dialog"
                aria-label="Selector de emojis"
                className="absolute bottom-[calc(100%-4px)] left-5 z-20 overflow-hidden rounded-2xl"
                style={{
                  boxShadow: "var(--shadow-lg)",
                }}
              >
                <TeamEmojiPicker
                  dark={dark}
                  onSelect={insertEmoji}
                  onClickOutside={() => setEmojiOpen(false)}
                  ignoreRefs={[emojiButtonRef]}
                />
              </div>
            ) : null}

            <form
              ref={formRef}
              onSubmit={(event) => void handleSubmit(event)}
              className="flex items-end gap-2 rounded-2xl p-2"
              style={{
                background: "var(--bg-surface)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <button
                ref={emojiButtonRef}
                type="button"
                disabled={activePeerInactive}
                onClick={() => setEmojiOpen((open) => !open)}
                aria-label="Insertar emoji"
                aria-expanded={emojiOpen}
                title="Emojis"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-[var(--bg-pill)] disabled:opacity-40"
                style={{ color: emojiOpen ? "var(--text-primary)" : "var(--text-secondary)" }}
              >
                <Smile size={18} strokeWidth={1.75} />
              </button>

              <label htmlFor={textareaId} className="sr-only">
                {isGeneral
                  ? "Escribir mensaje en Chat General"
                  : `Escribir mensaje para ${memberDisplayName(activeMember)}`}
              </label>
              <textarea
                id={textareaId}
                ref={textareaRef}
                rows={1}
                value={draft}
                disabled={activePeerInactive}
                onChange={(event) => setCurrentDraft(event.target.value)}
                onKeyDown={handleComposerKeyDown}
                onPaste={handlePaste}
                placeholder={
                  activePeerInactive
                    ? "Este usuario está desactivado"
                    : isGeneral
                      ? "Escribe en Chat General… (Enter para enviar)"
                      : `Escribe a ${memberDisplayName(activeMember)}… (Enter para enviar)`
                }
                className="cf-chat-textarea flex-1 resize-none bg-transparent px-1 py-2 text-sm outline-none disabled:cursor-not-allowed disabled:opacity-50"
                style={{ color: "var(--text-primary)" }}
              />

              {draftCodePoints >= 850 ? (
                <span
                  className="mb-2 shrink-0 text-[11px] tabular-nums"
                  style={{
                    color:
                      draftCodePoints > TEAM_CHAT_MAX_LENGTH
                        ? "var(--status-danger)"
                        : "var(--text-muted)",
                  }}
                >
                  {draftCodePoints}/{TEAM_CHAT_MAX_LENGTH}
                </span>
              ) : null}

              <button
                type="submit"
                disabled={sending || activePeerInactive || !draft.trim() || draftCodePoints > TEAM_CHAT_MAX_LENGTH}
                aria-label="Enviar mensaje"
                title="Enviar (Enter)"
                className="cf-btn-primary h-9 w-9 shrink-0 rounded-xl"
                style={{ padding: 0 }}
              >
                {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={15} strokeWidth={2} />}
              </button>
            </form>
          </div>
        </footer>
      </section>
    </div>
  );
}

function GeneralChannelRow({
  selected,
  overview,
  memberById,
  myUserId,
  timeZone,
  onSelect,
}: {
  selected: boolean;
  overview: TeamChatOverview | null;
  memberById: Map<string, TeamChatMember>;
  myUserId: string;
  timeZone: string;
  onSelect: () => void;
}) {
  const general = overview?.general;
  const unread = general?.unread_count ?? 0;
  let preview = "Todos los roles";
  if (general?.last_preview) {
    if (general.last_sender_id === myUserId) {
      preview = `Tú: ${general.last_preview}`;
    } else if (general.last_sender_id) {
      const senderName = memberDisplayName(memberById.get(general.last_sender_id));
      preview = `${senderName}: ${general.last_preview}`;
    } else {
      preview = general.last_preview;
    }
  }

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? "true" : undefined}
      className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors ${
        selected ? "cf-nav-active" : "hover:bg-[var(--bg-surface-subtle)]"
      }`}
    >
      <span
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
        style={{
          background: selected ? "var(--bg-surface)" : "var(--bg-pill)",
          color: "var(--text-primary)",
          border: "1px solid var(--border-subtle)",
        }}
      >
        <Hash size={17} strokeWidth={2} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Chat General
          </span>
          {general?.last_at ? (
            <span
              className="shrink-0 text-[10px] tabular-nums"
              style={{ color: unread > 0 ? "var(--accent-terracotta)" : "var(--text-muted)" }}
            >
              {formatPreviewTime(general.last_at, timeZone)}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 flex items-center justify-between gap-2">
          <span
            className="truncate text-xs"
            style={{ color: unread > 0 ? "var(--text-primary)" : "var(--text-muted)" }}
          >
            {preview}
          </span>
          {unread > 0 ? (
            <span
              className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums text-white"
              style={{ background: "var(--accent-terracotta)" }}
            >
              {formatUnreadBadge(unread)}
            </span>
          ) : null}
        </span>
      </span>
    </button>
  );
}

function MessageList({
  messages,
  myUserId,
  isGeneral,
  memberById,
  timeZone,
}: {
  messages: readonly TeamChatMessage[];
  myUserId: string;
  isGeneral: boolean;
  memberById: Map<string, TeamChatMember>;
  timeZone: string;
}) {
  return (
    <>
      {messages.map((msg, idx) => {
        const prev = idx > 0 ? messages[idx - 1] : null;
        const msgDay = dayKeyInTz(msg.created_at, timeZone);
        const prevDay = prev ? dayKeyInTz(prev.created_at, timeZone) : null;
        const showDaySeparator = msgDay !== prevDay;
        const isMine = msg.sender_id === myUserId;
        const prevSameSender =
          prev !== null &&
          !showDaySeparator &&
          prev.sender_id === msg.sender_id &&
          Math.abs(Date.parse(msg.created_at) - Date.parse(prev.created_at)) <= 5 * 60_000;
        const sender = memberById.get(msg.sender_id);
        const senderName = memberDisplayName(sender);
        const time = formatTime(msg.created_at, timeZone);

        return (
          <div key={msg.id} className={prevSameSender ? "mt-0.5" : "mt-3"}>
            {showDaySeparator ? (
              <div className="my-4 flex items-center gap-3">
                <span className="h-px flex-1" style={{ background: "var(--border-subtle)" }} />
                <span
                  className="rounded-full px-3 py-0.5 text-[11px] font-medium"
                  style={{ background: "var(--bg-pill)", color: "var(--text-secondary)" }}
                >
                  {formatDayLabel(msg.created_at, timeZone)}
                </span>
                <span className="h-px flex-1" style={{ background: "var(--border-subtle)" }} />
              </div>
            ) : null}

            <div className={`flex items-end gap-2 ${isMine ? "justify-end" : "justify-start"}`}>
              {!isMine ? (
                prevSameSender ? (
                  <span className="w-7 shrink-0" aria-hidden="true" />
                ) : (
                  <span
                    className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                    style={{ backgroundColor: sender ? avatarColor(sender.id) : "var(--text-muted)" }}
                    aria-hidden="true"
                  >
                    {sender ? initials(senderName) : "?"}
                  </span>
                )
              ) : null}

              <div className={`flex max-w-[min(75%,560px)] flex-col ${isMine ? "items-end" : "items-start"}`}>
                {!isMine && !prevSameSender && isGeneral ? (
                  <div className="mb-1 flex items-center gap-1.5 px-1">
                    <span className="text-xs font-semibold" style={{ color: "var(--text-primary)" }}>
                      {senderName}
                    </span>
                    {sender ? <RoleChip role={sender.role} compact /> : null}
                  </div>
                ) : null}

                <div
                  className={`rounded-2xl px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                    isMine ? "rounded-br-md" : "rounded-bl-md"
                  }`}
                  style={
                    isMine
                      ? {
                          background: "var(--action-primary-bg)",
                          color: "var(--action-primary-fg)",
                        }
                      : {
                          background: "var(--bg-surface)",
                          color: "var(--text-primary)",
                          border: "1px solid var(--border-subtle)",
                        }
                  }
                >
                  {msg.body}
                  <span
                    className="ml-2 inline-block align-bottom text-[10px] tabular-nums opacity-65"
                  >
                    {time}
                  </span>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

function RoleChip({ role, compact = false }: { role: TeamChatRole; compact?: boolean }) {
  const style = ROLE_STYLES[role];
  return (
    <span
      className={`shrink-0 rounded font-medium ${compact ? "px-1.5 py-0.5 text-[9px] leading-none" : "px-2 py-0.5 text-[11px] leading-tight"}`}
      style={{ background: style.bg, color: style.color }}
    >
      {roleLabel(role)}
    </span>
  );
}
