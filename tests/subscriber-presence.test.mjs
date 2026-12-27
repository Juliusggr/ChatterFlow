import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { combinePresence } from "../src/messages/combinePresence.ts";

const source = new vm.Script(readFileSync("src-tauri/src/subscriber_presence.js", "utf8"));

function start() {
  class Request {
    open() {}
    addEventListener(type, callback) {
      if (type === "load") this.onload = callback;
    }
  }
  const window = { fetch() {}, scrollTo() {} };
  window.top = window;
  source.runInNewContext({
    window, URL, XMLHttpRequest: Request,
    document: { querySelector: () => null },
    location: { origin: "https://onlyfans.com", href: "https://onlyfans.com/my/collections/user-lists/subscribers" },
  });
  const response = (path, value, status = 200) => {
    const request = new Request();
    request.open("GET", "/api2/v2/" + path);
    request.status = status;
    request.response = JSON.stringify(value);
    request.onload?.();
  };
  const page = (offset, list, hasMore) => response(
    "subscriptions/subscribers?type=all&limit=10&filter%5Bonline%5D=1&offset=" + offset, { list, hasMore },
  );
  const read = (offset, owner = "123") => JSON.parse(JSON.stringify(window.__cfReadOnline(owner, offset)));
  return { response, page, read };
}

test("account scan requires the matching owner and the native all-fans online filter", () => {
  const { response, page, read } = start();
  response("subscriptions/subscribers?type=all&limit=10&offset=0", { list: [{ id: 1 }], hasMore: false });
  response("subscriptions/subscribers?type=active&limit=10&filter[online]=1&offset=0", { list: [{ id: 2 }], hasMore: false });
  assert.equal(read(0), null);
  page(0, [{ id: 3 }, { id: 4, isOnline: false }, { id: "bad" }], false);
  assert.equal(read(0), null);
  response("users/me", { id: 123 });
  assert.equal(read(0, "321").error, "account");
  assert.deepEqual(read(0).fans.map(f => f.id), ["3"]);
});

test("native page size advances the cursor through short, empty and out-of-order pages", () => {
  const { response, page, read } = start();
  response("users/me", { id: 123 });
  page(0, [{ id: 4, username: "@user" }], true);
  page(20, [{ id: 4 }, { id: 5 }], false);
  assert.equal(read(0).next, 10);
  assert.equal(read(10), null);
  page(10, [], true);
  assert.equal(read(10).next, 20);
  assert.equal(read(20).next, null);
  const all = [0, 10, 20].flatMap(offset => read(offset).fans);
  assert.deepEqual(combinePresence(all, []).map(f => f.id), ["4", "5"]);
  assert.deepEqual(combinePresence(all, [{ id: "4", online: false }, { id: "6", online: true }]).map(f => f.id), ["5", "6"]);
});

test("rate limits cannot look like an empty or completed online list", () => {
  const { response, read } = start();
  response("subscriptions/subscribers?type=all&filter[online]=1", {}, 429);
  assert.equal(read(0).error, "limited");
});
