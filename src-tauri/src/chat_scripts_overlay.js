(function () {
  if (window.__CF_SCRIPTS_OVERLAY_INSTALLED) return;
  window.__CF_SCRIPTS_OVERLAY_INSTALLED = true;

  const STYLE_ID = "cf-scripts-overlay-styles";
  const DOCK_ID = "cf-scripts-dock";
  const POPOVER_ID = "cf-scripts-popover";
  const STAGED_ID = "cf-scripts-staged-tray";

  const state = {
    open: false,
    loading: false,
    error: "",
    folders: [],
    scripts: [],
    sentIds: new Set(),
    canManage: false,
    selectedFolderId: "__all__",
    search: "",
    hideSent: false,
    loadedFanId: "",
    lastLoadedAt: 0,
    editorMode: null, // null | "script" | "folder"
    editingScript: null,
    editingFolder: null,
    saving: false,
    sendingId: null,
    sendingStaged: false,
    staged: null, // { scriptId, fanId, price, mediaItems }
    editorDraft: null, // { folderId, title, body, price, mediaItems }
    vaultOpen: false,
    vaultFolderId: "",
    vaultKind: "all",
    vaultItems: [],
    vaultOffset: 0,
    vaultHasMore: false,
    vaultLoading: false,
    vaultError: "",
  };

  function getHelpers() {
    return window.__CF_SCRIPTS_BRIDGE || null;
  }

  function currentFanId() {
    const match = location.pathname.match(/\/my\/chats\/chat\/u?(\d+)/i);
    return match && match[1] ? String(match[1]) : "";
  }

  function invoke(cmd, args) {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {
      return Promise.reject(new Error("Puente Tauri no disponible"));
    }
    return internals.invoke(cmd, args || {});
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${DOCK_ID} {
        position: relative;
        display: inline-flex;
        align-items: center;
        flex: 0 0 auto;
        margin: 0 6px 0 0;
        z-index: 25;
      }
      #${DOCK_ID} .cf-sp-trigger {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 32px;
        padding: 0 11px;
        border-radius: 8px;
        border: 1px solid rgba(59, 130, 246, 0.35);
        background: rgba(59, 130, 246, 0.14);
        color: #2563eb;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
        white-space: nowrap;
      }
      #${DOCK_ID} .cf-sp-trigger:hover {
        background: rgba(59, 130, 246, 0.24);
        border-color: rgba(59, 130, 246, 0.55);
      }
      #${DOCK_ID} .cf-sp-trigger.cf-sp-active {
        background: #2563eb;
        color: #ffffff;
        border-color: #2563eb;
      }
      #${DOCK_ID}.cf-sp-dark .cf-sp-trigger {
        background: rgba(59, 130, 246, 0.2);
        color: #93c5fd;
        border-color: rgba(147, 197, 253, 0.3);
      }
      #${DOCK_ID}.cf-sp-dark .cf-sp-trigger:hover {
        background: rgba(59, 130, 246, 0.32);
        color: #ffffff;
      }
      #${DOCK_ID}.cf-sp-dark .cf-sp-trigger.cf-sp-active {
        background: #2563eb;
        color: #ffffff;
        border-color: #3b82f6;
      }
      #${POPOVER_ID} {
        position: fixed;
        z-index: 2147483000;
        width: min(600px, calc(100vw - 24px));
        height: min(410px, calc(100vh - 110px));
        border-radius: 14px;
        background: #181a20;
        color: #f3f4f6;
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
        display: none;
        flex-direction: column;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        line-height: 1.4;
        box-sizing: border-box;
      }
      #${POPOVER_ID} *, #${POPOVER_ID} *::before, #${POPOVER_ID} *::after {
        box-sizing: border-box;
      }
      #${POPOVER_ID}.cf-sp-light {
        background: #ffffff;
        color: #0f172a;
        border: 1px solid #e2e8f0;
        box-shadow: 0 20px 50px rgba(15, 23, 42, 0.18);
      }
      #${POPOVER_ID}.cf-sp-open {
        display: flex;
      }
      #${POPOVER_ID} .cf-sp-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        flex-shrink: 0;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-header {
        border-bottom-color: #e2e8f0;
      }
      #${POPOVER_ID} .cf-sp-search-wrap {
        position: relative;
        flex: 1;
        min-width: 0;
      }
      #${POPOVER_ID} .cf-sp-search {
        width: 100%;
        height: 32px;
        padding: 0 10px 0 30px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.06);
        color: inherit;
        font-size: 12.5px;
        outline: none;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-search {
        border-color: #cbd5e1;
        background: #f8fafc;
      }
      #${POPOVER_ID} .cf-sp-search:focus {
        border-color: #3b82f6;
      }
      #${POPOVER_ID} .cf-sp-search-ico {
        position: absolute;
        left: 9px;
        top: 50%;
        transform: translateY(-50%);
        opacity: 0.55;
        pointer-events: none;
        font-size: 13px;
      }
      #${POPOVER_ID} .cf-sp-toggle-label {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        color: #9ca3af;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-toggle-label {
        color: #475569;
      }
      #${POPOVER_ID} .cf-sp-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 30px;
        min-width: 30px;
        padding: 0 8px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.06);
        color: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-icon-btn {
        border-color: #e2e8f0;
        background: #f1f5f9;
      }
      #${POPOVER_ID} .cf-sp-icon-btn:hover {
        background: rgba(59, 130, 246, 0.2);
        border-color: rgba(59, 130, 246, 0.45);
      }
      #${POPOVER_ID} .cf-sp-body {
        display: flex;
        flex: 1;
        min-height: 0;
        overflow: hidden;
      }
      #${POPOVER_ID} .cf-sp-folders {
        width: 175px;
        flex-shrink: 0;
        border-right: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        flex-direction: column;
        min-height: 0;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-folders {
        border-right-color: #e2e8f0;
        background: #f8fafc;
      }
      #${POPOVER_ID} .cf-sp-col-title {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 10px 6px;
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: #9ca3af;
        flex-shrink: 0;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-col-title {
        color: #64748b;
      }
      #${POPOVER_ID} .cf-sp-folder-list {
        flex: 1;
        overflow-y: auto;
        padding: 0 6px 8px;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      #${POPOVER_ID} .cf-sp-folder-item {
        display: flex;
        align-items: center;
        gap: 6px;
        width: 100%;
        padding: 7px 8px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: inherit;
        font-size: 12.5px;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
      }
      #${POPOVER_ID} .cf-sp-folder-item:hover {
        background: rgba(255, 255, 255, 0.07);
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-folder-item:hover {
        background: #e2e8f0;
      }
      #${POPOVER_ID} .cf-sp-folder-item.cf-sp-selected {
        background: rgba(59, 130, 246, 0.22);
        color: #93c5fd;
        font-weight: 600;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-folder-item.cf-sp-selected {
        background: #dbeafe;
        color: #1d4ed8;
      }
      #${POPOVER_ID} .cf-sp-folder-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${POPOVER_ID} .cf-sp-count {
        font-size: 11px;
        font-weight: 600;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.1);
        color: #d1d5db;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-count {
        background: #e2e8f0;
        color: #475569;
      }
      #${POPOVER_ID} .cf-sp-scripts {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        min-height: 0;
      }
      #${POPOVER_ID} .cf-sp-script-list {
        flex: 1;
        overflow-y: auto;
        padding: 4px 10px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      #${POPOVER_ID} .cf-sp-card {
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.03);
        padding: 9px 10px;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-card {
        border-color: #e2e8f0;
        background: #f8fafc;
      }
      #${POPOVER_ID} .cf-sp-card:hover {
        border-color: rgba(59, 130, 246, 0.45);
        background: rgba(59, 130, 246, 0.07);
      }
      #${POPOVER_ID} .cf-sp-card-top {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-bottom: 4px;
      }
      #${POPOVER_ID} .cf-sp-idx {
        font-size: 11px;
        font-weight: 700;
        color: #9ca3af;
        min-width: 16px;
      }
      #${POPOVER_ID} .cf-sp-card-title {
        font-weight: 700;
        font-size: 12.5px;
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${POPOVER_ID} .cf-sp-sent-badge {
        font-size: 10.5px;
        font-weight: 700;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.18);
        color: #34d399;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-sent-badge {
        background: #dcfce7;
        color: #15803d;
      }
      #${POPOVER_ID} .cf-sp-card-body {
        font-size: 12.5px;
        color: #d1d5db;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 76px;
        overflow: hidden;
        margin-bottom: 8px;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-card-body {
        color: #334155;
      }
      #${POPOVER_ID} .cf-sp-card-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 6px;
      }
      #${POPOVER_ID} .cf-sp-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 28px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.08);
        color: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-btn {
        border-color: #cbd5e1;
        background: #ffffff;
        color: #0f172a;
      }
      #${POPOVER_ID} .cf-sp-btn:hover {
        background: rgba(255, 255, 255, 0.16);
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-btn:hover {
        background: #f1f5f9;
      }
      #${POPOVER_ID} .cf-sp-btn-primary {
        border-color: #2563eb;
        background: #2563eb;
        color: #ffffff !important;
      }
      #${POPOVER_ID} .cf-sp-btn-primary:hover {
        background: #1d4ed8;
        border-color: #1d4ed8;
      }
      #${POPOVER_ID} .cf-sp-btn-ghost {
        border-color: transparent;
        background: transparent;
        padding: 0 6px;
        opacity: 0.75;
      }
      #${POPOVER_ID} .cf-sp-btn-ghost:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.08);
      }
      #${POPOVER_ID} .cf-sp-empty {
        padding: 28px 16px;
        text-align: center;
        color: #9ca3af;
        font-size: 12.5px;
      }
      #${POPOVER_ID} .cf-sp-editor {
        padding: 12px;
        display: flex;
        flex-direction: column;
        gap: 9px;
        flex: 1;
        overflow-y: auto;
      }
      #${POPOVER_ID} .cf-sp-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      #${POPOVER_ID} .cf-sp-field label {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        color: #9ca3af;
      }
      #${POPOVER_ID} .cf-sp-input, #${POPOVER_ID} .cf-sp-textarea, #${POPOVER_ID} .cf-sp-select {
        width: 100%;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.06);
        color: inherit;
        padding: 7px 10px;
        font-family: inherit;
        font-size: 12.5px;
        outline: none;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-input,
      #${POPOVER_ID}.cf-sp-light .cf-sp-textarea,
      #${POPOVER_ID}.cf-sp-light .cf-sp-select {
        border-color: #cbd5e1;
        background: #f8fafc;
      }
      #${POPOVER_ID} .cf-sp-textarea {
        min-height: 110px;
        resize: vertical;
      }
      #${POPOVER_ID} .cf-sp-footer-hint {
        padding: 5px 12px;
        font-size: 11px;
        color: #9ca3af;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-shrink: 0;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-footer-hint {
        border-top-color: #e2e8f0;
        color: #64748b;
      }
      #${POPOVER_ID} .cf-sp-meta-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        margin-top: 6px;
      }
      #${POPOVER_ID} .cf-sp-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 7px;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 600;
        background: rgba(255, 255, 255, 0.08);
        color: #d1d5db;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-pill {
        background: #f1f5f9;
        color: #334155;
      }
      #${POPOVER_ID} .cf-sp-pill-price {
        background: rgba(16, 185, 129, 0.18);
        color: #34d399;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-pill-price {
        background: #dcfce7;
        color: #15803d;
      }
      #${POPOVER_ID} .cf-sp-pill-paid {
        background: rgba(59, 130, 246, 0.16);
        color: #93c5fd;
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-pill-paid {
        background: #dbeafe;
        color: #1d4ed8;
      }
      #${POPOVER_ID} .cf-sp-thumbs {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-top: 6px;
      }
      #${POPOVER_ID} .cf-sp-thumb {
        position: relative;
        width: 38px;
        height: 38px;
        border-radius: 6px;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.06);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 13px;
        color: #9ca3af;
      }
      #${POPOVER_ID} .cf-sp-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      #${POPOVER_ID} .cf-sp-thumb-vid {
        position: absolute;
        right: 2px;
        bottom: 2px;
        padding: 0 3px;
        border-radius: 3px;
        background: rgba(0, 0, 0, 0.78);
        color: #fff;
        font-size: 8px;
        font-weight: 700;
      }
      #${POPOVER_ID} .cf-sp-vault-box {
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 8px;
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: rgba(255, 255, 255, 0.03);
      }
      #${POPOVER_ID}.cf-sp-light .cf-sp-vault-box {
        border-color: #cbd5e1;
        background: #f8fafc;
      }
      #${POPOVER_ID} .cf-sp-vault-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        grid-auto-rows: 96px;
        gap: 8px;
        max-height: 240px;
        overflow-y: auto;
        padding: 2px;
      }
      #${POPOVER_ID} .cf-sp-vault-tile {
        position: relative;
        width: 100%;
        height: 96px;
        min-height: 96px;
        max-height: 96px;
        box-sizing: border-box;
        border-radius: 6px;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.06);
        cursor: pointer;
        padding: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #9ca3af;
      }
      #${POPOVER_ID} .cf-sp-vault-tile.cf-sp-selected {
        border: 2px solid #3b82f6;
      }
      #${POPOVER_ID} .cf-sp-vault-tile img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      #${POPOVER_ID} .cf-sp-vault-check {
        position: absolute;
        top: 3px;
        right: 3px;
        width: 16px;
        height: 16px;
        border-radius: 999px;
        background: #2563eb;
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      #${STAGED_ID} {
        position: fixed;
        z-index: 2147482990;
        background: #181a20;
        color: #f3f4f6;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        box-sizing: border-box;
      }
      #${STAGED_ID}.cf-sp-light {
        background: #ffffff;
        color: #0f172a;
        border-color: #cbd5e1;
      }
      #${STAGED_ID} .cf-st-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      #${STAGED_ID} .cf-st-price-group {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      #${STAGED_ID} .cf-st-price-input {
        width: 78px;
        height: 26px;
        padding: 0 8px;
        border-radius: 6px;
        border: 1px solid rgba(255, 255, 255, 0.18);
        background: rgba(255, 255, 255, 0.08);
        color: inherit;
        font-size: 12px;
        font-weight: 600;
        outline: none;
      }
      #${STAGED_ID}.cf-sp-light .cf-st-price-input {
        border-color: #cbd5e1;
        background: #f8fafc;
      }
      #${STAGED_ID} .cf-st-thumbs {
        display: flex;
        align-items: center;
        gap: 8px;
        overflow-x: auto;
        padding-bottom: 2px;
      }
      #${STAGED_ID} .cf-st-thumb {
        position: relative;
        flex: 0 0 auto;
        width: 56px;
        height: 56px;
        border-radius: 8px;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.15);
        background: rgba(255, 255, 255, 0.06);
        display: flex;
        align-items: center;
        justify-content: center;
        color: #9ca3af;
      }
      #${STAGED_ID} .cf-st-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      #${STAGED_ID} .cf-st-rm {
        position: absolute;
        top: 2px;
        right: 2px;
        width: 17px;
        height: 17px;
        border-radius: 999px;
        border: none;
        background: rgba(0, 0, 0, 0.78);
        color: #fff;
        font-size: 11px;
        line-height: 1;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      #${STAGED_ID} .cf-st-btn {
        height: 28px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.08);
        color: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      #${STAGED_ID} .cf-st-btn-primary {
        background: #2563eb;
        border-color: #2563eb;
        color: #ffffff;
      }
      #${STAGED_ID} .cf-st-btn-primary:disabled {
        opacity: 0.6;
        cursor: wait;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function applyTheme() {
    const helpers = getHelpers();
    const dark = helpers ? Boolean(helpers.isDark()) : true;
    const dock = document.getElementById(DOCK_ID);
    if (dock) {
      dock.classList.toggle("cf-sp-dark", dark);
    }
    const pop = document.getElementById(POPOVER_ID);
    if (pop) {
      pop.classList.toggle("cf-sp-light", !dark);
    }
  }

  function positionPopover() {
    const pop = document.getElementById(POPOVER_ID);
    if (!pop) return;
    const dock = document.getElementById(DOCK_ID);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(600, Math.max(320, vw - 24));
    const height = Math.min(410, Math.max(260, vh - 110));
    pop.style.width = width + "px";
    pop.style.height = height + "px";

    if (dock) {
      const rect = dock.getBoundingClientRect();
      let left = rect.left;
      if (left + width > vw - 12) left = vw - width - 12;
      if (left < 12) left = 12;
      let bottom = vh - rect.top + 10;
      if (bottom + height > vh - 12) {
        bottom = Math.max(12, vh - height - 12);
      }
      pop.style.left = Math.round(left) + "px";
      pop.style.bottom = Math.round(bottom) + "px";
      pop.style.top = "auto";
    } else {
      pop.style.left = Math.round(Math.max(12, (vw - width) / 2)) + "px";
      pop.style.bottom = "84px";
      pop.style.top = "auto";
    }
  }

  async function loadScripts(force) {
    const helpers = getHelpers();
    if (!helpers) return;
    const fanId = currentFanId();
    const now = Date.now();
    const cacheFresh = state.lastLoadedAt > 0 && now - state.lastLoadedAt < 300000;
    if (!force && cacheFresh) {
      if (state.loadedFanId === fanId) {
        return;
      }
      if (!fanId) {
        state.sentIds = new Set();
        state.loadedFanId = "";
        renderPopover();
        return;
      }
      try {
        const sentIds = await invoke("list_script_sends", {
          modelId: helpers.modelId,
          fanPlatformId: fanId,
        });
        state.sentIds = new Set(Array.isArray(sentIds) ? sentIds : []);
        state.loadedFanId = fanId;
        renderPopover();
        return;
      } catch (err) {
        // Fall through to full bundle fetch if lightweight sends lookup fails.
      }
    }
    state.loading = true;
    state.error = "";
    renderPopover();
    try {
      const bundle = await invoke("list_scripts_bundle", {
        modelId: helpers.modelId,
        fanPlatformId: fanId || null,
      });
      state.folders = Array.isArray(bundle && bundle.folders) ? bundle.folders : [];
      state.scripts = Array.isArray(bundle && bundle.scripts) ? bundle.scripts : [];
      state.sentIds = new Set(Array.isArray(bundle && bundle.sentScriptIds) ? bundle.sentScriptIds : []);
      state.canManage = Boolean(bundle && bundle.canManage);
      state.loadedFanId = fanId;
      state.lastLoadedAt = Date.now();
      if (
        state.selectedFolderId !== "__all__" &&
        !state.folders.some((f) => f.id === state.selectedFolderId)
      ) {
        state.selectedFolderId = "__all__";
      }
    } catch (err) {
      state.error = String((err && (err.message || err)) || "No se pudieron cargar los scripts");
    } finally {
      state.loading = false;
      renderPopover();
    }
  }

  function insertTextIntoComposer(text) {
    const helpers = getHelpers();
    if (!helpers) return false;
    const send = helpers.findSendButton();
    const target = send ? helpers.composerInput(send) : document.querySelector("[contenteditable='true'], textarea");
    if (!target) return false;
    target.focus();
    const isTextarea = target.tagName === "TEXTAREA" || target.tagName === "INPUT";
    if (isTextarea) {
      const start = typeof target.selectionStart === "number" ? target.selectionStart : target.value.length;
      const end = typeof target.selectionEnd === "number" ? target.selectionEnd : target.value.length;
      const before = target.value.slice(0, start);
      const after = target.value.slice(end);
      const nextValue = before + text + after;
      const proto = Object.getPrototypeOf(target);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, nextValue);
      else target.value = nextValue;
      const caret = start + text.length;
      try {
        target.setSelectionRange(caret, caret);
      } catch (e) {}
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (e) {
      inserted = false;
    }
    if (!inserted) {
      const existing = target.textContent || "";
      target.textContent = existing ? existing + text : text;
    }
    target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    return true;
  }

  function readComposerText() {
    const helpers = getHelpers();
    if (!helpers) return "";
    const send = helpers.findSendButton();
    const target = send ? helpers.composerInput(send) : document.querySelector("[contenteditable='true'], textarea");
    if (!target) return "";
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
      return String(target.value || "");
    }
    return String(target.textContent || "");
  }

  function clearComposerText() {
    const helpers = getHelpers();
    if (!helpers) return;
    const send = helpers.findSendButton();
    const target = send ? helpers.composerInput(send) : document.querySelector("[contenteditable='true'], textarea");
    if (!target) return;
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
      const proto = Object.getPrototypeOf(target);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, "");
      else target.value = "";
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      target.textContent = "";
      target.dispatchEvent(new InputEvent("input", { bubbles: true, data: "", inputType: "deleteContentBackward" }));
    }
  }

  function armPendingSend(scriptId, fanId, mediaItems, price, ttlMs) {
    const list = Array.isArray(mediaItems) ? mediaItems : [];
    const numPrice = price != null && Number(price) >= 3.99 ? Math.round(Number(price) * 100) / 100 : null;
    window.__CF_PENDING_SEND = {
      scriptId: scriptId || null,
      fanId: String(fanId || ""),
      mediaIds: list.map((m) => String(m.id)),
      price: numPrice,
      expiresAt: ttlMs ? Date.now() + ttlMs : 0,
    };
  }

  function clearPendingSend() {
    window.__CF_PENDING_SEND = null;
  }

  function removeStagedTray() {
    state.staged = null;
    state.sendingStaged = false;
    clearPendingSend();
    const el = document.getElementById(STAGED_ID);
    if (el) el.remove();
  }

  window.__CF_ON_PENDING_SEND_CONSUMED = (pending, targetFan) => {
    removeStagedTray();
    const helpers = getHelpers();
    const fan = String(targetFan || (pending && pending.fanId) || currentFanId() || "");
    if (pending && pending.scriptId && fan && helpers) {
      state.sentIds.add(pending.scriptId);
      invoke("mark_script_sent", {
        scriptId: pending.scriptId,
        modelId: helpers.modelId,
        fanPlatformId: fan,
      }).catch(() => {});
      if (state.open) renderPopover();
    }
  };

  function positionStagedTray() {
    const tray = document.getElementById(STAGED_ID);
    if (!tray) return;
    const dock = document.getElementById(DOCK_ID);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(560, Math.max(300, vw - 32));
    tray.style.width = width + "px";
    if (dock) {
      const rect = dock.getBoundingClientRect();
      let left = rect.left;
      if (left + width > vw - 12) left = vw - width - 12;
      if (left < 12) left = 12;
      const bottom = Math.max(68, vh - rect.top + 8);
      tray.style.left = Math.round(left) + "px";
      tray.style.bottom = Math.round(bottom) + "px";
    } else {
      tray.style.left = Math.round(Math.max(12, (vw - width) / 2)) + "px";
      tray.style.bottom = "80px";
    }
  }

  function renderStagedTray() {
    const fanId = currentFanId();
    if (!state.staged || !state.staged.mediaItems.length || (state.staged.fanId && fanId && state.staged.fanId !== fanId)) {
      removeStagedTray();
      return;
    }
    armPendingSend(
      state.staged.scriptId,
      fanId || state.staged.fanId,
      state.staged.mediaItems,
      state.staged.price,
      0,
    );
    ensureStyles();
    let tray = document.getElementById(STAGED_ID);
    if (!tray) {
      tray = document.createElement("div");
      tray.id = STAGED_ID;
      document.body.appendChild(tray);
    }
    const helpers = getHelpers();
    const dark = helpers ? Boolean(helpers.isDark()) : true;
    tray.classList.toggle("cf-sp-light", !dark);
    tray.innerHTML = "";

    const top = document.createElement("div");
    top.className = "cf-st-top";

    const priceGroup = document.createElement("div");
    priceGroup.className = "cf-st-price-group";
    const hasPrice = state.staged.price && Number(state.staged.price) > 0;
    const badge = document.createElement("span");
    badge.style.fontWeight = "600";
    badge.textContent = hasPrice
      ? "🔒 Medio de pago (" + state.staged.mediaItems.length + ")"
      : "🖼 Medio gratis (" + state.staged.mediaItems.length + ")";
    priceGroup.appendChild(badge);

    const dollar = document.createElement("span");
    dollar.textContent = "$";
    dollar.style.opacity = "0.75";
    priceGroup.appendChild(dollar);

    const priceInput = document.createElement("input");
    priceInput.type = "number";
    priceInput.min = "3.99";
    priceInput.step = "0.01";
    priceInput.className = "cf-st-price-input";
    priceInput.placeholder = "Gratis";
    priceInput.value = hasPrice ? String(state.staged.price) : "";
    priceInput.addEventListener("change", () => {
      const raw = priceInput.value.trim();
      if (!raw) {
        state.staged.price = null;
        renderStagedTray();
        return;
      }
      const val = parseFloat(raw);
      if (!Number.isFinite(val) || val <= 0) {
        state.staged.price = null;
      } else if (val < 3.99) {
        alert("El precio mínimo PPV es $3.99 (o déjalo vacío para enviarlo gratis).");
        priceInput.value = hasPrice ? String(state.staged.price) : "";
        return;
      } else {
        state.staged.price = Math.round(val * 100) / 100;
      }
      renderStagedTray();
    });
    priceGroup.appendChild(priceInput);
    top.appendChild(priceGroup);

    const rightActions = document.createElement("div");
    rightActions.style.cssText = "display:inline-flex;align-items:center;gap:6px;";

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "cf-st-btn";
    clearBtn.textContent = "Quitar";
    clearBtn.onclick = () => removeStagedTray();
    rightActions.appendChild(clearBtn);

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "cf-st-btn cf-st-btn-primary";
    sendBtn.disabled = state.sendingStaged;
    sendBtn.textContent = state.sendingStaged ? "Enviando..." : "Enviar con media ➤";
    sendBtn.onclick = () => {
      if (!state.staged || state.sendingStaged) return;
      const h = getHelpers();
      const activeFan = currentFanId() || state.staged.fanId;
      if (!h || !activeFan) return;
      const price = state.staged.price && Number(state.staged.price) >= 3.99 ? Number(state.staged.price) : null;
      state.sendingStaged = true;
      renderStagedTray();
      armPendingSend(state.staged.scriptId, activeFan, state.staged.mediaItems, price, 12000);
      if (!readComposerText().trim()) {
        insertTextIntoComposer("\u200B");
      }
      setTimeout(() => {
        const nativeSend = h.findSendButton();
        if (nativeSend && !nativeSend.disabled) {
          h.safeClick(nativeSend);
        } else {
          state.sendingStaged = false;
          renderStagedTray();
        }
      }, 80);
    };
    rightActions.appendChild(sendBtn);
    top.appendChild(rightActions);
    tray.appendChild(top);

    const thumbs = document.createElement("div");
    thumbs.className = "cf-st-thumbs";
    state.staged.mediaItems.forEach((media) => {
      const tile = document.createElement("div");
      tile.className = "cf-st-thumb";
      if (media.thumbUrl) {
        const img = document.createElement("img");
        img.src = media.thumbUrl;
        img.alt = "";
        tile.appendChild(img);
      } else {
        tile.textContent = media.kind === "video" ? "🎬" : "🖼";
      }
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "cf-st-rm";
      rm.textContent = "×";
      rm.title = "Quitar archivo";
      rm.onclick = () => {
        state.staged.mediaItems = state.staged.mediaItems.filter((m) => m.id !== media.id);
        renderStagedTray();
      };
      tile.appendChild(rm);
      thumbs.appendChild(tile);
    });
    tray.appendChild(thumbs);
    positionStagedTray();
  }

  async function sendScriptNow(script) {
    const helpers = getHelpers();
    if (!helpers) return;
    const fanId = currentFanId();
    const mediaList = Array.isArray(script.mediaItems) ? script.mediaItems : [];
    const hasPrice = script.price != null && Number(script.price) >= 3.99;

    if (mediaList.length > 0) {
      if (!fanId) {
        state.error = "Abre un chat con un fan para enviar este script.";
        renderPopover();
        return;
      }
      armPendingSend(
        script.id,
        fanId,
        mediaList,
        hasPrice ? Number(script.price) : null,
        12000,
      );
      clearComposerText();
      const ok = insertTextIntoComposer(script.body && script.body.trim() ? script.body : "\u200B");
      if (!ok) {
        clearPendingSend();
        return;
      }
      state.staged = null;
      const trayEl = document.getElementById(STAGED_ID);
      if (trayEl) trayEl.remove();
      closePopover();
      setTimeout(() => {
        const sendBtn = helpers.findSendButton();
        if (sendBtn && !sendBtn.disabled) {
          helpers.safeClick(sendBtn);
        }
      }, 100);
      return;
    }

    const ok = insertTextIntoComposer(script.body);
    if (!ok) return;
    closePopover();
    setTimeout(() => {
      const sendBtn = helpers.findSendButton();
      if (sendBtn && !sendBtn.disabled) {
        window.__CF_TEXT_SCRIPT = { fanId, expiresAt: Date.now() + 1500 };
        helpers.safeClick(sendBtn);
      }
      if (fanId) {
        state.sentIds.add(script.id);
        invoke("mark_script_sent", {
          scriptId: script.id,
          modelId: helpers.modelId,
          fanPlatformId: fanId,
        }).catch(() => {});
      }
    }, 90);
  }

  function insertScriptOnly(script) {
    if (script.body) {
      insertTextIntoComposer(script.body);
    }
    const mediaList = Array.isArray(script.mediaItems) ? script.mediaItems : [];
    if (mediaList.length > 0) {
      state.staged = {
        scriptId: script.id,
        fanId: currentFanId(),
        price: script.price != null && Number(script.price) > 0 ? Number(script.price) : null,
        mediaItems: mediaList.map((m) => ({ id: m.id, kind: m.kind, thumbUrl: m.thumbUrl || null })),
      };
      renderStagedTray();
    }
    closePopover();
  }

  function openPopover(focusSearch) {
    ensurePopover();
    state.open = true;
    state.editorMode = null;
    applyTheme();
    positionPopover();
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.classList.add("cf-sp-open");
    const trigger = document.querySelector(`#${DOCK_ID} .cf-sp-trigger`);
    if (trigger) trigger.classList.add("cf-sp-active");
    renderPopover();
    void loadScripts(true);
    if (focusSearch) {
      setTimeout(() => {
        const input = document.querySelector(`#${POPOVER_ID} .cf-sp-search`);
        if (input) input.focus();
      }, 30);
    }
  }

  function closePopover() {
    state.open = false;
    state.editorMode = null;
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.classList.remove("cf-sp-open");
    const trigger = document.querySelector(`#${DOCK_ID} .cf-sp-trigger`);
    if (trigger) trigger.classList.remove("cf-sp-active");
  }

  function togglePopover(focusSearch) {
    if (state.open) closePopover();
    else openPopover(focusSearch);
  }

  function ensurePopover() {
    let pop = document.getElementById(POPOVER_ID);
    if (pop) return pop;
    pop = document.createElement("div");
    pop.id = POPOVER_ID;
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Plantillas de scripts");
    pop.addEventListener("mousedown", (event) => {
      event.stopPropagation();
    });
    document.body.appendChild(pop);
    return pop;
  }

  function filteredScripts() {
    const q = state.search.trim().toLowerCase();
    const folderNameById = new Map();
    for (const f of state.folders) folderNameById.set(f.id, (f.name || "").toLowerCase());
    return state.scripts.filter((item) => {
      if (state.selectedFolderId !== "__all__" && item.folderId !== state.selectedFolderId) {
        return false;
      }
      if (state.hideSent && state.sentIds.has(item.id)) {
        return false;
      }
      if (!q) return true;
      const inTitle = (item.title || "").toLowerCase().includes(q);
      const inBody = (item.body || "").toLowerCase().includes(q);
      const inFolder = (folderNameById.get(item.folderId) || "").includes(q);
      return inTitle || inBody || inFolder;
    });
  }

  function countForFolder(folderId) {
    return state.scripts.filter((item) => {
      if (folderId !== "__all__" && item.folderId !== folderId) return false;
      if (state.hideSent && state.sentIds.has(item.id)) return false;
      return true;
    }).length;
  }

  function renderEditor(pop) {
    const helpers = getHelpers();
    const wrap = document.createElement("div");
    wrap.className = "cf-sp-editor";

    if (state.editorMode === "folder") {
      const isEdit = Boolean(state.editingFolder);
      const title = document.createElement("div");
      title.style.cssText = "font-weight:700;font-size:14px;";
      title.textContent = isEdit ? "Editar carpeta" : "Nueva carpeta";
      wrap.appendChild(title);

      const field = document.createElement("div");
      field.className = "cf-sp-field";
      const lbl = document.createElement("label");
      lbl.textContent = "Nombre de la carpeta";
      const input = document.createElement("input");
      input.className = "cf-sp-input";
      input.placeholder = "Ej: PACKS, SEXTINGS, VIP...";
      input.value = isEdit ? state.editingFolder.name : "";
      field.appendChild(lbl);
      field.appendChild(input);
      wrap.appendChild(field);

      const scopeField = document.createElement("div");
      scopeField.className = "cf-sp-field";
      const scopeLbl = document.createElement("label");
      scopeLbl.textContent = "Alcance";
      const select = document.createElement("select");
      select.className = "cf-sp-select";
      const optAll = document.createElement("option");
      optAll.value = "";
      optAll.textContent = "Todas las modelos (Global)";
      const optModel = document.createElement("option");
      optModel.value = helpers ? helpers.modelId : "";
      optModel.textContent = "Solo esta modelo";
      select.appendChild(optAll);
      select.appendChild(optModel);
      select.value = isEdit && state.editingFolder.modelId ? state.editingFolder.modelId : "";
      scopeField.appendChild(scopeLbl);
      scopeField.appendChild(select);
      wrap.appendChild(scopeField);

      const actions = document.createElement("div");
      actions.className = "cf-sp-card-actions";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "cf-sp-btn";
      cancelBtn.textContent = "Cancelar";
      cancelBtn.onclick = () => {
        state.editorMode = null;
        state.editingFolder = null;
        renderPopover();
      };
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "cf-sp-btn cf-sp-btn-primary";
      saveBtn.textContent = state.saving ? "Guardando..." : "Guardar carpeta";
      saveBtn.disabled = state.saving;
      saveBtn.onclick = async () => {
        const name = input.value.trim();
        if (!name) return;
        state.saving = true;
        renderPopover();
        try {
          const targetModel = select.value || null;
          if (isEdit) {
            await invoke("update_script_folder", {
              id: state.editingFolder.id,
              name,
              modelId: targetModel,
            });
          } else {
            const created = await invoke("create_script_folder", {
              name,
              modelId: targetModel,
            });
            if (created && created.id) state.selectedFolderId = created.id;
          }
          state.editorMode = null;
          state.editingFolder = null;
          await loadScripts(true);
        } catch (err) {
          state.error = String((err && (err.message || err)) || "Error guardando carpeta");
        } finally {
          state.saving = false;
          renderPopover();
        }
      };
      actions.appendChild(cancelBtn);
      actions.appendChild(saveBtn);
      wrap.appendChild(actions);
      pop.appendChild(wrap);
      setTimeout(() => input.focus(), 20);
      return;
    }

    const isEdit = Boolean(state.editingScript);
    if (!state.editorDraft) {
      state.editorDraft = {
        folderId: isEdit
          ? state.editingScript.folderId
          : state.selectedFolderId !== "__all__"
            ? state.selectedFolderId
            : state.folders[0]
              ? state.folders[0].id
              : "",
        title: isEdit ? state.editingScript.title : "",
        body: isEdit ? state.editingScript.body : "",
        price:
          isEdit && state.editingScript.price != null && Number(state.editingScript.price) > 0
            ? String(state.editingScript.price)
            : "",
        mediaItems:
          isEdit && Array.isArray(state.editingScript.mediaItems)
            ? state.editingScript.mediaItems.map((m) => ({
                id: m.id,
                kind: m.kind,
                thumbUrl: m.thumbUrl || null,
              }))
            : [],
      };
    }
    const draft = state.editorDraft;

    const getCustomVaultFolders = () => {
      const byList = window.__CF_VAULT_BY_LIST || {};
      const listsMeta = window.__CF_VAULT_LISTS || {};
      const folderIds = Object.keys(byList);
      const result = [];
      for (let i = 0; i < folderIds.length; i += 1) {
        const fid = String(folderIds[i] || "").trim();
        if (!fid || fid.toLowerCase() === "all") continue;
        const bucket = byList[fid];
        const count = bucket ? Object.keys(bucket).length : 0;
        if (count === 0) continue;
        const meta = listsMeta[fid];
        const name = meta && meta.name ? meta.name : ("Carpeta " + fid);
        result.push({ id: fid, name, count });
      }
      result.sort((a, b) => a.name.localeCompare(b.name));
      return result;
    };

    const readFolderVaultItems = (folderId, kind) => {
      const byList = window.__CF_VAULT_BY_LIST || {};
      const bucket = folderId ? byList[folderId] : null;
      if (!bucket) return [];
      const ids = Object.keys(bucket);
      const extractUrl = (val) => {
        if (!val) return "";
        if (typeof val === "string") return val.indexOf("https://") === 0 ? val : "";
        const u = val.url || val.src || "";
        return typeof u === "string" && u.indexOf("https://") === 0 ? u : "";
      };
      const list = [];
      for (let i = 0; i < ids.length; i += 1) {
        const item = bucket[ids[i]];
        if (!item || item.id == null) continue;
        const itemKind = String(item.type || "photo").toLowerCase();
        if (kind === "photo" && itemKind !== "photo" && itemKind !== "gif") continue;
        if (kind === "video" && itemKind !== "video") continue;
        const files = item.files || {};
        const thumbUrl =
          extractUrl(files.squarePreview) ||
          extractUrl(files.square_preview) ||
          extractUrl(files.thumb) ||
          extractUrl(files.preview) ||
          extractUrl(files.full) ||
          extractUrl(item.squarePreview) ||
          extractUrl(item.thumb) ||
          extractUrl(item.preview) ||
          null;
        list.push({
          id: String(item.id),
          kind: itemKind,
          thumbUrl,
        });
      }
      list.sort((a, b) => Number(b.id) - Number(a.id));
      return list;
    };

    const loadVaultIntoEditor = (kind) => {
      state.vaultLoading = false;
      state.vaultHasMore = false;
      const folders = getCustomVaultFolders();
      if (folders.length === 0) {
        state.vaultItems = [];
        state.vaultError = "Abre la Bóveda de OnlyFans y selecciona una carpeta específica (no 'Todos los medios') para cargar sus fotos y videos aquí.";
        renderPopover();
        return;
      }
      if (!state.vaultFolderId || !folders.some((f) => f.id === state.vaultFolderId)) {
        state.vaultFolderId = folders[0].id;
      }
      state.vaultItems = readFolderVaultItems(state.vaultFolderId, kind);
      state.vaultError = state.vaultItems.length === 0
        ? "No hay archivos en esta carpeta para el filtro seleccionado."
        : "";
      renderPopover();
    };

    const title = document.createElement("div");
    title.style.cssText = "font-weight:700;font-size:14px;";
    title.textContent = isEdit ? "Editar script" : "Nuevo script";
    wrap.appendChild(title);

    const topRow = document.createElement("div");
    topRow.style.cssText = "display:grid;grid-template-columns:1fr 120px;gap:8px;";

    const folderField = document.createElement("div");
    folderField.className = "cf-sp-field";
    const fLbl = document.createElement("label");
    fLbl.textContent = "Carpeta";
    const fSelect = document.createElement("select");
    fSelect.className = "cf-sp-select";
    for (const f of state.folders) {
      const opt = document.createElement("option");
      opt.value = f.id;
      opt.textContent = f.name;
      fSelect.appendChild(opt);
    }
    if (draft.folderId) fSelect.value = draft.folderId;
    fSelect.addEventListener("change", () => {
      draft.folderId = fSelect.value;
    });
    folderField.appendChild(fLbl);
    folderField.appendChild(fSelect);
    topRow.appendChild(folderField);

    const priceField = document.createElement("div");
    priceField.className = "cf-sp-field";
    const pLbl = document.createElement("label");
    pLbl.textContent = "Precio (mín. $3.99)";
    const pInput = document.createElement("input");
    pInput.type = "number";
    pInput.min = "3.99";
    pInput.step = "0.01";
    pInput.className = "cf-sp-input";
    pInput.placeholder = "Gratis";
    pInput.value = draft.price;
    pInput.addEventListener("input", () => {
      draft.price = pInput.value;
    });
    priceField.appendChild(pLbl);
    priceField.appendChild(pInput);
    topRow.appendChild(priceField);
    wrap.appendChild(topRow);

    const nameField = document.createElement("div");
    nameField.className = "cf-sp-field";
    const nLbl = document.createElement("label");
    nLbl.textContent = "Título";
    const nInput = document.createElement("input");
    nInput.className = "cf-sp-input";
    nInput.placeholder = "Ej: Saludo inicial, Sext 1...";
    nInput.value = draft.title;
    nInput.addEventListener("input", () => {
      draft.title = nInput.value;
    });
    nameField.appendChild(nLbl);
    nameField.appendChild(nInput);
    wrap.appendChild(nameField);

    const bodyField = document.createElement("div");
    bodyField.className = "cf-sp-field";
    const bLbl = document.createElement("label");
    bLbl.textContent = "Mensaje";
    const bArea = document.createElement("textarea");
    bArea.className = "cf-sp-textarea";
    bArea.style.minHeight = "70px";
    bArea.placeholder = "Escribe el mensaje del script...";
    bArea.value = draft.body;
    bArea.addEventListener("input", () => {
      draft.body = bArea.value;
    });
    bodyField.appendChild(bLbl);
    bodyField.appendChild(bArea);
    wrap.appendChild(bodyField);

    // Vault media selector for this model only
    const vaultBox = document.createElement("div");
    vaultBox.className = "cf-sp-vault-box";

    const vHeader = document.createElement("div");
    vHeader.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
    const vTitle = document.createElement("span");
    vTitle.style.cssText = "font-size:11.5px;font-weight:600;";
    vTitle.textContent = "Media del Vault de esta modelo (" + draft.mediaItems.length + ")";
    const vToggle = document.createElement("button");
    vToggle.type = "button";
    vToggle.className = "cf-sp-btn";
    vToggle.textContent = state.vaultOpen ? "Ocultar Vault" : "+ Elegir del Vault";
    vToggle.onclick = () => {
      state.vaultOpen = !state.vaultOpen;
      if (state.vaultOpen) {
        loadVaultIntoEditor(state.vaultKind);
      } else {
        renderPopover();
      }
    };
    vHeader.appendChild(vTitle);
    vHeader.appendChild(vToggle);
    vaultBox.appendChild(vHeader);

    if (draft.mediaItems.length > 0) {
      const selRow = document.createElement("div");
      selRow.className = "cf-sp-thumbs";
      draft.mediaItems.forEach((m) => {
        const t = document.createElement("div");
        t.className = "cf-sp-thumb";
        t.style.cursor = "pointer";
        t.title = "Clic para quitar";
        if (m.thumbUrl) {
          const img = document.createElement("img");
          img.src = m.thumbUrl;
          img.alt = "";
          t.appendChild(img);
        } else {
          t.textContent = m.kind === "video" ? "🎬" : "🖼";
        }
        if (m.kind === "video") {
          const vTag = document.createElement("span");
          vTag.className = "cf-sp-thumb-vid";
          vTag.textContent = "VID";
          t.appendChild(vTag);
        }
        t.onclick = () => {
          draft.mediaItems = draft.mediaItems.filter((item) => item.id !== m.id);
          renderPopover();
        };
        selRow.appendChild(t);
      });
      vaultBox.appendChild(selRow);
    }

    if (state.vaultOpen) {
      const vaultFolders = getCustomVaultFolders();
      if (vaultFolders.length > 0) {
        if (!state.vaultFolderId || !vaultFolders.some((f) => f.id === state.vaultFolderId)) {
          state.vaultFolderId = vaultFolders[0].id;
        }
        const folderSel = document.createElement("select");
        folderSel.className = "cf-sp-select";
        vaultFolders.forEach((vf) => {
          const opt = document.createElement("option");
          opt.value = vf.id;
          opt.textContent = vf.name + " (" + vf.count + ")";
          folderSel.appendChild(opt);
        });
        folderSel.value = state.vaultFolderId;
        folderSel.addEventListener("change", () => {
          state.vaultFolderId = folderSel.value;
          loadVaultIntoEditor(state.vaultKind);
        });
        vaultBox.appendChild(folderSel);
      }

      const filterRow = document.createElement("div");
      filterRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
      [
        { id: "all", label: "Todos" },
        { id: "photo", label: "Fotos" },
        { id: "video", label: "Videos" },
      ].forEach((tab) => {
        const tb = document.createElement("button");
        tb.type = "button";
        tb.className = "cf-sp-btn" + (state.vaultKind === tab.id ? " cf-sp-btn-primary" : "");
        tb.textContent = tab.label;
        tb.onclick = () => {
          state.vaultKind = tab.id;
          loadVaultIntoEditor(tab.id);
        };
        filterRow.appendChild(tb);
      });
      const reloadVaultBtn = document.createElement("button");
      reloadVaultBtn.type = "button";
      reloadVaultBtn.className = "cf-sp-btn";
      reloadVaultBtn.style.marginLeft = "auto";
      reloadVaultBtn.textContent = "↻ Recargar";
      reloadVaultBtn.onclick = () => loadVaultIntoEditor(state.vaultKind);
      filterRow.appendChild(reloadVaultBtn);
      vaultBox.appendChild(filterRow);

      if (state.vaultError) {
        const verr = document.createElement("div");
        verr.style.cssText = "font-size:11.5px;color:#fca5a5;";
        verr.textContent = state.vaultError;
        vaultBox.appendChild(verr);
      } else if (state.vaultItems.length > 0) {
        const grid = document.createElement("div");
        grid.className = "cf-sp-vault-grid";
        state.vaultItems.forEach((v) => {
          const selIndex = draft.mediaItems.findIndex((m) => m.id === v.id);
          const isSel = selIndex !== -1;
          const tile = document.createElement("button");
          tile.type = "button";
          tile.className = "cf-sp-vault-tile" + (isSel ? " cf-sp-selected" : "");
          const thumb = v.thumbUrl || (v.kind !== "video" ? v.downloadUrl : null);
          if (thumb) {
            const img = document.createElement("img");
            img.src = thumb;
            img.alt = "";
            tile.appendChild(img);
          } else {
            tile.textContent = v.kind === "video" ? "🎬" : "🖼";
          }
          if (v.kind === "video") {
            const vTag = document.createElement("span");
            vTag.className = "cf-sp-thumb-vid";
            vTag.textContent = "VID";
            tile.appendChild(vTag);
          }
          if (isSel) {
            const chk = document.createElement("span");
            chk.className = "cf-sp-vault-check";
            chk.textContent = String(selIndex + 1);
            tile.appendChild(chk);
          }
          tile.onclick = () => {
            if (isSel) {
              draft.mediaItems = draft.mediaItems.filter((m) => m.id !== v.id);
            } else if (draft.mediaItems.length < 30) {
              draft.mediaItems.push({ id: v.id, kind: v.kind, thumbUrl: thumb || null });
            }
            renderPopover();
          };
          grid.appendChild(tile);
        });
        vaultBox.appendChild(grid);
      }
    }
    wrap.appendChild(vaultBox);

    const actions = document.createElement("div");
    actions.className = "cf-sp-card-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "cf-sp-btn";
    cancelBtn.textContent = "Cancelar";
    cancelBtn.onclick = () => {
      state.editorMode = null;
      state.editingScript = null;
      state.editorDraft = null;
      state.vaultOpen = false;
      renderPopover();
    };
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "cf-sp-btn cf-sp-btn-primary";
    saveBtn.textContent = state.saving ? "Guardando..." : "Guardar script";
    saveBtn.disabled = state.saving;
    saveBtn.onclick = async () => {
      const folderId = fSelect.value;
      const scriptTitle = nInput.value.trim();
      const scriptBody = bArea.value.trim();
      const rawPrice = pInput.value.trim();
      const parsedPrice = rawPrice ? Number(rawPrice) : null;
      if (!folderId || !scriptTitle) return;
      if (!scriptBody && draft.mediaItems.length === 0) {
        state.error = "Escribe un mensaje o selecciona al menos un archivo del Vault";
        renderPopover();
        return;
      }
      if (parsedPrice !== null && (!Number.isFinite(parsedPrice) || parsedPrice < 0)) {
        state.error = "Ingresa un precio válido";
        renderPopover();
        return;
      }
      if (parsedPrice !== null && parsedPrice > 0 && parsedPrice < 3.99) {
        state.error = "El precio mínimo PPV es $3.99 (o déjalo vacío para enviarlo gratis)";
        renderPopover();
        return;
      }
      if (parsedPrice && parsedPrice > 0 && draft.mediaItems.length === 0) {
        state.error = "Para asignar precio PPV debes seleccionar al menos un archivo del Vault";
        renderPopover();
        return;
      }
      const targetModelId =
        draft.mediaItems.length > 0
          ? helpers
            ? helpers.modelId
            : null
          : isEdit && state.editingScript.modelId
            ? state.editingScript.modelId
            : null;
      state.saving = true;
      state.error = "";
      renderPopover();
      try {
        if (isEdit) {
          await invoke("update_script_item", {
            id: state.editingScript.id,
            folderId,
            title: scriptTitle,
            body: scriptBody,
            modelId: targetModelId,
            price: parsedPrice && parsedPrice > 0 ? parsedPrice : null,
            mediaItems: draft.mediaItems,
          });
        } else {
          await invoke("create_script_item", {
            folderId,
            title: scriptTitle,
            body: scriptBody,
            modelId: targetModelId,
            price: parsedPrice && parsedPrice > 0 ? parsedPrice : null,
            mediaItems: draft.mediaItems,
          });
        }
        state.editorMode = null;
        state.editingScript = null;
        state.editorDraft = null;
        state.vaultOpen = false;
        await loadScripts(true);
      } catch (err) {
        state.error = String((err && (err.message || err)) || "Error guardando script");
      } finally {
        state.saving = false;
        renderPopover();
      }
    };
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    wrap.appendChild(actions);
    pop.appendChild(wrap);
  }

  function renderPopover() {
    const pop = document.getElementById(POPOVER_ID);
    if (!pop || !state.open) return;

    const activeEl = document.activeElement;
    const wasSearchFocused = Boolean(activeEl && activeEl.classList && activeEl.classList.contains("cf-sp-search"));
    const selStart = wasSearchFocused ? activeEl.selectionStart : null;
    const selEnd = wasSearchFocused ? activeEl.selectionEnd : null;

    pop.innerHTML = "";

    // Header
    const header = document.createElement("div");
    header.className = "cf-sp-header";

    const searchWrap = document.createElement("div");
    searchWrap.className = "cf-sp-search-wrap";
    const searchIco = document.createElement("span");
    searchIco.className = "cf-sp-search-ico";
    searchIco.textContent = "🔍";
    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "cf-sp-search";
    searchInput.placeholder = "Buscar por carpetas, mensajes...";
    searchInput.value = state.search;
    searchInput.addEventListener("input", (event) => {
      state.search = event.target.value;
      renderPopover();
    });
    searchWrap.appendChild(searchIco);
    searchWrap.appendChild(searchInput);
    header.appendChild(searchWrap);

    const hideLabel = document.createElement("label");
    hideLabel.className = "cf-sp-toggle-label";
    const hideCheck = document.createElement("input");
    hideCheck.type = "checkbox";
    hideCheck.checked = state.hideSent;
    hideCheck.addEventListener("change", () => {
      state.hideSent = hideCheck.checked;
      renderPopover();
    });
    hideLabel.appendChild(hideCheck);
    hideLabel.appendChild(document.createTextNode("Ocultar enviados"));
    header.appendChild(hideLabel);

    if (state.canManage && !state.editorMode) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "cf-sp-icon-btn";
      addBtn.title = state.folders.length === 0 ? "Crear carpeta" : "Nuevo script";
      addBtn.textContent = state.folders.length === 0 ? "+ Carpeta" : "+ Script";
      addBtn.onclick = () => {
        if (state.folders.length === 0) {
          state.editorMode = "folder";
          state.editingFolder = null;
        } else {
          state.editorMode = "script";
          state.editingScript = null;
          state.editorDraft = null;
          state.vaultOpen = false;
        }
        renderPopover();
      };
      header.appendChild(addBtn);
    }

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "cf-sp-icon-btn";
    refreshBtn.title = "Actualizar scripts";
    refreshBtn.textContent = "↻";
    refreshBtn.onclick = () => void loadScripts(true);
    header.appendChild(refreshBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "cf-sp-icon-btn";
    closeBtn.title = "Cerrar (Esc / Tab)";
    closeBtn.textContent = "✕";
    closeBtn.onclick = () => closePopover();
    header.appendChild(closeBtn);

    pop.appendChild(header);

    if (state.error) {
      const errBar = document.createElement("div");
      errBar.style.cssText = "padding:6px 12px;background:rgba(239,68,68,.16);color:#fca5a5;font-size:12px;";
      errBar.textContent = state.error;
      pop.appendChild(errBar);
    }

    if (state.editorMode) {
      renderEditor(pop);
      return;
    }

    // Body
    const body = document.createElement("div");
    body.className = "cf-sp-body";

    // Left column: Folders
    const foldersCol = document.createElement("div");
    foldersCol.className = "cf-sp-folders";

    const fTitle = document.createElement("div");
    fTitle.className = "cf-sp-col-title";
    const fTitleText = document.createElement("span");
    fTitleText.textContent = "Carpetas";
    fTitle.appendChild(fTitleText);
    if (state.canManage) {
      const newFolderBtn = document.createElement("button");
      newFolderBtn.type = "button";
      newFolderBtn.className = "cf-sp-btn cf-sp-btn-ghost";
      newFolderBtn.style.cssText = "height:20px;font-size:12px;padding:0 5px;";
      newFolderBtn.title = "Nueva carpeta";
      newFolderBtn.textContent = "+";
      newFolderBtn.onclick = () => {
        state.editorMode = "folder";
        state.editingFolder = null;
        renderPopover();
      };
      fTitle.appendChild(newFolderBtn);
    }
    foldersCol.appendChild(fTitle);

    const folderList = document.createElement("div");
    folderList.className = "cf-sp-folder-list";

    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className =
      "cf-sp-folder-item" + (state.selectedFolderId === "__all__" ? " cf-sp-selected" : "");
    allBtn.innerHTML = `<span>📁</span><span class="cf-sp-folder-name">Todas</span><span class="cf-sp-count">${countForFolder("__all__")}</span>`;
    allBtn.onclick = () => {
      state.selectedFolderId = "__all__";
      renderPopover();
    };
    folderList.appendChild(allBtn);

    for (const folder of state.folders) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "cf-sp-folder-item" + (state.selectedFolderId === folder.id ? " cf-sp-selected" : "");
      const icon = document.createElement("span");
      icon.textContent = "📂";
      const name = document.createElement("span");
      name.className = "cf-sp-folder-name";
      name.textContent = folder.name;
      name.title = folder.name;
      const count = document.createElement("span");
      count.className = "cf-sp-count";
      count.textContent = String(countForFolder(folder.id));
      btn.appendChild(icon);
      btn.appendChild(name);
      btn.appendChild(count);
      btn.onclick = () => {
        state.selectedFolderId = folder.id;
        renderPopover();
      };
      folderList.appendChild(btn);
    }
    foldersCol.appendChild(folderList);
    body.appendChild(foldersCol);

    // Right column: Scripts
    const scriptsCol = document.createElement("div");
    scriptsCol.className = "cf-sp-scripts";

    const visible = filteredScripts();
    const sTitle = document.createElement("div");
    sTitle.className = "cf-sp-col-title";
    const sLeft = document.createElement("span");
    sLeft.textContent = "Mensajes";
    const sCount = document.createElement("span");
    sCount.className = "cf-sp-count";
    sCount.textContent = String(visible.length);
    sTitle.appendChild(sLeft);
    sTitle.appendChild(sCount);
    scriptsCol.appendChild(sTitle);

    const scriptList = document.createElement("div");
    scriptList.className = "cf-sp-script-list";

    if (state.loading && state.scripts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cf-sp-empty";
      empty.textContent = "Cargando scripts...";
      scriptList.appendChild(empty);
    } else if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cf-sp-empty";
      const msg = document.createElement("div");
      msg.textContent =
        state.folders.length === 0
          ? "Aún no hay carpetas ni scripts creados."
          : "No hay scripts que coincidan con este filtro.";
      empty.appendChild(msg);
      if (state.canManage) {
        const cta = document.createElement("button");
        cta.type = "button";
        cta.className = "cf-sp-btn cf-sp-btn-primary";
        cta.style.marginTop = "10px";
        cta.textContent = state.folders.length === 0 ? "+ Crear primera carpeta" : "+ Crear script";
        cta.onclick = () => {
          if (state.folders.length === 0) {
            state.editorMode = "folder";
            state.editingFolder = null;
          } else {
            state.editorMode = "script";
            state.editingScript = null;
            state.editorDraft = null;
            state.vaultOpen = false;
          }
          renderPopover();
        };
        empty.appendChild(cta);
      }
      scriptList.appendChild(empty);
    } else {
      visible.forEach((script, index) => {
        const card = document.createElement("div");
        card.className = "cf-sp-card";

        const top = document.createElement("div");
        top.className = "cf-sp-card-top";
        const idx = document.createElement("span");
        idx.className = "cf-sp-idx";
        idx.textContent = String(index + 1);
        const cardTitle = document.createElement("span");
        cardTitle.className = "cf-sp-card-title";
        cardTitle.textContent = script.title;
        top.appendChild(idx);
        top.appendChild(cardTitle);

        if (state.sentIds.has(script.id)) {
          const badge = document.createElement("span");
          badge.className = "cf-sp-sent-badge";
          badge.textContent = "✓ Enviado";
          top.appendChild(badge);
        }
        card.appendChild(top);

        if (script.body) {
          const bodyEl = document.createElement("div");
          bodyEl.className = "cf-sp-card-body";
          bodyEl.textContent = script.body;
          card.appendChild(bodyEl);
        }

        const mediaItems = Array.isArray(script.mediaItems) ? script.mediaItems : [];
        const hasPrice = script.price != null && Number(script.price) > 0;
        if (mediaItems.length > 0 || hasPrice) {
          const metaRow = document.createElement("div");
          metaRow.className = "cf-sp-meta-row";
          if (hasPrice) {
            const pPill = document.createElement("span");
            pPill.className = "cf-sp-pill cf-sp-pill-price";
            const num = Number(script.price);
            pPill.textContent = "$" + num.toFixed(num % 1 === 0 ? 0 : 2);
            metaRow.appendChild(pPill);
          }
          if (mediaItems.length > 0) {
            const mPill = document.createElement("span");
            mPill.className = "cf-sp-pill" + (hasPrice ? " cf-sp-pill-paid" : "");
            mPill.textContent =
              "🖼 " + mediaItems.length + (hasPrice ? " De pago" : " Gratuito");
            metaRow.appendChild(mPill);
          }
          card.appendChild(metaRow);
        }

        const actions = document.createElement("div");
        actions.className = "cf-sp-card-actions";

        if (state.canManage) {
          const editBtn = document.createElement("button");
          editBtn.type = "button";
          editBtn.className = "cf-sp-btn cf-sp-btn-ghost";
          editBtn.title = "Editar script";
          editBtn.textContent = "✎";
          editBtn.onclick = (e) => {
            e.stopPropagation();
            state.editorMode = "script";
            state.editingScript = script;
            state.editorDraft = null;
            state.vaultOpen = false;
            renderPopover();
          };
          actions.appendChild(editBtn);

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "cf-sp-btn cf-sp-btn-ghost";
          delBtn.title = "Eliminar script";
          delBtn.textContent = "🗑";
          delBtn.onclick = async (e) => {
            e.stopPropagation();
            try {
              await invoke("delete_script_item", { id: script.id });
              await loadScripts(true);
            } catch (err) {
              state.error = String((err && (err.message || err)) || "No se pudo eliminar");
              renderPopover();
            }
          };
          actions.appendChild(delBtn);
        }

        const insertBtn = document.createElement("button");
        insertBtn.type = "button";
        insertBtn.className = "cf-sp-btn";
        insertBtn.textContent = "+ Insertar";
        insertBtn.onmousedown = (e) => e.preventDefault();
        insertBtn.onclick = (e) => {
          e.stopPropagation();
          insertScriptOnly(script);
        };
        actions.appendChild(insertBtn);

        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.className = "cf-sp-btn cf-sp-btn-primary";
        const isSending = state.sendingId === script.id;
        sendBtn.disabled = Boolean(state.sendingId);
        sendBtn.textContent = isSending ? "Enviando..." : "Enviar ➤";
        sendBtn.onmousedown = (e) => e.preventDefault();
        sendBtn.onclick = (e) => {
          e.stopPropagation();
          void sendScriptNow(script);
        };
        actions.appendChild(sendBtn);

        card.appendChild(actions);
        scriptList.appendChild(card);
      });
    }

    scriptsCol.appendChild(scriptList);
    body.appendChild(scriptsCol);
    pop.appendChild(body);

    const footer = document.createElement("div");
    footer.className = "cf-sp-footer-hint";
    footer.innerHTML =
      '<span>Atajos: <b>Tab</b> abrir/cerrar · <b>/</b> buscar · <b>Esc</b> cerrar</span><span>CreatorFloww Scripts</span>';
    pop.appendChild(footer);

    if (wasSearchFocused) {
      searchInput.focus();
      if (selStart != null && selEnd != null) {
        try {
          searchInput.setSelectionRange(selStart, selEnd);
        } catch (e) {}
      }
    }
  }

  function mountScriptsButton() {
    const helpers = getHelpers();
    if (!helpers) return;
    const send = helpers.findSendButton();
    const existing = document.getElementById(DOCK_ID);
    if (!send || !helpers.isChatPage()) {
      if (existing) existing.remove();
      if (state.open) closePopover();
      if (state.staged) removeStagedTray();
      return;
    }
    if (state.staged) {
      const fanId = currentFanId();
      if (state.staged.fanId && fanId && state.staged.fanId !== fanId) {
        removeStagedTray();
      } else {
        positionStagedTray();
      }
    }
    const bar = helpers.composerBar(send);
    if (!bar) return;
    ensureStyles();
    if (existing && existing.parentElement === bar) {
      applyTheme();
      return;
    }
    if (existing) existing.remove();

    const dock = document.createElement("span");
    dock.id = DOCK_ID;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cf-sp-trigger" + (state.open ? " cf-sp-active" : "");
    btn.title = "Plantillas / Scripts (Tab)";
    btn.setAttribute("aria-label", "Abrir plantillas de scripts");
    btn.innerHTML = "<span>⚡</span><span>Plantillas</span>";
    btn.addEventListener("mousedown", (event) => event.preventDefault());
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePopover(true);
    });
    dock.appendChild(btn);

    const emojiDock = document.getElementById("cf-emoji-dock");
    if (emojiDock && emojiDock.parentElement === bar) {
      bar.insertBefore(dock, emojiDock.nextSibling);
    } else {
      bar.insertBefore(dock, bar.firstChild);
    }
    applyTheme();
  }

  // Global keyboard shortcuts: Tab to toggle, Escape to close, "/" in empty chat input to open & search
  document.addEventListener(
    "keydown",
    (event) => {
      const helpers = getHelpers();
      if (!helpers || !helpers.isChatPage()) return;

      if (event.key === "Escape" && state.open) {
        event.preventDefault();
        event.stopPropagation();
        if (state.editorMode) {
          state.editorMode = null;
          state.editingScript = null;
          state.editingFolder = null;
          renderPopover();
        } else {
          closePopover();
        }
        return;
      }

      if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
        if (state.open && state.editorMode) {
          // Let Tab move between fields while editing/creating a script
          return;
        }
        const active = document.activeElement;
        const inModal =
          active &&
          active.closest &&
          active.closest(".g-popup, [role='dialog']:not(#" + POPOVER_ID + "), .modal");
        if (inModal) return;

        if (helpers.findSendButton()) {
          event.preventDefault();
          event.stopPropagation();
          togglePopover(true);
        }
        return;
      }

      if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey && !state.open) {
        const active = document.activeElement;
        const send = helpers.findSendButton();
        const input = send ? helpers.composerInput(send) : null;
        if (input && (active === input || (active && input.contains && input.contains(active)))) {
          const text =
            input.tagName === "TEXTAREA" || input.tagName === "INPUT"
              ? input.value
              : input.textContent || "";
          if (!text.trim()) {
            event.preventDefault();
            event.stopPropagation();
            openPopover(true);
          }
        }
      }
    },
    true,
  );

  // Close popover when clicking outside
  document.addEventListener("mousedown", (event) => {
    if (!state.open) return;
    const target = event.target;
    if (
      target &&
      target.closest &&
      (target.closest("#" + POPOVER_ID) || target.closest("#" + DOCK_ID))
    ) {
      return;
    }
    closePopover();
  });

  window.addEventListener("resize", () => {
    if (state.open) positionPopover();
  });

  window.__CF_MOUNT_SCRIPTS = mountScriptsButton;
  window.__CF_SCRIPTS_THEME = applyTheme;
  window.__CF_SCRIPTS_REFRESH = () => {
    state.lastLoadedAt = 0;
    if (state.open) void loadScripts(true);
  };
})();
