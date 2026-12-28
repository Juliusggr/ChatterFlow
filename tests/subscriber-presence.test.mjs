import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { combinePresence } from "../src/messages/combinePresence.ts";

const source = new vm.Script(readFileSync("src-tauri/src/subscriber_presence.js", "utf8"));

function start(get) {
  const window = { __CF_CREATOR_ID: "123" };
  const location = { origin: "https://onlyfans.com", pathname: "/my/chats/chat/4" };
  const create = source.runInNewContext({ window, location, URL, URLSearchParams });
  const query = create(() => ({ get }));
  const read = async (offset = 0) => JSON.parse(JSON.stringify(await query("123", offset)));
  return { window, location, read };
}

test("manual and repeated reads use the inbox client and all-fans online filter without navigation", async () => {
  const calls = [];
  const { read, location } = start(url => {
    calls.push(new URL(url));
    return { status: 200, data: { list: [{ id: 3 }, { id: 4, isOnline: false }, { id: "bad" }], hasMore: false } };
  });
  for (let n = 0; n < 2; n++) assert.deepEqual((await read()).fans.map(f => f.id), ["3"]);
  assert.equal(location.pathname, "/my/chats/chat/4");
  assert.equal(calls.length, 2);
  for (const url of calls) {
    assert.equal(url.origin + url.pathname, "https://onlyfans.com/api2/v2/subscriptions/subscribers");
    assert.deepEqual(Object.fromEntries(url.searchParams), {type:"all", limit:"10", offset:"0", "filter[online]":"1"});
  }
});

test("no request before the inbox confirms the owner, and no results after an account change", async () => {
  let calls = 0;
  const { read, window } = start(() => {
    calls++;
    window.__CF_CREATOR_ID = "321";
    return { status: 200, data: { list: [{ id: 1 }], hasMore: false } };
  });
  window.__CF_CREATOR_ID = "";
  assert.equal((await read()).error, "session");
  window.__CF_CREATOR_ID = "321";
  assert.equal((await read()).error, "account");
  assert.equal(calls, 0);
  window.__CF_CREATOR_ID = "123";
  assert.equal((await read()).error, "account");
  assert.equal(calls, 1);
});

test("short and empty pages advance the cursor and chat presence overrides results", async () => {
  const { read } = start(url => {
    const offset = Number(new URL(url).searchParams.get("offset"));
    const list = { 0: [{ id: 4 }], 10: [], 20: [{ id: 4 }, { id: 5 }] }[offset];
    return { status: 200, data: JSON.stringify({ list, hasMore: offset < 20 }) };
  });
  const first = await read();
  assert.equal(first.next, 10);
  const empty = await read(first.next);
  assert.equal(empty.next, 20);
  const last = await read(empty.next);
  assert.equal(last.next, null);
  const all = [...first.fans, ...empty.fans, ...last.fans];
  assert.deepEqual(combinePresence(all, []).map(f => f.id), ["4", "5"]);
  assert.deepEqual(combinePresence(all, [{ id: "4", online: false }, { id: "6", online: true }]).map(f => f.id), ["5", "6"]);
});

test("failed requests cannot look like empty lists", async () => {
  for (const [status, error] of [[401,"session"], [403,"session"], [429,"limited"], [500,"unavailable"]]) {
    assert.equal((await start(() => ({ status })).read()).error, error);
    assert.equal((await start(() => { throw { response: { status } }; }).read()).error, error);
  }
  assert.equal((await start(() => ({ status: 200, data: {} })).read()).error, "unavailable");
});
