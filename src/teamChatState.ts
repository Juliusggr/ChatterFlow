export const GENERAL_PEER_KEY = "general";
export const TEAM_CHAT_MAX_LENGTH = 1000;
export const TEAM_CHAT_PREVIEW_LENGTH = 90;
export const TEAM_CHAT_PAGE_SIZE = 30;
export const TEAM_CHAT_HISTORY_DAYS = 15;
export const TEAM_CHAT_MAX_UNREAD = 100;

export type TeamChatRole = "owner" | "admin" | "chatter" | "dropper";

export type TeamChatMember = {
  id: string;
  username: string;
  full_name: string;
  role: TeamChatRole;
  is_clocked_in: boolean;
};

export type TeamChatMessage = {
  id: number;
  channel: "general" | "dm";
  sender_id: string;
  recipient_id: string | null;
  body: string;
  created_at: string;
};

export type TeamChatGeneralSummary = {
  last_id: number | null;
  last_sender_id: string | null;
  last_preview: string | null;
  last_at: string | null;
  last_read_id: number;
  unread_count: number;
};

export type TeamChatDmSummary = {
  peer_id: string;
  last_id: number;
  last_sender_id: string;
  last_preview: string;
  last_at: string;
  last_read_id: number;
  unread_count: number;
};

export type TeamChatOverview = {
  members: TeamChatMember[];
  general: TeamChatGeneralSummary;
  dms: TeamChatDmSummary[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_DATA_URI_RE = /data\s*:\s*image\s*\//i;

export function isValidUuid(value: string | null | undefined): boolean {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** Counts Unicode code points so emojis match Postgres char_length(). */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function truncatePreview(body: string, limit = TEAM_CHAT_PREVIEW_LENGTH): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  const points = Array.from(collapsed);
  if (points.length <= limit) return collapsed;
  return `${points.slice(0, limit).join("")}…`;
}

export function validateTeamMessageBody(
  raw: string,
): { ok: true; body: string } | { ok: false; error: string } {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { ok: false, error: "Escribe un mensaje antes de enviar." };
  }
  if (IMAGE_DATA_URI_RE.test(normalized)) {
    return { ok: false, error: "Solo se permite texto o emojis; no se permiten imágenes." };
  }
  const length = codePointLength(normalized);
  if (length > TEAM_CHAT_MAX_LENGTH) {
    return {
      ok: false,
      error: `El mensaje supera el máximo de ${TEAM_CHAT_MAX_LENGTH} caracteres (${length}).`,
    };
  }
  return { ok: true, body: normalized };
}

export function normalizeTeamChatMessage(raw: Record<string, unknown> | null | undefined): TeamChatMessage | null {
  if (!raw) return null;
  const id = Number(raw.id);
  const channel = raw.channel === "general" ? "general" : raw.channel === "dm" ? "dm" : null;
  const senderId = typeof raw.sender_id === "string" ? raw.sender_id.trim() : "";
  const recipientId = typeof raw.recipient_id === "string" && raw.recipient_id.trim()
    ? raw.recipient_id.trim()
    : null;
  const body = typeof raw.body === "string" ? raw.body : "";
  const createdAt = typeof raw.created_at === "string" ? raw.created_at : "";

  if (!Number.isSafeInteger(id) || id <= 0 || !channel || !senderId || !body || !createdAt) {
    return null;
  }
  if (channel === "general" && recipientId !== null) return null;
  if (channel === "dm" && (!recipientId || recipientId === senderId)) return null;

  return {
    id,
    channel,
    sender_id: senderId,
    recipient_id: recipientId,
    body,
    created_at: createdAt,
  };
}

export function peerKeyForMessage(msg: TeamChatMessage, myUserId: string): string | null {
  if (msg.channel === "general") return GENERAL_PEER_KEY;
  if (msg.sender_id === myUserId) return msg.recipient_id;
  if (msg.recipient_id === myUserId) return msg.sender_id;
  return null;
}

export function mergeTeamMessages(
  existing: readonly TeamChatMessage[],
  incoming: readonly TeamChatMessage[],
): TeamChatMessage[] {
  if (incoming.length === 0) return existing.length === 0 ? [] : [...existing];
  const byId = new Map<number, TeamChatMessage>();
  for (const msg of existing) byId.set(msg.id, msg);
  for (const msg of incoming) byId.set(msg.id, msg);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export function applyIncomingMessageToOverview(
  overview: TeamChatOverview,
  msg: TeamChatMessage,
  myUserId: string,
  options?: { markAsRead?: boolean },
): TeamChatOverview {
  const peerKey = peerKeyForMessage(msg, myUserId);
  if (!peerKey) return overview;

  const isMine = msg.sender_id === myUserId;
  const markAsRead = Boolean(options?.markAsRead);
  const preview = truncatePreview(msg.body);

  if (peerKey === GENERAL_PEER_KEY) {
    const current = overview.general;
    const isNewer = current.last_id == null || msg.id > current.last_id;
    const alreadyRead = msg.id <= current.last_read_id;
    const nextLastReadId = markAsRead ? Math.max(current.last_read_id, msg.id) : current.last_read_id;
    const nextUnread = markAsRead
      ? 0
      : !isMine && isNewer && !alreadyRead
        ? Math.min(current.unread_count + 1, TEAM_CHAT_MAX_UNREAD)
        : current.unread_count;

    return {
      ...overview,
      general: {
        last_id: isNewer ? msg.id : current.last_id,
        last_sender_id: isNewer ? msg.sender_id : current.last_sender_id,
        last_preview: isNewer ? preview : current.last_preview,
        last_at: isNewer ? msg.created_at : current.last_at,
        last_read_id: nextLastReadId,
        unread_count: nextUnread,
      },
    };
  }

  const idx = overview.dms.findIndex((dm) => dm.peer_id === peerKey);
  const existing = idx >= 0 ? overview.dms[idx] : null;
  const isNewer = !existing || msg.id > existing.last_id;
  const prevLastReadId = existing?.last_read_id ?? 0;
  const alreadyRead = msg.id <= prevLastReadId;
  const nextLastReadId = markAsRead ? Math.max(prevLastReadId, msg.id) : prevLastReadId;
  const nextUnread = markAsRead
    ? 0
    : !isMine && isNewer && !alreadyRead
      ? Math.min((existing?.unread_count ?? 0) + 1, TEAM_CHAT_MAX_UNREAD)
      : existing?.unread_count ?? 0;

  const updated: TeamChatDmSummary = {
    peer_id: peerKey,
    last_id: isNewer ? msg.id : existing!.last_id,
    last_sender_id: isNewer ? msg.sender_id : existing!.last_sender_id,
    last_preview: isNewer ? preview : existing!.last_preview,
    last_at: isNewer ? msg.created_at : existing!.last_at,
    last_read_id: nextLastReadId,
    unread_count: nextUnread,
  };

  const nextDms = idx >= 0
    ? overview.dms.map((dm, i) => (i === idx ? updated : dm))
    : [updated, ...overview.dms];
  nextDms.sort((a, b) => b.last_id - a.last_id);

  return {
    ...overview,
    dms: nextDms,
  };
}

export function markPeerReadInOverview(
  overview: TeamChatOverview,
  peerKey: string,
  lastReadId: number,
): TeamChatOverview {
  const safeId = Math.max(0, Number.isFinite(lastReadId) ? Math.floor(lastReadId) : 0);
  if (peerKey === GENERAL_PEER_KEY) {
    const nextReadId = Math.max(overview.general.last_read_id, safeId);
    const shouldClearUnread =
      overview.general.last_id == null || nextReadId >= overview.general.last_id;
    if (
      nextReadId === overview.general.last_read_id &&
      (!shouldClearUnread || overview.general.unread_count === 0)
    ) {
      return overview;
    }
    return {
      ...overview,
      general: {
        ...overview.general,
        last_read_id: nextReadId,
        unread_count: shouldClearUnread ? 0 : overview.general.unread_count,
      },
    };
  }

  const idx = overview.dms.findIndex((dm) => dm.peer_id === peerKey);
  if (idx < 0) return overview;
  const dm = overview.dms[idx];
  const nextReadId = Math.max(dm.last_read_id, safeId);
  const shouldClearUnread = nextReadId >= dm.last_id;
  if (nextReadId === dm.last_read_id && (!shouldClearUnread || dm.unread_count === 0)) {
    return overview;
  }
  const nextDms = [...overview.dms];
  nextDms[idx] = {
    ...dm,
    last_read_id: nextReadId,
    unread_count: shouldClearUnread ? 0 : dm.unread_count,
  };
  return {
    ...overview,
    dms: nextDms,
  };
}

export function getPeerLastReadId(overview: TeamChatOverview | null, peerKey: string): number {
  if (!overview) return 0;
  if (peerKey === GENERAL_PEER_KEY) return overview.general.last_read_id;
  return overview.dms.find((dm) => dm.peer_id === peerKey)?.last_read_id ?? 0;
}

export function totalUnreadTeamChat(overview: TeamChatOverview | null): number {
  if (!overview) return 0;
  const dmSum = overview.dms.reduce((sum, dm) => sum + Math.max(0, dm.unread_count), 0);
  return Math.max(0, overview.general.unread_count) + dmSum;
}

export function formatUnreadBadge(count: number): string {
  if (count <= 0) return "";
  return count > 99 ? "99+" : String(count);
}

export function memberDisplayName(member: Pick<TeamChatMember, "full_name" | "username"> | undefined): string {
  if (!member) return "Usuario inactivo";
  return member.full_name.trim() || member.username.trim() || "Miembro";
}

export function sortTeammates(
  members: readonly TeamChatMember[],
  dms: readonly TeamChatDmSummary[],
  myUserId: string,
): TeamChatMember[] {
  const dmByPeer = new Map(dms.map((dm) => [dm.peer_id, dm]));
  return members
    .filter((member) => member.id !== myUserId)
    .sort((a, b) => {
      const dmA = dmByPeer.get(a.id);
      const dmB = dmByPeer.get(b.id);
      const unreadA = dmA?.unread_count ?? 0;
      const unreadB = dmB?.unread_count ?? 0;
      if (unreadA !== unreadB) return unreadB - unreadA;

      const lastA = dmA?.last_id ?? 0;
      const lastB = dmB?.last_id ?? 0;
      if (lastA !== lastB) return lastB - lastA;

      if (a.is_clocked_in !== b.is_clocked_in) return a.is_clocked_in ? -1 : 1;

      const nameA = memberDisplayName(a).toLocaleLowerCase("es");
      const nameB = memberDisplayName(b).toLocaleLowerCase("es");
      return nameA.localeCompare(nameB, "es");
    });
}
