(findClient, presence) => {
  let pending = false;
  let nextAt = 0;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const failure = status => ({
    error: ({ 401: "unauthorized", 403: "forbidden", 429: "limited" })[status] || "unavailable",
  });

  return async (owner, offset, inbox = false) => {
    const check = () => {
      if (location.origin !== "https://onlyfans.com" || !location.pathname.startsWith("/my/chats") ||
          !window.__CF_CREATOR_ID) return "session";
      return String(window.__CF_CREATOR_ID) === owner ? "" : "account";
    };
    const initialError = check();
    if (initialError) return { error: initialError };
    if (pending) return { error: "busy" };
    pending = true;
    try {
      if (nextAt > Date.now()) await wait(nextAt - Date.now());
      const changed = check();
      if (changed) return { error: changed };
      const client = !inbox && findClient();
      if (!client) {
        if (offset > 0 && !inbox) return failure();
        if (offset > 0 && presence.nextChat && !(await presence.more())) return { error: "scroll" };
        if (check()) return { error: check() };
        return { fans: [], inbox: true, next: presence.nextChat > offset ? presence.nextChat : null };
      }
      const limit = 20;
      const url = new URL("/api2/v2/subscriptions/subscribers", location.origin);
      url.search = new URLSearchParams({ type: "all", limit, offset, "filter[online]": "1" });
      const response = await client.get(url.href);
      if (check()) return { error: check() };
      if (response.status !== 200) return failure(response.status);
      const data = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
      if (!Array.isArray(data?.list) || typeof data.hasMore !== "boolean") return failure();
      const fans = [];
      for (const user of data.list) {
        if (!user || user.isDeleted || user.isBlocked || user.canChat === false ||
            [false, 0].includes(user.isOnline ?? user.online)) continue;
        const id = String(user.id ?? "");
        if (!/^[1-9]\d{0,23}$/.test(id)) continue;
        presence.trackSubscriber(user);
        fans.push({ id, name: String(user.name ?? "").trim().slice(0, 120),
          username: String(user.username ?? "").trim().replace(/^@/, "").slice(0, 120), online: true });
      }
      return { fans, next: data.hasMore ? offset + limit : null };
    } catch (err) {
      return failure(err?.response?.status);
    } finally {
      nextAt = Date.now() + 2000 + crypto.getRandomValues(new Uint32Array(1))[0] % 2001;
      pending = false;
    }
  };
}
