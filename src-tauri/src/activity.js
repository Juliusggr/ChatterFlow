function installActivity(modelId, mapMessage) {
  const seen = new Set(), queue = new Map(), cache = new Map();
  let actor = null, busy = false, timer, retry = 1000;
  const invoke = (events, keys) => window.__TAURI_INTERNALS__.invoke("activity_io", {modelId, actor, events, keys});
  const valid = id => /^\d{1,24}$/.test(String(id)) && (typeof id !== "number" || Number.isSafeInteger(id));
  function iso(raw) {
    if (!raw) return null;
    const n = Number(raw);
    const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(raw);
    return Number.isFinite(ms) && ms >= Date.now()-86400000 && ms <= Date.now()+60000
      ? new Date(ms).toISOString() : null;
  }
  function schedule(delay = 200) {
    if (!timer) timer = setTimeout(() => { timer = null; void flush(); }, delay);
  }
  function add(kind, id, fan, source, raw, category) {
    const at_time = iso(raw);
    if (!at_time || !valid(id) || (kind === "message" && !valid(fan))) return;
    const key = kind + ":" + id;
    const token = key + ":" + source;
    if (seen.has(token) || queue.has(token)) return;
    queue.set(token, {kind, id:String(id), fan:fan ? String(fan) : null, source, at_time, category});
    if (queue.size > 3000) queue.delete(queue.keys().next().value);
    schedule();
  }
  function observe(items) {
    for (const e of items || []) {
      if (!e || e.event_type !== "message" || e.automated) continue;
      const out = e.is_from_creator || e.can_report === false;
      if (!out && String(e.from_user_id || "") !== String(e.fan_id)) continue;
      add("message", e.msg_id, e.fan_id, out ? "observed" : "in", e.activity_time, "text");
    }
  }
  function response(method, url, status, body, script = false) {
    try {
      if (status < 200 || status >= 300) return;
      const parsed = new URL(url, location.href);
      if (parsed.hostname !== "onlyfans.com" && !parsed.hostname.endsWith(".onlyfans.com")) return;
      const path = parsed.pathname.replace(/\/+$/, "");
      const match = path.match(/^\/api2\/v2\/chats\/u?(\d+)\/messages$/);
      if (!match && path !== "/api2/v2/posts") return;
      const data = JSON.parse(body);
      if (String(method).toUpperCase() === "POST") {
        const item = data.data || data;
        if (item.isFromQueue || item.isMassMessage || item.isAutomated || item.is_from_queue) return;
        if (!match) add("post", item.id, null, "sent", item.createdAt || item.postedAt, "post");
        else {
          if (item.toUser?.id && String(item.toUser.id) !== match[1]) return;
          const category = script ? "script" : Number(item.price)>0 ? "ppv" : item.media?.length || item.mediaCount ? "media" : "text";
          add("message", item.id, match[1], "sent", item.createdAt || item.created_at, category);
          if (script) {
            const event = queue.get("message:" + item.id + ":sent");
            if (event) event.category = "script";
          }
        }
      } else if (match && String(method).toUpperCase() === "GET") {
        const list = Array.isArray(data) ? data : data.list;
        if (Array.isArray(list)) observe(list.map(m => mapMessage(m, {id:match[1]})));
      }
    } catch { /* A malformed response must never interrupt the original request. */ }
  }
  function targets() {
    const result = new Map();
    for (const el of document.querySelectorAll(".b-post,[data-post-id],.b-chat__message,[data-message-id],.b-chat__message-item")) {
      const post = el.matches(".b-post,[data-post-id]");
      const kind = post ? "post" : "message";
      const props = el.__vue__ || el.__vueParentComponent?.props;
      const item = props?.[kind];
      const id = el.getAttribute("data-" + kind + "-id") || item?.id ||
        el.id.match(new RegExp("^" + kind + "[-_](\\d+)$"))?.[1];
      const key = kind + ":" + id;
      const host = post ? el.querySelector(".b-post__header,header") || el : el;
      const old = host.querySelector(":scope > .cf-author-label");
      if (old && old.dataset.key !== key) old.remove();
      if (!valid(id) || result.has(key) || !el.getClientRects().length) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom < -300 || rect.top > innerHeight+300) continue;
      result.set(key,{host,kind,id:String(id)});
    }
    return result;
  }
  function paint(entries) {
    for (const [key,{host,kind}] of entries) {
      const cached = cache.get(key);
      if (!cached) continue;
      const row = cached.row;
      let badge = host.querySelector(":scope > .cf-author-label");
      if (!row?.username?.trim()) { badge?.remove(); continue; }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "cf-author-label";
        badge.dataset.key = key;
        badge.contentEditable = "false";
        badge.style.cssText = "display:block;align-self:flex-start;margin:3px 8px 3px auto;width:max-content;max-width:95%;font:600 11px/18px system-ui;color:#1684ba;background:rgba(85,177,235,.13);padding:1px 7px;border-radius:6px;user-select:none;overflow-wrap:anywhere";
        if (kind === "post" && host.matches("header,.b-post__header")) host.append(badge);
        else host.prepend(badge);
      }
      const label = "@" + row.username;
      if (badge.textContent !== label) badge.textContent = label;
      badge.title = [row.role,new Date(row.time).toLocaleString("es"),row.shift && "Turno desde " + new Date(row.shift).toLocaleString("es")].filter(Boolean).join(" · ");
    }
  }
  const isViewActive = () => window.__CF_VIEW_ACTIVE !== false && !document.hidden;
  async function flush() {
    if (busy) return;
    const active = isViewActive();
    if (!queue.size && !active) return;
    busy = true;
    try {
      if (!actor) actor = await invoke([],[]);
      const entries = active ? targets() : new Map();
      const batch = [...queue.entries()].slice(0,100);
      for (const [,event] of batch) if (event.source === "sent") cache.delete(event.kind+":"+event.id);
      const keys = active
        ? [...entries].filter(([key]) => !(cache.get(key)?.until > Date.now()))
            .slice(0,100).map(([,v]) => ({kind:v.kind,id:v.id}))
        : [];
      if (batch.length || keys.length) {
        const rows = await invoke(batch.map(([,e]) => e),keys);
        for (const [key] of batch) {
          queue.delete(key);
          seen.add(key);
          if (seen.size>10000) seen.delete(seen.values().next().value);
        }
        for (const k of keys) cache.set(k.kind+":"+k.id,{row:null,until:Date.now()+300000});
        for (const row of rows) cache.set(row.kind+":"+row.id,{row,until:Date.now()+300000});
        while (cache.size>1500) cache.delete(cache.keys().next().value);
      }
      if (active) paint(targets());
      retry = 1000;
      if (queue.size) schedule();
    } catch (error) {
      const msg = String(error);
      if (msg.includes("sesión cambió")) {
        actor = null; queue.clear(); cache.clear(); seen.clear();
        document.querySelectorAll(".cf-author-label").forEach(el => el.remove());
        schedule(retry);
        retry = Math.min(30000,retry*2);
      } else if (/cuenta no disponible|no corresponde|not allowed|forbidden/i.test(msg)) {
        queue.clear();
        retry = 300000;
        schedule(retry);
      } else {
        schedule(retry);
        retry = Math.min(30000,retry*2);
      }
    } finally { busy = false; }
  }
  schedule(0);
  setInterval(() => { if (queue.size || isViewActive()) schedule(); }, 10000);
  document.addEventListener("scroll", () => { if (isViewActive()) schedule(); }, true);
  document.addEventListener("visibilitychange", () => { if (queue.size || isViewActive()) schedule(0); });
  window.__CF_ACTIVITY_WAKE = () => { if (isViewActive()) schedule(0); };
  function scriptRequest(method,url) {
    const pending = window.__CF_PENDING_SEND || window.__CF_TEXT_SCRIPT;
    if (!pending || Date.now() > pending.expiresAt || String(method).toUpperCase() !== "POST") return false;
    const fan = String(url).match(/\/api2\/v2\/chats\/u?(\d+)\/messages\/?(?:\?|$)/)?.[1];
    if (!fan || fan !== String(pending.fanId)) return false;
    window.__CF_TEXT_SCRIPT = null;
    return true;
  }
  return {observe,response,scriptRequest};
}
