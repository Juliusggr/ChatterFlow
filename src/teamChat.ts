import { cachedQuery, invalidateCache } from "./cache";
import { supabase } from "./supabase";
import {
  GENERAL_PEER_KEY,
  TEAM_CHAT_PAGE_SIZE,
  isValidUuid,
  normalizeTeamChatMessage,
  validateTeamMessageBody,
  type TeamChatDmSummary,
  type TeamChatGeneralSummary,
  type TeamChatMember,
  type TeamChatMessage,
  type TeamChatOverview,
  type TeamChatRole,
} from "./teamChatState";

export * from "./teamChatState";

const MESSAGE_COLUMNS = "id,channel,sender_id,recipient_id,body,created_at";
const OVERVIEW_CACHE_KEY = "team-chat:overview";
const OVERVIEW_CACHE_TTL_MS = 60_000;
const SOUND_STORAGE_KEY = "cf-team-chat-sound";

function toRole(value: unknown): TeamChatRole {
  if (value === "owner" || value === "admin" || value === "dropper") return value;
  return "chatter";
}

function normalizeGeneral(raw: unknown): TeamChatGeneralSummary {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const lastIdNum = obj.last_id == null ? null : Number(obj.last_id);
  return {
    last_id: lastIdNum != null && Number.isSafeInteger(lastIdNum) && lastIdNum > 0 ? lastIdNum : null,
    last_sender_id: typeof obj.last_sender_id === "string" ? obj.last_sender_id : null,
    last_preview: typeof obj.last_preview === "string" ? obj.last_preview : null,
    last_at: typeof obj.last_at === "string" ? obj.last_at : null,
    last_read_id: Math.max(0, Number(obj.last_read_id) || 0),
    unread_count: Math.max(0, Number(obj.unread_count) || 0),
  };
}

function normalizeOverview(raw: unknown): TeamChatOverview {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const membersRaw = Array.isArray(obj.members) ? obj.members : [];
  const members: TeamChatMember[] = [];
  for (const item of membersRaw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    members.push({
      id,
      username: typeof row.username === "string" ? row.username : "",
      full_name: typeof row.full_name === "string" ? row.full_name : "",
      role: toRole(row.role),
      is_clocked_in: Boolean(row.is_clocked_in),
    });
  }

  const dmsRaw = Array.isArray(obj.dms) ? obj.dms : [];
  const dms: TeamChatDmSummary[] = [];
  for (const item of dmsRaw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const peerId = typeof row.peer_id === "string" ? row.peer_id.trim() : "";
    const lastId = Number(row.last_id);
    if (!peerId || !Number.isSafeInteger(lastId) || lastId <= 0) continue;
    dms.push({
      peer_id: peerId,
      last_id: lastId,
      last_sender_id: typeof row.last_sender_id === "string" ? row.last_sender_id : "",
      last_preview: typeof row.last_preview === "string" ? row.last_preview : "",
      last_at: typeof row.last_at === "string" ? row.last_at : "",
      last_read_id: Math.max(0, Number(row.last_read_id) || 0),
      unread_count: Math.max(0, Number(row.unread_count) || 0),
    });
  }
  dms.sort((a, b) => b.last_id - a.last_id);

  return {
    members,
    general: normalizeGeneral(obj.general),
    dms,
  };
}

export async function loadTeamChatOverview(force = false): Promise<TeamChatOverview> {
  return cachedQuery(
    OVERVIEW_CACHE_KEY,
    OVERVIEW_CACHE_TTL_MS,
    async () => {
      const { data, error } = await supabase.rpc("get_team_chat_overview");
      if (error) throw new Error(error.message);
      return normalizeOverview(data);
    },
    { force },
  );
}

export function invalidateTeamChatOverview(): void {
  invalidateCache(OVERVIEW_CACHE_KEY);
}

export async function loadTeamChatMessages(
  peerKey: string,
  myUserId: string,
  options?: { beforeId?: number | null; afterId?: number | null; limit?: number },
): Promise<{ messages: TeamChatMessage[]; hasMore: boolean }> {
  const limit = Math.max(1, Math.min(options?.limit ?? TEAM_CHAT_PAGE_SIZE, 100));
  const beforeId = options?.beforeId ?? null;
  const afterId = options?.afterId ?? null;

  let query = supabase.from("team_messages").select(MESSAGE_COLUMNS);

  if (peerKey === GENERAL_PEER_KEY) {
    query = query.eq("channel", "general");
  } else {
    if (!isValidUuid(myUserId) || !isValidUuid(peerKey)) {
      throw new Error("Conversación inválida.");
    }
    query = query
      .eq("channel", "dm")
      .or(
        `and(sender_id.eq.${myUserId},recipient_id.eq.${peerKey}),and(sender_id.eq.${peerKey},recipient_id.eq.${myUserId})`,
      );
  }

  if (beforeId != null && beforeId > 0) {
    query = query.lt("id", beforeId);
  }
  if (afterId != null && afterId > 0) {
    query = query.gt("id", afterId);
  }

  const ascending = afterId != null && afterId > 0 && beforeId == null;
  const { data, error } = await query
    .order("id", { ascending })
    .limit(ascending ? limit : limit + 1);

  if (error) throw new Error(error.message);

  const parsed: TeamChatMessage[] = [];
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const msg = normalizeTeamChatMessage(row);
    if (msg) parsed.push(msg);
  }

  if (ascending) {
    return { messages: parsed, hasMore: false };
  }

  const hasMore = parsed.length > limit;
  const page = hasMore ? parsed.slice(0, limit) : parsed;
  page.reverse();
  return { messages: page, hasMore };
}

