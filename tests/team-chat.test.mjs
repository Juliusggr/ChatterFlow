import assert from "node:assert/strict";
import test from "node:test";
import {
  GENERAL_PEER_KEY,
  TEAM_CHAT_MAX_LENGTH,
  applyIncomingMessageToOverview,
  codePointLength,
  formatUnreadBadge,
  markPeerReadInOverview,
  mergeTeamMessages,
  normalizeTeamChatMessage,
  peerKeyForMessage,
  sortTeammates,
  totalUnreadTeamChat,
  truncatePreview,
  validateTeamMessageBody,
} from "../src/teamChatState.ts";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER_A = "22222222-2222-4222-8222-222222222222";
const PEER_B = "33333333-3333-4333-8333-333333333333";

function baseOverview() {
  return {
    members: [
      { id: ME, username: "yo", full_name: "Yo", role: "owner", is_clocked_in: true },
      { id: PEER_A, username: "ana", full_name: "Ana", role: "dropper", is_clocked_in: false },
      { id: PEER_B, username: "luis", full_name: "Luis", role: "chatter", is_clocked_in: true },
    ],
    general: {
      last_id: null,
      last_sender_id: null,
      last_preview: null,
      last_at: null,
      last_read_id: 0,
      unread_count: 0,
    },
    dms: [],
  };
}

test("validateTeamMessageBody allows text and emojis, rejects empty, oversized, and image data URIs", () => {
  assert.deepEqual(validateTeamMessageBody("  Hola equipo 👋🔥  "), { ok: true, body: "Hola equipo 👋🔥" });
  assert.equal(validateTeamMessageBody("   \n\t ").ok, false);
  assert.equal(validateTeamMessageBody("Mira data:image/png;base64,AAAA").ok, false);
  assert.equal(validateTeamMessageBody("DATA : IMAGE / jpeg;base64,abc").ok, false);

  // 1,000 emoji code points must pass (matches Postgres char_length).
  const maxEmojis = "😀".repeat(TEAM_CHAT_MAX_LENGTH);
  assert.equal(codePointLength(maxEmojis), TEAM_CHAT_MAX_LENGTH);
  assert.equal(validateTeamMessageBody(maxEmojis).ok, true);
  assert.equal(validateTeamMessageBody(`${maxEmojis}x`).ok, false);
});

test("normalizeTeamChatMessage validates routing invariants and numeric ids", () => {
  const gen = normalizeTeamChatMessage({
    id: "42",
    channel: "general",
    sender_id: PEER_A,
    recipient_id: null,
    body: "Buenas",
    created_at: "2026-12-29T04:00:00Z",
  });
  assert.deepEqual(gen, {
    id: 42,
    channel: "general",
    sender_id: PEER_A,
    recipient_id: null,
    body: "Buenas",
    created_at: "2026-12-29T04:00:00Z",
  });

  // Invalid routing cases are rejected.
  assert.equal(normalizeTeamChatMessage({ id: 1, channel: "general", sender_id: PEER_A, recipient_id: PEER_B, body: "x", created_at: "2026-12-29T04:00:00Z" }), null);
  assert.equal(normalizeTeamChatMessage({ id: 2, channel: "dm", sender_id: PEER_A, recipient_id: PEER_A, body: "x", created_at: "2026-12-29T04:00:00Z" }), null);
  assert.equal(normalizeTeamChatMessage({ id: 3, channel: "dm", sender_id: PEER_A, recipient_id: null, body: "x", created_at: "2026-12-29T04:00:00Z" }), null);
});

test("mergeTeamMessages deduplicates and orders ascending by id", () => {
  const msg = (id, body) => ({
    id,
    channel: "general",
    sender_id: PEER_A,
    recipient_id: null,
    body,
    created_at: "2026-12-29T04:00:00Z",
  });
  const merged = mergeTeamMessages([msg(3, "tres"), msg(1, "uno")], [msg(2, "dos"), msg(3, "tres")]);
  assert.deepEqual(merged.map((m) => m.id), [1, 2, 3]);
});

test("overview updates unread counts, preview, and sort order without extra queries", () => {
  let ov = baseOverview();
  const gen1 = {
    id: 10,
    channel: "general",
    sender_id: PEER_A,
    recipient_id: null,
    body: "Hola a todos 🚀",
    created_at: "2026-12-29T04:01:00Z",
  };
  ov = applyIncomingMessageToOverview(ov, gen1, ME);
  assert.equal(ov.general.unread_count, 1);
  assert.equal(ov.general.last_id, 10);
  assert.equal(totalUnreadTeamChat(ov), 1);

  const dm1 = {
    id: 11,
    channel: "dm",
    sender_id: PEER_B,
    recipient_id: ME,
    body: "Mensaje directo",
    created_at: "2026-12-29T04:02:00Z",
  };
  assert.equal(peerKeyForMessage(dm1, ME), PEER_B);
  ov = applyIncomingMessageToOverview(ov, dm1, ME);
  assert.equal(ov.dms.length, 1);
  assert.equal(ov.dms[0].unread_count, 1);
  assert.equal(totalUnreadTeamChat(ov), 2);

  // Own sent DM never increases unread count.
  const myDm = {
    id: 12,
    channel: "dm",
    sender_id: ME,
    recipient_id: PEER_A,
    body: "Listo!",
    created_at: "2026-12-29T04:03:00Z",
  };
  ov = applyIncomingMessageToOverview(ov, myDm, ME, { markAsRead: true });
  assert.equal(ov.dms[0].peer_id, PEER_A);
  assert.equal(ov.dms.find((dm) => dm.peer_id === PEER_A)?.unread_count, 0);
  assert.equal(totalUnreadTeamChat(ov), 2);

  // Reading general and DM clears badges.
  ov = markPeerReadInOverview(ov, GENERAL_PEER_KEY, 10);
  ov = markPeerReadInOverview(ov, PEER_B, 11);
  assert.equal(totalUnreadTeamChat(ov), 0);

  // Teammate sort: unread first, then recent DM, then clocked-in, then alphabetical.
  const sorted = sortTeammates(ov.members, ov.dms, ME);
  assert.deepEqual(sorted.map((m) => m.id), [PEER_A, PEER_B]);
});

test("truncatePreview preserves emoji code points and formatUnreadBadge caps at 99+", () => {
  const emojis = "🔥".repeat(95);
  const preview = truncatePreview(emojis, 90);
  assert.equal(preview.endsWith("…"), true);
  assert.equal(codePointLength(preview), 91);
  assert.equal(formatUnreadBadge(0), "");
  assert.equal(formatUnreadBadge(7), "7");
  assert.equal(formatUnreadBadge(100), "99+");
});
