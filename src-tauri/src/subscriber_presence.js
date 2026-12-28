findClient => async (owner, offset) => {
  // Stay in the active inbox. Never create another browser session for a refresh.
  const check = () => {
    if (location.origin !== "https://onlyfans.com" || !location.pathname.startsWith("/my/chats") ||
        !window.__CF_CREATOR_ID) return "session";
    return String(window.__CF_CREATOR_ID) === owner ? "" : "account";
  };
  const error = check();
  if (error) return { error };
  const client = findClient();
  if (!client) return { error: "session" };
  const limit = 10;
  const url = new URL("/api2/v2/subscriptions/subscribers", location.origin);
  url.search = new URLSearchParams({ type: "all", limit, offset, "filter[online]": "1" });
  const failure = status => ({ error: status === 429 ? "limited" :
    status === 401 || status === 403 ? "session" : "unavailable" });
  try {
    const response = await client.get(url.href);
    const changed = check();
    if (changed) return { error: changed };
    if (response.status !== 200) return failure(response.status);
    const data = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
    if (!Array.isArray(data?.list) || typeof data.hasMore !== "boolean") return failure();
    const fans = [];
    for (const user of data.list) {
      if (!user || user.isDeleted || user.isBlocked || user.canChat === false ||
          [false, 0].includes(user.isOnline ?? user.online)) continue;
      const id = String(user.id ?? "");
      if (!/^[1-9]\d{0,23}$/.test(id)) continue;
      fans.push({ id, name: String(user.name ?? "").trim().slice(0, 120),
        username: String(user.username ?? "").trim().replace(/^@/, "").slice(0, 120), online: true });
    }
    return { fans, next: data.hasMore ? offset + limit : null };
  } catch (err) {
    return failure(err?.response?.status);
  }
}
