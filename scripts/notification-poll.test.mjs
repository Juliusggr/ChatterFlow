import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../src-tauri/src/sessions.rs", import.meta.url), "utf8");
const pollScript = source
  .slice(source.indexOf("  let bgPollBusy = false;"), source.indexOf("  function forwardLiveWsFrame("))
  .replaceAll("{{", "{")
  .replaceAll("}}", "}");

function harness({ path = "/my/chats", get, loggedOut = false } = {}) {
  let now = 100000;
  const requests = [];
  const deliveries = [];
  const intervals = [];
  const context = createContext({
    window: { __CF_CREATOR_ID: "100" },
    location: { pathname: path },
    Date: class extends Date { static now() { return now; } },
    isLoginOrAuthSurface: () => loggedOut,
    findSignedClient: () => ({
      get: async (url, options) => {
        requests.push({ url, options });
        return get ? get(url, options) : { data: { list: [] }, status: 200 };
      },
    }),
    deliver: (...args) => deliveries.push(args),
    setTimeout,
    setInterval: (callback, delay) => intervals.push({ callback, delay }),
  });
  runInContext(pollScript, context);
  return {
    requests, deliveries, intervals,
    poll: () => runInContext("runBgPoll(false, false)", context),
    advance: () => { now += 2000; },
  };
}

async function settle() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

const inboxRequests = (h) => h.requests.filter(({ url }) => url.includes("order=recent"));

test("inbox polling continues while transaction sync is stalled", async () => {
  const h = harness({ get: (url) => url.includes("/transactions")
    ? new Promise(() => {})
    : { data: { list: [] }, status: 200 } });
  void h.poll();
  await settle();
  assert.equal(inboxRequests(h).length, 1);
  h.advance();
  void h.poll();
  await settle();
  assert.equal(inboxRequests(h).length, 2);
});

test("inbox polling runs outside the chat on the earnings page", async () => {
  const h = harness({ path: "/my/statements/earnings" });
  void h.poll();
  await settle();
  assert.equal(inboxRequests(h).length, 1);
});

test("each model polls without waiting for native capture processing", async () => {
  const modelA = harness();
  const modelB = harness();
  for (const h of [modelA, modelB]) {
    assert.equal(h.intervals.length, 1);
    assert.equal(h.intervals[0].delay, 2000);
    h.intervals[0].callback();
  }
  await settle();
  assert.equal(inboxRequests(modelA).length, 1);
  assert.equal(inboxRequests(modelB).length, 1);
});

test("inbox requests have a timeout and recover after rejection", async () => {
  let fail = true;
  const h = harness({ get: (url, options) => {
    if (url.includes("order=recent") && fail) {
      assert.equal(options?.timeout, 10000);
      throw new Error("timeout");
    }
    return { data: { list: [] }, status: 200 };
  } });
  void h.poll();
  await settle();
  fail = false;
  h.advance();
  void h.poll();
  await settle();
  assert.equal(inboxRequests(h).length, 2);
  assert.equal(inboxRequests(h)[0].options?.timeout, 10000);
  assert.equal(h.deliveries.filter(([url]) => url.includes("order=recent")).length, 1);
});

test("overlapping ticks do not duplicate an in-flight inbox request", async () => {
  const h = harness({ get: () => new Promise(() => {}) });
  void h.poll();
  await settle();
  h.advance();
  void h.poll();
  await settle();
  assert.equal(inboxRequests(h).length, 1);
});

test("logged-out accounts do not poll", async () => {
  const h = harness({ loggedOut: true });
  void h.poll();
  for (const interval of h.intervals) interval.callback();
  await settle();
  assert.equal(h.requests.length, 0);
});
