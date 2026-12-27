// Runs only in the account's separate OnlyFans subscriber view. Let the site
// apply its own filter and load its own pages, without changing the chat view.
(() => {
  if (window !== window.top || location.origin !== "https://onlyfans.com") return;
  const subscribers = "/api2/v2/subscriptions/subscribers";
  const pages = new Map();
  let owner = "";
  let failure = "";
  let opened = false;
  let applied = false;
  let lastPageAt = 0;

  function observe(url, status, data) {
    const { origin, pathname, searchParams } = new URL(url, location.href);
    if (origin !== location.origin) return;
    if (pathname === "/api2/v2/users/me") {
      owner = String(data?.id ?? "");
      return;
    }
    if (pathname !== subscribers || searchParams.get("type") !== "all" ||
        searchParams.get("filter[online]") !== "1") return;
    if (status !== 200 || !Array.isArray(data?.list) || typeof data.hasMore !== "boolean") {
      failure = status === 429 ? "limited" : "unavailable";
      return;
    }
    const offset = Number(searchParams.get("offset"));
    const limit = Number(searchParams.get("limit"));
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) return;
    const fans = [];
    for (const user of data.list) {
      if (!user || user.isDeleted || user.isBlocked || user.canChat === false ||
          [false, 0].includes(user.isOnline ?? user.online)) continue;
      const id = String(user.id ?? "");
      if (!/^[1-9]\d{0,23}$/.test(id)) continue;
      fans.push({ id, name: String(user.name ?? "").trim().slice(0, 120),
        username: String(user.username ?? "").trim().replace(/^@/, "").slice(0, 120), online: true });
    }
    if (!pages.has(offset)) lastPageAt = Date.now();
    pages.set(offset, { fans, next: data.hasMore ? offset + limit : null });
  }

  // Only the two account reads above are needed. Leave unrelated payloads alone.
  const relevant = url => /\/api2\/v2\/(?:subscriptions\/subscribers|users\/me)(?:\?|$)/.test(url);
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (method === "GET" && relevant(url)) {
      this.addEventListener("load", () => {
        try {
          observe(url, this.status, typeof this.response === "string" ? JSON.parse(this.response) : this.response);
        } catch { failure = "unavailable"; }
      }, { once: true });
    }
    return open.apply(this, arguments);
  };
  const fetch = window.fetch;
  window.fetch = async function () {
    const response = await fetch.apply(this, arguments);
    if (relevant(response.url)) {
      response.clone().json().then(data => observe(response.url, response.status, data))
        .catch(() => { failure = "unavailable"; });
    }
    return response;
  };

  function applyFilter() {
    const dialog = document.querySelector(".filter-modal.show");
    if (!dialog && !opened) {
      const filter = document.querySelector('button use[href$="#icon-filter"]')?.closest("button");
      if (filter && !filter.disabled) {
        opened = true;
        filter.click();
      }
      return;
    }
    if (!dialog || applied) return;
    const label = [...dialog.querySelectorAll("label .b-input-radio__label-content")]
      .find(el => /^(en línea|online|en ligne|online ahora|in linea|онлайн)$/i.test(el.textContent.trim()));
    const input = label?.closest("label")?.control;
    if (!input) return;
    if (!input.checked) {
      label.click();
      return;
    }
    const apply = dialog.querySelector('.modal-footer button[type="submit"]') ||
      [...dialog.querySelectorAll(".modal-footer button")].find(el => /^(aplicar|apply)$/i.test(el.textContent.trim()));
    if (apply && !apply.disabled) {
      applied = true;
      apply.click();
    }
  }

  function loadNext() {
    // The collection uses virtual rows. Only move that list, never the user's inbox.
    const card = document.querySelector(".b-users__item.m-fans");
    for (let el = card?.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
        el.scrollTop = el.scrollHeight;
      }
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  }

  window.__cfReadOnline = (expectedOwner, offset) => {
    window.__stats = [!!owner, pages.size, opened, applied];
    if (owner && owner !== expectedOwner) return { error: "account" };
    if (failure) return { error: failure };
    if (!pages.size) applyFilter();
    if (!owner) return null;
    if (pages.has(offset)) return pages.get(offset);
    if (pages.size && Date.now() - lastPageAt > 450) loadNext();
    return null;
  };
})();