export async function sendTeamMessage(
  peerKey: string,
  myUserId: string,
  rawBody: string,
): Promise<TeamChatMessage> {
  const checked = validateTeamMessageBody(rawBody);
  if (!checked.ok) {
    throw new Error(checked.error);
  }

  const isGeneral = peerKey === GENERAL_PEER_KEY;
  if (!isValidUuid(myUserId) || (!isGeneral && !isValidUuid(peerKey))) {
    throw new Error("Destinatario inválido.");
  }
  if (!isGeneral && peerKey === myUserId) {
    throw new Error("No puedes enviarte un mensaje directo a ti mismo.");
  }

  const { data, error } = await supabase
    .from("team_messages")
    .insert({
      channel: isGeneral ? "general" : "dm",
      sender_id: myUserId,
      recipient_id: isGeneral ? null : peerKey,
      body: checked.body,
    })
    .select(MESSAGE_COLUMNS)
    .single();

  if (error) {
    if (/team_messages_body_chk/i.test(error.message)) {
      throw new Error("Solo se permite texto o emojis (máximo 1,000 caracteres, sin imágenes).");
    }
    throw new Error(error.message);
  }

  const msg = normalizeTeamChatMessage(data as Record<string, unknown>);
  if (!msg) throw new Error("No se pudo confirmar el mensaje enviado.");
  return msg;
}

export async function markTeamChatRead(peerKey: string, lastReadId: number): Promise<void> {
  if (!Number.isSafeInteger(lastReadId) || lastReadId <= 0) return;
  const cleanKey = peerKey === GENERAL_PEER_KEY ? GENERAL_PEER_KEY : peerKey.trim().toLowerCase();
  if (cleanKey !== GENERAL_PEER_KEY && !isValidUuid(cleanKey)) return;

  const { error } = await supabase.rpc("mark_team_chat_read", {
    p_peer_key: cleanKey,
    p_last_read_id: lastReadId,
  });
  if (error) throw new Error(error.message);
}

/**
 * Single multiplexed Realtime channel for internal team chat:
 * - Listener 1: #general inserts (active members only via RLS)
 * - Listener 2: DMs addressed to userId ONLY (avoids echoing own sent DMs, saving 50% of DM events)
 */
export function subscribeTeamChat(
  userId: string,
  onMessage: (msg: TeamChatMessage) => void,
  onStatus?: (status: string) => void,
): () => void {
  if (!isValidUuid(userId)) return () => undefined;

  const channelName = `team-chat-${userId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
  const channel = supabase
    .channel(channelName)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "team_messages",
        filter: "channel=eq.general",
      },
      (payload) => {
        const msg = normalizeTeamChatMessage(payload.new as Record<string, unknown>);
        if (msg) onMessage(msg);
      },
    )
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "team_messages",
        filter: `recipient_id=eq.${userId}`,
      },
      (payload) => {
        const msg = normalizeTeamChatMessage(payload.new as Record<string, unknown>);
        if (msg) onMessage(msg);
      },
    )
    .subscribe((status) => {
      onStatus?.(status);
    });

  return () => {
    void supabase.removeChannel(channel);
  };
}

export function isTeamChatSoundEnabled(): boolean {
  try {
    const stored = localStorage.getItem(SOUND_STORAGE_KEY);
    if (stored === "0" || stored === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function setTeamChatSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SOUND_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage privacy / quota errors.
  }
}

let chatAudioCtx: AudioContext | null = null;

export function playTeamChatChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!chatAudioCtx) chatAudioCtx = new AudioCtx();
    if (chatAudioCtx.state === "suspended") {
      void chatAudioCtx.resume().catch(() => undefined);
    }
    const now = chatAudioCtx.currentTime;
    const osc = chatAudioCtx.createOscillator();
    const gain = chatAudioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(523.25, now);
    osc.frequency.exponentialRampToValueAtTime(698.46, now + 0.06);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.045, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

    osc.connect(gain);
    gain.connect(chatAudioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.16);
  } catch {
    // Ignore Web Audio restrictions prior to user gesture.
  }
}
