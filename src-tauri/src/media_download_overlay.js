(function () {
  if (window.__CF_MEDIA_DOWNLOAD_OVERLAY_INSTALLED) return;
  window.__CF_MEDIA_DOWNLOAD_OVERLAY_INSTALLED = true;

  const STYLE_ID = "cf-media-dl-styles";
  const WRAP_ID = "cf-media-dl-wrap";
  const MENU_ID = "cf-media-dl-menu";
  const TOAST_ID = "cf-media-dl-toast";

  const state = {
    allowed: false,
    permChecked: false,
    permChecking: false,
    lastPermCheckAt: 0,
    busy: false,
    menuOpen: false,
    toastTimer: null,
    statusTimer: null,
    lastTargetKey: "",
    resolved: null,
  };

  function invoke(cmd, args) {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {
      return Promise.reject(new Error("Puente Tauri no disponible"));
    }
    return internals.invoke(cmd, args || {});
  }

  function refreshPermission(force) {
    const now = Date.now();
    if (state.permChecking) return;
    if (!force && state.permChecked && now - state.lastPermCheckAt < 5000) return;
    state.permChecking = true;
    invoke("can_download_media")
      .then((allowed) => {
        state.allowed = Boolean(allowed);
        state.permChecked = true;
        state.lastPermCheckAt = Date.now();
        state.permChecking = false;
        if (!state.allowed && document.getElementById(WRAP_ID)) {
          removeWrapper();
        }
      })
      .catch(() => {
        state.allowed = false;
        state.permChecked = true;
        state.lastPermCheckAt = Date.now();
        state.permChecking = false;
      });
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${WRAP_ID} {
        position: relative;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 8px;
        vertical-align: middle;
        z-index: 2147483100;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      #${WRAP_ID}.cf-mdl-floating {
        position: fixed;
        left: 16px;
        bottom: 16px;
        margin-left: 0;
      }
      #${WRAP_ID} .cf-mdl-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 32px;
        padding: 0 12px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(28, 30, 36, 0.78);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        color: #ffffff;
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease, transform 0.1s ease;
        user-select: none;
      }
      #${WRAP_ID} .cf-mdl-btn:hover {
        background: rgba(45, 49, 58, 0.92);
        border-color: rgba(255, 255, 255, 0.28);
      }
      #${WRAP_ID} .cf-mdl-btn:active {
        transform: scale(0.97);
      }
      #${WRAP_ID} .cf-mdl-btn.cf-mdl-drm {
        background: rgba(28, 30, 36, 0.62);
        border-color: rgba(245, 158, 11, 0.35);
        color: rgba(253, 230, 138, 0.92);
      }
      #${WRAP_ID} .cf-mdl-btn.cf-mdl-drm:hover {
        background: rgba(40, 35, 26, 0.85);
        border-color: rgba(245, 158, 11, 0.55);
      }
      #${WRAP_ID} .cf-mdl-btn.cf-mdl-busy {
        opacity: 0.78;
        cursor: wait;
      }
      #${WRAP_ID} .cf-mdl-btn.cf-mdl-ok {
        background: rgba(16, 185, 129, 0.26);
        border-color: rgba(16, 185, 129, 0.55);
        color: #a7f3d0;
      }
      #${WRAP_ID} .cf-mdl-icon {
        width: 15px;
        height: 15px;
        flex: 0 0 auto;
      }
      #${WRAP_ID} .cf-mdl-caret {
        width: 12px;
        height: 12px;
        opacity: 0.8;
        margin-left: -2px;
      }
      #${MENU_ID} {
        position: absolute;
        left: 0;
        bottom: calc(100% + 8px);
        min-width: 210px;
        padding: 6px;
        border-radius: 12px;
        background: rgba(20, 22, 27, 0.96);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
        display: none;
        flex-direction: column;
        gap: 3px;
        z-index: 2147483101;
      }
      #${MENU_ID}.cf-mdl-open {
        display: flex;
      }
      #${MENU_ID} .cf-mdl-menu-title {
        padding: 4px 8px 5px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        color: rgba(255, 255, 255, 0.52);
      }
      #${MENU_ID} .cf-mdl-opt {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        padding: 8px 10px;
        border: none;
        border-radius: 8px;
        background: transparent;
        color: #f3f4f6;
        font-size: 13px;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
        transition: background 0.12s ease;
      }
      #${MENU_ID} .cf-mdl-opt:hover {
        background: rgba(255, 255, 255, 0.12);
      }
      #${MENU_ID} .cf-mdl-opt-sub {
        font-size: 11px;
        font-weight: 600;
        padding: 2px 6px;
        border-radius: 999px;
        background: rgba(59, 130, 246, 0.22);
        color: #93c5fd;
      }
      #${TOAST_ID} {
        position: absolute;
        left: 0;
        bottom: calc(100% + 8px);
        max-width: 300px;
        padding: 7px 11px;
        border-radius: 10px;
        background: rgba(20, 22, 27, 0.94);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
        color: #f9fafb;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.35;
        white-space: normal;
        pointer-events: none;
        opacity: 0;
        transform: translateY(4px);
        transition: opacity 0.16s ease, transform 0.16s ease;
        z-index: 2147483102;
      }
      #${TOAST_ID}.cf-mdl-visible {
        opacity: 1;
        transform: translateY(0);
      }
      #${TOAST_ID}.cf-mdl-warn {
        border-color: rgba(245, 158, 11, 0.45);
        color: #fde68a;
      }
      #${TOAST_ID}.cf-mdl-err {
        border-color: rgba(239, 68, 68, 0.45);
        color: #fecaca;
      }
      @keyframes cf-mdl-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      #${WRAP_ID} .cf-mdl-spin {
        animation: cf-mdl-spin 0.9s linear infinite;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function svgDownload() {
    return '<svg class="cf-mdl-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
  }

  function svgLock() {
    return '<svg class="cf-mdl-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  }

  function svgCheck() {
    return '<svg class="cf-mdl-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  }

  function svgSpinner() {
    return '<svg class="cf-mdl-icon cf-mdl-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
  }

  function svgCaret() {
    return '<svg class="cf-mdl-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>';
  }

  function mediaUrl(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    return value.url || value.src || "";
  }

  function isDirectOnlyFansUrl(url) {
    if (!url || typeof url !== "string" || url.indexOf("https://") !== 0) return false;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host !== "onlyfans.com" && !host.endsWith(".onlyfans.com")) return false;
      const path = parsed.pathname.toLowerCase();
      if (path.indexOf(".m3u8") !== -1 || path.indexOf(".mpd") !== -1) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function isImageUrl(url) {
    try {
      const path = new URL(url, location.href).pathname.toLowerCase();
      return /\.(jpg|jpeg|png|webp|gif)$/.test(path);
    } catch (_) {
      return /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(String(url || ""));
    }
  }

  function isVideoUrl(url) {
    try {
      const path = new URL(url, location.href).pathname.toLowerCase();
      return /\.(mp4|mov|m4v|webm)$/.test(path);
    } catch (_) {
      return /\.(mp4|mov|m4v|webm)(\?|$)/i.test(String(url || ""));
    }
  }

  function normalizeUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      return parsed.origin + parsed.pathname;
    } catch (_) {
      return String(url || "").split("?")[0];
    }
  }

  function urlStem(url) {
    try {
      const file = new URL(url, location.href).pathname.split("/").pop() || "";
      return file.replace(/\.[a-z0-9]+$/i, "").replace(/_(source|full|preview|thumb|720|480|240)$/i, "");
    } catch (_) {
      return "";
    }
  }

  function allUrlsOfItem(item) {
    const found = [];
    const push = (value) => {
      const url = mediaUrl(value);
      if (url) found.push(url);
      if (value && Array.isArray(value.sources)) value.sources.forEach(push);
    };
    const files = (item && item.files) || {};
    Object.keys(files).forEach((key) => push(files[key]));
    if (item && item.full) push(item.full);
    if (item && item.preview) push(item.preview);
    if (item && item.thumb) push(item.thumb);
    if (item && item.squarePreview) push(item.squarePreview);
    if (item && item.source) push(item.source);
    const sources = item && (item.videoSources || item.video_sources);
    if (sources) {
      const list = Array.isArray(sources) ? sources : Object.values(sources);
      list.forEach(push);
    }
    return found;
  }

  function getMediaStore() {
    return window.__CF_VAULT_ITEMS || {};
  }

  function mediaIdFromNode(node) {
    if (!node || !node.getAttribute) return "";
    const raw = [
      node.getAttribute("data-media-id"),
      node.getAttribute("data-id"),
      node.getAttribute("data-mediaid"),
      node.id,
    ]
      .filter(Boolean)
      .join(" ");
    const match = String(raw).match(/\d{5,}/);
    return match ? match[0] : "";
  }

  function findStoredItemByUrls(candidateUrls) {
    const store = getMediaStore();
    const ids = Object.keys(store);
    if (!ids.length || !candidateUrls.length) return null;

    const exactNeedles = candidateUrls.map(normalizeUrl).filter(Boolean);
    const stemNeedles = candidateUrls.map(urlStem).filter((s) => s.length >= 8);

    for (let i = 0; i < ids.length; i += 1) {
      const item = store[ids[i]];
      const urls = allUrlsOfItem(item);
      if (urls.some((u) => exactNeedles.indexOf(normalizeUrl(u)) !== -1)) {
        return item;
      }
    }
    if (!stemNeedles.length) return null;
    for (let i = 0; i < ids.length; i += 1) {
      const item = store[ids[i]];
      const urls = allUrlsOfItem(item);
      if (urls.some((u) => stemNeedles.indexOf(urlStem(u)) !== -1)) {
        return item;
      }
    }
    return null;
  }

  function extractVideoQualities(item, fallbackVideoUrl) {
    const candidates = [];
    const addCandidate = (url, rank, height, tag) => {
      if (!isDirectOnlyFansUrl(url) || isImageUrl(url)) return;
      candidates.push({ url: url, rank: rank, height: height || 0, tag: tag || "" });
    };

    if (item) {
      const files = item.files || {};
      const named = { source: 1000000, original: 1000000, full: 900000 };
      Object.keys(files).forEach((key) => {
        const lower = String(key).toLowerCase();
        const score = named[lower];
        if (score == null) return;
        const entry = files[key];
        const list = [entry];
        if (entry && Array.isArray(entry.sources)) list.push.apply(list, entry.sources);
        list.forEach((cand) => {
          const url = mediaUrl(cand);
          const height = cand && cand.height ? Number(cand.height) || 0 : 0;
          addCandidate(url, score, height, lower === "source" || lower === "original" ? "Original" : "HD");
        });
      });
      if (item.source) addCandidate(mediaUrl(item.source), 1000000, 0, "Original");
      if (item.full) addCandidate(mediaUrl(item.full), 900000, 0, "HD");

      const sources = item.videoSources || item.video_sources;
      if (sources) {
        const entries = Array.isArray(sources)
          ? sources.map((entry) => ({ key: String((entry && entry.height) || ""), value: entry }))
          : Object.keys(sources).map((key) => ({ key: key, value: sources[key] }));
        entries.forEach((entry) => {
          const key = String(entry.key || "").trim();
          const url = mediaUrl(entry.value);
          if (!url) return;
          if (/source|original/i.test(key)) {
            addCandidate(url, 1000000, 0, "Original");
          } else if (/^\d+$/.test(key)) {
            const h = Number(key);
            addCandidate(url, h, h, h + "p");
          } else if (entry.value && entry.value.height) {
            const h = Number(entry.value.height) || 1;
            addCandidate(url, h, h, h + "p");
          } else {
            addCandidate(url, 1, 0, "");
          }
        });
      }
    }

    if (fallbackVideoUrl) {
      addCandidate(fallbackVideoUrl, 500, 0, "Directo");
    }

    // Deduplicate by normalized URL keeping highest rank
    const byUrl = new Map();
    candidates.forEach((cand) => {
      const key = normalizeUrl(cand.url);
      const prev = byUrl.get(key);
      if (!prev || cand.rank > prev.rank) {
        byUrl.set(key, cand);
      }
    });

    const sorted = Array.from(byUrl.values()).sort((a, b) => b.rank - a.rank);
    if (!sorted.length) return [];

    const maxCand = sorted[0];
    const maxSub = maxCand.tag || (maxCand.height ? maxCand.height + "p" : "Original");
    const options = [
      {
        id: "max",
        label: "Máxima calidad",
        sub: maxSub,
        qualityLabel: maxCand.height ? maxCand.height + "p" : "max",
        url: maxCand.url,
      },
    ];

    const exact720 = sorted.find((c) => c.height === 720 || c.tag === "720p");
    if (exact720 && normalizeUrl(exact720.url) !== normalizeUrl(maxCand.url)) {
      options.push({
        id: "720p",
        label: "720p",
        sub: "HD",
        qualityLabel: "720p",
        url: exact720.url,
      });
    } else if (!exact720) {
      // If there's another lower resolution <= 720p different from max, expose it as secondary option
      const lower = sorted.find(
        (c) => c.height > 0 && c.height <= 720 && normalizeUrl(c.url) !== normalizeUrl(maxCand.url)
      );
      if (lower) {
        options.push({
          id: lower.height + "p",
          label: lower.height + "p",
          sub: "Ligero",
          qualityLabel: lower.height + "p",
          url: lower.url,
        });
      }
    }

    return options;
  }

  function extractBestPhotoUrl(item, fallbackImgUrl) {
    let best = "";
    let rank = -1;
    const consider = (url, score) => {
      if (!isDirectOnlyFansUrl(url) || isVideoUrl(url)) return;
      if (score > rank) {
        best = url;
        rank = score;
      }
    };
    if (item) {
      const files = item.files || {};
      const named = { source: 1000000, original: 1000000, full: 900000 };
      Object.keys(files).forEach((key) => {
        const score = named[String(key).toLowerCase()];
        if (score == null) return;
        consider(mediaUrl(files[key]), score);
      });
      if (item.source) consider(mediaUrl(item.source), 1000000);
      if (item.full) consider(mediaUrl(item.full), 900000);
    }
    if (fallbackImgUrl) consider(fallbackImgUrl, 500);
    return best;
  }

  function itemHasDrmMarkers(item, videoNode) {
    if (item) {
      const files = item.files || {};
      if (files.drm) return true;
      const urls = allUrlsOfItem(item);
      if (urls.some((u) => /\.(mpd|m3u8)(\?|$)/i.test(u) || /\/drm\//i.test(u))) {
        return true;
      }
    }
    if (videoNode) {
      const src = videoNode.currentSrc || videoNode.src || "";
      if (src.indexOf("blob:") === 0 || /\.(mpd|m3u8)(\?|$)/i.test(src)) {
        return true;
      }
      const sources = videoNode.querySelectorAll ? videoNode.querySelectorAll("source") : [];
      for (let i = 0; i < sources.length; i += 1) {
        const s = sources[i].src || "";
        if (s.indexOf("blob:") === 0 || /\.(mpd|m3u8)(\?|$)/i.test(s)) return true;
      }
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findCenteredLargeMedia(scope) {
    const root = scope || document;
    const vx = window.innerWidth / 2;
    const vy = window.innerHeight / 2;
    const nodes = Array.from(root.querySelectorAll("video, img"));
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!isElementVisible(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 220 || rect.height < 220) continue;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dist = Math.hypot(cx - vx, cy - vy);
      if (dist > Math.max(window.innerWidth, window.innerHeight) * 0.45) continue;
      const score = rect.width * rect.height - dist * 30;
      if (score > bestScore) {
        bestScore = score;
        best = node;
      }
    }
    return best;
  }

  function findOpenViewerRoot() {
    const selectors = [
      ".pswp--open",
      ".pswp[aria-hidden='false']",
      ".b-photoswipe",
      "[class*='photoswipe']",
      "[class*='MediaViewer']",
      "[class*='lightbox']",
      "[class*='modal']",
      "[role='dialog']",
      ".b-popup",
    ];
    for (let i = 0; i < selectors.length; i += 1) {
      const nodes = document.querySelectorAll(selectors[i]);
      for (let j = 0; j < nodes.length; j += 1) {
        const node = nodes[j];
        if (!isElementVisible(node)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width >= window.innerWidth * 0.55 && rect.height >= window.innerHeight * 0.55) {
          if (node.querySelector("img, video")) return node;
        }
      }
    }

    // Fallback: detect open viewer via bottom-left "Etiquetas" pill + centered large media
    const anchor = findAnchorButton(document);
    if (anchor) {
      const media = findCenteredLargeMedia(document);
      if (media) {
        let ancestor = anchor.parentElement;
        while (ancestor && ancestor !== document.body) {
          if (ancestor.contains(media)) return ancestor;
          ancestor = ancestor.parentElement;
        }
        return document.body;
      }
    }
    return null;
  }

  function findActiveSlide(viewerRoot) {
    const scope = viewerRoot || document;
    const vx = window.innerWidth / 2;
    const vy = window.innerHeight / 2;

    // 1. PhotoSwipe slides: pick the visible slide closest to viewport center
    const pswpSlides = Array.from(scope.querySelectorAll(".pswp__item"));
    let bestSlide = null;
    let bestDist = Infinity;
    pswpSlides.forEach((slide) => {
      if (slide.getAttribute("aria-hidden") === "true") return;
      const rect = slide.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return;
      if (rect.right <= 20 || rect.left >= window.innerWidth - 20) return;
      const cx = rect.left + rect.width / 2;
      const dist = Math.abs(cx - vx);
      if (dist < bestDist && slide.querySelector("img, video")) {
        bestDist = dist;
        bestSlide = slide;
      }
    });
    if (bestSlide) return bestSlide;

    // 2. Swiper active slide
    const swiperActive = scope.querySelector(
      ".swiper-slide-active, [class*='swiper-slide-active'], [class*='carousel-item'].active"
    );
    if (swiperActive && isElementVisible(swiperActive) && swiperActive.querySelector("img, video")) {
      return swiperActive;
    }

    // 3. Fallback to viewerRoot itself
    return viewerRoot;
  }

  function resolveCurrentViewerMedia(viewerRoot) {
    const slide = findActiveSlide(viewerRoot);
    if (!slide) return null;

    const vx = window.innerWidth / 2;
    const vy = window.innerHeight / 2;

    const pickCentered = (selector) => {
      const nodes = Array.from(slide.querySelectorAll(selector));
      let best = null;
      let bestScore = -1;
      nodes.forEach((node) => {
        if (!isElementVisible(node)) return;
        const rect = node.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 120) return;
        const area = rect.width * rect.height;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const score = area - Math.hypot(cx - vx, cy - vy) * 20;
        if (score > bestScore) {
          bestScore = score;
          best = node;
        }
      });
      return best;
    };

    const videoNode = pickCentered("video");
    const imgNode = pickCentered("img");

    // Gather candidate IDs & URLs from DOM to match API metadata
    let matchedItem = null;
    let cursor = videoNode || imgNode || slide;
    for (let depth = 0; depth < 8 && cursor; depth += 1) {
      const id = mediaIdFromNode(cursor);
      const store = getMediaStore();
      if (id && store[id]) {
        matchedItem = store[id];
        break;
      }
      cursor = cursor.parentElement;
    }

    const candidateUrls = [];
    if (videoNode) {
      if (videoNode.currentSrc) candidateUrls.push(videoNode.currentSrc);
      if (videoNode.src) candidateUrls.push(videoNode.src);
      if (videoNode.poster) candidateUrls.push(videoNode.poster);
      const sources = videoNode.querySelectorAll("source");
      sources.forEach((s) => {
        if (s.src) candidateUrls.push(s.src);
      });
    }
    if (imgNode) {
      if (imgNode.currentSrc) candidateUrls.push(imgNode.currentSrc);
      if (imgNode.src) candidateUrls.push(imgNode.src);
    }

    if (!matchedItem) {
      matchedItem = findStoredItemByUrls(candidateUrls);
    }

    const isVideo =
      !!videoNode ||
      (matchedItem && String(matchedItem.type || "").toLowerCase() === "video");

    const mediaId =
      (matchedItem && matchedItem.id != null ? String(matchedItem.id) : "") ||
      mediaIdFromNode(slide) ||
      String(Date.now());

    if (isVideo) {
      let directVideoSrc = "";
      if (videoNode) {
        const directCandidates = [videoNode.currentSrc, videoNode.src];
        videoNode.querySelectorAll("source").forEach((s) => directCandidates.push(s.src));
        directVideoSrc =
          directCandidates.find((u) => isDirectOnlyFansUrl(u) && !isImageUrl(u)) || "";
      }

      const options = extractVideoQualities(matchedItem, directVideoSrc);
      if (options.length > 0) {
        return {
          key: "video:" + mediaId + ":" + options[0].url,
          id: mediaId,
          kind: "video",
          isDrm: false,
          options: options,
        };
      }

      const drm = itemHasDrmMarkers(matchedItem, videoNode);
      return {
        key: "video-drm:" + mediaId + ":" + (drm ? "1" : "0"),
        id: mediaId,
        kind: "video",
        isDrm: drm,
        options: [],
      };
    }

    if (imgNode || (matchedItem && matchedItem.type !== "video")) {
      const imgUrl = imgNode ? imgNode.currentSrc || imgNode.src || "" : "";
      const bestPhoto = extractBestPhotoUrl(matchedItem, imgUrl);
      if (bestPhoto) {
        return {
          key: "photo:" + mediaId + ":" + bestPhoto,
          id: mediaId,
          kind: "photo",
          isDrm: false,
          options: [
            {
              id: "max",
              label: "Máxima calidad",
              sub: "Original",
              qualityLabel: "max",
              url: bestPhoto,
            },
          ],
        };
      }
    }

    return null;
  }

  function findAnchorButton(viewerRoot) {
    const scope = viewerRoot || document;
    const minTop = window.innerHeight - 150;
    const maxLeft = window.innerWidth * 0.65;
    let labelsBtn = null;
    let dotsBtn = null;

    const candidates = Array.from(
      scope.querySelectorAll("button, a, [role='button'], [class*='btn'], [class*='button']")
    );

    for (let i = 0; i < candidates.length; i += 1) {
      const btn = candidates[i];
      if (btn.closest && btn.closest("#" + WRAP_ID)) continue;
      if (!isElementVisible(btn)) continue;
      const rect = btn.getBoundingClientRect();
      if (rect.bottom < minTop || rect.left > maxLeft || rect.height > 72) continue;

      const text = String(btn.textContent || "").trim();
      if (/^(etiquetas|labels?|tags?)$/i.test(text)) {
        labelsBtn = btn;
        break;
      }

      if (!dotsBtn) {
        const aria = String(
          btn.getAttribute("aria-label") ||
            btn.getAttribute("title") ||
            btn.getAttribute("at-attr") ||
            btn.className ||
            ""
        ).toLowerCase();
        const useEl = btn.querySelector && btn.querySelector("svg use");
        const href = useEl
          ? String(useEl.getAttribute("href") || useEl.getAttribute("xlink:href") || "").toLowerCase()
          : "";
        if (
          text === "..." ||
          text === "•••" ||
          href.indexOf("more") !== -1 ||
          href.indexOf("dots") !== -1 ||
          aria.indexOf("more") !== -1 ||
          aria.indexOf("menu") !== -1 ||
          aria.indexOf("opciones") !== -1
        ) {
          dotsBtn = btn;
        }
      }
    }

    return labelsBtn || dotsBtn || null;
  }

  function showToast(text, tone) {
    const toast = document.getElementById(TOAST_ID);
    if (!toast) return;
    toast.textContent = text;
    toast.classList.remove("cf-mdl-warn", "cf-mdl-err", "cf-mdl-visible");
    if (tone === "warn") toast.classList.add("cf-mdl-warn");
    if (tone === "err") toast.classList.add("cf-mdl-err");
    toast.classList.add("cf-mdl-visible");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      toast.classList.remove("cf-mdl-visible");
    }, 3400);
  }

  function setMenuOpen(open) {
    state.menuOpen = !!open;
    const menu = document.getElementById(MENU_ID);
    if (menu) menu.classList.toggle("cf-mdl-open", state.menuOpen);
  }

  function renderButtonState(statusMode) {
    const wrap = document.getElementById(WRAP_ID);
    if (!wrap) return;
    const btn = wrap.querySelector(".cf-mdl-btn");
    const menu = document.getElementById(MENU_ID);
    if (!btn || !menu) return;

    const resolved = state.resolved;
    btn.classList.remove("cf-mdl-drm", "cf-mdl-busy", "cf-mdl-ok");

    if (state.busy || statusMode === "busy") {
      btn.classList.add("cf-mdl-busy");
      btn.innerHTML = svgSpinner() + "<span>Descargando…</span>";
      btn.title = "Descargando archivo…";
      return;
    }

    if (statusMode === "ok") {
      btn.classList.add("cf-mdl-ok");
      btn.innerHTML = svgCheck() + "<span>Guardado</span>";
      return;
    }

    if (!resolved) {
      btn.innerHTML = svgDownload() + "<span>Descargar</span>";
      btn.title = "Descargar media";
      return;
    }

    if (resolved.isDrm || !resolved.options.length) {
      btn.classList.add("cf-mdl-drm");
      btn.innerHTML = svgLock() + "<span>DRM</span>";
      btn.title = resolved.isDrm
        ? "Este video está protegido por DRM y no se puede descargar"
        : "No se encontró un archivo descargable directo";
      menu.innerHTML = "";
      setMenuOpen(false);
      return;
    }

    const hasMenu = resolved.kind === "video" && resolved.options.length > 1;
    btn.innerHTML =
      svgDownload() +
      "<span>Descargar</span>" +
      (hasMenu ? svgCaret() : "");
    btn.title =
      resolved.kind === "video"
        ? "Descargar video (elige máxima calidad o 720p)"
        : "Descargar foto en máxima calidad";

    if (hasMenu) {
      menu.innerHTML = '<div class="cf-mdl-menu-title">Calidad de video</div>';
      resolved.options.forEach((opt) => {
        const itemBtn = document.createElement("button");
        itemBtn.type = "button";
        itemBtn.className = "cf-mdl-opt";
        itemBtn.innerHTML =
          "<span>" +
          opt.label +
          "</span>" +
          (opt.sub ? '<span class="cf-mdl-opt-sub">' + opt.sub + "</span>" : "");
        itemBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        itemBtn.addEventListener("mousedown", (e) => e.stopPropagation());
        itemBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          setMenuOpen(false);
          triggerDownload(resolved, opt);
        });
        menu.appendChild(itemBtn);
      });
    } else {
      menu.innerHTML = "";
      setMenuOpen(false);
    }
  }

  async function triggerDownload(resolved, option) {
    if (state.busy || !resolved || !option || !option.url) return;
    state.busy = true;
    renderButtonState("busy");
    try {
      const result = await invoke("download_viewer_media", {
        file: {
          id: String(resolved.id || "media"),
          kind: String(resolved.kind || "photo"),
          url: String(option.url),
          qualityLabel: option.qualityLabel || null,
        },
      });
      state.busy = false;
      renderButtonState("ok");
      const name = (result && result.fileName) || "archivo";
      showToast("Guardado: " + name, "ok");
      if (state.statusTimer) clearTimeout(state.statusTimer);
      state.statusTimer = setTimeout(() => {
        renderButtonState();
      }, 2400);
    } catch (err) {
      state.busy = false;
      renderButtonState();
      const msg = String((err && (err.message || err)) || "No se pudo descargar");
      if (msg.toLowerCase().indexOf("cancelada") !== -1) {
        return;
      }
      showToast(msg, msg.toLowerCase().indexOf("drm") !== -1 ? "warn" : "err");
    }
  }

  function createWrapper() {
    const wrap = document.createElement("div");
    wrap.id = WRAP_ID;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cf-mdl-btn";

    const menu = document.createElement("div");
    menu.id = MENU_ID;

    const toast = document.createElement("div");
    toast.id = TOAST_ID;

    const stop = (e) => e.stopPropagation();
    wrap.addEventListener("pointerdown", stop);
    wrap.addEventListener("mousedown", stop);
    wrap.addEventListener("touchstart", stop, { passive: true });

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.busy) return;

      // Re-resolve right on click in case user just swiped slides
      const viewerRoot = findOpenViewerRoot();
      if (viewerRoot) {
        state.resolved = resolveCurrentViewerMedia(viewerRoot);
      }

      const resolved = state.resolved;
      if (!resolved) {
        showToast("No se detectó media descargable en el visor", "warn");
        return;
      }
      if (resolved.isDrm) {
        showToast("Este video está protegido por DRM y no se puede descargar", "warn");
        return;
      }
      if (!resolved.options.length) {
        showToast("No hay un archivo directo disponible para este elemento", "warn");
        return;
      }

      if (resolved.kind === "video" && resolved.options.length > 1) {
        renderButtonState();
        setMenuOpen(!state.menuOpen);
        return;
      }

      setMenuOpen(false);
      triggerDownload(resolved, resolved.options[0]);
    });

    wrap.appendChild(menu);
    wrap.appendChild(toast);
    wrap.appendChild(btn);
    return wrap;
  }

  function removeWrapper() {
    const existing = document.getElementById(WRAP_ID);
    if (existing) existing.remove();
    state.menuOpen = false;
    state.lastTargetKey = "";
    state.resolved = null;
  }

  function syncViewerButton() {
    refreshPermission(false);
    if (!state.allowed) {
      if (document.getElementById(WRAP_ID)) removeWrapper();
      return;
    }

    const viewerRoot = findOpenViewerRoot();
    if (!viewerRoot) {
      if (document.getElementById(WRAP_ID)) removeWrapper();
      return;
    }

    ensureStyles();
    const anchor = findAnchorButton(viewerRoot);
    let wrap = document.getElementById(WRAP_ID);
    if (!wrap) {
      wrap = createWrapper();
    }

    if (anchor && anchor.parentElement) {
      wrap.classList.remove("cf-mdl-floating");
      if (wrap.previousElementSibling !== anchor) {
        anchor.insertAdjacentElement("afterend", wrap);
      }
    } else {
      wrap.classList.add("cf-mdl-floating");
      if (wrap.parentElement !== viewerRoot) {
        viewerRoot.appendChild(wrap);
      }
    }

    if (!state.busy) {
      const resolved = resolveCurrentViewerMedia(viewerRoot);
      const nextKey = resolved ? resolved.key : "none";
      if (nextKey !== state.lastTargetKey) {
        state.lastTargetKey = nextKey;
        state.resolved = resolved;
        setMenuOpen(false);
        renderButtonState();
      }
    }
  }

  document.addEventListener("click", (e) => {
    if (!state.menuOpen) return;
    const wrap = document.getElementById(WRAP_ID);
    if (wrap && !wrap.contains(e.target)) {
      setMenuOpen(false);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.menuOpen) {
      setMenuOpen(false);
    }
  });

  window.__CF_SYNC_MEDIA_DOWNLOAD = syncViewerButton;

  setInterval(() => {
    try {
      syncViewerButton();
    } catch (_) {}
  }, 450);
})();
