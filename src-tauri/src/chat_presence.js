(() => {
  if (location.hostname !== "onlyfans.com" && location.hostname !== "www.onlyfans.com") return null;
  if (!location.pathname.startsWith("/my/chats")) return null;

  const rows = new Map();
  for (const item of document.querySelectorAll(".b-chats__item")) {
    const link = item.querySelector("a.b-chats__item__link");
    const id = link?.pathname.match(/^\/my\/chats\/chat\/u?(\d{1,24})\/?$/)?.[1];
    const avatar = item.querySelector(".b-available-users__round-img .g-avatar");
    if (!id || !avatar || !avatar.getClientRects().length || rows.get(id)?.online) continue;

    const dot = avatar.querySelector(".g-avatar__svg-online-dot");
    const online = !!dot && dot.getClientRects().length > 0 &&
      dot.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      getComputedStyle(dot).fill !== "none";
    const label = selector => item.querySelector(selector)?.textContent.trim().slice(0, 120) || "";
    rows.set(id, {
      id, online,
      name: online ? label(".b-chats__item__user .g-user-name") : "",
      username: online ? label(".b-chats__item__user .g-user-username").replace(/^@/, "") : "",
    });
  }
  const dots = [...rows.values()];
  return globalThis.__cfInboxSnapshot?.(dots) ?? dots;
})()
