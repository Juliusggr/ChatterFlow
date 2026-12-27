import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const readDots = new vm.Script(readFileSync("src-tauri/src/chat_presence.js", "utf8"));

function chat(id, status) {
  const avatar = {
    getClientRects: () => [{}],
    querySelector: selector => selector === ".g-avatar__svg-online-dot" && status ? {
      getClientRects: () => [{}], checkVisibility: () => status === "visible",
    } : null,
  };
  return {
    querySelector(selector) {
      if (selector === "a.b-chats__item__link") return { pathname: "/my/chats/chat/" + id };
      if (selector === ".b-available-users__round-img .g-avatar") return avatar;
      if (selector.endsWith(".g-user-name")) return { textContent: "George" };
      if (selector.endsWith(".g-user-username")) return { textContent: "@fan" };
      throw new Error("Unexpected chat selector " + selector);
    },
  };
}

function scan(rows, pathname = "/my/chats") {
  const value = readDots.runInNewContext({
    location: { hostname: "onlyfans.com", pathname },
    document: { querySelectorAll: selector => selector === ".b-chats__item" ? rows : [] },
    getComputedStyle: () => ({ fill: "green" }),
  });
  return JSON.parse(JSON.stringify(value));
}

test("only visible avatar dots count, even with repeated rows", () => {
  assert.deepEqual(scan([chat("1"), chat("u1", "visible"), chat("1"), chat("2", "hidden"), chat("3"), chat("bad", "visible")]), [
    { id: "1", name: "George", username: "fan", online: true },
    { id: "2", name: "", username: "", online: false },
    { id: "3", name: "", username: "", online: false },
  ]);
});

test("rechecking the list removes offline users and ignores non-chat screens", () => {
  assert.equal(scan([chat("1", "visible")])[0].online, true);
  assert.equal(scan([chat("1")], "/my/chats/chat/1")[0].online, false);
  assert.equal(scan([chat("1", "visible")], "/my/profile"), null);
});
