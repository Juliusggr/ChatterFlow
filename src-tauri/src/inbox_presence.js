// The inbox already loads chat participants and receives presence over its socket.
// Keep only display fields and short-lived status, scoped to this document/account.
() => {
  const records = new Map();
  const previousDots = new Map();
  let owner = "";
  let nextChat = null;
  let revision = 0;

  function syncOwner() {
    const current = String(window.__CF_CREATOR_ID || "");
    if (owner && owner !== current) {
      records.clear();
      previousDots.clear();
      nextChat = null;
      revision++;
    }
    owner = current;
  }

  function remember(user, status = user?.isOnline ?? user?.online) {
    const id = String(user?.id ?? user?.userId ?? "");
    if (!/^[1-9]\d{0,23}$/.test(id) || id === owner) return;
    const prev = records.get(id);
    if (user.isDeleted || user.isBlocked || user.canChat === false) status = false;
    const explicit = [true, false, 0, 1].includes(status);
    records.delete(id);
    records.set(id, {
      id,
      name: String(user.name || prev?.name || "").trim().slice(0, 120),
      username: String(user.username || prev?.username || "").trim().replace(/^@/, "").slice(0, 120),
      online: explicit ? Boolean(status) : prev?.online,
      at: explicit ? Date.now() : prev?.at,
    });
    if (records.size > 1500) records.delete(records.keys().next().value);
  }

  function observe(url, status, text) {
    syncOwner();
    const path = new URL(url, location.href);
    if (path.origin !== location.origin || status !== 200) return;
    const chats = path.pathname === "/api2/v2/chats";
    if (!chats && path.pathname !== "/api2/v2/users/list") return;
    const data = JSON.parse(text);
    const list = data?.list ?? data;
    for (const item of Object.values(list || {})) {
      const user = chats ? item?.withUser : item;
      if (user) remember(user);
    }
    if (chats && Array.isArray(list)) {
      const offset = Number(path.searchParams.get("offset"));
      const limit = Number(path.searchParams.get("limit")) || list.length;
      nextChat = (data.hasMore ?? (list.length >= limit)) && limit > 0 ? offset + limit : null;
      revision++;
    }
  }

  function socket(frame) {
    syncOwner();
    const update = (user, status) => {
      const id = String(user?.userId ?? user?.id ?? user);
      if (records.has(id)) remember({ id }, status);
    };
    function handle(data) {
      if (!data || typeof data !== "object") return;
      for (const key of ["online", "offline"]) {
        if (Array.isArray(data[key])) {
          for (const user of data[key]) update(user, key === "online");
        }
      }
      const user = data.user || data;
      const status = user.isOnline ?? user.online ?? data.isOnline;
      if ([true, false, 0, 1].includes(status)) update(user, status);
    }
    for (const entry of Array.isArray(frame) ? frame : [frame]) {
      handle(entry);
      handle(entry?.data);
    }
  }

  function snapshot(dots) {
    syncOwner();
    const merged = new Map();
    for (const fan of dots) {
      // A visible change supersedes earlier API data. A static row must not
      // undo a newer socket event while the website is repainting it.
      if (!records.has(fan.id) || (previousDots.has(fan.id) && previousDots.get(fan.id) !== fan.online)) {
        remember(fan);
      }
      merged.set(fan.id, fan);
    }
    previousDots.clear();
    for (const fan of dots) previousDots.set(fan.id, fan.online);
    for (const { at, ...fan } of records.values()) {
      if (at && Date.now() - at < 120000) merged.set(fan.id, fan);
      else if (fan.online === false && !merged.has(fan.id)) merged.set(fan.id, fan);
    }
    return [...merged.values()];
  }

  // A click can move the native inbox once. Only the site loads its next page.
  async function more() {
    const before = revision;
    const item = document.querySelector(".b-chats__item");
    if (!item?.getClientRects().length || !nextChat) return false;
    // Rows are virtualized. The last rendered row can be halfway down the page.
    let scroller = document.scrollingElement;
    for (let el = item.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
        scroller = el;
        break;
      }
    }
    if (!scroller) return false;
    scroller.scrollTop = scroller.scrollHeight;
    for (let i = 0; i < 40 && before === revision; i++) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return before !== revision;
  }

  function trackSubscriber(user) {
    syncOwner();
    const id = String(user.id);
    // A filtered page is a snapshot managed by the panel, not a live chat event.
    records.delete(id);
    remember(user, null);
  }

  return { observe, socket, snapshot, trackSubscriber, more, get nextChat() { return nextChat; } };
}
