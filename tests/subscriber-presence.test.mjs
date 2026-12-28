import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { combinePresence } from "../src/messages/combinePresence.ts";

const source = new vm.Script(readFileSync("src-tauri/src/subscriber_presence.js", "utf8"));

const inboxSource = new vm.Script(readFileSync("src-tauri/src/inbox_presence.js", "utf8"));

function start(get) {
  const window = { __CF_CREATOR_ID: "123" };
  const location = { origin: "https://onlyfans.com", pathname: "/my/chats/chat/4" };
  const waits = [];
  const context = vm.createContext({
    window, location, URL, URLSearchParams, crypto,
    setTimeout(callback, ms) { waits.push(ms); callback(); },
  });
  const presence = inboxSource.runInContext(context)();
  const create = source.runInContext(context);
  const query = create(() => get ? { get } : null, presence);
  const read = async (offset = 0) => JSON.parse(JSON.stringify(await query("123", offset)));
  return { window, location, read, waits, presence, context };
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
    assert.deepEqual(Object.fromEntries(url.searchParams), {type:"all", limit:"20", offset:"0", "filter[online]":"1"});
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
    const list = { 0: [{ id: 4 }], 20: [], 40: [{ id: 4 }, { id: 5 }] }[offset];
    return { status: 200, data: JSON.stringify({ list, hasMore: offset < 40 }) };
  });
  const first = await read();
  assert.equal(first.next, 20);
  const empty = await read(first.next);
  assert.equal(empty.next, 40);
  const last = await read(empty.next);
  assert.equal(last.next, null);
  const all = [...first.fans, ...empty.fans, ...last.fans];
  assert.deepEqual(combinePresence(all, []).map(f => f.id), ["4", "5"]);
  assert.deepEqual(combinePresence(all, [{ id: "4", online: false }, { id: "6", online: true }]).map(f => f.id), ["5", "6"]);
});

test("failed requests cannot look like empty lists", async () => {
  for (const [status, error] of [[401,"unauthorized"], [403,"forbidden"], [429,"limited"], [500,"unavailable"]]) {
    assert.equal((await start(() => ({ status })).read()).error, error);
    assert.equal((await start(() => { throw { response: { status } }; }).read()).error, error);
  }
  assert.equal((await start(() => ({ status: 200, data: {} })).read()).error, "unavailable");
});

test("one request per action, ignoring concurrent clicks and spacing subsequent pages", async () => {
  let resolve;
  let calls = 0;
  const { read, waits } = start(() => {
    calls++;
    return new Promise(done => { resolve = done; });
  });
  const first = read();
  assert.equal((await read()).error, "busy");
  resolve({ status: 200, data: { list: [], hasMore: true } });
  assert.equal((await first).next, 20);
  assert.equal(calls, 1);
  assert.equal(waits.length, 0);
  const second = read(20);
  await Promise.resolve();
  await new Promise(done => setImmediate(done));
  assert.equal(calls, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1900 && waits[0] <= 4000);
  resolve({ status: 200, data: { list: [], hasMore: false } });
  assert.equal((await second).next, null);
});

test("native chats and socket events update the same owner without a subscriber client", async () => {
  const { presence, read, window } = start();
  const response = (path, value) => presence.observe("https://onlyfans.com/api2/v2/" + path, 200, JSON.stringify(value));
  response("chats?limit=10&offset=0", {list:[{withUser:{id:42}}],hasMore:true});
  response("users/list", {42:{id:42,name:"A",isOnline:true}});
  assert.deepEqual(await read(), {fans:[], next:10, inbox:true});
  assert.equal(presence.snapshot([])[0].online, true);
  presence.socket({offline:[42]});
  assert.equal(presence.snapshot([])[0].online, false);
  presence.socket({data:{userId:42,isOnline:true}});
  assert.equal(presence.snapshot([])[0].online, true);
  window.__CF_CREATOR_ID = "321";
  assert.equal(presence.snapshot([]).length, 0);
  assert.equal(presence.nextChat, null);
});

test("socket changes override a filtered subscriber page without another request", async () => {
  let requests = 0;
  const { read, presence } = start(() => {
    requests++;
    return { status: 200, data: { list: [{ id: 33, name: "A" }], hasMore: false } };
  });
  const { fans } = await read();
  const online = () => combinePresence(fans, presence.snapshot([])).map(fan => fan.id);
  assert.deepEqual(online(), ["33"]);
  presence.socket({ offline: [33] });
  assert.deepEqual(online(), []);
  presence.socket({ online: [33, 123456] });
  assert.deepEqual(online(), ["33"]);
  assert.equal(requests, 1);
});

test("one manual scroll reaches the end of a virtualized list in narrow and wide layouts", async () => {
  for (const wide of [false, true]) {
    const { presence, context } = start();
    const observe = offset => presence.observe(
      "https://onlyfans.com/api2/v2/chats?limit=10&offset=" + offset, 200,
      JSON.stringify({ list: [{ withUser: { id: 42 } }], hasMore: true }),
    );
    observe(0);
    const moves = [];
    const scroller = name => ({
      scrollHeight: 1600,
      clientHeight: 500,
      set scrollTop(value) {
        moves.push([name, value]);
        observe(10);
      },
    });
    context.document = {
      scrollingElement: scroller("document"),
      querySelector: () => ({ getClientRects: () => [{}], parentElement: wide ? scroller("list") : null }),
    };
    context.getComputedStyle = () => ({ overflowY: "auto" });
    assert.equal(await presence.more(), true);
    assert.deepEqual(moves, [[wide ? "list" : "document", 1600]]);
    assert.equal(presence.nextChat, 20);
  }
});
