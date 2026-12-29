use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::supabase::{Model, RemoteSession, SupabaseStore};
use crate::sync::{ingest_body, IngestOutcome};

#[derive(Debug, Clone, serde::Serialize)]
pub struct ModelAccount {
    #[serde(flatten)]
    pub model: Model,
    pub window_open: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct SyncReport {
    pub model: ModelAccount,
    pub transactions_upserted: u64,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageBarPlacement {
    #[default]
    Top,
    Sidebar,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageTabsState {
    pub open_model_ids: Vec<String>,
    pub active_model_id: Option<String>,
    pub bar_placement: MessageBarPlacement,
    pub insights_open: bool,
    pub notifications_open: bool,
}

impl Default for MessageTabsState {
    fn default() -> Self {
        Self {
            open_model_ids: Vec::new(),
            active_model_id: None,
            bar_placement: MessageBarPlacement::default(),
            insights_open: true,
            notifications_open: false,
        }
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiPreferencesFile {
    #[serde(default)]
    bar_placement: MessageBarPlacement,
    #[serde(default = "default_insights_open")]
    insights_open: bool,
}

fn default_insights_open() -> bool {
    true
}

const MESSAGES_WINDOW_LABEL: &str = "messages-hub";
const MESSAGES_TABS_LABEL: &str = "messages-tabs";
const MESSAGES_NOTIFS_LABEL: &str = "messages-notifications";
const MESSAGES_EMOJI_LABEL: &str = "messages-emoji";
const TAB_BAR_HEIGHT: f64 = 44.0;
const SIDEBAR_WIDTH: f64 = 60.0;
const INSIGHTS_WIDTH: f64 = 300.0;
const NOTIFS_WIDTH: f64 = 360.0;
const EMOJI_PICKER_WIDTH: f64 = 320.0;
const EMOJI_PICKER_HEIGHT: f64 = 380.0;
static EMOJI_PICKER_OPEN: AtomicBool = AtomicBool::new(false);
static APP_DARK: AtomicBool = AtomicBool::new(false);
const UI_PREFS_FILE: &str = "ui_preferences.json";
static HUB_VISIBLE: AtomicBool = AtomicBool::new(false);
static APP_QUITTING: AtomicBool = AtomicBool::new(false);
static STARTUP_SYNC_GEN: AtomicU64 = AtomicU64::new(0);
static URGENT_OPEN_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn hub_async_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

struct UrgentOpenGuard;

impl UrgentOpenGuard {
    fn enter() -> Self {
        URGENT_OPEN_COUNT.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for UrgentOpenGuard {
    fn drop(&mut self) {
        URGENT_OPEN_COUNT.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn run_on_main_async<F, T>(app: &AppHandle, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|err| err.to_string())?;
    rx.await
        .map_err(|_| "El hilo principal cerró antes de completar la operación".to_owned())?
}

fn normalize_fan_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('u')
        .or_else(|| trimmed.strip_prefix('U'))
        .unwrap_or(trimmed);
    if (1..=24).contains(&stripped.len())
        && stripped.bytes().all(|b| b.is_ascii_digit())
        && stripped != "0"
    {
        Some(stripped.to_owned())
    } else {
        None
    }
}

struct HubRest {
    x: i32,
    y: i32,
    parked: bool,
}

fn hub_rest() -> &'static Mutex<HubRest> {
    static REST: std::sync::OnceLock<Mutex<HubRest>> = std::sync::OnceLock::new();
    REST.get_or_init(|| Mutex::new(HubRest { x: 120, y: 80, parked: false }))
}

fn known_model_ids() -> &'static Mutex<HashSet<String>> {
    static KNOWN: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    KNOWN.get_or_init(|| Mutex::new(HashSet::new()))
}

fn remember_model_id(model_id: &str) {
    if !model_id.trim().is_empty() {
        known_model_ids()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(model_id.to_owned());
    }
}

fn forget_model_id(model_id: &str) {
    known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .remove(model_id);
}

fn place_webview(view: &tauri::Webview, x: f64, y: f64, width: f64, height: f64) {
    let _ = view.set_position(tauri::LogicalPosition::new(x, y));
    let _ = view.set_size(tauri::LogicalSize::new(width, height));
    let _ = view.show();
}

fn active_webview_flags() -> &'static Mutex<HashMap<String, bool>> {
    static FLAGS: std::sync::OnceLock<Mutex<HashMap<String, bool>>> = std::sync::OnceLock::new();
    FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn set_webview_active(view: &tauri::Webview, active: bool) {
    let label = view.label().to_owned();
    let changed = {
        let mut flags = active_webview_flags()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let prev = flags.insert(label, active);
        prev != Some(active)
    };
    if !changed {
        return;
    }
    let script = if active {
        "window.__CF_VIEW_ACTIVE = true; window.__CF_ACTIVITY_WAKE && window.__CF_ACTIVITY_WAKE();"
    } else {
        "window.__CF_VIEW_ACTIVE = false;"
    };
    let _ = view.eval(script);
}

fn park_of_webview(view: &tauri::Webview) {
    place_webview(view, -1400.0, 0.0, 1100.0, 760.0);
    set_webview_active(view, false);
}

fn park_every_of_webview(app: &AppHandle) {
    let ids: Vec<String> = known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .iter()
        .cloned()
        .collect();
    for id in ids {
        if let Some(view) = app.get_webview(&messages_of_label(&id)) {
            park_of_webview(&view);
        }
    }
}

fn remember_hub_origin(window: &tauri::Window) {
    if let Ok(pos) = window.outer_position() {
        if pos.x > -16000 && pos.y > -16000 {
            let mut rest = hub_rest().lock().unwrap_or_else(|poison| poison.into_inner());
            rest.x = pos.x;
            rest.y = pos.y;
        }
    }
}

fn park_messages_hub(window: &tauri::Window) {
    remember_hub_origin(window);
    {
        let mut rest = hub_rest().lock().unwrap_or_else(|poison| poison.into_inner());
        rest.parked = true;
    }
    let _ = window.unminimize();
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_position(tauri::PhysicalPosition::new(-32000, -32000));
    let _ = window.show();
}

fn reveal_messages_hub(window: &tauri::Window) {
    let mut rest = hub_rest().lock().unwrap_or_else(|poison| poison.into_inner());
    if rest.parked {
        let _ = window.set_position(tauri::PhysicalPosition::new(rest.x, rest.y));
        rest.parked = false;
    }
    let _ = window.unminimize();
    let _ = window.set_skip_taskbar(false);
    let _ = window.show();
}

#[cfg(target_os = "windows")]
const FAST_WEBVIEW_ARGS: &str =
    "--no-first-run --no-default-browser-check --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,TranslateUI,msSmartScreenProtection --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling";

#[cfg(target_os = "windows")]
const APP_WEBVIEW_ARGS: &str =
    "--autoplay-policy=no-user-gesture-required --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling";

fn messages_hub_state() -> &'static Mutex<MessageTabsState> {
    static STATE: std::sync::OnceLock<Mutex<MessageTabsState>> = std::sync::OnceLock::new();
    STATE.get_or_init(|| Mutex::new(MessageTabsState::default()))
}

fn model_aliases() -> &'static Mutex<HashMap<String, String>> {
    static ALIASES: std::sync::OnceLock<Mutex<HashMap<String, String>>> = std::sync::OnceLock::new();
    ALIASES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_model_alias(from_id: &str, to_id: &str) {
    if from_id == to_id {
        return;
    }
    model_aliases()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(from_id.to_owned(), to_id.to_owned());
}

pub(crate) fn resolve_model_alias(model_id: &str) -> String {
    model_aliases()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .get(model_id)
        .cloned()
        .unwrap_or_else(|| model_id.to_owned())
}

pub(crate) fn is_app_quitting() -> bool {
    APP_QUITTING.load(Ordering::SeqCst)
}

pub(crate) fn active_authenticated_model_webviews(app: &AppHandle) -> Vec<(String, tauri::Webview)> {
    let mut candidate_ids: Vec<String> = known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .iter()
        .cloned()
        .collect();
    for id in &messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .open_model_ids
    {
        if !candidate_ids.contains(id) {
            candidate_ids.push(id.clone());
        }
    }
    let store = app.try_state::<SupabaseStore>();
    if let Some(ref s) = store {
        for id in s.cached_model_ids() {
            if !candidate_ids.contains(&id) {
                candidate_ids.push(id);
            }
        }
    }
    for label in app.webviews().keys() {
        if let Some(id) = label
            .strip_prefix("messages-")
            .and_then(|rest| rest.strip_suffix("-of"))
        {
            if !candidate_ids.iter().any(|existing| existing == id) {
                candidate_ids.push(id.to_owned());
            }
        } else if let Some(id) = label.strip_prefix("model-") {
            if !candidate_ids.iter().any(|existing| existing == id) {
                candidate_ids.push(id.to_owned());
            }
        }
    }

    let mut seen_effective = HashSet::new();
    let mut out = Vec::new();
    for raw_id in candidate_ids {
        let effective_id = resolve_model_alias(&raw_id);
        if !seen_effective.insert(effective_id.clone()) {
            continue;
        }
        let auth = is_model_auth_verified(&effective_id)
            || is_model_auth_verified(&raw_id)
            || store
                .as_ref()
                .and_then(|s| s.cached_model(&effective_id))
                .and_then(|m| m.of_user_id)
                .is_some();
        if !auth {
            continue;
        }
        let webview = app
            .get_webview(&messages_of_label(&effective_id))
            .or_else(|| app.get_webview(&messages_of_label(&raw_id)))
            .or_else(|| app.get_webview(&window_label(&effective_id)))
            .or_else(|| app.get_webview(&window_label(&raw_id)));
        if let Some(view) = webview {
            out.push((effective_id, view));
        }
    }
    out
}

fn trigger_immediate_notif_poll(app: &AppHandle, label: &str) {
    if APP_QUITTING.load(Ordering::SeqCst) || label.is_empty() {
        return;
    }
    const POLL_SCRIPT: &str = "window.__cfPollNotifications?.()";
    if let Some(webview) = app.get_webview(label) {
        let _ = webview.eval(POLL_SCRIPT);
    } else if let Some(window) = app.get_webview_window(label) {
        let _ = window.eval(POLL_SCRIPT);
    }
}

fn verified_auth_models() -> &'static Mutex<HashSet<String>> {
    static VERIFIED: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    VERIFIED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn mark_model_auth_verified(model_id: &str, verified: bool) {
    let mut set = verified_auth_models()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if verified {
        set.insert(model_id.to_owned());
    } else {
        set.remove(model_id);
    }
}

fn is_model_auth_verified(model_id: &str) -> bool {
    verified_auth_models()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .contains(model_id)
}

fn forced_restore_cooldown() -> &'static Mutex<HashMap<String, Instant>> {
    static COOLDOWN: std::sync::OnceLock<Mutex<HashMap<String, Instant>>> =
        std::sync::OnceLock::new();
    COOLDOWN.get_or_init(|| Mutex::new(HashMap::new()))
}

fn with_seeded_local_storage(script: String, local_storage: &HashMap<String, String>) -> String {
    if local_storage.is_empty() {
        return script;
    }
    let Ok(ls_json) = serde_json::to_string(local_storage) else {
        return script;
    };
    format!(
        "(() => {{ try {{ if (!location || !location.hostname || !location.hostname.endsWith('onlyfans.com')) return; const items = {ls_json}; for (const [k, v] of Object.entries(items)) {{ if (k === 'bcTokenSha') {{ if (!localStorage.getItem(k)) localStorage.setItem(k, String(v)); }} else if (localStorage.getItem(k) === null) {{ localStorage.setItem(k, String(v)); }} }} }} catch (e) {{}} }})();\n{script}"
    )
}

pub fn warm_session_environment(app: &AppHandle) {
    if let Ok(app_dir) = app.path().app_data_dir() {
        let _ = std::fs::create_dir_all(app_dir.join("partitions"));
        let prefs_path = app_dir.join(UI_PREFS_FILE);
        if let Ok(raw) = std::fs::read_to_string(prefs_path) {
            if let Ok(parsed) = serde_json::from_str::<UiPreferencesFile>(&raw) {
                let mut state = messages_hub_state()
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                state.bar_placement = parsed.bar_placement;
                state.insights_open = parsed.insights_open;
            }
        }
    }
}

fn persist_ui_preferences(app: &AppHandle) {
    let Ok(app_dir) = app.path().app_data_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&app_dir);
    let state = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let payload = UiPreferencesFile {
        bar_placement: state.bar_placement,
        insights_open: state.insights_open,
    };
    if let Ok(json) = serde_json::to_string_pretty(&payload) {
        let _ = std::fs::write(app_dir.join(UI_PREFS_FILE), json);
    }
}

pub async fn set_message_bar_placement(
    app: &AppHandle,
    placement: MessageBarPlacement,
) -> Result<MessageTabsState, String> {
    {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.bar_placement = placement;
    }
    persist_ui_preferences(app);
    layout_messages_hub(app);
    let snapshot = get_message_tabs(app).await;
    let _ = app.emit("message-tabs-changed", &snapshot);
    Ok(snapshot)
}

pub async fn set_insights_open(app: &AppHandle, open: bool) -> Result<MessageTabsState, String> {
    {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.insights_open = open;
    }
    persist_ui_preferences(app);
    layout_messages_hub(app);
    let snapshot = get_message_tabs(app).await;
    let _ = app.emit("message-tabs-changed", &snapshot);
    Ok(snapshot)
}

pub async fn set_notifications_open(
    app: &AppHandle,
    open: bool,
) -> Result<MessageTabsState, String> {
    {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.notifications_open = open;
    }
    layout_messages_hub(app);
    if open {
        if let Some(notifs_view) = app.get_webview(MESSAGES_NOTIFS_LABEL) {
            let _ = notifs_view.set_focus();
        }
    }
    let snapshot = get_message_tabs(app).await;
    let _ = app.emit("message-tabs-changed", &snapshot);
    Ok(snapshot)
}

pub(crate) fn messages_insights_label(model_id: &str) -> String {
    format!("messages-{model_id}-insights")
}

fn app_is_dark() -> bool {
    APP_DARK.load(Ordering::Relaxed)
}

fn current_theme() -> tauri::Theme {
    if app_is_dark() {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }
}

pub fn apply_app_theme(app: &AppHandle, dark: bool) {
    APP_DARK.store(dark, Ordering::Relaxed);
    if let Some(window) = app.get_window("main") {
        let _ = window.set_theme(Some(current_theme()));
    }
    let script = format!("window.__CF_APPLY_THEME && window.__CF_APPLY_THEME({dark});");
    for (label, webview) in app.webviews() {
        if label.contains("-of") || label.starts_with("model-") {
            let _ = webview.eval(&script);
        }
    }
    let _ = app.emit("theme-changed", dark);
}

pub fn refresh_scripts_overlays(app: &AppHandle) {
    let script = "window.__CF_SCRIPTS_REFRESH && window.__CF_SCRIPTS_REFRESH();";
    for (label, webview) in app.webviews() {
        if label.contains("-of") || label.starts_with("model-") {
            let _ = webview.eval(script);
        }
    }
}

fn theme_bootstrap() -> String {
    let dark = app_is_dark();
    let theme = if dark { "dark" } else { "light" };
    let flag = if dark { "true" } else { "false" };
    format!(
        "try{{localStorage.setItem('cf-theme','{theme}');document.documentElement.classList.toggle('dark',{flag});}}catch(e){{}}"
    )
}

fn tabs_script() -> String {
    format!(
        "window.__CF_VIEW__ = \"messages-tabs\";{}",
        theme_bootstrap()
    )
}

fn notifications_pane_script() -> String {
    format!(
        "window.__CF_VIEW__ = \"messages-notifications\";{}",
        theme_bootstrap()
    )
}

fn emoji_picker_pane_script() -> String {
    format!(
        "window.__CF_VIEW__ = \"messages-emoji\";{}",
        theme_bootstrap()
    )
}

fn emoji_target_model_id() -> &'static Mutex<Option<String>> {
    static TARGET: std::sync::OnceLock<Mutex<Option<String>>> = std::sync::OnceLock::new();
    TARGET.get_or_init(|| Mutex::new(None))
}

pub fn hide_emoji_picker(app: &AppHandle) {
    EMOJI_PICKER_OPEN.store(false, Ordering::SeqCst);
    *emoji_target_model_id()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = None;
    if let Some(view) = app.get_webview(MESSAGES_EMOJI_LABEL) {
        let _ = view.hide();
    }
}

pub fn set_emoji_picker_open(
    app: &AppHandle,
    open: bool,
    toggle: bool,
    model_id: Option<String>,
    anchor_x: Option<f64>,
    anchor_y: Option<f64>,
) -> Result<bool, String> {
    if !open {
        hide_emoji_picker(app);
        return Ok(false);
    }

    let state = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone();
    let target_id = model_id
        .filter(|id| !id.trim().is_empty())
        .or_else(|| state.active_model_id.clone());
    let Some(target_id) = target_id else {
        hide_emoji_picker(app);
        return Ok(false);
    };

    let current_target = emoji_target_model_id()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone();
    if toggle
        && EMOJI_PICKER_OPEN.load(Ordering::SeqCst)
        && current_target.as_deref() == Some(target_id.as_str())
    {
        hide_emoji_picker(app);
        return Ok(false);
    }

    let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) else {
        return Ok(false);
    };
    let size = window.inner_size().map_err(|err| err.to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let logical_w = size.width as f64 / scale;
    let logical_h = size.height as f64 / scale;
    let Some(panes) = message_panes(
        logical_w,
        logical_h,
        state.bar_placement,
        state.insights_open,
        state.notifications_open,
    ) else {
        return Ok(false);
    };

    let picker_w = EMOJI_PICKER_WIDTH.min((panes.chat_width - 16.0).max(240.0));
    let picker_h = EMOJI_PICKER_HEIGHT.min((panes.chat_height - 16.0).max(240.0));
    let raw_x = panes.chat_x + anchor_x.unwrap_or(16.0);
    let max_x = (panes.chat_x + panes.chat_width - picker_w - 8.0).max(panes.chat_x + 8.0);
    let x = raw_x.clamp(panes.chat_x + 8.0, max_x);

    let anchor_top = panes.chat_y + anchor_y.unwrap_or(panes.chat_height - 56.0);
    let preferred_y = anchor_top - picker_h - 8.0;
    let min_y = panes.chat_y + 8.0;
    let max_y = (panes.chat_y + panes.chat_height - picker_h - 8.0).max(min_y);
    let y = if preferred_y >= min_y {
        preferred_y.min(max_y)
    } else {
        (anchor_top + 40.0).clamp(min_y, max_y)
    };

    let emoji_view = if let Some(existing) = app.get_webview(MESSAGES_EMOJI_LABEL) {
        existing
    } else {
        let builder = tauri::webview::WebviewBuilder::new(
            MESSAGES_EMOJI_LABEL,
            WebviewUrl::App("index.html".into()),
        )
        .background_color(if APP_DARK.load(Ordering::SeqCst) {
            tauri::window::Color(24, 24, 22, 255)
        } else {
            tauri::window::Color(250, 248, 244, 255)
        })
        .initialization_script(emoji_picker_pane_script());
        #[cfg(target_os = "windows")]
        let builder = builder.additional_browser_args(APP_WEBVIEW_ARGS);
        window
            .add_child(
                builder,
                tauri::LogicalPosition::new(x, y),
                tauri::LogicalSize::new(picker_w, picker_h),
            )
            .map_err(|err| err.to_string())?
    };

    *emoji_target_model_id()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = Some(target_id);
    EMOJI_PICKER_OPEN.store(true, Ordering::SeqCst);
    place_webview(&emoji_view, x, y, picker_w, picker_h);
    let _ = emoji_view.set_focus();
    Ok(true)
}

pub fn insert_chat_emoji(app: &AppHandle, emoji: &str) -> Result<(), String> {
    if emoji.is_empty() || emoji.len() > 64 {
        return Ok(());
    }
    let target_id = emoji_target_model_id()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone()
        .or_else(|| {
            messages_hub_state()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .active_model_id
                .clone()
        });
    let Some(model_id) = target_id else {
        return Ok(());
    };
    let Some(of_view) = app.get_webview(&messages_of_label(&model_id)) else {
        return Ok(());
    };
    let emoji_json = serde_json::to_string(emoji).map_err(|err| err.to_string())?;
    let js = format!("window.__CF_INSERT_CHAT_EMOJI && window.__CF_INSERT_CHAT_EMOJI({emoji_json});");
    of_view.eval(&js).map_err(|err| err.to_string())
}

async fn emit_tabs_changed(app: &AppHandle) {
    let snapshot = get_message_tabs(app).await;
    let _ = app.emit("message-tabs-changed", snapshot);
}

async fn update_hub_title(app: &AppHandle, store: &SupabaseStore, active_model_id: Option<&str>) {
    let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) else {
        return;
    };
    let title = match active_model_id {
        Some(id) => match store.get_model(id).await {
            Ok(model) if !model.display_name.trim().is_empty() => {
                format!("Mensajes · {}", model.display_name)
            }
            _ => "Mensajes · CreatorFloww".to_owned(),
        },
        None => "Mensajes · CreatorFloww".to_owned(),
    };
    let _ = window.set_title(&title);
}

struct Slot {
    unauthorized: AtomicBool,
    profile: AtomicBool,
    balances: AtomicBool,
    transactions: AtomicBool,
    widened: AtomicBool,
    upserted: AtomicU64,
}

impl Slot {
    fn new() -> Self {
        Self {
            unauthorized: AtomicBool::new(false),
            profile: AtomicBool::new(false),
            balances: AtomicBool::new(false),
            transactions: AtomicBool::new(false),
            widened: AtomicBool::new(false),
            upserted: AtomicU64::new(0),
        }
    }
}

pub struct SyncBus {
    slots: Mutex<HashMap<String, Arc<Slot>>>,
}

impl SyncBus {
    pub fn new() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }

    fn begin(&self, model_id: &str) -> Arc<Slot> {
        let slot = Arc::new(Slot::new());
        self.slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(model_id.to_owned(), slot.clone());
        slot
    }

    fn mark_widened(&self, model_id: &str) {
        if let Some(slot) = self.slot(model_id) {
            slot.widened.store(true, Ordering::Relaxed);
        }
    }

    fn slot(&self, model_id: &str) -> Option<Arc<Slot>> {
        self.slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_id)
            .cloned()
    }
}

pub fn window_label(model_id: &str) -> String {
    format!("model-{model_id}")
}

pub async fn list_accounts(app: &AppHandle, store: &SupabaseStore) -> Result<Vec<ModelAccount>, String> {
    let models = store.list_models().await.map_err(|err| err.to_string())?;
    for model in &models {
        remember_model_id(&model.id);
    }
    Ok(models
        .into_iter()
        .map(|model| account(app, model))
        .collect())
}

pub async fn open_model_session(
    app: &AppHandle,
    store: &SupabaseStore,
    model_id: Option<String>,
) -> Result<ModelAccount, String> {
    let model = match model_id {
        Some(id) => store.get_model(&id).await.map_err(|err| err.to_string())?,
        None => {
            let open_ids = currently_open_model_ids(app);
            match store
                .find_reusable_empty_model(&open_ids)
                .await
                .map_err(|err| err.to_string())?
            {
                Some(existing_empty) => existing_empty,
                None => store
                    .create_model_partition()
                    .await
                    .map_err(|err| err.to_string())?,
            }
        }
    };
    remember_model_id(&model.id);
    let _ = detach_model_from_hub(app, None, &model.id).await;
    let remote_session = if model.of_user_id.is_some() {
        store.fetch_model_session(&model.id).await.ok()
    } else {
        None
    };
    let window = open_or_focus(app, &model, remote_session.as_ref())?;
    let label = window.label().to_string();
    spawn_reader(app.clone(), label, model.id.clone());
    Ok(account(app, model))
}

fn currently_open_model_ids(app: &AppHandle) -> Vec<String> {
    let ids: Vec<String> = known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .iter()
        .cloned()
        .collect();
    ids.into_iter()
        .filter(|id| {
            app.get_webview_window(&window_label(id)).is_some()
                || app.get_webview(&messages_of_label(id)).is_some()
        })
        .collect()
}

pub async fn delete_model_session(
    app: &AppHandle,
    store: &SupabaseStore,
    model_id: &str,
) -> Result<(), String> {
    let model = store.get_model(model_id).await.map_err(|err| err.to_string())?;
    let _ = detach_model_from_hub(app, Some(store), model_id).await;
    if let Some(window) = app.get_webview_window(&window_label(model_id)) {
        let _ = window.destroy();
    }
    store.delete_model(model_id).await.map_err(|err| err.to_string())?;
    forget_model_id(model_id);
    if let Some(engine) = app.try_state::<crate::notifications::NotifEngine>() {
        engine.reset_model_state(model_id);
    }
    if let Ok(directory) = partition_dir(app, &model.partition_id) {
        let _ = std::fs::remove_dir_all(directory);
    }
    let _ = app.emit("models-changed", ());
    Ok(())
}

pub fn all_tracked_model_ids(app: &AppHandle) -> Vec<String> {
    let mut ids: Vec<String> = known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .iter()
        .cloned()
        .collect();
    for id in &messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .open_model_ids
    {
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    for label in app.webviews().keys() {
        let extracted = label
            .strip_prefix("messages-")
            .and_then(|rest| rest.strip_suffix("-of").or_else(|| rest.strip_suffix("-insights")))
            .or_else(|| label.strip_prefix("model-"));
        if let Some(id) = extracted {
            if !id.is_empty() && !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_owned());
            }
        }
    }
    for label in app.webview_windows().keys() {
        if let Some(id) = label.strip_prefix("model-") {
            if !id.is_empty() && !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_owned());
            }
        }
    }
    ids
}

pub fn revoke_all_model_access_sync(app: &AppHandle) {
    STARTUP_SYNC_GEN.fetch_add(1, Ordering::SeqCst);
    HUB_VISIBLE.store(false, Ordering::SeqCst);

    let webview_labels: Vec<String> = app
        .webviews()
        .keys()
        .filter(|label| {
            label.starts_with("model-")
                || (label.starts_with("messages-")
                    && (label.ends_with("-of") || label.ends_with("-insights")))
        })
        .cloned()
        .collect();
    for label in webview_labels {
        if let Some(view) = app.get_webview(&label) {
            let _ = view.close();
        }
    }
    let window_labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.starts_with("model-"))
        .cloned()
        .collect();
    for label in window_labels {
        close_label(app, &label);
    }
    {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.open_model_ids.clear();
        state.active_model_id = None;
    }
    if let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) {
        park_messages_hub(&window);
    }
    known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    verified_auth_models()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    model_aliases()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    active_webview_flags()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    if let Some(engine) = app.try_state::<crate::notifications::NotifEngine>() {
        engine.reset_all_states();
    }
    let _ = app.emit("models-changed", ());
}

pub async fn revoke_model_access(app: &AppHandle, model_id: &str) {
    let _ = detach_model_from_hub(app, None, model_id).await;
    if let Some(window) = app.get_webview_window(&window_label(model_id)) {
        let _ = window.destroy();
    }
    forget_model_id(model_id);
    mark_model_auth_verified(model_id, false);
    active_webview_flags()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .remove(&messages_of_label(model_id));
    if let Some(engine) = app.try_state::<crate::notifications::NotifEngine>() {
        engine.reset_model_state(model_id);
    }
}

pub fn start_pending_fans_flusher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if APP_QUITTING.load(Ordering::SeqCst) {
                break;
            }
            let Some(store) = app.try_state::<SupabaseStore>() else {
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            };
            store.wait_for_pending_fans_flush().await;
            if APP_QUITTING.load(Ordering::SeqCst) {
                break;
            }
            let revoked = store.flush_pending_fans().await;
            if !revoked.is_empty() {
                store.invalidate_model_list();
                for model_id in revoked {
                    revoke_model_access(&app, &model_id).await;
                }
                let _ = app.emit("models-changed", ());
            }
        }
    });
}

pub fn start_background_monitors(app: AppHandle) {
    let my_gen = STARTUP_SYNC_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        if APP_QUITTING.load(Ordering::SeqCst)
            || STARTUP_SYNC_GEN.load(Ordering::SeqCst) != my_gen
        {
            return;
        }
        let models = {
            let Some(store) = app.try_state::<SupabaseStore>() else {
                return;
            };
            if !store.has_session() {
                return;
            }
            store.invalidate_model_list();
            store.list_models().await.unwrap_or_default()
        };
        let allowed_ids: HashSet<String> = models.iter().map(|m| m.id.clone()).collect();
        for tracked_id in all_tracked_model_ids(&app) {
            if !allowed_ids.contains(&tracked_id)
                && !allowed_ids.contains(&resolve_model_alias(&tracked_id))
            {
                revoke_model_access(&app, &tracked_id).await;
            }
        }
        let mut auth_model_ids = Vec::new();
        for model in models {
            remember_model_id(&model.id);
            if model.of_user_id.is_none() {
                continue;
            }
            auth_model_ids.push(model.id);
        }
        let total = auth_model_ids.len();
        if total == 0 {
            let _ = app.emit(
                "startup-sync-status",
                serde_json::json!({ "syncing": false, "completed": 0, "total": 0 }),
            );
            return;
        }
        let _ = app.emit(
            "startup-sync-status",
            serde_json::json!({ "syncing": true, "completed": 0, "total": total }),
        );
        for model_id in &auth_model_ids {
            if APP_QUITTING.load(Ordering::SeqCst)
                || STARTUP_SYNC_GEN.load(Ordering::SeqCst) != my_gen
            {
                return;
            }
            for _ in 0..40 {
                if URGENT_OPEN_COUNT.load(Ordering::SeqCst) == 0
                    || APP_QUITTING.load(Ordering::SeqCst)
                    || STARTUP_SYNC_GEN.load(Ordering::SeqCst) != my_gen
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            if APP_QUITTING.load(Ordering::SeqCst)
                || STARTUP_SYNC_GEN.load(Ordering::SeqCst) != my_gen
            {
                return;
            }
            let _ = ensure_background_monitor(&app, model_id).await;
            tokio::time::sleep(Duration::from_millis(450)).await;
        }

        // Wait briefly for the parked OnlyFans WebViews to initialize their signed API client,
        // then silently sync every accessible model (owner, admin, chatter, or dropper).
        tokio::time::sleep(Duration::from_millis(3200)).await;
        let mut completed = 0usize;
        for model_id in auth_model_ids {
            if APP_QUITTING.load(Ordering::SeqCst)
                || STARTUP_SYNC_GEN.load(Ordering::SeqCst) != my_gen
            {
                return;
            }
            let (Some(store), Some(bus)) = (
                app.try_state::<SupabaseStore>(),
                app.try_state::<SyncBus>(),
            ) else {
                return;
            };
            if !store.has_session() {
                return;
            }
            let _ = sync_model_silently(&app, &store, &bus, &model_id).await;
            completed += 1;
            let _ = app.emit(
                "startup-sync-status",
                serde_json::json!({
                    "syncing": completed < total,
                    "completed": completed,
                    "total": total,
                }),
            );
        }
        let _ = app.emit("models-changed", ());
        let _ = app.emit("dropper-activity-changed", ());
        let _ = app.emit(
            "startup-sync-status",
            serde_json::json!({ "syncing": false, "completed": total, "total": total }),
        );
    });
}

async fn sync_model_silently(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: &SyncBus,
    model_id: &str,
) -> Result<(), String> {
    if APP_QUITTING.load(Ordering::SeqCst) {
        return Ok(());
    }
    let mut webview_opt = onlyfans_webview(app, model_id).ok();
    for _ in 0..6 {
        if webview_opt.is_some() || APP_QUITTING.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
        webview_opt = onlyfans_webview(app, model_id).ok();
    }
    let Some(webview) = webview_opt else {
        return Err("WebView de fondo no disponible".to_owned());
    };
    let capture_label = if app.get_webview(&messages_of_label(model_id)).is_some() {
        messages_of_label(model_id)
    } else {
        window_label(model_id)
    };
    let _ = webview.eval("window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)");
    for attempt in 0..4 {
        if APP_QUITTING.load(Ordering::SeqCst) {
            return Ok(());
        }
        match pull_model_api_startup(app, store, bus, model_id, &capture_label).await {
            Ok(()) => {
                let _ = store.refresh_fan_spend_peaks(model_id).await;
                return Ok(());
            }
            Err(err) if retryable_sync_error(&err) && attempt < 3 => {
                tokio::time::sleep(Duration::from_millis(1600)).await;
                let _ = webview.eval("window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)");
            }
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

async fn pull_model_api_startup(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: &SyncBus,
    model_id: &str,
    capture_label: &str,
) -> Result<(), String> {
    let me = crate::of_api::get_me(app, model_id).await?;
    let me_body = serde_json::to_string(&me).map_err(|err| err.to_string())?;
    record_capture(
        app,
        store,
        bus,
        capture_label,
        model_id,
        "https://onlyfans.com/api2/v2/users/me",
        200,
        &me_body,
    )
    .await?;

    if let Ok(balances) = crate::of_api::get_balances(app, model_id).await {
        if let Ok(balances_body) = serde_json::to_string(&balances) {
            let _ = record_capture(
                app,
                store,
                bus,
                capture_label,
                model_id,
                "https://onlyfans.com/api2/v2/payouts/balances",
                200,
                &balances_body,
            )
            .await;
        }
    }

    // Pull up to 6 pages (300 transactions) covering at least the last 14 days so Dashboard & reports are 100% up-to-date.
    let cutoff_unix = chrono::Utc::now().timestamp() - 14 * 86_400;
    let mut marker: Option<String> = None;
    for _ in 0..6 {
        let Ok(page) = crate::of_api::list_transactions(app, model_id, 50, marker.as_deref()).await else {
            break;
        };
        let list = crate::of_api::page_list(&page);
        let empty = list.map(|items| items.is_empty()).unwrap_or(true);
        let reached_cutoff = list
            .and_then(|items| items.last())
            .and_then(|entry| {
                entry
                    .get("createdAt")
                    .or_else(|| entry.get("created_at"))
                    .and_then(|v| v.as_str())
            })
            .and_then(crate::supabase::unix_seconds)
            .is_some_and(|ts| ts < cutoff_unix);
        if let Ok(body) = serde_json::to_string(&page) {
            let _ = record_capture(
                app,
                store,
                bus,
                capture_label,
                model_id,
                "https://onlyfans.com/api2/v2/payouts/transactions",
                200,
                &body,
            )
            .await;
        }
        if empty || reached_cutoff {
            break;
        }
        match crate::of_api::next_marker(&page) {
            Some(next) => marker = Some(next),
            None => break,
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    // One sample for dashboard metrics. Additional pages belong to manual sync.
    if let Ok(page) = crate::of_api::list_subscribers(app, model_id, "active", 20, 0).await {
        if let Ok(body) = serde_json::to_string(&page) {
            let _ = record_capture(
                app,
                store,
                bus,
                capture_label,
                model_id,
                "https://onlyfans.com/api2/v2/subscriptions/subscribers?type=active",
                200,
                &body,
            )
            .await;
        }
    }

    // Recent subscription notifications (up to 3 pages) for Dropper reports.
    let mut from_id: Option<String> = None;
    for _ in 0..3 {
        let Ok(page) = crate::of_api::list_subscription_notifications(
            app,
            model_id,
            50,
            from_id.as_deref(),
        )
        .await
        else {
            break;
        };
        let list = crate::of_api::page_list(&page);
        let count = list.map(|items| items.len()).unwrap_or(0);
        let last_id = list.and_then(|items| {
            items.last().and_then(|entry| {
                entry.get("id").and_then(|val| match val {
                    serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
            })
        });
        if let Ok(body) = serde_json::to_string(&page) {
            let _ = record_capture(
                app,
                store,
                bus,
                capture_label,
                model_id,
                "https://onlyfans.com/api2/v2/users/notifications?limit=50&type=subscribed",
                200,
                &body,
            )
            .await;
        }
        if count < 50 {
            break;
        }
        let Some(next) = last_id else {
            break;
        };
        if from_id.as_deref() == Some(next.as_str()) {
            break;
        }
        from_id = Some(next);
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    Ok(())
}

pub fn schedule_background_monitor(app: &AppHandle, model_id: String) {
    if APP_QUITTING.load(Ordering::SeqCst) {
        return;
    }
    let app_async = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = ensure_background_monitor(&app_async, &model_id).await;
    });
}

async fn ensure_background_monitor(app: &AppHandle, model_id: &str) -> Result<(), String> {
    if APP_QUITTING.load(Ordering::SeqCst) {
        return Ok(());
    }
    let (model, remote_session) = {
        let Some(store) = app.try_state::<SupabaseStore>() else {
            return Ok(());
        };
        if !store.has_session() {
            return Ok(());
        }
        let Ok(model) = store.get_model(model_id).await else {
            return Ok(());
        };
        if model.of_user_id.is_none() {
            return Ok(());
        }
        let session = store.fetch_model_session(&model.id).await.ok();
        (model, session)
    };
    let _gate = hub_async_gate().lock().await;
    if APP_QUITTING.load(Ordering::SeqCst) {
        return Ok(());
    }
    let app_inner = app.clone();
    run_on_main_async(app, move || {
        ensure_background_monitor_on_main(&app_inner, &model, remote_session.as_ref())
    })
    .await
}

fn ensure_background_monitor_on_main(
    app: &AppHandle,
    model: &Model,
    remote_session: Option<&RemoteSession>,
) -> Result<(), String> {
    if APP_QUITTING.load(Ordering::SeqCst) {
        return Ok(());
    }
    if model.of_user_id.is_none() {
        return Ok(());
    }
    remember_model_id(&model.id);
    if app.get_webview_window(&window_label(&model.id)).is_some() {
        return Ok(());
    }
    let of_label = messages_of_label(&model.id);
    if app.get_webview(&of_label).is_some() {
        spawn_reader(app.clone(), of_label, model.id.clone());
        return Ok(());
    }
    let placement = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .bar_placement;
    let initial_panes = default_message_panes(placement);
    let window = ensure_hub_window(
        app,
        &model.display_name,
        HUB_VISIBLE.load(Ordering::SeqCst),
        &initial_panes,
    )?;
    let directory = partition_dir(app, &model.partition_id)?;
    std::fs::create_dir_all(&directory).map_err(|err| err.to_string())?;
    let nav_model_id = model.id.clone();
    let init_script = match remote_session {
        Some(session) => with_seeded_local_storage(
            capture_script(&model.id, true, model.of_user_id.as_deref()),
            &session.local_storage,
        ),
        None => capture_script(&model.id, true, model.of_user_id.as_deref()),
    };
    let builder = tauri::webview::WebviewBuilder::new(
        of_label.clone(),
        WebviewUrl::External(chats_url()?),
    )
    .background_color(tauri::window::Color(15, 23, 42, 255))
    .data_directory(directory)
    .initialization_script(init_script)
    .on_navigation(move |url| navigation_allowed(&nav_model_id, url))
    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
    .on_page_load(|webview, payload| {
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
            && payload
                .url()
                .host_str()
                .is_some_and(|h| h == "onlyfans.com" || h.ends_with(".onlyfans.com"))
        {
            let _ = webview.eval("window.__cfPollNotifications?.()");
        }
    })
    .focused(false);
    let builder = if let Some(ua) = remote_session
        .map(|s| s.user_agent.trim())
        .filter(|ua| !ua.is_empty())
    {
        builder.user_agent(ua)
    } else {
        builder
    };
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(FAST_WEBVIEW_ARGS);
    let created = window
        .add_child(
            builder,
            tauri::LogicalPosition::new(initial_panes.chat_x, initial_panes.chat_y),
            tauri::LogicalSize::new(initial_panes.chat_width, initial_panes.chat_height),
        )
        .map_err(|err| err.to_string())?;
    let is_active_visible = HUB_VISIBLE.load(Ordering::SeqCst)
        && messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .active_model_id
            .as_deref()
            == Some(model.id.as_str());
    if !is_active_visible {
        park_of_webview(&created);
    }
    spawn_reader(app.clone(), of_label.clone(), model.id.clone());
    schedule_session_sync(app, model.id.clone(), of_label);
    Ok(())
}

pub async fn sync_model_data(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: &SyncBus,
    model_id: &str,
) -> Result<SyncReport, String> {
    store.get_model(model_id).await.map_err(|err| err.to_string())?;
    let slot = bus.begin(model_id);
    let in_hub_tabs = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .open_model_ids
        .iter()
        .any(|id| id == model_id);
    let messages_sync = if let Some(existing) = app.get_webview(&messages_of_label(model_id)) {
        Some(begin_messages_sync(&existing, model_id)?)
    } else if in_hub_tabs && app.get_window(MESSAGES_WINDOW_LABEL).is_some() {
        return Err(
            "La ventana de Messages aún no está lista. Espera un momento y sincroniza de nuevo."
                .to_owned(),
        );
    } else {
        let opened = open_model_session(app, store, Some(model_id.to_owned())).await?;
        let window = app
            .get_webview_window(&window_label(model_id))
            .ok_or_else(|| "no se pudo abrir la ventana de OnlyFans".to_owned())?;
        if opened.model.of_user_id.is_some() {
            prime_window(&window, true)?;
        }
        None
    };
    let webview = if let Some(guard) = &messages_sync {
        guard.webview.clone()
    } else {
        app.get_webview_window(&window_label(model_id))
            .ok_or_else(|| "no se pudo abrir la ventana de OnlyFans".to_owned())?
            .as_ref()
            .clone()
    };
    if messages_sync.is_some() {
        spawn_reader(app.clone(), messages_of_label(model_id), model_id.to_owned());
    }
    let capture_label = if messages_sync.is_some() {
        messages_of_label(model_id)
    } else {
        window_label(model_id)
    };
    let _ = webview.eval("window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)");
    let mut last_err = String::new();
    for attempt in 0..4 {
        match pull_model_api(app, store, bus, model_id, &capture_label).await {
            Ok(()) => {
                last_err.clear();
                break;
            }
            Err(err) if retryable_sync_error(&err) && attempt < 3 => {
                last_err = err;
                tokio::time::sleep(Duration::from_millis(800)).await;
                let _ = webview.eval("window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)");
            }
            Err(err) => {
                last_err = err;
                break;
            }
        }
    }
    if !last_err.is_empty() {
        let linked = store
            .get_model(model_id)
            .await
            .map(|model| model.of_user_id.is_some())
            .unwrap_or(false);
        if !linked {
            return Err(friendly_sync_error(&last_err));
        }
    }
    let _ = store.refresh_fan_spend_peaks(model_id).await;
    let model = store.get_model(model_id).await.map_err(|err| err.to_string())?;
    Ok(SyncReport {
        transactions_upserted: slot.upserted.load(Ordering::Relaxed),
        model: account(app, model),
    })
}

fn retryable_sync_error(err: &str) -> bool {
    err.contains("CLIENT_NOT_READY") || err.contains("Timeout") || err.contains("no está lista")
}

fn friendly_sync_error(err: &str) -> String {
    if err.contains("CLIENT_NOT_READY") || err.contains("Timeout") {
        return "OnlyFans todavía no entregó la sesión. Deja la ventana abierta en el inicio de la cuenta y pulsa Sincronizar otra vez.".to_owned();
    }
    if err.contains("Sesión expirada") || err.contains("no autenticada") {
        return "La ventana no tiene la sesión iniciada. Entra a la cuenta de OnlyFans y pulsa Sincronizar.".to_owned();
    }
    err.to_owned()
}

async fn pull_model_api(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: &SyncBus,
    model_id: &str,
    capture_label: &str,
) -> Result<(), String> {
    let me = crate::of_api::get_me(app, model_id).await?;
    let me_body = serde_json::to_string(&me).map_err(|err| err.to_string())?;
    record_capture(
        app,
        store,
        bus,
        capture_label,
        model_id,
        "https://onlyfans.com/api2/v2/users/me",
        200,
        &me_body,
    )
    .await?;
    let balances = crate::of_api::get_balances(app, model_id).await?;
    let balances_body = serde_json::to_string(&balances).map_err(|err| err.to_string())?;
    record_capture(
        app,
        store,
        bus,
        capture_label,
        model_id,
        "https://onlyfans.com/api2/v2/payouts/balances",
        200,
        &balances_body,
    )
    .await?;

    let mut marker: Option<String> = None;
    for _ in 0..40 {
        let page = match crate::of_api::list_transactions(app, model_id, 50, marker.as_deref()).await {
            Ok(page) => page,
            Err(err) if crate::of_api::stop_sync(&err) => return Err(err),
            Err(err) => return Err(err),
        };
        let empty = crate::of_api::page_list(&page).map(|list| list.is_empty()).unwrap_or(true);
        let body = serde_json::to_string(&page).map_err(|err| err.to_string())?;
        record_capture(
            app,
            store,
            bus,
            capture_label,
            model_id,
            "https://onlyfans.com/api2/v2/payouts/transactions",
            200,
            &body,
        )
        .await?;
        if empty {
            break;
        }
        match crate::of_api::next_marker(&page) {
            Some(next) => marker = Some(next),
            None => break,
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let mut offset = 0_u32;
    for _ in 0..40 {
        let page = match crate::of_api::list_subscribers(app, model_id, "all", 50, offset).await {
            Ok(page) => page,
            Err(err) if crate::of_api::stop_sync(&err) => return Err(err),
            Err(err) => return Err(err),
        };
        let count = crate::of_api::page_list(&page).map(|list| list.len()).unwrap_or(0);
        let body = serde_json::to_string(&page).map_err(|err| err.to_string())?;
        record_capture(
            app,
            store,
            bus,
            capture_label,
            model_id,
            "https://onlyfans.com/api2/v2/subscriptions/subscribers?type=all",
            200,
            &body,
        )
        .await?;
        if count == 0 {
            break;
        }
        offset += 50;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let mut from_id: Option<String> = None;
    for _ in 0..5 {
        let page = match crate::of_api::list_subscription_notifications(
            app,
            model_id,
            50,
            from_id.as_deref(),
        )
        .await
        {
            Ok(page) => page,
            Err(err) if crate::of_api::stop_sync(&err) => return Err(err),
            Err(_) => break,
        };
        let list = crate::of_api::page_list(&page);
        let count = list.map(|items| items.len()).unwrap_or(0);
        let last_id = list.and_then(|items| {
            items.last().and_then(|entry| {
                entry.get("id").and_then(|val| match val {
                    serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
            })
        });
        let has_more = page
            .get("hasMore")
            .and_then(|val| val.as_bool())
            .unwrap_or(false);
        let body = serde_json::to_string(&page).map_err(|err| err.to_string())?;
        record_capture(
            app,
            store,
            bus,
            capture_label,
            model_id,
            "https://onlyfans.com/api2/v2/users/notifications?limit=50&type=subscribed",
            200,
            &body,
        )
        .await?;
        if count == 0 || !has_more {
            break;
        }
        match last_id {
            Some(next) if from_id.as_deref() != Some(next.as_str()) => from_id = Some(next),
            _ => break,
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn record_capture(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: &SyncBus,
    window_label_value: &str,
    model_id: &str,
    url: &str,
    status: u16,
    body: &str,
) -> Result<(), String> {
    if !capture_window_matches(window_label_value, model_id) {
        return Err("la ventana no corresponde a la modelo".to_owned());
    }
    if body.len() > 1_500_000 {
        return Err("la respuesta de OnlyFans es demasiado grande".to_owned());
    }
    if !store.has_session() {
        return Ok(());
    }
    let effective_model_id = resolve_model_alias(model_id);
    let was_unauthenticated = store
        .get_model(&effective_model_id)
        .await
        .map(|m| m.of_user_id.is_none())
        .unwrap_or(false);

    let outcome = match ingest_body(store, &effective_model_id, url, status, body).await {
        Ok(outcome) => outcome,
        Err(err) => {
            let msg = err.to_string();
            if crate::supabase::is_forbidden_error(&err) {
                store.invalidate_model_list();
                revoke_model_access(app, &effective_model_id).await;
                let _ = app.emit("models-changed", ());
                return Err(msg);
            }
            if was_unauthenticated && msg.contains("ya está agregada") {
                if try_adopt_duplicate_profile(app, store, model_id, &effective_model_id, body)
                    .await
                    .is_some()
                {
                    let _ = app.emit("models-changed", ());
                    return Ok(());
                }
            }
            return Err(msg);
        }
    };
    let Some(outcome) = outcome else {
        return Ok(());
    };
    note(bus, &effective_model_id, &outcome);

    if outcome.kind == crate::sync::CaptureKind::Profile {
        if outcome.unauthorized {
            mark_model_auth_verified(&effective_model_id, false);
            if let Some(engine) = app.try_state::<crate::notifications::NotifEngine>() {
                engine.reset_model_state(&effective_model_id);
            }
            schedule_forced_session_restore(
                app,
                effective_model_id.clone(),
                window_label_value.to_owned(),
            );
        } else {
            mark_model_auth_verified(&effective_model_id, true);
            trigger_immediate_notif_poll(app, window_label_value);
            schedule_session_sync(
                app,
                effective_model_id.clone(),
                window_label_value.to_owned(),
            );
            if was_unauthenticated {
                if let Ok(updated) = store.get_model(&effective_model_id).await {
                    if updated.of_user_id.is_some() {
                        on_model_first_authenticated(app, model_id, &updated);
                    }
                }
            }
        }
    }

    if !outcome.unauthorized {
        if outcome.dropper_activity_changed {
            let _ = app.emit("dropper-activity-changed", effective_model_id.clone());
        }
        if outcome.model_data_changed {
            let _ = app.emit("models-changed", ());
        }
        if let Some(fan_id) = &outcome.fan_id {
            let _ = app.emit(
                "fan-insights-changed",
                serde_json::json!({ "modelId": effective_model_id, "ofFanId": fan_id }),
            );
        }
    }
    Ok(())
}

fn on_model_first_authenticated(app: &AppHandle, raw_window_model_id: &str, updated: &Model) {
    let label_name = if !updated.display_name.trim().is_empty() {
        updated.display_name.trim().to_owned()
    } else if !updated.username.trim().is_empty() {
        format!("@{}", updated.username.trim())
    } else {
        "OnlyFans".to_owned()
    };
    let title = if !updated.username.trim().is_empty() && !updated.display_name.trim().is_empty() {
        format!(
            "{} (@{}) · CreatorFloww",
            updated.display_name.trim(),
            updated.username.trim()
        )
    } else {
        format!("{label_name} · CreatorFloww")
    };
    if let Some(win) = app.get_webview_window(&window_label(raw_window_model_id)) {
        let _ = win.set_title(&title);
        let banner_js = format!(
            "window.__CF_LOGIN_READY && window.__CF_LOGIN_READY({});",
            js_string(&label_name)
        );
        let _ = win.eval(&banner_js);
    }
    let _ = app.emit("model-login-completed", account(app, updated.clone()));
    trigger_immediate_notif_poll(app, &messages_of_label(&updated.id));
    trigger_immediate_notif_poll(app, &window_label(raw_window_model_id));
    schedule_session_sync(app, updated.id.clone(), messages_of_label(&updated.id));
    schedule_session_sync(app, updated.id.clone(), window_label(raw_window_model_id));
    schedule_background_monitor(app, updated.id.clone());
}

async fn try_adopt_duplicate_profile(
    app: &AppHandle,
    store: &SupabaseStore,
    raw_window_model_id: &str,
    placeholder_id: &str,
    body: &str,
) -> Option<Model> {
    let parsed: serde_json::Value = serde_json::from_str(body).ok()?;
    let obj = parsed.as_object()?;
    let of_user_id = match obj.get("id")? {
        serde_json::Value::String(s) if !s.trim().is_empty() => s.trim().to_owned(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let username = obj.get("username").and_then(|v| v.as_str()).unwrap_or("");
    let display_name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("displayName").and_then(|v| v.as_str()))
        .unwrap_or("");
    let avatar_url = obj
        .get("avatarThumbs")
        .and_then(|t| t.get("c144"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("avatar").and_then(|v| v.as_str()).filter(|s| !s.is_empty()));

    let (adopted, old_partition) = store
        .adopt_partition_into_existing_model(
            placeholder_id,
            &of_user_id,
            username,
            display_name,
            avatar_url,
        )
        .await
        .ok()??;

    register_model_alias(raw_window_model_id, &adopted.id);
    register_model_alias(placeholder_id, &adopted.id);
    remember_model_id(&adopted.id);

    if app.get_webview_window(&window_label(&adopted.id)).is_none()
        && app.get_webview(&messages_of_label(&adopted.id)).is_none()
    {
        if !old_partition.is_empty() {
            if let Ok(old_dir) = partition_dir(app, &old_partition) {
                let _ = std::fs::remove_dir_all(old_dir);
            }
        }
    }
    on_model_first_authenticated(app, raw_window_model_id, &adopted);
    Some(adopted)
}

pub(crate) fn capture_window_matches(label: &str, model_id: &str) -> bool {
    label == window_label(model_id) || label == format!("messages-{model_id}-of")
}

fn note(bus: &SyncBus, model_id: &str, outcome: &IngestOutcome) {
    let Some(slot) = bus.slot(model_id) else {
        return;
    };
    match outcome.kind {
        crate::sync::CaptureKind::Profile if outcome.unauthorized => {
            slot.unauthorized.store(true, Ordering::Relaxed);
        }
        crate::sync::CaptureKind::Profile => {
            slot.profile.store(true, Ordering::Relaxed);
        }
        crate::sync::CaptureKind::Balances => {
            slot.balances.store(true, Ordering::Relaxed);
        }
        crate::sync::CaptureKind::Transactions | crate::sync::CaptureKind::Chat => {
            slot.transactions.store(true, Ordering::Relaxed);
            if let Some(stats) = outcome.earnings {
                slot.upserted.fetch_add(stats.upserted, Ordering::Relaxed);
            }
        }
        crate::sync::CaptureKind::Subscriber
        | crate::sync::CaptureKind::SubscriptionFeed
        | crate::sync::CaptureKind::Publication
        | crate::sync::CaptureKind::CreatorPosts => {}
    }
}

pub async fn get_message_tabs(app: &AppHandle) -> MessageTabsState {
    let mut state = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if app.get_window(MESSAGES_WINDOW_LABEL).is_none() || !HUB_VISIBLE.load(Ordering::SeqCst) {
        state.open_model_ids.clear();
        state.active_model_id = None;
        return state.clone();
    }
    state
        .open_model_ids
        .retain(|id| app.get_webview(&messages_of_label(id)).is_some());
    if let Some(active) = state.active_model_id.clone() {
        if !state.open_model_ids.contains(&active) {
            state.active_model_id = state.open_model_ids.first().cloned();
        }
    } else {
        state.active_model_id = state.open_model_ids.first().cloned();
    }
    state.clone()
}

pub async fn select_message_tab(
    app: &AppHandle,
    store: &SupabaseStore,
    model_id: &str,
) -> Result<(), String> {
    let already_open = {
        let state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        HUB_VISIBLE.load(Ordering::SeqCst)
            && state.open_model_ids.iter().any(|id| id == model_id)
            && app.get_window(MESSAGES_WINDOW_LABEL).is_some()
            && app.get_webview(&messages_of_label(model_id)).is_some()
    };
    if !already_open {
        return open_messages(app, store, model_id, None).await;
    }
    {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.active_model_id = Some(model_id.to_owned());
    }
    hide_emoji_picker(app);
    update_hub_title(app, store, Some(model_id)).await;
    layout_messages_hub(app);
    if let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) {
        let _ = focus_window(&window);
    }
    if let Some(of_view) = app.get_webview(&messages_of_label(model_id)) {
        let _ = of_view.set_focus();
        let _ = of_view.eval("window.__CF_REPORT_ACTIVE_FAN?.()");
    }
    emit_tabs_changed(app).await;
    Ok(())
}

pub async fn close_message_tab(
    app: &AppHandle,
    store: Option<&SupabaseStore>,
    model_id: &str,
) -> Result<(), String> {
    hide_emoji_picker(app);
    if let Some(of_view) = app.get_webview(&messages_of_label(model_id)) {
        park_of_webview(&of_view);
    }
    if let Some(insights) = app.get_webview(&messages_insights_label(model_id)) {
        let _ = insights.hide();
    }
    finish_removing_tab(app, store, model_id).await
}

async fn detach_model_from_hub(
    app: &AppHandle,
    store: Option<&SupabaseStore>,
    model_id: &str,
) -> Result<(), String> {
    if let Some(of_view) = app.get_webview(&messages_of_label(model_id)) {
        let _ = of_view.close();
    }
    if let Some(insights) = app.get_webview(&messages_insights_label(model_id)) {
        let _ = insights.close();
    }
    finish_removing_tab(app, store, model_id).await
}

async fn finish_removing_tab(
    app: &AppHandle,
    store: Option<&SupabaseStore>,
    model_id: &str,
) -> Result<(), String> {
    let next_active = {
        let mut state = messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let removed_idx = state.open_model_ids.iter().position(|id| id == model_id);
        state.open_model_ids.retain(|id| id != model_id);
        if state.open_model_ids.is_empty() {
            state.active_model_id = None;
        } else if state.active_model_id.as_deref() == Some(model_id) {
            let pick = removed_idx
                .map(|idx| idx.saturating_sub(1).min(state.open_model_ids.len() - 1))
                .unwrap_or(0);
            state.active_model_id = state.open_model_ids.get(pick).cloned();
        }
        state.active_model_id.clone()
    };
    if next_active.is_none() {
        HUB_VISIBLE.store(false, Ordering::SeqCst);
        if let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) {
            park_every_of_webview(app);
            park_messages_hub(&window);
        }
    } else {
        if let Some(store) = store {
            update_hub_title(app, store, next_active.as_deref()).await;
        }
        layout_messages_hub(app);
        if let Some(active_id) = &next_active {
            if let Some(of_view) = app.get_webview(&messages_of_label(active_id)) {
                let _ = of_view.set_focus();
            }
        }
    }
    emit_tabs_changed(app).await;
    let _ = app.emit("models-changed", ());
    Ok(())
}

fn default_message_panes(placement: MessageBarPlacement) -> MessagePanes {
    message_panes(1280.0, 800.0, placement, true, false).unwrap_or(MessagePanes {
        tabs_x: 0.0,
        tabs_y: 0.0,
        tabs_width: 1280.0,
        tabs_height: TAB_BAR_HEIGHT,
        notifs_x: 0.0,
        notifs_y: TAB_BAR_HEIGHT,
        notifs_width: 0.0,
        notifs_height: 800.0 - TAB_BAR_HEIGHT,
        chat_x: 0.0,
        chat_y: TAB_BAR_HEIGHT,
        chat_width: 900.0,
        chat_height: 800.0 - TAB_BAR_HEIGHT,
        insights_x: 900.0,
        insights_y: TAB_BAR_HEIGHT,
        insights_width: 380.0,
        insights_height: 800.0 - TAB_BAR_HEIGHT,
    })
}

fn ensure_hub_window(
    app: &AppHandle,
    display_name: &str,
    visible: bool,
    initial_panes: &MessagePanes,
) -> Result<tauri::Window, String> {
    if let Some(existing) = app.get_window(MESSAGES_WINDOW_LABEL) {
        return Ok(existing);
    }
    let title = if display_name.trim().is_empty() {
        "Mensajes · CreatorFloww".to_owned()
    } else {
        format!("Mensajes · {}", display_name.trim())
    };
    let created = tauri::window::WindowBuilder::new(app, MESSAGES_WINDOW_LABEL)
        .title(title)
        .inner_size(1280.0, 800.0)
        .min_inner_size(980.0, 640.0)
        .center()
        .visible(visible)
        .focused(visible)
        .resizable(true)
        .closable(true)
        .build()
        .map_err(|err| err.to_string())?;
    let tabs_builder = tauri::webview::WebviewBuilder::new(
        MESSAGES_TABS_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .background_color(tauri::window::Color(15, 23, 42, 255))
    .initialization_script(tabs_script());
    #[cfg(target_os = "windows")]
    let tabs_builder = tabs_builder.additional_browser_args(APP_WEBVIEW_ARGS);
    created
        .add_child(
            tabs_builder,
            tauri::LogicalPosition::new(initial_panes.tabs_x, initial_panes.tabs_y),
            tauri::LogicalSize::new(initial_panes.tabs_width, initial_panes.tabs_height),
        )
        .map_err(|err| err.to_string())?;

    let notifs_builder = tauri::webview::WebviewBuilder::new(
        MESSAGES_NOTIFS_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .background_color(tauri::window::Color(15, 23, 42, 255))
    .initialization_script(notifications_pane_script());
    #[cfg(target_os = "windows")]
    let notifs_builder = notifs_builder.additional_browser_args(APP_WEBVIEW_ARGS);
    if let Ok(notifs_view) = created.add_child(
        notifs_builder,
        tauri::LogicalPosition::new(initial_panes.notifs_x, initial_panes.notifs_y),
        tauri::LogicalSize::new(
            initial_panes.notifs_width.max(NOTIFS_WIDTH),
            initial_panes.notifs_height.max(200.0),
        ),
    ) {
        if !messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .notifications_open
        {
            let _ = notifs_view.hide();
        }
    }

    let host = created.clone();
    let closing = created.clone();
    let app_for_events = app.clone();
    let layout_queued = Arc::new(AtomicBool::new(false));
    created.on_window_event(move |event| {
        let relayout = match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                HUB_VISIBLE.store(false, Ordering::SeqCst);
                let (removed_ids, snapshot) = {
                    let mut state = messages_hub_state()
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    let prev = state.open_model_ids.clone();
                    state.open_model_ids.clear();
                    state.active_model_id = None;
                    state.notifications_open = false;
                    (prev, state.clone())
                };
                if let Some(notifs_view) = app_for_events.get_webview(MESSAGES_NOTIFS_LABEL) {
                    let _ = notifs_view.hide();
                }
                hide_emoji_picker(&app_for_events);
                for id in removed_ids {
                    if let Some(of_view) = app_for_events.get_webview(&messages_of_label(&id)) {
                        park_of_webview(&of_view);
                    }
                    if let Some(ins) = app_for_events.get_webview(&messages_insights_label(&id)) {
                        let _ = ins.hide();
                    }
                }
                park_every_of_webview(&app_for_events);
                park_messages_hub(&closing);
                let _ = app_for_events.emit("message-tabs-changed", snapshot);
                let _ = app_for_events.emit("models-changed", ());
                false
            }
            tauri::WindowEvent::Resized(size) => {
                hide_emoji_picker(&app_for_events);
                size.width > 0 && size.height > 0
            }
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                hide_emoji_picker(&app_for_events);
                true
            }
            _ => false,
        };
        if relayout && !layout_queued.swap(true, Ordering::AcqRel) {
            let queued = layout_queued.clone();
            let app_layout = app_for_events.clone();
            let posted = host.run_on_main_thread(move || {
                queued.store(false, Ordering::Release);
                layout_messages_hub(&app_layout);
            });
            if posted.is_err() {
                layout_queued.store(false, Ordering::Release);
                layout_messages_hub(&app_for_events);
            }
        }
    });
    if !visible {
        park_messages_hub(&created);
    }
    Ok(created)
}

pub async fn open_messages(
    app: &AppHandle,
    store: &SupabaseStore,
    model_id: &str,
    fan_id: Option<&str>,
) -> Result<(), String> {
    let _urgent = UrgentOpenGuard::enter();
    let model = store.get_model(model_id).await.map_err(|err| err.to_string())?;
    remember_model_id(&model.id);
    let target_chat_url = match fan_id {
        Some(raw) if !raw.trim().is_empty() => {
            let clean = normalize_fan_id(raw).ok_or_else(|| "ID de fan inválido.".to_owned())?;
            if model.of_user_id.as_deref() == Some(clean.as_str()) {
                return Err("ID de fan inválido.".to_owned());
            }
            let url_str = format!("https://onlyfans.com/my/chats/chat/{clean}");
            let parsed = url_str
                .parse::<Url>()
                .map_err(|_| "Chat inválido.".to_owned())?;
            Some(parsed)
        }
        _ => None,
    };
    let remote_session = store.fetch_model_session(&model.id).await.ok();

    let of_label = messages_of_label(model_id);
    let insights_label = messages_insights_label(model_id);
    let standalone = window_label(model_id);

    {
        let _gate = hub_async_gate().lock().await;
        if APP_QUITTING.load(Ordering::SeqCst) {
            return Ok(());
        }
        let app_close = app.clone();
        let standalone_close = standalone.clone();
        let closed_standalone = run_on_main_async(app, move || {
            let existed = app_close.get_webview_window(&standalone_close).is_some();
            if existed {
                close_label(&app_close, &standalone_close);
            }
            Ok(existed)
        })
        .await?;
        if closed_standalone {
            tokio::time::sleep(Duration::from_millis(450)).await;
        }

        let directory = partition_dir(app, &model.partition_id)?;
        std::fs::create_dir_all(&directory).map_err(|err| err.to_string())?;
        let init_script = match remote_session.as_ref() {
            Some(session) => with_seeded_local_storage(
                capture_script(&model.id, true, model.of_user_id.as_deref()),
                &session.local_storage,
            ),
            None => capture_script(&model.id, true, model.of_user_id.as_deref()),
        };
        let remote_ua = remote_session
            .as_ref()
            .map(|s| s.user_agent.trim().to_owned())
            .filter(|ua| !ua.is_empty());

        let mut last_err = String::new();
        let mut attached = false;
        for attempt in 0..8 {
            if APP_QUITTING.load(Ordering::SeqCst) {
                return Ok(());
            }
            let app_step = app.clone();
            let model_id_step = model.id.clone();
            let display_name_step = model.display_name.clone();
            let partition_id_step = model.partition_id.clone();
            let of_label_step = of_label.clone();
            let insights_label_step = insights_label.clone();
            let directory_step = directory.clone();
            let init_script_step = init_script.clone();
            let remote_ua_step = remote_ua.clone();
            let target_url_step = target_chat_url.clone();
            let step_result = run_on_main_async(app, move || {
                let placement = messages_hub_state()
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .bar_placement;
                let initial_panes = default_message_panes(placement);
                let window =
                    ensure_hub_window(&app_step, &display_name_step, true, &initial_panes)?;
                reveal_messages_hub(&window);

                let mut created_of = false;
                if app_step.get_webview(&of_label_step).is_none() {
                    let nav_id = model_id_step.clone();
                    let initial_url = match target_url_step.clone() {
                        Some(url) => url,
                        None => chats_url()?,
                    };
                    let builder = tauri::webview::WebviewBuilder::new(
                        of_label_step.clone(),
                        WebviewUrl::External(initial_url),
                    )
                    .background_color(tauri::window::Color(15, 23, 42, 255))
                    .data_directory(directory_step)
                    .initialization_script(init_script_step)
                    .on_navigation(move |url| navigation_allowed(&nav_id, url))
                    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
                    .on_page_load(|webview, payload| {
                        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                            && payload.url().host_str().is_some_and(|h| {
                                h == "onlyfans.com" || h.ends_with(".onlyfans.com")
                            })
                        {
                            let _ = webview.eval("window.__cfPollNotifications?.()");
                        }
                    })
                    .focused(true);
                    let builder = if let Some(ua) = remote_ua_step.as_deref() {
                        builder.user_agent(ua)
                    } else {
                        builder
                    };
                    #[cfg(target_os = "windows")]
                    let builder = builder.additional_browser_args(FAST_WEBVIEW_ARGS);
                    window
                        .add_child(
                            builder,
                            tauri::LogicalPosition::new(initial_panes.chat_x, initial_panes.chat_y),
                            tauri::LogicalSize::new(
                                initial_panes.chat_width,
                                initial_panes.chat_height,
                            ),
                        )
                        .map_err(|err| err.to_string())?;
                    created_of = true;
                }

                if app_step.get_webview(&insights_label_step).is_none() {
                    let insights_builder = tauri::webview::WebviewBuilder::new(
                        insights_label_step,
                        WebviewUrl::App("index.html".into()),
                    )
                    .initialization_script(insights_script(&model_id_step, &partition_id_step));
                    #[cfg(target_os = "windows")]
                    let insights_builder =
                        insights_builder.additional_browser_args(APP_WEBVIEW_ARGS);
                    window
                        .add_child(
                            insights_builder,
                            tauri::LogicalPosition::new(
                                initial_panes.insights_x,
                                initial_panes.insights_y,
                            ),
                            tauri::LogicalSize::new(
                                initial_panes.insights_width,
                                initial_panes.insights_height,
                            ),
                        )
                        .map_err(|err| err.to_string())?;
                }

                HUB_VISIBLE.store(true, Ordering::SeqCst);
                {
                    let mut state = messages_hub_state()
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    if !state.open_model_ids.iter().any(|id| id == &model_id_step) {
                        state.open_model_ids.push(model_id_step.clone());
                    }
                    state.active_model_id = Some(model_id_step.clone());
                }
                reveal_messages_hub(&window);
                focus_window(&window)?;
                layout_messages_hub(&app_step);

                if let Some(of_view) = app_step.get_webview(&of_label_step) {
                    if !created_of {
                        if let Some(target_url) = target_url_step {
                            let same = of_view
                                .url()
                                .ok()
                                .as_ref()
                                .map(|current| current.as_str())
                                == Some(target_url.as_str());
                            if !same {
                                of_view
                                    .navigate(target_url)
                                    .map_err(|err| err.to_string())?;
                            }
                        }
                    }
                    let _ = of_view.set_focus();
                }
                Ok(())
            })
            .await;

            match step_result {
                Ok(()) => {
                    attached = true;
                    break;
                }
                Err(err) => {
                    last_err = err;
                    let retry = last_err.contains("8007139F")
                        || last_err.contains("estado correcto")
                        || last_err.contains("correct state");
                    if !retry || attempt == 7 {
                        return Err(last_err);
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
        if !attached {
            return Err(last_err);
        }
    }

    hide_emoji_picker(app);
    update_hub_title(app, store, Some(model_id)).await;
    spawn_reader(app.clone(), of_label.clone(), model_id.to_owned());
    schedule_session_sync(app, model_id.to_owned(), of_label.clone());
    emit_tabs_changed(app).await;
    let _ = app.emit("models-changed", ());
    Ok(())
}

fn account(app: &AppHandle, model: Model) -> ModelAccount {
    let hub_open = HUB_VISIBLE.load(Ordering::SeqCst)
        && messages_hub_state()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .open_model_ids
            .contains(&model.id);
    let window_open = app.get_webview_window(&window_label(&model.id)).is_some() || hub_open;
    ModelAccount { model, window_open }
}

fn open_or_focus(
    app: &AppHandle,
    model: &Model,
    remote_session: Option<&RemoteSession>,
) -> Result<WebviewWindow, String> {
    let label = window_label(&model.id);
    if let Some(window) = app.get_webview_window(&label) {
        allow_small_onlyfans(&window);
        focus(&window)?;
        schedule_session_sync(app, model.id.clone(), label.clone());
        if model.of_user_id.is_none() {
            schedule_profile_link(app, model.id.clone(), label);
            let _ = window.eval("window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)");
        }
        return Ok(window);
    }
    let directory = partition_dir(app, &model.partition_id)?;
    std::fs::create_dir_all(&directory).map_err(|err| err.to_string())?;
    let title = if !model.display_name.trim().is_empty() {
        format!("{} · CreatorFloww", model.display_name.trim())
    } else if !model.username.trim().is_empty() {
        format!("@{} · CreatorFloww", model.username.trim())
    } else {
        "Iniciar sesión en OnlyFans · CreatorFloww".to_owned()
    };
    let init_script = match remote_session {
        Some(session) => with_seeded_local_storage(
            capture_script(&model.id, false, model.of_user_id.as_deref()),
            &session.local_storage,
        ),
        None => capture_script(&model.id, false, model.of_user_id.as_deref()),
    };
    let remote_ua = remote_session
        .map(|s| s.user_agent.trim())
        .filter(|ua| !ua.is_empty());
    let mut last_err = String::new();
    for attempt in 0..6 {
        let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(home_url()?))
            .title(title.clone())
            .inner_size(1100.0, 760.0)
            .min_inner_size(320.0, 400.0)
            .resizable(true)
            .closable(true)
            .center()
            .focused(true)
            .background_color(tauri::window::Color(15, 23, 42, 255))
            .data_directory(directory.clone())
            .initialization_script(init_script.clone())
            .on_page_load(|window, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && payload
                        .url()
                        .host_str()
                        .is_some_and(|h| h == "onlyfans.com" || h.ends_with(".onlyfans.com"))
                {
                    let _ = window.eval("window.__cfPollNotifications?.()");
                }
            });
        let builder = if let Some(ua) = remote_ua {
            builder.user_agent(ua)
        } else {
            builder
        };
        #[cfg(target_os = "windows")]
        let builder = builder.additional_browser_args(FAST_WEBVIEW_ARGS);
        match builder.build() {
            Ok(window) => {
                bind_close(&window, model.id.clone());
                allow_small_onlyfans(&window);
                schedule_session_sync(app, model.id.clone(), label.clone());
                if model.of_user_id.is_none() {
                    schedule_profile_link(app, model.id.clone(), label);
                }
                return Ok(window);
            }
            Err(err) => {
                last_err = err.to_string();
                let retry = last_err.contains("8007139F")
                    || last_err.contains("estado correcto")
                    || last_err.contains("correct state");
                if !retry || attempt == 5 {
                    return Err(last_err);
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
    Err(last_err)
}

fn allow_small_onlyfans(window: &WebviewWindow) {
    let _ = window.set_min_size(Some(tauri::Size::Logical(tauri::LogicalSize::new(320.0, 400.0))));
}

fn bind_close(window: &WebviewWindow, raw_model_id: String) {
    let target = window.clone();
    let app_handle = window.app_handle().clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = target.destroy();
            let _ = app_handle.emit("models-changed", ());
            let app_resume = app_handle.clone();
            let effective_id = resolve_model_alias(&raw_model_id);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(900)).await;
                schedule_background_monitor(&app_resume, effective_id);
            });
        }
    });
}

fn close_label(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.destroy();
    }
    if let Some(window) = app.get_window(label) {
        let _ = window.destroy();
    }
}

pub async fn prepare_for_update(app: &AppHandle) {
    APP_QUITTING.store(true, Ordering::SeqCst);
    STARTUP_SYNC_GEN.fetch_add(1, Ordering::SeqCst);
    HUB_VISIBLE.store(false, Ordering::SeqCst);
    let _gate = tokio::time::timeout(Duration::from_secs(3), hub_async_gate().lock()).await;
    let app_main = app.clone();
    let _ = run_on_main_async(app, move || {
        shutdown_secondary_windows(&app_main);
        Ok(())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
}

pub fn shutdown_secondary_windows(app: &AppHandle) {
    APP_QUITTING.store(true, Ordering::SeqCst);
    STARTUP_SYNC_GEN.fetch_add(1, Ordering::SeqCst);
    HUB_VISIBLE.store(false, Ordering::SeqCst);
    let webview_labels: Vec<String> = app
        .webviews()
        .keys()
        .filter(|label| label.as_str() != "main")
        .cloned()
        .collect();
    for label in webview_labels {
        if let Some(view) = app.get_webview(&label) {
            let _ = view.close();
        }
    }
    let window_labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.as_str() != "main")
        .cloned()
        .collect();
    for label in window_labels {
        close_label(app, &label);
    }
}

struct MessagePanes {
    tabs_x: f64,
    tabs_y: f64,
    tabs_width: f64,
    tabs_height: f64,
    notifs_x: f64,
    notifs_y: f64,
    notifs_width: f64,
    notifs_height: f64,
    chat_x: f64,
    chat_y: f64,
    chat_width: f64,
    chat_height: f64,
    insights_x: f64,
    insights_y: f64,
    insights_width: f64,
    insights_height: f64,
}

fn message_panes(
    width: f64,
    height: f64,
    placement: MessageBarPlacement,
    insights_open: bool,
    notifications_open: bool,
) -> Option<MessagePanes> {
    if !width.is_finite() || !height.is_finite() || width < 1.0 || height < 1.0 {
        return None;
    }
    match placement {
        MessageBarPlacement::Top => {
            let tab_bar_height = TAB_BAR_HEIGHT.min(height);
            let content_height = (height - tab_bar_height).max(0.0);
            let insights_width = if insights_open {
                INSIGHTS_WIDTH.min(width * 0.42)
            } else {
                0.0
            };
            let notifs_width = if notifications_open {
                NOTIFS_WIDTH.min((width - insights_width).max(0.0) * 0.50)
            } else {
                0.0
            };
            let chat_width = (width - notifs_width - insights_width).max(0.0);
            Some(MessagePanes {
                tabs_x: 0.0,
                tabs_y: 0.0,
                tabs_width: width,
                tabs_height: tab_bar_height,
                notifs_x: 0.0,
                notifs_y: tab_bar_height,
                notifs_width,
                notifs_height: content_height,
                chat_x: notifs_width,
                chat_y: tab_bar_height,
                chat_width,
                chat_height: content_height,
                insights_x: notifs_width + chat_width,
                insights_y: tab_bar_height,
                insights_width,
                insights_height: content_height,
            })
        }
        MessageBarPlacement::Sidebar => {
            let sidebar_width = SIDEBAR_WIDTH.min(width);
            let remaining_width = (width - sidebar_width).max(0.0);
            let insights_width = if insights_open {
                INSIGHTS_WIDTH.min(remaining_width * 0.40)
            } else {
                0.0
            };
            let notifs_width = if notifications_open {
                NOTIFS_WIDTH.min((remaining_width - insights_width).max(0.0) * 0.50)
            } else {
                0.0
            };
            let chat_width = (remaining_width - notifs_width - insights_width).max(0.0);
            Some(MessagePanes {
                tabs_x: 0.0,
                tabs_y: 0.0,
                tabs_width: sidebar_width,
                tabs_height: height,
                notifs_x: sidebar_width,
                notifs_y: 0.0,
                notifs_width,
                notifs_height: height,
                chat_x: sidebar_width + notifs_width,
                chat_y: 0.0,
                chat_width,
                chat_height: height,
                insights_x: sidebar_width + notifs_width + chat_width,
                insights_y: 0.0,
                insights_width,
                insights_height: height,
            })
        }
    }
}

fn layout_messages_hub(app: &AppHandle) {
    let Some(window) = app.get_window(MESSAGES_WINDOW_LABEL) else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    if size.width == 0 || size.height == 0 {
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    if scale <= 0.0 {
        return;
    }
    let logical_width = size.width as f64 / scale;
    let logical_height = size.height as f64 / scale;
    let state = messages_hub_state()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone();
    let Some(panes) = message_panes(
        logical_width,
        logical_height,
        state.bar_placement,
        state.insights_open,
        state.notifications_open,
    ) else {
        return;
    };
    if let Some(tabs) = app.get_webview(MESSAGES_TABS_LABEL) {
        let _ = tabs.set_position(tauri::LogicalPosition::new(panes.tabs_x, panes.tabs_y));
        let _ = tabs.set_size(tauri::LogicalSize::new(panes.tabs_width, panes.tabs_height));
        let _ = tabs.show();
    }
    let hub_visible = HUB_VISIBLE.load(Ordering::SeqCst);
    if let Some(notifs_view) = app.get_webview(MESSAGES_NOTIFS_LABEL) {
        if hub_visible && state.notifications_open && panes.notifs_width >= 8.0 {
            place_webview(
                &notifs_view,
                panes.notifs_x,
                panes.notifs_y,
                panes.notifs_width,
                panes.notifs_height,
            );
        } else {
            let _ = notifs_view.hide();
        }
    }
    let mut all_ids = state.open_model_ids.clone();
    for id in known_model_ids()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .iter()
    {
        if !all_ids.contains(id) {
            all_ids.push(id.clone());
        }
    }
    let hub_visible_unused_check = hub_visible;
    let _ = hub_visible_unused_check;
    let mut active_of: Option<tauri::Webview> = None;
    for id in &all_ids {
        let is_active = hub_visible
            && state.active_model_id.as_deref() == Some(id.as_str())
            && state.open_model_ids.contains(id);
        if let Some(of_view) = app.get_webview(&messages_of_label(id)) {
            if is_active {
                active_of = Some(of_view);
            } else {
                park_of_webview(&of_view);
            }
        }
        if let Some(insights) = app.get_webview(&messages_insights_label(id)) {
            if is_active && panes.insights_width >= 8.0 {
                place_webview(
                    &insights,
                    panes.insights_x,
                    panes.insights_y,
                    panes.insights_width,
                    panes.insights_height,
                );
            } else {
                let _ = insights.hide();
            }
        }
    }
    if let Some(of_view) = active_of {
        place_webview(&of_view, panes.chat_x, panes.chat_y, panes.chat_width, panes.chat_height);
        set_webview_active(&of_view, true);
    }
    if let Some(tabs) = app.get_webview(MESSAGES_TABS_LABEL) {
        let _ = tabs.show();
    }
}

fn focus_window(window: &tauri::Window) -> Result<(), String> {
    let _ = window.unminimize();
    window.show().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())?;
    Ok(())
}

fn focus(window: &WebviewWindow) -> Result<(), String> {
    let _ = window.unminimize();
    window.show().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())?;
    Ok(())
}

fn prime_window(window: &WebviewWindow, known_account: bool) -> Result<(), String> {
    if known_account {
        window
            .navigate(statements_url()?)
            .map_err(|err| err.to_string())?;
        return Ok(());
    }
    match window.url() {
        Ok(url) if url.host_str() == Some("onlyfans.com") => {
            window.reload().map_err(|err| err.to_string())
        }
        _ => window
            .navigate(home_url()?)
            .map_err(|err| err.to_string()),
    }
}

fn partition_dir(app: &AppHandle, partition_id: &str) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?
        .join("partitions")
        .join(partition_id))
}

fn chats_url() -> Result<Url, String> {
    "https://onlyfans.com/my/chats"
        .parse::<Url>()
        .map_err(|err| err.to_string())
}

pub fn onlyfans_webviews(app: &AppHandle, model_id: &str) -> Result<Vec<tauri::Webview>, String> {
    let mut found = Vec::new();
    for label in [format!("messages-{model_id}-of"), window_label(model_id)] {
        if let Some(webview) = app.get_webview(&label) {
            found.push(webview);
        }
    }
    if found.is_empty() {
        Err("Abre la ventana de la modelo e inicia sesión en OnlyFans.".to_owned())
    } else {
        Ok(found)
    }
}

#[allow(dead_code)]
pub fn onlyfans_webview(app: &AppHandle, model_id: &str) -> Result<tauri::Webview, String> {
    onlyfans_webviews(app, model_id)?
        .into_iter()
        .next()
        .ok_or_else(|| "Abre la ventana de la modelo e inicia sesión en OnlyFans.".to_owned())
}

pub async fn fetch_onlyfans_json(app: &AppHandle, model_id: &str, url: &str) -> Result<String, String> {
    let path = url
        .split_once("onlyfans.com")
        .map(|(_, path)| path)
        .unwrap_or(url);
    let path = if path.starts_with('/') { path } else { url };
    crate::of_api::request_raw(app, model_id, "GET", path, None).await
}

fn insights_script(model_id: &str, partition_id: &str) -> String {
    let id = serde_json::to_string(model_id).unwrap_or_else(|_| "\"\"".to_string());
    let partition = serde_json::to_string(partition_id).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "window.__CF_VIEW__ = \"insights\"; window.__CF_MODEL_ID__ = {id}; window.__CF_PARTITION_ID__ = {partition};{}",
        theme_bootstrap()
    )
}

fn home_url() -> Result<Url, String> {
    "https://onlyfans.com"
        .parse::<Url>()
        .map_err(|err| err.to_string())
}

#[allow(dead_code)]
fn statistics_url() -> Result<Url, String> {
    "https://onlyfans.com/my/statistics"
        .parse::<Url>()
        .map_err(|err| err.to_string())
}

fn statements_url() -> Result<Url, String> {
    "https://onlyfans.com/my/statements/earnings"
        .parse::<Url>()
        .map_err(|err| err.to_string())
}

fn chats_navigation(url: &Url) -> bool {
    let host_ok = matches!(url.host_str(), Some("onlyfans.com") | Some("www.onlyfans.com"));
    if !host_ok {
        return false;
    }
    let path = url.path();
    path.starts_with("/my/chats") || path.starts_with("/auth") || path.starts_with("/login") || path == "/"
}

fn earnings_page(url: &Url) -> bool {
    let host_ok = matches!(url.host_str(), Some("onlyfans.com") | Some("www.onlyfans.com"));
    if !host_ok {
        return false;
    }
    let path = url.path();
    path.starts_with("/my/statements") || path.starts_with("/my/statistics")
}

fn navigation_allowed(model_id: &str, url: &Url) -> bool {
    chats_navigation(url) || (earnings_gate(model_id).load(Ordering::SeqCst) && earnings_page(url))
}

fn earnings_gate(model_id: &str) -> Arc<AtomicBool> {
    use std::sync::OnceLock;
    static GATES: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    let gates = GATES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut gates = gates.lock().unwrap_or_else(|poison| poison.into_inner());
    gates
        .entry(model_id.to_owned())
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone()
}

pub(crate) fn messages_of_label(model_id: &str) -> String {
    format!("messages-{model_id}-of")
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

fn restore_target(url: Option<Url>) -> String {
    let Some(url) = url else {
        return "https://onlyfans.com/my/chats".to_owned();
    };
    let host_ok = matches!(url.host_str(), Some("onlyfans.com") | Some("www.onlyfans.com"));
    if host_ok && (url.path().starts_with("/my/chats") || url.path() == "/") {
        return url.to_string();
    }
    "https://onlyfans.com/my/chats".to_owned()
}

fn open_earnings_script() -> Result<String, String> {
    let url = js_string(statements_url()?.as_str());
    Ok(format!(
        "try{{sessionStorage.setItem('cf-allow-earnings','1')}}catch(e){{}};location.assign({url});"
    ))
}

fn restore_chat_script(url: &str) -> String {
    format!(
        "try{{sessionStorage.removeItem('cf-allow-earnings')}}catch(e){{}};location.assign({});",
        js_string(url)
    )
}

struct MessagesSyncGuard {
    model_id: String,
    webview: tauri::Webview,
    restore_url: String,
}

impl Drop for MessagesSyncGuard {
    fn drop(&mut self) {
        earnings_gate(&self.model_id).store(false, Ordering::SeqCst);
        let _ = self.webview.eval(restore_chat_script(&self.restore_url));
    }
}

fn begin_messages_sync(webview: &tauri::Webview, model_id: &str) -> Result<MessagesSyncGuard, String> {
    let restore_url = restore_target(webview.url().ok());
    let script = open_earnings_script()?;
    earnings_gate(model_id).store(true, Ordering::SeqCst);
    let guard = MessagesSyncGuard {
        model_id: model_id.to_owned(),
        webview: webview.clone(),
        restore_url,
    };
    webview.eval(script).map_err(|err| err.to_string())?;
    Ok(guard)
}

fn session_sync_slots() -> &'static Mutex<HashSet<String>> {
    static SLOTS: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashSet::new()))
}

struct SessionSyncSlot(String);

impl Drop for SessionSyncSlot {
    fn drop(&mut self) {
        if let Ok(mut slots) = session_sync_slots().lock() {
            slots.remove(&self.0);
        }
    }
}

fn schedule_session_sync(app: &AppHandle, model_id: String, label: String) {
    if APP_QUITTING.load(Ordering::SeqCst) || label.is_empty() {
        return;
    }
    {
        let mut slots = session_sync_slots()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if !slots.insert(label.clone()) {
            return;
        }
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let _slot = SessionSyncSlot(label.clone());
        for delay in [1u64, 3, 8, 16] {
            if APP_QUITTING.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_secs(delay));
            if APP_QUITTING.load(Ordering::SeqCst) {
                return;
            }
            let cookies = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                read_onlyfans_cookies(&app, &label)
            }))
            .ok()
            .flatten();
            let Some(cookies) = cookies else {
                continue;
            };
            let app_http = app.clone();
            let model_http = model_id.clone();
            let label_http = label.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            tauri::async_runtime::spawn(async move {
                let done = publish_or_restore_session(
                    &app_http,
                    &model_http,
                    &label_http,
                    cookies,
                    false,
                )
                .await;
                let _ = tx.send(done);
            });
            if rx.recv_timeout(Duration::from_secs(20)).unwrap_or(false) {
                return;
            }
        }
    });
}

fn schedule_forced_session_restore(app: &AppHandle, model_id: String, label: String) {
    if APP_QUITTING.load(Ordering::SeqCst) || label.is_empty() || model_id.is_empty() {
        return;
    }
    {
        let mut map = forced_restore_cooldown()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let now = Instant::now();
        if let Some(last) = map.get(&model_id) {
            if now.duration_since(*last) < Duration::from_secs(45) {
                return;
            }
        }
        map.insert(model_id.clone(), now);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = publish_or_restore_session(&app, &model_id, &label, Vec::new(), true).await;
    });
}

fn is_portable_onlyfans_cookie_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && !trimmed.eq_ignore_ascii_case("__cf_bm")
        && !trimmed.eq_ignore_ascii_case("_cfuvid")
        && !trimmed.eq_ignore_ascii_case("cf_clearance")
}

fn cookie_rank(name: &str) -> u8 {
    if name.eq_ignore_ascii_case("auth_id") {
        0
    } else if name.eq_ignore_ascii_case("sess") {
        1
    } else if name.eq_ignore_ascii_case("fp") {
        2
    } else if name.eq_ignore_ascii_case("st") {
        3
    } else if name.eq_ignore_ascii_case("csrf") {
        4
    } else if name.eq_ignore_ascii_case("auth_hash") {
        5
    } else if name.eq_ignore_ascii_case("ref_src") {
        6
    } else {
        10
    }
}

fn dedup_session_cookies(cookies: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut best_by_name: HashMap<String, (i64, serde_json::Value)> = HashMap::new();
    for cookie in cookies {
        let Some(name) = cookie.get("name").and_then(|v| v.as_str()).map(str::trim) else {
            continue;
        };
        let Some(val) = cookie.get("value").and_then(|v| v.as_str()) else {
            continue;
        };
        if !is_portable_onlyfans_cookie_name(name) || val.is_empty() {
            continue;
        }
        let expires = cookie.get("expires").and_then(|v| v.as_i64()).unwrap_or(0);
        let key = name.to_ascii_lowercase();
        match best_by_name.get(&key) {
            Some((prev_exp, _)) if *prev_exp > expires => {}
            _ => {
                best_by_name.insert(key, (expires, cookie.clone()));
            }
        }
    }
    let mut out: Vec<serde_json::Value> = best_by_name.into_values().map(|(_, v)| v).collect();
    out.sort_by(|a, b| {
        let na = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let nb = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        cookie_rank(na)
            .cmp(&cookie_rank(nb))
            .then_with(|| na.cmp(nb))
    });
    out.truncate(80);
    out
}

fn read_onlyfans_cookies(app: &AppHandle, label: &str) -> Option<Vec<serde_json::Value>> {
    let webview = app.get_webview(label)?;
    let url = "https://onlyfans.com/".parse().ok()?;
    let mut cookies = webview
        .cookies()
        .or_else(|_| webview.cookies_for_url(url))
        .ok()?;
    cookies.retain(|cookie| {
        onlyfans_cookie(cookie)
            && is_portable_onlyfans_cookie_name(cookie.name())
            && !cookie.value().is_empty()
            && cookie.name().len() <= 128
            && cookie.value().len() <= 4096
    });
    let values: Vec<serde_json::Value> = cookies.iter().map(cookie_json).collect();
    Some(dedup_session_cookies(&values))
}

fn onlyfans_cookie(cookie: &tauri::webview::Cookie<'_>) -> bool {
    match cookie.domain() {
        Some(domain) => domain.contains("onlyfans.com"),
        None => true,
    }
}

fn has_authenticated_cookies(cookies: &[serde_json::Value]) -> bool {
    let has_auth_id = cookies.iter().any(|cookie| {
        cookie.get("name").and_then(|v| v.as_str()) == Some("auth_id")
            && cookie
                .get("value")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .is_some_and(|v| !v.is_empty() && v != "0")
    });
    let has_sess = cookies.iter().any(|cookie| {
        cookie.get("name").and_then(|v| v.as_str()) == Some("sess")
            && cookie
                .get("value")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .is_some_and(|v| !v.is_empty())
    });
    has_auth_id && has_sess
}

fn cookie_fingerprint(
    cookies: &[serde_json::Value],
    local_storage: &HashMap<String, String>,
    user_agent: &str,
) -> String {
    let mut pairs: Vec<String> = cookies
        .iter()
        .filter_map(|cookie| {
            let name = cookie.get("name")?.as_str()?;
            let value = cookie.get("value")?.as_str()?;
            Some(format!("c:{name}={value}"))
        })
        .collect();
    for (k, v) in local_storage {
        pairs.push(format!("ls:{k}={v}"));
    }
    if !user_agent.trim().is_empty() {
        pairs.push(format!("ua:{}", user_agent.trim()));
    }
    pairs.sort();
    let mut hash: u64 = 0xcbf29ce484222325;
    for pair in pairs {
        for byte in pair.as_bytes() {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= 0xff;
    }
    format!("{hash:x}")
}

fn cookie_json(cookie: &tauri::webview::Cookie<'_>) -> serde_json::Value {
    serde_json::json!({
        "name": cookie.name(),
        "value": cookie.value(),
        "domain": cookie.domain(),
        "path": cookie.path().unwrap_or("/"),
        "secure": cookie.secure().unwrap_or(true),
        "httpOnly": cookie.http_only().unwrap_or(false),
        "sameSite": cookie.same_site().map(|site| format!("{site:?}")).unwrap_or_default(),
        "expires": cookie.expires_datetime().map(|when| when.unix_timestamp()),
    })
}

fn cookie_from_stored(value: &serde_json::Value) -> Option<tauri::webview::Cookie<'static>> {
    let name = value.get("name")?.as_str()?.trim();
    let raw = value.get("value")?.as_str()?;
    if name.is_empty()
        || name.len() > 128
        || raw.is_empty()
        || raw.len() > 4096
        || name.contains(';')
        || name.contains('\n')
        || raw.contains(';')
        || raw.contains('\n')
    {
        return None;
    }
    let mut max_age: Option<i64> = None;
    if let Some(expires) = value.get("expires").and_then(|item| item.as_i64()) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs() as i64)
            .unwrap_or(0);
        if expires > 0 {
            if expires < now {
                return None;
            }
            max_age = Some(expires - now);
        }
    }
    let path = value.get("path").and_then(|item| item.as_str()).unwrap_or("/");
    if !path.starts_with('/') || path.contains(';') {
        return None;
    }
    let domain = value
        .get("domain")
        .and_then(|item| item.as_str())
        .map(str::trim)
        .filter(|domain| {
            domain.contains("onlyfans.com") && !domain.contains(';') && !domain.contains(' ')
        })
        .unwrap_or(".onlyfans.com");
    let mut header = format!("{name}={raw}; Path={path}; Domain={domain}");
    if let Some(secs) = max_age {
        header.push_str(&format!("; Max-Age={secs}"));
    }
    if value.get("secure").and_then(|item| item.as_bool()).unwrap_or(true) {
        header.push_str("; Secure");
    }
    if value.get("httpOnly").and_then(|item| item.as_bool()).unwrap_or(false) {
        header.push_str("; HttpOnly");
    }
    match value.get("sameSite").and_then(|item| item.as_str()) {
        Some("None") => header.push_str("; SameSite=None"),
        Some("Strict") => header.push_str("; SameSite=Strict"),
        Some("Lax") => header.push_str("; SameSite=Lax"),
        _ => {}
    }
    tauri::webview::Cookie::parse(header)
        .ok()
        .map(|cookie| cookie.into_owned())
}

async fn read_onlyfans_client_state(
    app: &AppHandle,
    label: &str,
) -> (HashMap<String, String>, String) {
    let Some(webview) = app.get_webview(label) else {
        return (HashMap::new(), String::new());
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    let script = r#"(() => {
        try {
            const out = {};
            const keys = [];
            for (let i = 0; i < localStorage.length; i += 1) {
                const k = localStorage.key(i);
                if (!k || k === 'cf-theme' || k.length > 128) continue;
                keys.push(k);
            }
            keys.sort((a, b) => {
                const rank = (k) => k === 'bcTokenSha' ? 0 : /bc|auth|fp|token|user|device|init/i.test(k) ? 1 : 2;
                return rank(a) - rank(b);
            });
            let count = 0;
            for (const k of keys) {
                if (count >= 40) break;
                const v = localStorage.getItem(k);
                if (typeof v === 'string' && v.length <= 4096) {
                    out[k] = v;
                    count += 1;
                }
            }
            return { ls: out, ua: String(navigator.userAgent || '').slice(0, 512) };
        } catch (e) {
            return { ls: {}, ua: '' };
        }
    })()"#;
    if webview
        .eval_with_callback(script, move |raw| {
            let _ = tx.try_send(raw);
        })
        .is_err()
    {
        return (HashMap::new(), String::new());
    }
    let Ok(Some(raw)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await else {
        return (HashMap::new(), String::new());
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return (HashMap::new(), String::new());
    };
    let ls = parsed
        .get("ls")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default();
    let ua = parsed
        .get("ua")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_owned();
    (ls, ua)
}

async fn publish_or_restore_session(
    app: &AppHandle,
    model_id: &str,
    label: &str,
    cookies: Vec<serde_json::Value>,
    force_restore: bool,
) -> bool {
    if APP_QUITTING.load(Ordering::SeqCst) {
        return true;
    }
    let Some(store) = app.try_state::<SupabaseStore>() else {
        return false;
    };
    let clean_local = dedup_session_cookies(&cookies);
    let local_auth = has_authenticated_cookies(&clean_local);
    if !force_restore && local_auth {
        if !is_model_auth_verified(model_id) {
            return false;
        }
        let (local_storage, user_agent) = read_onlyfans_client_state(app, label).await;
        let fingerprint = cookie_fingerprint(&clean_local, &local_storage, &user_agent);
        if store.cached_session_fp(model_id).as_deref() == Some(fingerprint.as_str()) {
            return true;
        }
        return store
            .save_model_cookies(model_id, &clean_local, &fingerprint, &local_storage, &user_agent)
            .await
            .is_ok();
    }

    let Ok(remote) = store.fetch_model_session(model_id).await else {
        return false;
    };
    let deduped_remote = dedup_session_cookies(&remote.cookies);
    if !has_authenticated_cookies(&deduped_remote) {
        return false;
    }
    let Some(webview) = app.get_webview(label) else {
        return true;
    };
    if let Ok(existing) = webview.cookies() {
        for cookie in existing {
            if onlyfans_cookie(&cookie) {
                let _ = webview.delete_cookie(cookie);
            }
        }
    }
    let mut applied = 0usize;
    for value in &deduped_remote {
        if let Some(cookie) = cookie_from_stored(value) {
            if webview.set_cookie(cookie).is_ok() {
                applied += 1;
            }
        }
    }
    if applied == 0 {
        return false;
    }
    if !remote.local_storage.is_empty() {
        if let Ok(ls_json) = serde_json::to_string(&remote.local_storage) {
            let ls_script = format!(
                "(() => {{ try {{ const items = {ls_json}; for (const [k, v] of Object.entries(items)) {{ localStorage.setItem(k, String(v)); }} }} catch (e) {{}} }})()"
            );
            let _ = webview.eval(&ls_script);
        }
    }
    tokio::time::sleep(Duration::from_millis(350)).await;
    let target = if label.ends_with("-of") {
        "https://onlyfans.com/my/chats"
    } else {
        "https://onlyfans.com/"
    };
    let _ = webview.eval(&format!("location.replace({})", js_string(target)));
    true
}

fn eval_force_link(app: &AppHandle, label: &str) {
    const SCRIPT: &str = "window.__CF_FORCE_LINK && window.__CF_FORCE_LINK(true)";
    if let Some(webview) = app.get_webview(label) {
        let _ = webview.eval(SCRIPT);
    } else if let Some(window) = app.get_webview_window(label) {
        let _ = window.eval(SCRIPT);
    }
}

fn schedule_profile_link(app: &AppHandle, model_id: String, label: String) {
    if APP_QUITTING.load(Ordering::SeqCst) || label.is_empty() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        for delay in [1200_u64, 3000, 7000, 14000, 26000] {
            if APP_QUITTING.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(delay));
            let app_eval = app.clone();
            let label_eval = label.clone();
            let app_thread = app_eval.clone();
            let _ = app_eval.run_on_main_thread(move || {
                eval_force_link(&app_thread, &label_eval);
            });
            let app_check = app.clone();
            let model_check = model_id.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            tauri::async_runtime::spawn(async move {
                let linked = if let Some(store) = app_check.try_state::<SupabaseStore>() {
                    store
                        .get_model(&model_check)
                        .await
                        .map(|model| model.of_user_id.is_some())
                        .unwrap_or(false)
                } else {
                    false
                };
                let _ = tx.send(linked);
            });
            if rx.recv_timeout(Duration::from_secs(8)).unwrap_or(false) {
                return;
            }
        }
    });
}

fn capture_script(model_id: &str, stay_in_chats: bool, creator_of_id: Option<&str>) -> String {
    let model_id_json = serde_json::to_string(model_id).unwrap_or_else(|_| "\"\"".to_owned());
    let creator_id_json = serde_json::to_string(creator_of_id.unwrap_or("").trim())
        .unwrap_or_else(|_| "\"\"".to_owned());
    let dark = app_is_dark();
    let activity = include_str!("activity.js");
    let subscriber_presence = include_str!("subscriber_presence.js");
    let inbox_presence = include_str!("inbox_presence.js");
    let base = format!(
        r##"
(() => {{
  const modelId = {model_id_json};
  const knownCreatorId = {creator_id_json};
  const activity = ({activity})(modelId, notifMapChatMessage);
  const stayInChats = {stay_in_chats};
  const presence = ({inbox_presence})();
  if (stayInChats) window.__cfInboxSnapshot = presence.snapshot;
  let ofDark = {dark};
  window.__CF_FORCE_LINK = (force) => {{
    try {{
      if (!force && window.__CF_CREATOR_ID) return true;
      if (isLoginOrAuthSurface()) return false;
      if (window.__CF_LINK_BUSY) return false;
      const client = findSignedClient();
      if (!client) return false;
      window.__CF_LINK_BUSY = true;
      client.get("https://onlyfans.com/api2/v2/users/me").then((response) => {{
        window.__CF_LINK_BUSY = false;
        const status = (response && response.status) || 200;
        if (status >= 400) {{
          window.__CF_PROFILE_HYDRATED = false;
          return;
        }}
        const data = response && response.data;
        const text = typeof data === "string" ? data : JSON.stringify(data || {{}});
        window.__CF_PROFILE_HYDRATED = true;
        deliver("https://onlyfans.com/api2/v2/users/me", status, text);
      }}).catch(() => {{
        window.__CF_LINK_BUSY = false;
        window.__CF_PROFILE_HYDRATED = false;
      }});
      return true;
    }} catch (error) {{
      window.__CF_LINK_BUSY = false;
      return false;
    }}
  }};
  window.__CF_REPORT_VISIBLE = () => window.__CF_FORCE_LINK(true);
  setTimeout(() => window.__CF_FORCE_LINK(), 900);
  setInterval(() => {{
    if (!window.__CF_CREATOR_ID && !isLoginOrAuthSurface()) window.__CF_FORCE_LINK();
  }}, 2500);
  window.__CF_APPLY_THEME = (next) => {{
    ofDark = !!next;
    try {{
      const root = document.documentElement;
      if (root) {{
        root.style.colorScheme = ofDark ? "dark" : "light";
        root.classList.toggle("m-mode-dark", ofDark);
      }}
      if (document.body) document.body.classList.toggle("m-mode-dark", ofDark);
      localStorage.setItem("dark_mode", ofDark ? "true" : "false");
      localStorage.setItem("theme", ofDark ? "dark" : "light");
    }} catch (error) {{}}
  }};
  window.__CF_APPLY_THEME(ofDark);
  try {{
    document.addEventListener("DOMContentLoaded", () => window.__CF_APPLY_THEME(ofDark), {{ once: true }});
  }} catch (error) {{}}
  const paths = new Set([
    "/api2/v2/users/me",
    "/api2/v2/payouts/balances",
    "/api2/v2/payouts/transactions"
  ]);
  function absolute(url) {{
    try {{
      return new URL(url, location.href).href;
    }} catch (error) {{
      return "";
    }}
  }}
  function watched(url) {{
    try {{
      const parsed = new URL(url, location.href);
      if (parsed.hostname !== "onlyfans.com") return false;
      const path = parsed.pathname;
      if (paths.has(path)) return true;
      if (path.indexOf("/api2/v2/earnings/") === 0) return true;
      if (path.indexOf("/api2/v2/payouts/") === 0) return true;
      if (path === "/api2/v2/chats") return true;
      if (path === "/api2/v2/users/list") return true;
      if (path === "/api2/v2/users/notifications" || path.indexOf("/api2/v2/users/notifications/") === 0) return true;
      if (path.indexOf("/api2/v2/chats/") !== -1 && path.indexOf("/messages") !== -1) return true;
      if (/^\/api2\/v2\/chats\/\d+$/.test(path)) return true;
      if (path.indexOf("/api2/v2/subscriptions") === 0) return true;
      if (path.indexOf("/api2/v2/vault/") === 0) return true;
      if (window.__CF_CREATOR_ID && path === "/api2/v2/users/" + window.__CF_CREATOR_ID + "/posts") return true;
      return /^\/api2\/v2\/users\/\d+$/.test(path);
    }} catch (error) {{
      return false;
    }}
  }}
  function isLoginOrAuthSurface() {{
    if (window.__CF_CREATOR_ID) return false;
    const p = location.pathname;
    if (p.indexOf("/auth") === 0 || p.indexOf("/login") === 0) return true;
    return !!(document.body && document.querySelector("input[type='password'], .b-loginreg__form"));
  }}
  const queue = [];
  function hydrateInitialBalances() {{
    if (window.__CF_BALANCES_HYDRATED) return;
    const attempt = (tries) => {{
      if (window.__CF_BALANCES_HYDRATED) return;
      const client = findSignedClient();
      if (!client) {{
        if (tries < 5) setTimeout(() => attempt(tries + 1), 650);
        return;
      }}
      window.__CF_BALANCES_HYDRATED = true;
      client.get("https://onlyfans.com/api2/v2/payouts/balances").then((response) => {{
        const data = response && response.data;
        const text = typeof data === "string" ? data : JSON.stringify(data || {{}});
        deliver("https://onlyfans.com/api2/v2/payouts/balances", (response && response.status) || 200, text);
      }}).catch(() => {{}});
    }};
    setTimeout(() => attempt(0), 300);
  }}
  function rememberCreator(url, body) {{
    try {{
      const parsed = new URL(url, location.href);
      if (parsed.pathname !== "/api2/v2/users/me") return;
      const data = JSON.parse(body);
      if (data && data.id != null) {{
        const hadCreator = !!window.__CF_CREATOR_ID;
        window.__CF_CREATOR_ID = String(data.id);
        if (!hadCreator) {{
          hydrateInitialBalances();
          if (typeof window.__cfPollNotifications === "function") {{
            void window.__cfPollNotifications();
          }}
        }}
      }}
      const joined = data && (data.joinDate || data.createdAt || data.joinDateTime);
      if (joined) window.__CF_JOIN = String(joined).slice(0, 10);
    }} catch (error) {{}}
  }}
  function hydrateProfile() {{
    if (window.__CF_CREATOR_ID) return;
    const attempt = (tries) => {{
      if (window.__CF_CREATOR_ID) return;
      if (window.__CF_FORCE_LINK && window.__CF_FORCE_LINK()) return;
      if (tries < 24) setTimeout(() => attempt(tries + 1), tries < 10 ? 750 : 2200);
    }};
    setTimeout(() => attempt(0), 500);
  }}
  const vaultItems = window.__CF_VAULT_ITEMS || (window.__CF_VAULT_ITEMS = {{}});
  function mediaUrl(value) {{
    if (!value) return "";
    if (typeof value === "string") return value;
    return value.url || value.src || "";
  }}
  function directFile(url) {{
    if (!url || url.indexOf("https://") !== 0) return false;
    try {{
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host !== "onlyfans.com" && !host.endsWith(".onlyfans.com")) return false;
      const path = parsed.pathname.toLowerCase();
      if (path.indexOf(".m3u8") !== -1 || path.indexOf(".mpd") !== -1) return false;
      return true;
    }} catch (error) {{
      return false;
    }}
  }}
  function bestVaultUrl(item) {{
    if (!item) return "";
    let best = "";
    let rank = -1;
    const files = item.files || {{}};
    const named = {{ source: 1000000, original: 1000000, full: 900000 }};
    Object.keys(files).forEach((key) => {{
      const score = named[String(key).toLowerCase()];
      if (score == null) return;
      const candidates = [files[key]];
      const nested = files[key] && files[key].sources;
      if (Array.isArray(nested)) candidates.push.apply(candidates, nested);
      candidates.forEach((candidate) => {{
        const url = mediaUrl(candidate);
        if (!directFile(url) || (item.type === "video" && /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(url.split("?")[0]))) return;
        if (score > rank) {{
          best = url;
          rank = score;
        }}
      }});
    }});
    const sources = item.videoSources || item.video_sources;
    const list = !sources ? [] : Array.isArray(sources) ? sources : Object.keys(sources).map((key) => ({{ key: key, value: sources[key] }}));
    list.forEach((entry) => {{
      const key = String(entry.key || "");
      const url = mediaUrl(entry.value || entry);
      if (item.type === "video" && /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(String(url).split("?")[0])) return;
      let score = 1;
      if (/source|original/i.test(key)) score = 1000000;
      else if (/^\d+$/.test(key)) score = Number(key);
      else if (entry.value && entry.value.height) score = Number(entry.value.height) || 1;
      else if (entry.height) score = Number(entry.height) || 1;
      if (directFile(url) && score > rank) {{
        best = url;
        rank = score;
      }}
    }});
    return best;
  }}
  function urlsOf(item) {{
    const found = [];
    const push = (value) => {{
      const url = mediaUrl(value);
      if (url) found.push(url);
      const nested = value && value.sources;
      if (Array.isArray(nested)) nested.forEach(push);
    }};
    const files = (item && item.files) || {{}};
    Object.keys(files).forEach((key) => push(files[key]));
    const sources = item && (item.videoSources || item.video_sources);
    const list = !sources ? [] : Array.isArray(sources) ? sources : Object.values(sources);
    list.forEach(push);
    return found;
  }}
  function stem(url) {{
    try {{
      const file = new URL(url, location.href).pathname.split("/").pop() || "";
      return file.replace(/\.[a-z0-9]+$/i, "");
    }} catch (error) {{
      return "";
    }}
  }}
  function normalizeVaultUrl(url) {{
    try {{
      const parsed = new URL(url, location.href);
      return parsed.origin + parsed.pathname;
    }} catch (error) {{
      return String(url || "").split("?")[0];
    }}
  }}
  function mediaIdFromNode(node) {{
    if (!node || !node.getAttribute) return "";
    const raw = [
      node.getAttribute("data-media-id"),
      node.getAttribute("data-id"),
      node.getAttribute("data-mediaid"),
      node.id,
    ].filter(Boolean).join(" ");
    const match = String(raw).match(/\d{{5,}}/);
    return match ? match[0] : "";
  }}
  function itemForSrc(src) {{
    const exact = normalizeVaultUrl(src);
    const needle = stem(src);
    if (!exact && needle.length < 6) return null;
    const ids = Object.keys(vaultItems);
    let exactHit = null;
    for (let index = 0; index < ids.length; index += 1) {{
      const item = vaultItems[ids[index]];
      if (!bestVaultUrl(item)) continue;
      const urls = urlsOf(item);
      if (exact && urls.some((url) => normalizeVaultUrl(url) === exact)) {{
        if (exactHit && String(exactHit.id) !== String(item.id)) return null;
        exactHit = item;
      }}
    }}
    if (exactHit) return exactHit;
    if (needle.length < 8) return null;
    let stemHit = null;
    for (let index = 0; index < ids.length; index += 1) {{
      const item = vaultItems[ids[index]];
      if (!bestVaultUrl(item)) continue;
      const urls = urlsOf(item);
      if (urls.some((url) => stem(url) === needle)) {{
        if (stemHit && String(stemHit.id) !== String(item.id)) return null;
        stemHit = item;
      }}
    }}
    return stemHit;
  }}
  function mediaInActiveSlide(node) {{
    const slide = node.closest && node.closest(".swiper-slide, [class*='carousel-item'], [class*='slider__item'], [class*='MediaViewer']");
    if (!slide) return 0;
    if (slide.classList.contains("swiper-slide-active") || /active|current|selected/i.test(slide.className)) return 2;
    if (slide.classList.contains("swiper-slide-duplicate-active")) return 1;
    return -2;
  }}
  function rankedVisibleMedia(root) {{
    const scope = root || document;
    const vx = window.innerWidth / 2;
    const vy = window.innerHeight / 2;
    const nodes = Array.from(scope.querySelectorAll("img, video"));
    return nodes.map((node) => {{
      const rect = node.getBoundingClientRect();
      const url = node.currentSrc || node.src || "";
      const area = rect.width * rect.height;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const onScreen = rect.right > 40 && rect.bottom > 40 && rect.left < window.innerWidth - 40 && rect.top < window.innerHeight - 40;
      const centered = Math.hypot(cx - vx, cy - vy);
      const slideBonus = mediaInActiveSlide(node);
      const score = onScreen ? area - centered * 25 + slideBonus * 250000 : -1;
      return {{ node: node, url: url, width: rect.width, height: rect.height, area: area, score: score, onScreen: onScreen }};
    }}).filter((item) => item.onScreen && item.width > 220 && item.height > 220 && item.url && item.score > 0).sort((left, right) => right.score - left.score);
  }}
  function viewerOpen() {{
    return !!document.querySelector("[role='dialog'], [class*='modal'], [class*='lightbox'], [class*='MediaViewer'], .swiper-slide-active img, .swiper-slide-active video");
  }}
  function viewedVaultSrc() {{
    const activeSlide = document.querySelector(".swiper-slide-active img, .swiper-slide-active video, [class*='swiper-slide-active'] img, [class*='swiper-slide-active'] video");
    if (activeSlide) {{
      const rect = activeSlide.getBoundingClientRect();
      const url = activeSlide.currentSrc || activeSlide.src || "";
      if (url && directFile(url) && rect.width > 220 && rect.height > 220) return url;
    }}
    const roots = Array.from(document.querySelectorAll("[role='dialog'], [class*='modal'], [class*='lightbox'], [class*='MediaViewer']"));
    for (let index = 0; index < roots.length; index += 1) {{
      const ranked = rankedVisibleMedia(roots[index]).filter((item) => directFile(item.url));
      if (ranked[0]) return ranked[0].url;
    }}
    const ranked = rankedVisibleMedia(document).filter((item) => directFile(item.url));
    return ranked[0] ? ranked[0].url : "";
  }}
  function checkedVaultItems() {{
    const found = [];
    const seen = {{}};
    const pushId = (id) => {{
      if (!id || seen[id] || !vaultItems[id] || !bestVaultUrl(vaultItems[id])) return;
      seen[id] = true;
      found.push(vaultItems[id]);
    }};
    document.querySelectorAll("input[type='checkbox']:checked").forEach((input) => {{
      let node = input;
      for (let depth = 0; depth < 6 && node; depth += 1) {{
        pushId(mediaIdFromNode(node));
        const img = node.querySelector && node.querySelector("img, video");
        if (img) {{
          const matched = itemForSrc(img.currentSrc || img.src || "");
          if (matched) pushId(String(matched.id));
        }}
        node = node.parentElement;
      }}
    }});
    return found;
  }}
  function itemFromActiveSlide() {{
    const slides = document.querySelectorAll(".swiper-slide-active, [class*='swiper-slide-active'], [class*='carousel-item'].active, [class*='is-current']");
    for (let index = 0; index < slides.length; index += 1) {{
      let node = slides[index];
      for (let depth = 0; depth < 8 && node; depth += 1) {{
        const id = mediaIdFromNode(node);
        if (id && vaultItems[id] && bestVaultUrl(vaultItems[id])) return vaultItems[id];
        node = node.parentElement;
      }}
    }}
    return null;
  }}
  function selectedVaultItems() {{
    const fromSlide = itemFromActiveSlide();
    if (fromSlide) return [fromSlide];
    const src = viewedVaultSrc();
    if (src) {{
      const matched = itemForSrc(src);
      if (matched) return [matched];
      return [];
    }}
    if (viewerOpen()) return [];
    return checkedVaultItems();
  }}
  function visibleVaultFile() {{
    const src = viewedVaultSrc();
    if (!src) return null;
    const path = src.split("?")[0];
    const kind = /\.(mp4|mov|m4v|webm)$/i.test(path) ? "video" : "photo";
    return {{ url: src, kind: kind }};
  }}
  const vaultLists = window.__CF_VAULT_LISTS || (window.__CF_VAULT_LISTS = {{}});
  const vaultByList = window.__CF_VAULT_BY_LIST || (window.__CF_VAULT_BY_LIST = {{}});
  function rememberVault(url, body) {{
    try {{
      const parsed = new URL(url, location.href);
      const path = parsed.pathname;
      const isVault = path.indexOf("/api2/v2/vault/") === 0;
      const isMessages = path.indexOf("/api2/v2/chats/") === 0 && path.indexOf("/messages") !== -1;
      const isPosts = /\/api2\/v2\/(users\/\d+\/)?posts\b/.test(path);
      if (!isVault && !isMessages && !isPosts) return;
      const data = JSON.parse(body);
      if (path.indexOf("/api2/v2/vault/lists") === 0 && path.indexOf("/media") === -1) {{
        const folders = Array.isArray(data) ? data : ((data && data.list) || []);
        if (Array.isArray(folders)) {{
          folders.forEach((f) => {{
            if (!f || f.id == null) return;
            const idStr = String(f.id).trim();
            if (!idStr || idStr.toLowerCase() === "all" || String(f.type || "").toLowerCase() === "all") return;
            vaultLists[idStr] = {{
              id: idStr,
              name: String(f.name || ("Carpeta " + idStr)).trim()
            }};
          }});
        }}
        return;
      }}
      const listParam = path.indexOf("/api2/v2/vault/media") === 0
        ? String(parsed.searchParams.get("list") || "").trim()
        : "";
      const targetListBucket = (listParam && listParam.toLowerCase() !== "all")
        ? (vaultByList[listParam] || (vaultByList[listParam] = {{}}))
        : null;
      const indexMedia = (item) => {{
        if (!item || item.id == null) return;
        const kind = String(item.type || "").toLowerCase();
        if (kind === "photo" || kind === "video" || kind === "gif") {{
          vaultItems[String(item.id)] = item;
          if (targetListBucket) {{
            targetListBucket[String(item.id)] = item;
          }}
        }}
      }};
      const list = Array.isArray(data) ? data : ((data && (data.list || data.media)) || []);
      if (Array.isArray(list)) {{
        list.forEach((entry) => {{
          if (!entry) return;
          indexMedia(entry);
          if (Array.isArray(entry.media)) entry.media.forEach(indexMedia);
        }});
      }}
      if (data && Array.isArray(data.media)) {{
        data.media.forEach(indexMedia);
      }}
    }} catch (error) {{}}
  }}
  function vaultNotice(text) {{
    const node = document.getElementById("cf-vault-notice");
    if (node) node.textContent = text;
  }}
  async function downloadVaultItems(items) {{
    const files = [];
    items.forEach((item) => {{
      const url = bestVaultUrl(item);
      if (!url) return;
      files.push({{ id: String(item.id), kind: String(item.type || "photo"), url: url }});
    }});
    if (!files.length) {{
      vaultNotice("Sin archivo original");
      return;
    }}
    const limited = files.slice(0, 400);
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {{
      vaultNotice("Cierra y vuelve a abrir la ventana de la modelo");
      return;
    }}
    const bar = document.getElementById("cf-vault-download");
    if (bar) bar.dataset.busy = "1";
    vaultNotice(limited.length === 1 ? "Elige la carpeta…" : "Elige la carpeta… " + limited.length + " archivos");
    try {{
      const report = await internals.invoke("download_vault_media", {{ modelId: modelId, files: limited }});
      const failed = report && report.failed ? report.failed.length : 0;
      vaultNotice("Guardados " + (report && report.saved) + (failed ? " · fallaron " + failed : ""));
    }} catch (error) {{
      const message = String((error && (error.message || error)) || "No se pudo descargar");
      vaultNotice(message.indexOf("cancelada") !== -1 ? "Descarga cancelada" : message);
    }}
    if (bar) bar.dataset.busy = "0";
  }}
  function onVaultPage() {{
    return location.pathname.indexOf("/my/vault") === 0;
  }}
  function installVaultButton() {{
    const existing = document.getElementById("cf-vault-download");
    if (existing) existing.remove();
  }}
  function deliver(url, status, body) {{
    const text = String(body || "");
    rememberCreator(url, text);
    if (stayInChats) {{
      try {{ presence.observe(url, status, text); }} catch (error) {{}}
    }}
    rememberVault(url, text);
    try {{
      if (new URL(url, location.href).pathname.indexOf("/api2/v2/vault/") === 0) return;
    }} catch (error) {{}}
    if (url.indexOf("/api2/v2/earnings/chart") !== -1 || (url.indexOf("/api2/v2/earnings/") !== -1 && url.indexOf("chart") !== -1)) {{
      window.__CF_CHART_RECEIVED = true;
    }}
    if (text.length < 800000) {{
      if (queue.length >= 64) {{
        queue.shift();
      }}
      queue.push({{ url: absolute(url), status: status, body: text }});
    }}
    try {{
      const p = new URL(url, location.href).pathname;
      if (p === "/api2/v2/payouts/transactions") {{
        window.__CF_LAST_TX_AT = Date.now();
      }} else if (p.indexOf("/api2/v2/subscriptions") === 0) {{
        window.__CF_LAST_SUBS_AT = Date.now();
      }} else if (p === "/api2/v2/users/notifications" && String(url).indexOf("type=subscribed") !== -1) {{
        window.__CF_LAST_SUB_NOTIFS_AT = Date.now();
      }}
    }} catch (e) {{}}
  }}
  let emitFan = (id) => {{
    if (!id) return;
    const sendFan = () => {{
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== "function") {{
        setTimeout(sendFan, 50);
        return;
      }}
      internals.invoke("fan_selected", {{ modelId: modelId, ofFanId: String(id) }}).catch(() => {{}});
    }};
    sendFan();
  }};
  function usableFan(id) {{
    if (!id) return null;
    const text = String(id);
    if (window.__CF_CREATOR_ID && text === String(window.__CF_CREATOR_ID)) return null;
    return text;
  }}
  const fanFromUrl = () => {{
    const match = location.pathname.match(/\/my\/chats\/chat\/u?(\d+)/i);
    const fanId = usableFan(match && match[1]);
    if (fanId) emitFan(fanId);
  }};
  window.__CF_REPORT_ACTIVE_FAN = fanFromUrl;
  function earningsAllowed() {{
    try {{
      return sessionStorage.getItem("cf-allow-earnings") === "1";
    }} catch (error) {{
      return false;
    }}
  }}
  function staysInChats(url) {{
    if (!stayInChats || earningsAllowed() || !url) return true;
    try {{
      return new URL(url, location.href).pathname.indexOf("/my/chats") === 0;
    }} catch (error) {{
      return false;
    }}
  }}
  const pushState = history.pushState;
  const replaceState = history.replaceState;
  history.pushState = function (state, title, url) {{
    if (!staysInChats(url)) return;
    const result = pushState.apply(this, arguments);
    fanFromUrl();
    installVaultButton();
    return result;
  }};
  history.replaceState = function (state, title, url) {{
    if (!staysInChats(url)) return;
    const result = replaceState.apply(this, arguments);
    fanFromUrl();
    installVaultButton();
    return result;
  }};
  if (stayInChats) window.open = function () {{ return null; }};
  hydrateProfile();
  window.addEventListener("popstate", () => {{
    fanFromUrl();
    installVaultButton();
  }});
  fanFromUrl();
  let bgPollBusy = false;
  async function runBgPoll() {{
    if (bgPollBusy || isLoginOrAuthSurface()) return;
    if (/statements|statistics/i.test(location.pathname)) return;
    const client = findSignedClient();
    if (!client) return;
    const now = Date.now();
    const lastTx = window.__CF_LAST_TX_AT || 0;
    const lastSubs = window.__CF_LAST_SUBS_AT || 0;
    const lastSubNotifs = window.__CF_LAST_SUB_NOTIFS_AT || 0;
    const needTx = (now - lastTx >= 45000);
    const needSubs = !stayInChats && (now - lastSubs >= 60000);
    const needSubNotifs = (now - lastSubNotifs >= 45000);
    if (!needTx && !needSubs && !needSubNotifs) return;
    bgPollBusy = true;
    try {{
      if (!window.__CF_CREATOR_ID) {{
        try {{
          const meRes = await client.get("https://onlyfans.com/api2/v2/users/me");
          if (meRes && meRes.data) {{
            const meText = typeof meRes.data === "string" ? meRes.data : JSON.stringify(meRes.data);
            deliver("https://onlyfans.com/api2/v2/users/me", meRes.status || 200, meText);
          }}
        }} catch (e) {{}}
      }}
      if (needSubNotifs) {{
        window.__CF_LAST_SUB_NOTIFS_AT = Date.now();
        try {{
          const maxPages = window.__CF_SUB_NOTIFS_BACKFILLED ? 1 : 5;
          const cutoffMs = Date.now() - 36 * 3600 * 1000;
          let fromId = "";
          let fetchedAny = false;
          for (let page = 0; page < maxPages; page += 1) {{
            const notifUrl = fromId
              ? "https://onlyfans.com/api2/v2/users/notifications?limit=50&type=subscribed&fromId=" + encodeURIComponent(fromId)
              : "https://onlyfans.com/api2/v2/users/notifications?limit=50&type=subscribed";
            const res = await client.get(notifUrl);
            if (!res || !res.data) break;
            fetchedAny = true;
            const data = typeof res.data === "string" ? JSON.parse(res.data) : res.data;
            const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
            deliver(notifUrl, res.status || 200, text);
            const list = Array.isArray(data) ? data : ((data && (data.list || data.items || data.notifications)) || []);
            const hasMore = !!(data && data.hasMore);
            if (!hasMore || !Array.isArray(list) || list.length === 0) break;
            const lastItem = list[list.length - 1];
            const lastStamp = lastItem && (lastItem.createdAt || lastItem.created_at || lastItem.date);
            const lastMs = lastStamp ? Date.parse(String(lastStamp)) : NaN;
            if (Number.isFinite(lastMs) && lastMs < cutoffMs) break;
            const nextId = lastItem && lastItem.id != null ? String(lastItem.id) : "";
            if (!nextId || nextId === fromId) break;
            fromId = nextId;
            if (page + 1 < maxPages) {{
              await new Promise((resolve) => setTimeout(resolve, 300));
            }}
          }}
          if (fetchedAny) window.__CF_SUB_NOTIFS_BACKFILLED = true;
        }} catch (e) {{}}
      }}
      if (needTx) {{
        window.__CF_LAST_TX_AT = Date.now();
        try {{
          const maxPages = window.__CF_TX_BACKFILLED ? 1 : 5;
          const cutoffMs = Date.now() - 7 * 86400 * 1000;
          let marker = "";
          let gotAny = false;
          for (let page = 0; page < maxPages; page += 1) {{
            const txUrl = marker
              ? "https://onlyfans.com/api2/v2/payouts/transactions?limit=50&marker=" + encodeURIComponent(marker)
              : "https://onlyfans.com/api2/v2/payouts/transactions?limit=50";
            const res = await client.get(txUrl);
            if (!res || !res.data) break;
            gotAny = true;
            const data = typeof res.data === "string" ? JSON.parse(res.data) : res.data;
            const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
            deliver(txUrl, res.status || 200, text);
            const list = Array.isArray(data) ? data : ((data && (data.list || data.items || data.transactions)) || []);
            const hasMore = !!(data && data.hasMore);
            const nextMarker = data && data.nextMarker != null ? String(data.nextMarker) : "";
            if (!hasMore || !nextMarker || nextMarker === marker || !Array.isArray(list) || list.length === 0) break;
            const lastItem = list[list.length - 1];
            const lastStamp = lastItem && (lastItem.createdAt || lastItem.created_at);
            const lastMs = lastStamp ? Date.parse(String(lastStamp)) : NaN;
            if (Number.isFinite(lastMs) && lastMs < cutoffMs) break;
            marker = nextMarker;
            if (page + 1 < maxPages) {{
              await new Promise((resolve) => setTimeout(resolve, 250));
            }}
          }}
          if (gotAny) window.__CF_TX_BACKFILLED = true;
        }} catch (e) {{}}
      }}
      if (needSubs) {{
        window.__CF_LAST_SUBS_AT = Date.now();
        try {{
          const subsUrl = "https://onlyfans.com/api2/v2/subscriptions/subscribers?limit=50&offset=0&type=active&sort=desc&field=last_activity";
          const res = await client.get(subsUrl);
          if (res && res.data) {{
            const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
            deliver(subsUrl, res.status || 200, text);
          }}
        }} catch (e) {{}}
      }}
    }} finally {{
      bgPollBusy = false;
    }}
  }}
  window.__CF_LOGIN_READY = (nameLabel) => {{
    try {{
      if (!document.body) return;
      const existing = document.getElementById("cf-login-ready-pill");
      if (existing) existing.remove();
      const pill = document.createElement("div");
      pill.id = "cf-login-ready-pill";
      pill.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483647;display:flex;align-items:center;gap:8px;padding:10px 16px;border-radius:999px;background:linear-gradient(135deg,#059669,#047857);border:1px solid #34d399;color:#ecfdf5;font:600 13px/1.2 system-ui,sans-serif;box-shadow:0 12px 28px rgba(5,150,105,.45);pointer-events:none;transition:opacity .3s ease;";
      pill.textContent = "✓ Sesión conectada: " + String(nameLabel || "OnlyFans");
      document.body.appendChild(pill);
      setTimeout(() => {{
        pill.style.opacity = "0";
        setTimeout(() => pill.remove(), 350);
      }}, 4200);
    }} catch (e) {{}}
  }};
  function patchPendingChatMessageBody(method, url, rawBody) {{
    try {{
      const pending = window.__CF_PENDING_SEND;
      if (!pending || !Array.isArray(pending.mediaIds) || !pending.mediaIds.length) return rawBody;
      if (pending.expiresAt && Date.now() > pending.expiresAt) {{
        window.__CF_PENDING_SEND = null;
        return rawBody;
      }}
      if (String(method || "GET").toUpperCase() !== "POST") return rawBody;
      const parsed = new URL(url, location.href);
      const host = parsed.hostname.toLowerCase();
      if (host !== "onlyfans.com" && !host.endsWith(".onlyfans.com")) return rawBody;
      const match = parsed.pathname.match(/^\/api2\/v2\/chats\/u?(\d+)\/messages\/?$/i);
      if (!match || !match[1]) return rawBody;
      const targetFan = String(match[1]);
      if (pending.fanId && String(pending.fanId) !== targetFan) return rawBody;
      if (typeof rawBody !== "string") return rawBody;
      const payload = JSON.parse(rawBody);
      if (!payload || typeof payload !== "object") return rawBody;
      const numericIds = pending.mediaIds
        .map((id) => Number(id))
        .filter((num) => Number.isFinite(num) && num > 0);
      if (!numericIds.length) return rawBody;
      if (typeof payload.text === "string") {{
        payload.text = payload.text.replace(/\u200B/g, "");
      }}
      payload.mediaFiles = numericIds;
      payload.lockedText = false;
      if (pending.price != null && Number(pending.price) >= 3.99) {{
        payload.price = Math.round(Number(pending.price) * 100) / 100;
      }} else {{
        delete payload.price;
      }}
      window.__CF_PENDING_SEND = null;
      if (typeof window.__CF_ON_PENDING_SEND_CONSUMED === "function") {{
        try {{
          window.__CF_ON_PENDING_SEND_CONSUMED(pending, targetFan);
        }} catch (e) {{}}
      }}
      return JSON.stringify(payload);
    }} catch (error) {{
      return rawBody;
    }}
  }}
  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {{
    window.fetch = function () {{
      const input = arguments[0];
      const init = arguments[1];
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = (init && init.method) || (input && input.method) || "GET";
      const isScript = activity.scriptRequest(method, url);
      let pending;
      if (init && typeof init.body === "string") {{
        const patchedBody = patchPendingChatMessageBody(method, url, init.body);
        if (patchedBody !== init.body) {{
          pending = originalFetch.call(this, input, Object.assign({{}}, init, {{ body: patchedBody }}));
        }} else {{
          pending = originalFetch.apply(this, arguments);
        }}
      }} else {{
        pending = originalFetch.apply(this, arguments);
      }}
      const publish = isPublish(method, url);
      if (!watched(url) && !publish) {{
        return pending;
      }}
      return pending.then((response) => {{
        const target = publish ? publishUrl(url) : url;
        response.clone().text().then((body) => {{
          activity.response(method, url, response.status, body, isScript);
          deliver(target, response.status, body);
        }}).catch(() => {{}});
        return response;
      }});
    }};
  }}
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  function isPublish(method, url) {{
    try {{
      const parsed = new URL(url, location.href);
      if (parsed.hostname !== "onlyfans.com" && !parsed.hostname.endsWith(".onlyfans.com")) return false;
      const path = parsed.pathname.replace(/\/+$/, "");
      return String(method || "GET").toUpperCase() === "POST" && path === "/api2/v2/posts";
    }} catch (error) {{
      return false;
    }}
  }}
  function publishUrl(url) {{
    const absoluteUrl = absolute(url);
    return absoluteUrl + (absoluteUrl.indexOf("?") === -1 ? "?" : "&") + "_cf_publish=1";
  }}
  XMLHttpRequest.prototype.open = function (method, url) {{
    this.__cfUrl = url;
    this.__cfMethod = method;
    return originalOpen.apply(this, arguments);
  }};
  XMLHttpRequest.prototype.send = function () {{
    const isScript = activity.scriptRequest(this.__cfMethod, this.__cfUrl);
    this.addEventListener("load", function () {{
      const url = this.__cfUrl || "";
      const publish = isPublish(this.__cfMethod, url);
      if (!watched(url) && !publish) {{
        return;
      }}
      let body = "";
      try {{
        if (!this.responseType || this.responseType === "text") {{
          body = typeof this.responseText === "string" ? this.responseText : "";
        }} else if (this.response != null) {{
          body = typeof this.response === "string" ? this.response : JSON.stringify(this.response);
        }}
      }} catch (error) {{
        body = "";
      }}
      const target = publish ? publishUrl(url) : url;
      activity.response(this.__cfMethod, url, this.status, body, isScript);
      deliver(target, this.status, body);
    }});
    if (typeof arguments[0] === "string") {{
      const patchedBody = patchPendingChatMessageBody(this.__cfMethod, this.__cfUrl, arguments[0]);
      if (patchedBody !== arguments[0]) {{
        return originalSend.call(this, patchedBody);
      }}
    }}
    return originalSend.apply(this, arguments);
  }};
  function fanFromLocation() {{
    const match = location.pathname.match(/\/my\/chats\/chat\/u?(\d+)/i);
    return usableFan(match && match[1]);
  }}
  function findStatsTab() {{
    const tabs = [...document.querySelectorAll("a, button, [role='tab'], .b-tabs__nav__item, .b-tabs__nav a")];
    return tabs.find((el) => {{
      const text = (el.innerText || el.textContent || "").toLowerCase().trim();
      return (
        text.includes("estadísticas de ganancias") ||
        text.includes("estadisticas de ganancias") ||
        text.includes("estadísticas de ingresos") ||
        text.includes("estadisticas de ingresos") ||
        text.includes("earnings statistics") ||
        (text.includes("estadísticas") && el.closest(".b-tabs, nav, [role='tablist']"))
      );
    }});
  }}
  function findTodoElTiempoOption() {{
    const options = [...document.querySelectorAll("button, a, [role='menuitem'], [role='option'], .dropdown-item, li")];
    return options.find((el) => {{
      const text = (el.innerText || el.textContent || "").toLowerCase().trim();
      return (
        text === "todo el tiempo" ||
        text === "all time" ||
        text === "all period" ||
        text === "desde el inicio" ||
        text === "máximo" ||
        text === "maximo"
      );
    }});
  }}
  function findRangeDropdownToggle() {{
    const toggles = [...document.querySelectorAll("button, [data-toggle='dropdown'], .b-dropdown button, .b-dropdown__toggle, [role='button']")];
    return toggles.find((el) => {{
      if (el.closest(".b-make-post") || el.closest("form") || el.closest(".b-post")) return false;
      const text = (el.innerText || el.textContent || "").toLowerCase().trim();
      return (
        text.includes("últim") ||
        text.includes("ultim") ||
        text.includes("last ") ||
        text.includes("días") ||
        text.includes("dias") ||
        text.includes("days") ||
        text.includes("horas") ||
        text.includes("hours") ||
        text.includes("todo el tiempo") ||
        text.includes("all time") ||
        /^\d{{4}}$/.test(text)
      );
    }});
  }}
  function collectEarnings() {{
    const path = location.pathname;
    if (!/statements/i.test(path)) {{
      if (/statistics/i.test(path)) return true;
      return false;
    }}
    if (window.__CF_CHART_RECEIVED) {{
      return true;
    }}
    const now = Date.now();
    if (window.__CF_EARN_AT && now - window.__CF_EARN_AT < 1200) {{
      return window.__CF_CHART_RECEIVED || false;
    }}
    window.__CF_EARN_AT = now;

    const statsTab = findStatsTab();
    if (statsTab) {{
      const isActive = statsTab.classList.contains("active") ||
                       statsTab.getAttribute("aria-selected") === "true" ||
                       statsTab.closest(".active") != null;
      if (!isActive) {{
        statsTab.click();
        return false;
      }}
    }}

    const allTimeOption = findTodoElTiempoOption();
    if (allTimeOption) {{
      allTimeOption.click();
      window.__CF_ALL_TIME_CLICKED = true;
      return false;
    }}

    const rangeToggle = findRangeDropdownToggle();
    if (rangeToggle) {{
      const text = (rangeToggle.innerText || "").toLowerCase().trim();
      if (text.includes("todo el tiempo") || text.includes("all time")) {{
        window.__CF_ALL_TIME_CLICKED = true;
      }} else {{
        rangeToggle.click();
        return false;
      }}
    }}

    if (window.__CF_ALL_TIME_CLICKED && !window.__CF_ALL_TIME_AT) {{
      window.__CF_ALL_TIME_AT = Date.now();
    }}
    if (window.__CF_ALL_TIME_CLICKED && Date.now() - (window.__CF_ALL_TIME_AT || 0) > 4000) {{
      return true;
    }}

    return window.__CF_CHART_RECEIVED || false;
  }}
  function webpackRequire() {{
    if (window.__CF_WP_REQ && typeof window.__CF_WP_REQ === "function") return window.__CF_WP_REQ;
    const names = Object.getOwnPropertyNames(window).filter((name) => name.indexOf("webpackChunk") === 0);
    for (let index = 0; index < names.length; index += 1) {{
      const chunk = window[names[index]];
      if (!chunk || typeof chunk.push !== "function") continue;
      const id = "cfreq" + Date.now() + index;
      let req = null;
      try {{
        const modules = {{}};
        modules[id] = function (module, exports, require) {{ req = require; }};
        chunk.push([[id], modules, [[id]]]);
      }} catch (error) {{}}
      if (!req) {{
        try {{
          chunk.push([[id + "b"], {{}}, function (require) {{ req = require; }}]);
        }} catch (error) {{}}
      }}
      if (req) {{
        window.__CF_WP_REQ = req;
        return req;
      }}
    }}
    return null;
  }}
  function scoreClient(value) {{
    if (!value || typeof value.get !== "function" || !value.interceptors || !value.interceptors.request) return 0;
    let score = 1;
    if (typeof value.post === "function") score += 1;
    try {{
      const headers = value.defaults && value.defaults.headers;
      const bag = headers && (headers.common || headers);
      const keys = bag ? Object.keys(bag).map((key) => String(key).toLowerCase()) : [];
      if (keys.indexOf("app-token") !== -1 || keys.indexOf("user-id") !== -1) score += 4;
      const base = String((value.defaults && value.defaults.baseURL) || "");
      if (base.indexOf("onlyfans.com") !== -1) score += 3;
    }} catch (error) {{}}
    return score;
  }}
  function findSignedClient() {{
    if (scoreClient(window.__CF_HTTP) > 0) return window.__CF_HTTP;
    let best = null;
    let bestScore = 0;
    const consider = (value) => {{
      const score = scoreClient(value);
      if (score > bestScore) {{
        best = value;
        bestScore = score;
      }}
    }};
    try {{
      const appRoot = document.querySelector("#app");
      const vue2 = appRoot && appRoot.__vue__;
      if (vue2) {{
        consider(vue2.$axios);
        consider(vue2.$http);
        consider(vue2.$api);
      }}
      const vue3 = appRoot && appRoot.__vue_app__ && appRoot.__vue_app__.config && appRoot.__vue_app__.config.globalProperties;
      if (vue3) {{
        consider(vue3.$axios);
        consider(vue3.$http);
        consider(vue3.$api);
      }}
    }} catch (error) {{}}
    const req = webpackRequire();
    const cache = req && (req.c || req.cache);
    if (cache) {{
      Object.keys(cache).forEach((id) => {{
        const exp = cache[id] && cache[id].exports;
        [exp, exp && exp.default, exp && exp.axios, exp && exp.api].forEach((value) => consider(value));
      }});
    }}
    if (best) window.__CF_HTTP = best;
    return best;
  }}
  function invokeNotifBatch(source, items, retry) {{
    try {{
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== "function") {{
        if (!retry) {{
          setTimeout(() => invokeNotifBatch(source, items, true), 250);
        }}
        return;
      }}
      activity.observe(items);
      internals
        .invoke("ingest_of_notification_batch", {{
          modelId: modelId,
          source: source,
          items: Array.isArray(items) ? items : []
        }})
        .catch(() => {{}});
    }} catch (error) {{}}
  }}
  function notifToUnix(raw) {{
    if (typeof raw === "number" && Number.isFinite(raw)) {{
      return raw > 1000000000000 ? Math.floor(raw / 1000) : Math.floor(raw);
    }}
    if (typeof raw === "string") {{
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {{
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num > 1000000000000 ? Math.floor(num / 1000) : Math.floor(num);
      }}
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
    }}
    return Math.floor(Date.now() / 1000);
  }}
  function notifStripHtml(raw) {{
    return String(raw || "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/p>/gi, " ")
      .replace(/<[^>]*>/g, "")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, "\"")
      .replace(/&#39;/gi, "'")
      .replace(/&nbsp;/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
  }}
  function notifParseMoney(raw) {{
    const match = String(raw || "").match(/\$\s*(\d+(?:[.,]\d{{1,2}})?)/);
    if (!match || !match[1]) return null;
    const val = Number(match[1].replace(",", "."));
    return Number.isFinite(val) && val > 0 ? val : null;
  }}
  function notifExtractUser(obj) {{
    if (!obj || typeof obj !== "object") return null;
    const idRaw = obj.id != null ? obj.id : obj.userId != null ? obj.userId : obj.user_id;
    if (idRaw == null) return null;
    const id = String(idRaw).trim();
    if (!id) return null;
    const name = String(obj.name || obj.username || obj.displayName || "Fan").trim() || "Fan";
    return {{ id: id, name: name }};
  }}
  function notifExtractLinkedId(obj) {{
    if (!obj || typeof obj !== "object") return "";
    if (obj.messageId != null) return String(obj.messageId);
    if (obj.message_id != null) return String(obj.message_id);
    const bag = [];
    if (obj.text) bag.push(String(obj.text));
    if (obj.subText) bag.push(String(obj.subText));
    if (obj.url) bag.push(String(obj.url));
    if (obj.replacePairs && typeof obj.replacePairs === "object") {{
      Object.values(obj.replacePairs).forEach((v) => {{
        if (v != null) bag.push(typeof v === "string" ? v : JSON.stringify(v));
      }});
    }}
    const joined = bag.join(" ");
    const firstIdMatch = joined.match(/firstId=(\d+)/i);
    if (firstIdMatch && firstIdMatch[1]) return firstIdMatch[1];
    return "";
  }}
  function notifSameId(a, b) {{
    const left = String(a || "").trim().replace(/^[uU]/, "");
    const right = String(b || "").trim().replace(/^[uU]/, "");
    return !!left && left === right;
  }}
  function notifMapChatMessage(msg, fallbackFan) {{
    if (!msg || typeof msg !== "object" || msg.id == null) return null;
    const creatorId = String(window.__CF_CREATOR_ID || knownCreatorId || "").trim().replace(/^[uU]/, "");
    const explicitFrom = notifExtractUser(msg.fromUser || msg.author || msg.sender);
    const looseUser = notifExtractUser(msg.user);
    const toUser = notifExtractUser(msg.toUser || msg.recipient || msg.withUser);
    const fromIdRaw = explicitFrom
      ? explicitFrom.id
      : (msg.fromUserId != null ? String(msg.fromUserId).trim() : (msg.from_user_id != null ? String(msg.from_user_id).trim() : ""));
    const fromId = String(fromIdRaw || "").replace(/^[uU]/, "");
    const toId = String(
      (toUser && toUser.id) ||
      (msg.toUserId != null ? msg.toUserId : (msg.to_user_id != null ? msg.to_user_id : ""))
    ).trim().replace(/^[uU]/, "");
    const fallbackId = fallbackFan && fallbackFan.id ? String(fallbackFan.id).trim().replace(/^[uU]/, "") : "";
    const chatUserId = msg.chatUserId != null ? String(msg.chatUserId).trim().replace(/^[uU]/, "") : "";
    const chatId = msg.chatId != null ? String(msg.chatId).trim().replace(/^[uU]/, "") : "";
    const looseId = looseUser && looseUser.id ? String(looseUser.id).trim().replace(/^[uU]/, "") : "";
    // `user` en el eco de un envío es el fan del chat, no quien escribió.
    const senderId = fromId || (
      looseId && msg.canReport === true ? looseId :
      (looseId && toId && !notifSameId(looseId, toId) ? looseId : "")
    );
    const toIsCreator = notifSameId(toId, creatorId);
    const sentShape = !senderId && !!toId && !toIsCreator;
    const isFromCreator = Boolean(
      msg.isMine ||
      msg.isFromCreator ||
      msg.is_from_creator ||
      msg.isFromQueue ||
      msg.is_from_queue ||
      msg.canReport === false ||
      notifSameId(senderId, creatorId) ||
      sentShape ||
      (senderId && fallbackId && !notifSameId(senderId, fallbackId)) ||
      (senderId && chatUserId && !notifSameId(senderId, chatUserId) && !toIsCreator)
    );
    const partner = (toId && !toIsCreator ? (toUser || {{ id: toId, name: "Fan" }}) : null)
      || (fallbackId && !notifSameId(fallbackId, creatorId) ? fallbackFan : null)
      || (chatUserId && !notifSameId(chatUserId, creatorId) ? {{ id: chatUserId, name: "Fan" }} : null)
      || (chatId && !notifSameId(chatId, creatorId) ? {{ id: chatId, name: "Fan" }} : null)
      || (looseId && !notifSameId(looseId, creatorId) ? looseUser : null);
    const fanUser = isFromCreator
      ? partner
      : ((senderId ? (explicitFrom || {{ id: senderId, name: (looseUser && looseUser.name) || "Fan" }}) : null) || partner);
    const fanId = fanUser && fanUser.id ? String(fanUser.id).trim().replace(/^[uU]/, "") : "";
    if (!fanId || (creatorId && fanId === creatorId)) return null;
    const text = notifStripHtml(msg.text || msg.message || "");
    const tipVal = Number(msg.tipAmount || msg.tipSumm || 0);
    const priceVal = Number(msg.price || 0);
    const isTip = Boolean(msg.isTip) || (Number.isFinite(tipVal) && tipVal > 0);
    const isOpenedPurchase = Number.isFinite(priceVal) && priceVal > 0 && Boolean(msg.isOpened);
    const eventType = isTip ? "tip" : isOpenedPurchase ? "purchase" : "message";
    // Un PPV desbloqueado o una propina sí se notifican: canReport es false
    // porque el mensaje lo escribió la modelo, pero la acción es del fan.
    const outgoing = eventType === "message" && isFromCreator;
    const amount = isTip
      ? (Number.isFinite(tipVal) && tipVal > 0 ? tipVal : notifParseMoney(text))
      : isOpenedPurchase
        ? priceVal
        : null;
    const rawId = String(msg.id).trim();
    if (!rawId) return null;
    return {{
      fan_id: fanId,
      fan_name: (fanUser && fanUser.name) || "Fan",
      msg_id: eventType === "purchase" ? "ppv:" + rawId : rawId,
      event_type: eventType,
      text: text,
      created_at_unix: notifToUnix(msg.createdAt || msg.created_at),
      activity_time: msg.createdAt || msg.created_at || null,
      automated: !!(msg.isFromQueue || msg.is_from_queue || msg.isMassMessage || msg.isAutomated),
      is_from_creator: outgoing,
      from_user_id: outgoing ? (senderId || creatorId) : (notifSameId(senderId, creatorId) ? "" : senderId),
      to_user_id: eventType === "message" ? toId : "",
      can_report: eventType === "message" && typeof msg.canReport === "boolean" ? msg.canReport : null,
      amount: amount
    }};
  }}
  function notifMapPurchaseObject(obj) {{
    if (!obj || typeof obj !== "object") return null;
    const linked = notifExtractLinkedId(obj);
    const rawId = linked || (obj.id != null ? String(obj.id).trim() : "");
    if (!rawId) return null;
    const fanUser = notifExtractUser(obj.fromUser || obj.user || obj.buyer || obj.sender || obj.toUser);
    const fanId = fanUser ? fanUser.id : (obj.userId != null ? String(obj.userId) : "");
    if (!fanId) return null;
    const text = notifStripHtml(obj.text || obj.subText || "");
    const numPrice = Number(obj.price != null ? obj.price : (obj.amount != null ? obj.amount : obj.gross));
    const amount = Number.isFinite(numPrice) && numPrice > 0 ? numPrice : notifParseMoney(text);
    return {{
      fan_id: fanId,
      fan_name: (fanUser && fanUser.name) || "Fan",
      msg_id: "ppv:" + rawId,
      event_type: "purchase",
      text: text,
      created_at_unix: notifToUnix(obj.createdAt || obj.created_at),
      is_from_creator: false,
      amount: amount
    }};
  }}
  function notifFromApiNotification(entry, forcedType) {{
    if (!entry || typeof entry !== "object") return null;
    const kindHint = String(entry.subType || entry.type || entry.category || "").toLowerCase();
    const rawText = String(entry.text || "") + " " + String(entry.subText || "");
    const cleanText = notifStripHtml(rawText);
    const lowerText = cleanText.toLowerCase();
    let eventType = forcedType || "";
    if (!eventType) {{
      if (kindHint.indexOf("tip") !== -1 || /\b(sent you a tip|tipped you|propina)\b/i.test(lowerText)) {{
        eventType = "tip";
      }} else if (
        kindHint.indexOf("paided_message") !== -1 ||
        kindHint.indexOf("pay_message") !== -1 ||
        kindHint.indexOf("message_purchas") !== -1 ||
        kindHint.indexOf("ppv") !== -1 ||
        ((kindHint.indexOf("purchas") !== -1 || kindHint.indexOf("paid") !== -1 || /\b(purchased|bought|unlocked|compr[oó])\b/i.test(lowerText)) &&
          (lowerText.indexOf("message") !== -1 || lowerText.indexOf("mensaje") !== -1 || !!notifExtractLinkedId(entry)))
      ) {{
        eventType = "purchase";
      }} else {{
        return null;
      }}
    }}
    const fanUser = notifExtractUser(entry.user || entry.fromUser || entry.sender || entry.buyer);
    const fanId = fanUser ? fanUser.id : "";
    if (!fanId) return null;
    const linked = notifExtractLinkedId(entry);
    const fallbackId = entry.id != null ? String(entry.id).trim() : "";
    const msgId = eventType === "purchase"
      ? (linked || fallbackId ? "ppv:" + (linked || fallbackId) : "")
      : (fallbackId ? "tip_notif:" + fallbackId : "");
    if (!msgId) return null;
    const rawAmount = Number(entry.tipAmount != null ? entry.tipAmount : (entry.price != null ? entry.price : entry.amount));
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : notifParseMoney(cleanText);
    return {{
      fan_id: fanId,
      fan_name: (fanUser && fanUser.name) || "Fan",
      msg_id: msgId,
      event_type: eventType,
      text: cleanText,
      created_at_unix: notifToUnix(entry.createdAt || entry.created_at),
      is_from_creator: false,
      amount: amount
    }};
  }}
  function notifStripSocketPrefix(raw) {{
    const s = String(raw || "").trimStart();
    let i = 0;
    while (i < s.length && i < 6 && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i += 1;
    const rest = s.slice(i).trimStart();
    if (rest.charAt(0) === "{{" || rest.charAt(0) === "[") return rest;
    return s;
  }}
  function extractWsNotifItems(rawText) {{
    const cleaned = notifStripSocketPrefix(rawText);
    const first = cleaned.charAt(0);
    if (first !== "{{" && first !== "[") return [];
    let parsed;
    try {{
      parsed = JSON.parse(cleaned);
    }} catch (e) {{
      return [];
    }}
    const items = [];
    if (stayInChats) {{
      try {{ presence.socket(parsed); }} catch (error) {{}}
    }}
    const seenFrameKeys = {{}};
    const pushItem = (ev) => {{
      if (!ev || !ev.msg_id) return;
      const key = ev.event_type + ":" + ev.msg_id;
      if (seenFrameKeys[key]) return;
      seenFrameKeys[key] = true;
      items.push(ev);
    }};
    const walk = (node, hint, depth) => {{
      if (!node || typeof node !== "object" || depth > 6) return;
      if (Array.isArray(node)) {{
        if (node.length >= 2 && typeof node[0] === "string") {{
          const eventHint = node[0].toLowerCase();
          walk(node[1], eventHint, depth + 1);
          for (let i = 2; i < node.length; i += 1) walk(node[i], eventHint, depth + 1);
          return;
        }}
        for (let i = 0; i < node.length; i += 1) walk(node[i], hint, depth + 1);
        return;
      }}
      const h = String(hint || "");
      if (
        h === "api2_chat_message" ||
        h === "chat_message" ||
        h === "new_message" ||
        h === "message"
      ) {{
        const mapped = notifMapChatMessage(node, null);
        if (mapped) {{
          pushItem(mapped);
          return;
        }}
      }}
      if (
        h === "pay_message" ||
        h === "message_purchased" ||
        h === "ppv_purchased" ||
        h === "purchased_message" ||
        h === "chat_message_purchased"
      ) {{
        const mapped = notifMapPurchaseObject(node);
        if (mapped) {{
          pushItem(mapped);
          return;
        }}
      }}
      if (h === "new_notification" || h === "notification" || h === "toast") {{
        const mapped = notifFromApiNotification(node, "");
        if (mapped) {{
          pushItem(mapped);
          return;
        }}
      }}
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {{
        const k = keys[i];
        const lower = k.toLowerCase();
        const val = node[k];
        if (
          lower === "api2_chat_message" ||
          lower === "chat_message" ||
          lower === "new_message" ||
          lower === "message" ||
          lower === "pay_message" ||
          lower === "message_purchased" ||
          lower === "ppv_purchased" ||
          lower === "purchased_message" ||
          lower === "chat_message_purchased" ||
          lower === "new_notification" ||
          lower === "notification" ||
          lower === "toast"
        ) {{
          walk(val, lower, depth + 1);
        }}
      }}
    }};
    walk(parsed, "", 0);
    return items;
  }}
  if (typeof window.WebSocket === "function" && !window.__cfNotifWsHooked) {{
    window.__cfNotifWsHooked = true;
    const OrigWebSocket = window.WebSocket;
    window.WebSocket = new Proxy(OrigWebSocket, {{
      construct(Target, args, newTarget) {{
        const ws = Reflect.construct(Target, args, newTarget);
        try {{
          const wsUrl = String((args && args[0]) || "").toLowerCase();
          if (!wsUrl || wsUrl.indexOf("onlyfans.com") !== -1) {{
            ws.addEventListener("message", (event) => {{
              try {{
                const raw = event && event.data;
                if (typeof raw === "string") {{
                  const items = extractWsNotifItems(raw);
                  if (items.length) invokeNotifBatch("ws", items, false);
                }} else if (typeof Blob !== "undefined" && raw instanceof Blob) {{
                  raw.text().then((txt) => {{
                    const items = extractWsNotifItems(txt);
                    if (items.length) invokeNotifBatch("ws", items, false);
                  }}).catch(() => {{}});
                }} else if (raw instanceof ArrayBuffer) {{
                  const txt = new TextDecoder().decode(raw);
                  const items = extractWsNotifItems(txt);
                  if (items.length) invokeNotifBatch("ws", items, false);
                }}
              }} catch (e) {{}}
            }});
          }}
        }} catch (e) {{}}
        return ws;
      }}
    }});
  }}
  let notifPollSeq = 0;
  window.__cfPollNotifications = async function () {{
    if (window.__cfNotifPollInFlight) return;
    if (isLoginOrAuthSurface()) return;
    const client = findSignedClient();
    if (!client) return;
    window.__cfNotifPollInFlight = true;
    const safetyTimer = setTimeout(() => {{
      window.__cfNotifPollInFlight = false;
    }}, 8000);
    try {{
      if (!window.__CF_CREATOR_ID) {{
        const meRes = await client.get("https://onlyfans.com/api2/v2/users/me");
        const meStatus = (meRes && meRes.status) || 200;
        const meRaw = meRes && meRes.data !== undefined ? meRes.data : meRes;
        const meData = typeof meRaw === "string" ? JSON.parse(meRaw) : meRaw;
        if (meStatus >= 400 || !meData || meData.id == null) return;
        deliver(
          "https://onlyfans.com/api2/v2/users/me",
          meStatus,
          typeof meRaw === "string" ? meRaw : JSON.stringify(meData)
        );
      }}
      const seq = notifPollSeq++;
      const requests = [
        client.get("https://onlyfans.com/api2/v2/chats?limit=10&offset=0&order=recent")
      ];
      const checkPurchases = seq === 0 || seq % 2 === 1;
      const checkTips = seq === 0;
      if (checkPurchases) {{
        requests.push(
          client.get("https://onlyfans.com/api2/v2/users/notifications?limit=15&type=purchases")
        );
      }}
      if (checkTips) {{
        requests.push(
          client.get("https://onlyfans.com/api2/v2/users/notifications?limit=15&type=tips")
        );
      }}
      const settled = await Promise.allSettled(requests);
      const chatsSettled = settled[0];
      if (!chatsSettled || chatsSettled.status !== "fulfilled") return;
      const chatsRes = chatsSettled.value;
      if (!chatsRes || (chatsRes.status && chatsRes.status >= 400)) return;
      const chatsRaw = chatsRes.data !== undefined ? chatsRes.data : chatsRes;
      const chatsBody = typeof chatsRaw === "string" ? JSON.parse(chatsRaw) : chatsRaw;
      const chatList = Array.isArray(chatsBody)
        ? chatsBody
        : (chatsBody && (chatsBody.list || chatsBody.chats || chatsBody.items)) || [];
      if (!Array.isArray(chatList)) return;

      const items = [];
      for (let i = 0; i < chatList.length; i += 1) {{
        const chat = chatList[i];
        if (!chat || typeof chat !== "object") continue;
        const lastMsg = chat.lastMessage || chat.last_message;
        if (!lastMsg || typeof lastMsg !== "object") continue;
        const fanUser = notifExtractUser(chat.withUser || chat.user) || (
          chat.id != null ? {{ id: String(chat.id), name: "Fan" }} : null
        );
        const mapped = notifMapChatMessage(lastMsg, fanUser);
        if (mapped) items.push(mapped);
      }}

      let extraIdx = 1;
      if (checkPurchases) {{
        const pSettled = settled[extraIdx++];
        if (pSettled && pSettled.status === "fulfilled") {{
          const pRes = pSettled.value;
          if (pRes && (!pRes.status || pRes.status < 400)) {{
            const pRaw = pRes.data !== undefined ? pRes.data : pRes;
            const pBody = typeof pRaw === "string" ? JSON.parse(pRaw) : pRaw;
            const pList = Array.isArray(pBody) ? pBody : (pBody && (pBody.list || pBody.items)) || [];
            if (Array.isArray(pList)) {{
              for (let j = 0; j < pList.length; j += 1) {{
                const ev = notifFromApiNotification(pList[j], "purchase");
                if (ev) items.push(ev);
              }}
            }}
          }}
        }}
      }}
      if (checkTips) {{
        const tSettled = settled[extraIdx];
        if (tSettled && tSettled.status === "fulfilled") {{
          const tRes = tSettled.value;
          if (tRes && (!tRes.status || tRes.status < 400)) {{
            const tRaw = tRes.data !== undefined ? tRes.data : tRes;
            const tBody = typeof tRaw === "string" ? JSON.parse(tRaw) : tRaw;
            const tList = Array.isArray(tBody) ? tBody : (tBody && (tBody.list || tBody.items)) || [];
            if (Array.isArray(tList)) {{
              for (let j = 0; j < tList.length; j += 1) {{
                const ev = notifFromApiNotification(tList[j], "tip");
                if (ev) items.push(ev);
              }}
            }}
          }}
        }}
      }}

      invokeNotifBatch("poll", items, false);
    }} catch (error) {{
    }} finally {{
      clearTimeout(safetyTimer);
      window.__cfNotifPollInFlight = false;
    }}
  }};
  function installChatLayoutStyles() {{
    if (document.getElementById("cf-chat-layout")) return;
    const style = document.createElement("style");
    style.id = "cf-chat-layout";
    style.textContent = ".b-chats__header .b-tabs__nav,.b-chats__header .b-tabs__nav__list,.b-chats .b-separate-filter{{display:flex!important;flex-wrap:nowrap!important;overflow-x:auto!important;overflow-y:hidden!important;max-width:100%!important;scrollbar-width:thin}}.b-chats__header .b-tabs__nav__item,.b-chats__header .b-tabs__nav__text{{flex:0 0 auto!important;max-width:none!important;white-space:nowrap!important;overflow:visible!important;text-overflow:clip!important}}";
    const target = document.head || document.documentElement;
    if (target) target.appendChild(style);
  }}
  window.__CF_TICK = () => {{
    const api = queue.splice(0, queue.length);
    let fanId = fanFromLocation();
    for (const item of api) {{
      rememberCreator(item.url, item.body);
      const match = String(item.url || "").match(/\/api2\/v2\/chats\/u?(\d+)\/messages/i);
      const nextFan = usableFan(match && match[1]);
      if (nextFan) fanId = nextFan;
    }}
    const onChat = location.pathname.indexOf("/my/chats/chat/") === 0;
    const onEarnings = (!stayInChats || earningsAllowed()) && /statements|statistics/i.test(location.pathname);
    installChatLayoutStyles();
    const widened = onEarnings ? collectEarnings() : false;
    const authReady = !!window.__CF_CREATOR_ID;
    if (authReady && !onChat) cleanComposerButtons();
    if (!onEarnings) {{
      void runBgPoll();
    }}
    return {{ fanId: onChat ? fanId : null, widened: widened, active: (onChat || onEarnings), creator: !!window.__CF_CREATOR_ID, ready: !!window.__CF_CREATOR_ID && !!window.__CF_HTTP, api: api, profile: null }};
  }};

  function injectPostStyles() {{
    if (document.getElementById("cf-post-composer-styles")) return;
    const style = document.createElement("style");
    style.id = "cf-post-composer-styles";
    style.textContent = `
      .cf-hidden-composer-item {{
        display: none !important;
      }}
    `;
    const target = document.head || document.documentElement || document.body;
    if (target) target.appendChild(style);
  }}

  function controlSignal(node) {{
    if (!node || !node.getAttribute) return "";
    const parts = [
      node.getAttribute("aria-label"),
      node.getAttribute("title"),
      node.getAttribute("mattooltip"),
      node.getAttribute("data-original-title"),
      node.getAttribute("data-name"),
      node.getAttribute("data-icon-name"),
      node.getAttribute("data-icon")
    ];
    const className = typeof node.className === "string" ? node.className : "";
    const classTokens = className.split(/\s+/).filter((token) => /icon-|hourglass|expire|quiz|puzzle|clock|calendar|schedule|datepicker|poll|vault/i.test(token));
    let signal = parts.filter(Boolean).concat(classTokens).join(" ");
    const ownsNestedButton = node.querySelector && node.querySelector("button, [role='button']");
    const ownText = ownsNestedButton ? "" : (node.textContent || "");
    if (ownText.trim().length > 0 && ownText.trim().length < 80) signal += " " + ownText;
    const icons = node.querySelectorAll ? node.querySelectorAll("svg, use") : [];
    for (const icon of icons) {{
      const owner = icon.closest ? icon.closest("button, [role='button']") : null;
      if (owner && owner !== node) continue;
      signal += " " + (icon.getAttribute("href") || "") + " " + (icon.getAttribute("xlink:href") || "") + " " + (icon.getAttribute("data-icon-name") || "");
      const iconClass = icon.getAttribute("class") || "";
      signal += " " + iconClass.split(/\s+/).filter((token) => /icon-|hourglass|expire|quiz|puzzle|clock|calendar|schedule|date/i.test(token)).join(" ");
    }}
    return signal.toLowerCase();
  }}

  function isQuizButton(node) {{
    return /quiz|cuestionario|questionnaire|puzzle/.test(controlSignal(node));
  }}

  function leafText(node) {{
    return ((node && (node.innerText || node.textContent)) || "").replace(/\s+/g, " ").trim();
  }}

  function isIconOnlyControl(node) {{
    const hasIcon = node && node.querySelector && node.querySelector("svg, use");
    return !!hasIcon && leafText(node).length <= 1;
  }}

  function isHourglassButton(node) {{
    if (!node || isQuizButton(node)) return false;
    const signal = controlSignal(node);
    if (/vencimiento|expir|hourglass|sandglass|hour-glass|reloj de arena|tiempo l[ií]mite|time limit|icon-clock|\bclock\b|icon-timer|icon-time\b|sand-glass/.test(signal)) {{
      return true;
    }}
    const attr = (node.getAttribute && (node.getAttribute("at-attr") || node.getAttribute("data-attr") || "")) || "";
    return /expire|hourglass|clock/i.test(attr);
  }}

  function isChatPage() {{
    return location.pathname.indexOf("/my/chats") === 0;
  }}

  function isForbiddenComposerButton(node) {{
    if (!node || isHourglassButton(node)) return false;
    if (node.closest && node.closest("#cf-emoji-dock")) return false;
    if (isChatPage()) return false;
    if (node.closest && node.closest(".b-chat, [class*='b-chat']")) return false;
    if (isQuizButton(node)) return true;

    // NUNCA ocultar nada que esté dentro de una publicación existente en el feed
    if (node.closest(".b-post, article, [data-post-id], .b-feed-item, .b-post__header, .b-comments, .b-chat__message")) {{
      return false;
    }}
    if (node.closest(".b-make-post__media, .b-dropzone, [class*='media-file'], [class*='preview']")) {{
      return false;
    }}

    const hint = controlSignal(node);

    // NUNCA ocultar los botones de 3 puntos o menú de opciones de posts
    if (hint.includes("more") || hint.includes("puntos") || hint.includes("dots") || hint.includes("opciones") || hint.includes("eliminar") || hint.includes("delete") || hint.includes("remove")) {{
      return false;
    }}

    const rawText = (node.textContent || "").trim().toLowerCase();
    if (rawText === "publicar" || rawText === "publish" || rawText === "guardar" || rawText === "save" || rawText.includes("transmisi") || rawText.includes("live")) {{
      return false;
    }}
    if (node.tagName === "TEXTAREA" || node.tagName === "INPUT" || node.getAttribute("contenteditable") === "true") {{
      return false;
    }}

    // Solo considerar elementos dentro del compositor de nueva publicación
    const inComposer = node.closest(".b-make-post, [class*='make-post'], .b-post-form, [class*='composer']");
    if (!inComposer) {{
      return false;
    }}

    if (isIconOnlyControl(node) && !/quiz|puzzle|poll|vault|price|photo|image|video|camera|\bmic\b|voice|mention|icon-at|\bgoal\b|fundrais|cuestionario|encuesta|etiqueta|\btag\b/.test(hint)) {{
      return false;
    }}

    return /(icon-photo|\bphoto\b|icon-media|\bmedios\b|icon-image|\bimagen\b|\bpicture\b|icon-video|\bvideo\b|icon-camera|\bcamera\b|icon-voice|\bvoice\b|icon-audio|\baudio\b|icon-mic|\bmic\b|icon-vault|\bvault\b|b[oó]veda|icon-album|\balbum\b|icon-gallery|\bgallery\b|icon-poll|\bpoll\b|icon-vote|\bvotaci\b|\bsurvey\b|encuesta|cuestionario|questionnaire|\bquiz\b|puzzle|icon-question|\bpregunta\b|trivia|programar|icon-schedule|\bschedule\b|calendario|icon-goal|\bgoal\b|fundrais|icon-price|\bprice\b|\btarifa\b|precio|icon-mention|\bmention\b|icon-at|icon-tag|etiqueta|icon-format|formato|text format|typography|\baa\b)/i.test(hint);
  }}

  function containsHourglass(node) {{
    if (!node || !node.querySelectorAll) return false;
    if (isHourglassButton(node)) return true;
    const nested = node.querySelectorAll("button, [role='button'], .b-make-post__actions-btn, .b-make-post__tools-item");
    for (const child of nested) {{
      if (child !== node && isHourglassButton(child)) return true;
    }}
    return false;
  }}

  function hideComposerControl(node) {{
    if (!node || isHourglassButton(node) || containsHourglass(node)) return;
    const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    if (rect && (rect.width > 220 || rect.height > 80)) return;
    if (!node.classList.contains("cf-hidden-composer-item")) {{
      node.classList.add("cf-hidden-composer-item");
      node.style.setProperty("display", "none", "important");
    }}
  }}

  function showComposerControl(node) {{
    if (!node) return;
    node.classList.remove("cf-hidden-composer-item");
    node.style.removeProperty("display");
    node.style.removeProperty("visibility");
    node.style.removeProperty("opacity");
    if (node.removeAttribute) node.removeAttribute("hidden");
  }}

  function forceShowHourglass(node) {{
    if (!node || node === document.body || node === document.documentElement) return;
    const tag = node.tagName;
    if (tag !== "BUTTON" && node.getAttribute("role") !== "button") return;
    const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    if (rect && (rect.width > 180 || rect.height > 180)) return;
    showComposerControl(node);
    let parent = node.parentElement;
    let depth = 0;
    while (parent && parent !== document.body && depth < 6) {{
      if (parent.classList && parent.classList.contains("cf-hidden-composer-item")) {{
        showComposerControl(parent);
      }}
      parent = parent.parentElement;
      depth += 1;
    }}
  }}

  function cleanComposerButtons() {{
    injectPostStyles();

    // 1. Restaurar visibilidad de cualquier botón dentro de posts existentes, chats o menús de 3 puntos
    const hiddenItems = document.querySelectorAll(".cf-hidden-composer-item");
    for (const item of hiddenItems) {{
      if (
        isChatPage() ||
        item.closest(".b-chat, [class*='b-chat'], .b-post, article, [data-post-id], .b-feed-item, .b-post__header, .b-comments") ||
        !item.closest(".b-make-post, [class*='make-post'], .b-post-form")
      ) {{
        item.classList.remove("cf-hidden-composer-item");
        item.style.removeProperty("display");
      }}
    }}

    if (isChatPage()) return;

    // 2. Solo buscar candidatos dentro de contenedores de nueva publicación
    const composerRoots = document.querySelectorAll(".b-make-post, [class*='make-post'], .b-post-form");
    for (const root of composerRoots) {{
      if (root.closest(".b-post, article, [data-post-id], .b-chat, [class*='b-chat']")) continue;

      const candidates = root.querySelectorAll("button, label.b-make-post__upload-btn, [role='button'], div.b-make-post__actions-btn, .b-make-post__tools-item");
      for (const btn of candidates) {{
        const nestedControl = btn.querySelector && btn.querySelector("button, [role='button']");
        if (nestedControl && nestedControl !== btn) continue;
        if (isHourglassButton(btn)) {{
          forceShowHourglass(btn);
          if (!btn.dataset.cfHooked) {{
            btn.dataset.cfHooked = "true";
            btn.addEventListener("click", () => {{
              triggerAutoExpiry();
            }});
          }}
          continue;
        }}
        if (isForbiddenComposerButton(btn)) {{
          hideComposerControl(btn);
        }}
      }}
    }}
  }}

  let isAutoExpiryRunning = false;

  function safeClick(element) {{
    if (!element) return;
    try {{
      element.dispatchEvent(new MouseEvent("mousedown", {{ bubbles: true, cancelable: true, view: window }}));
      element.dispatchEvent(new MouseEvent("mouseup", {{ bubbles: true, cancelable: true, view: window }}));
    }} catch (e) {{}}
    element.click();
  }}

  function find1DayButton() {{
    const btnById = document.getElementById("1-día") || 
                    document.getElementById("1-dia") || 
                    document.querySelector('button[id*="1-d"]');
    if (btnById) return btnById;

    const candidates = Array.from(document.querySelectorAll("button, [role='button'], span, div, label"));
    return candidates.find((btn) => {{
      const text = (btn.innerText || btn.textContent || "").trim().toLowerCase();
      return text === "1 día" || text === "1 dia" || text === "1 day";
    }});
  }}

  function findSaveButton(context) {{
    const scope = context || document;
    return Array.from(scope.querySelectorAll("button, [role='button']")).find((btn) => {{
      const text = (btn.innerText || btn.textContent || "").trim().toLowerCase();
      return text === "guardar" || text === "save";
    }});
  }}

  function findConfirmDeleteButton() {{
    return Array.from(document.querySelectorAll("button, [role='button']")).find((btn) => {{
      const text = (btn.innerText || btn.textContent || "").trim().toUpperCase();
      return text === "SÍ, ELIMINAR" || text === "SI, ELIMINAR" || text === "YES, DELETE" || text === "YES, REMOVE";
    }});
  }}

  function findPublishButton() {{
    return Array.from(document.querySelectorAll("button, [role='button'], .b-btn")).find((btn) => {{
      if (btn.closest('#of-debug-panel')) return false;
      const text = (btn.innerText || btn.textContent || "").trim().toLowerCase();
      return text === "publicar" || text === "publish";
    }});
  }}

  function isRateLimitText(text) {{
    if (!text) return false;
    const lowercase = text.toLowerCase();
    const hasKeyword = /(wait|allow|espera|espere|limit|slow|delay|again|vuelve|intente|intentar)/.test(lowercase);
    const hasTime = /(\d+\s*(second|sec|s\b|segundo|seg)s?)/.test(lowercase);
    return hasKeyword && hasTime;
  }}

  function clearRateLimitErrors() {{
    try {{
      function walk(node) {{
        if (!node) return;
        if (node.nodeType === Node.ELEMENT_NODE) {{
          const tagName = node.tagName;
          const isEditable = 
            node.getAttribute("contenteditable") === "true" ||
            tagName === "TEXTAREA" ||
            tagName === "INPUT" ||
            node.classList?.contains("ql-editor") ||
            node.classList?.contains("b-chat__message-input");
          if (isEditable) return;
        }}
        if (node.nodeType === Node.TEXT_NODE) {{
          if (isRateLimitText(node.textContent)) {{
            node.textContent = "";
          }}
        }} else if (node.childNodes) {{
          const children = Array.from(node.childNodes);
          for (let i = 0; i < children.length; i++) {{
            walk(children[i]);
          }}
        }}
      }}
      walk(document.body);
    }} catch (e) {{}}
  }}

  function detectRateLimitError() {{
    let found = false;
    try {{
      function walk(node) {{
        if (found) return;
        if (node.nodeType === Node.ELEMENT_NODE) {{
          const tagName = node.tagName;
          const isEditable = 
            node.getAttribute("contenteditable") === "true" ||
            tagName === "TEXTAREA" ||
            tagName === "INPUT" ||
            node.classList?.contains("ql-editor") ||
            node.classList?.contains("b-chat__message-input");
          if (isEditable) return;
        }}
        if (node.nodeType === Node.TEXT_NODE) {{
          if (isRateLimitText(node.textContent)) {{
            found = true;
          }}
        }} else if (node.childNodes) {{
          const children = Array.from(node.childNodes);
          for (let i = 0; i < children.length; i++) {{
            walk(children[i]);
          }}
        }}
      }}
      walk(document.body);
    }} catch (e) {{}}
    return found;
  }}

  function monitorPublishStatus(retryCount) {{
    const currentRetry = retryCount || 0;
    const maxRetries = 15;
    if (currentRetry >= maxRetries) {{
      isAutoExpiryRunning = false;
      return;
    }}

    const startTime = Date.now();
    let loopsWithoutError = 0;

    const interval = setInterval(() => {{
      const publishBtn = findPublishButton();
      if (!publishBtn) {{
        clearInterval(interval);
        isAutoExpiryRunning = false;
        return;
      }}

      if (detectRateLimitError()) {{
        clearInterval(interval);
        clearRateLimitErrors();
        setTimeout(() => {{
          const btn = findPublishButton();
          if (btn) {{
            if (btn.hasAttribute("disabled") || btn.disabled) {{
              btn.removeAttribute("disabled");
              btn.disabled = false;
            }}
            safeClick(btn);
            monitorPublishStatus(currentRetry + 1);
          }} else {{
            isAutoExpiryRunning = false;
          }}
        }}, 1000);
        return;
      }}

      loopsWithoutError++;
      if (loopsWithoutError >= 8) {{
        loopsWithoutError = 0;
        if (publishBtn.hasAttribute("disabled") || publishBtn.disabled) {{
          publishBtn.removeAttribute("disabled");
          publishBtn.disabled = false;
        }}
        safeClick(publishBtn);
      }}

      if (Date.now() - startTime > 15000) {{
        clearInterval(interval);
        isAutoExpiryRunning = false;
      }}
    }}, 250);
  }}

  function triggerAutoExpiry() {{
    let count = 0;
    const poll = setInterval(() => {{
      count++;
      const oneDayBtn = find1DayButton();
      if (oneDayBtn) {{
        clearInterval(poll);
        executeAutoExpiry(oneDayBtn);
      }} else if (count > 40) {{
        clearInterval(poll);
      }}
    }}, 100);
  }}

  function executeAutoExpiry(oneDayBtn) {{
    if (isAutoExpiryRunning) return;
    isAutoExpiryRunning = true;

    setTimeout(() => {{
      safeClick(oneDayBtn);

      setTimeout(() => {{
        const modalContainer = 
          oneDayBtn.closest(".g-popup") || 
          oneDayBtn.closest("[role='dialog']") || 
          oneDayBtn.closest(".modal") || 
          document.body;
        const saveBtn = findSaveButton(modalContainer);

        if (saveBtn) {{
          safeClick(saveBtn);

          setTimeout(() => {{
            const publishBtn = findPublishButton();
            if (publishBtn) {{
              if (publishBtn.hasAttribute("disabled") || publishBtn.disabled) {{
                publishBtn.removeAttribute("disabled");
                publishBtn.disabled = false;
              }}
              safeClick(publishBtn);
              monitorPublishStatus(0);
            }} else {{
              isAutoExpiryRunning = false;
            }}
          }}, 350);
        }} else {{
          isAutoExpiryRunning = false;
        }}
      }}, 150);
    }}, 100);
  }}

  function findSendButton() {{
    const buttons = document.querySelectorAll("button, [role='button']");
    for (const btn of buttons) {{
      if (btn.closest && (btn.closest("#cf-emoji-dock") || btn.closest("#cf-scripts-dock") || btn.closest("#cf-scripts-popover"))) continue;
      const text = (btn.innerText || btn.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      const label = ((btn.getAttribute && (btn.getAttribute("aria-label") || btn.getAttribute("title"))) || "").trim().toLowerCase();
      if (text === "enviar" || text === "send" || label === "enviar" || label === "send") return btn;
    }}
    return null;
  }}
  function composerBar(send) {{
    let node = send.parentElement;
    for (let depth = 0; node && depth < 6; depth += 1) {{
      if (node.querySelectorAll("button, [role='button']").length >= 3) return node;
      node = node.parentElement;
    }}
    return send.parentElement;
  }}
  function composerInput(send) {{
    let node = send;
    for (let depth = 0; node && depth < 8; depth += 1) {{
      const input = node.querySelector && node.querySelector("[contenteditable='true'], textarea");
      if (input) return input;
      node = node.parentElement;
    }}
    return document.querySelector(".b-chat [contenteditable='true'], .b-chat textarea, [contenteditable='true']");
  }}
  function insertChatEmoji(emoji) {{
    const send = findSendButton();
    const target = send ? composerInput(send) : document.querySelector("[contenteditable='true'], textarea");
    if (!target) return;
    target.focus();
    try {{
      document.execCommand("insertText", false, emoji);
    }} catch (error) {{}}
    target.dispatchEvent(new InputEvent("input", {{ bubbles: true, data: emoji, inputType: "insertText" }}));
  }}
  window.__CF_INSERT_CHAT_EMOJI = insertChatEmoji;
  if (!window.__CF_EMOJI_OUTSIDE_BOUND) {{
    window.__CF_EMOJI_OUTSIDE_BOUND = true;
    document.addEventListener("mousedown", (event) => {{
      const target = event.target;
      if (target && target.closest && target.closest("#cf-emoji-dock")) return;
      const internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === "function") {{
        internals.invoke("set_emoji_picker_open", {{ open: false }}).catch(() => undefined);
      }}
    }}, true);
  }}
  function mountChatEmoji() {{
    const send = findSendButton();
    const existing = document.getElementById("cf-emoji-dock");
    if (!send) {{
      if (existing) existing.remove();
      return;
    }}
    const bar = composerBar(send);
    if (!bar) return;
    if (existing && existing.parentElement === bar) return;
    if (existing) existing.remove();
    const dock = document.createElement("span");
    dock.id = "cf-emoji-dock";
    dock.style.cssText = "position:relative;display:inline-flex;align-items:center;flex:0 0 auto;margin:0 4px 0 0;z-index:20;";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.textContent = "😀";
    toggle.title = "Emojis";
    toggle.setAttribute("aria-label", "Insertar emoji");
    toggle.style.cssText = "width:32px;height:32px;border:1px solid #c5d4f5;border-radius:8px;background:#e8f0ff;font-size:18px;line-height:30px;cursor:pointer;padding:0;";
    toggle.addEventListener("mousedown", (event) => event.preventDefault());
    toggle.addEventListener("click", (event) => {{
      event.preventDefault();
      event.stopPropagation();
      const internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== "function") return;
      const rect = toggle.getBoundingClientRect();
      internals.invoke("set_emoji_picker_open", {{
        open: true,
        toggle: true,
        modelId: modelId,
        anchorX: rect.left,
        anchorY: rect.top,
      }}).catch(() => undefined);
    }});
    dock.appendChild(toggle);
    bar.insertBefore(dock, bar.firstChild);
  }}

  window.__CF_SCRIPTS_BRIDGE = {{
    modelId: modelId,
    findSendButton: findSendButton,
    composerBar: composerBar,
    composerInput: composerInput,
    safeClick: safeClick,
    isChatPage: isChatPage,
    isDark: () => ofDark
  }};

  let cleanQueued = false;
  const runComposerPass = () => {{
    if (isLoginOrAuthSurface()) return;
    if (window.__CF_APPLY_THEME) window.__CF_APPLY_THEME(ofDark);
    if (window.__CF_SCRIPTS_THEME) window.__CF_SCRIPTS_THEME();
    cleanComposerButtons();
    mountChatEmoji();
    if (window.__CF_MOUNT_SCRIPTS) window.__CF_MOUNT_SCRIPTS();

    const confirmDeleteBtn = findConfirmDeleteButton();
    if (confirmDeleteBtn && !confirmDeleteBtn.dataset.cfClicked) {{
      confirmDeleteBtn.dataset.cfClicked = "true";
      setTimeout(() => {{
        safeClick(confirmDeleteBtn);
      }}, 100);
      return;
    }}

    if (!isAutoExpiryRunning) {{
      const oneDayBtn = find1DayButton();
      const modal = oneDayBtn && oneDayBtn.closest(".g-popup, [role='dialog'], .modal");
      if (oneDayBtn && modal && !oneDayBtn.dataset.cfProcessed) {{
        const text = (modal.textContent || "").toLowerCase();
        if (text.includes("vencimiento") || text.includes("expir") || text.includes("sin l") || text.includes("no limit")) {{
          oneDayBtn.dataset.cfProcessed = "true";
          executeAutoExpiry(oneDayBtn);
        }}
      }}
    }}
  }};
  const scheduleClean = () => {{
    if (cleanQueued) return;
    cleanQueued = true;
    setTimeout(() => {{
      cleanQueued = false;
      runComposerPass();
    }}, 250);
  }};
  const domObserver = new MutationObserver(() => {{
    scheduleClean();
  }});

  const startObserver = () => {{
    runComposerPass();
    if (document.body) {{
      domObserver.observe(document.body, {{
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["title", "aria-label", "data-original-title"]
      }});
    }} else {{
      setTimeout(startObserver, 50);
    }}
  }};
  startObserver();
  setInterval(() => {{
    if (isLoginOrAuthSurface()) return;
    mountChatEmoji();
    if (window.__CF_MOUNT_SCRIPTS) window.__CF_MOUNT_SCRIPTS();
    if (!isChatPage()) runComposerPass();
  }}, 800);
  setInterval(() => {{
    if (onVaultPage()) installVaultButton();
  }}, 1200);
  installVaultButton();
  if (!window.__CF_API_BRIDGE_INSTALLED) {{
    window.__CF_API_BRIDGE_INSTALLED = true;
    const readOnline = ({subscriber_presence})(findSignedClient, presence);
    window.__CF_API_CALL = async (reqId, method, path, payload, online) => {{
      const internals = window.__TAURI_INTERNALS__;
      const reply = (status, body, error) => {{
        if (internals && typeof internals.invoke === "function") {{
          internals.invoke("of_api_bridge_reply", {{
            reqId: String(reqId),
            status: Number(status || 0),
            body: String(body || ""),
            error: String(error || "")
          }}).catch(() => {{}});
        }}
      }};
      try {{
        if (online) {{
          const page = await readOnline(online.owner, online.offset, online.inbox);
          reply(200, JSON.stringify(page), "");
          return;
        }}
        const client = findSignedClient();
        if (!client) {{
          reply(0, "", "CLIENT_NOT_READY");
          return;
        }}
        const url = String(path || "").indexOf("http") === 0
          ? String(path)
          : "https://onlyfans.com" + (String(path || "").indexOf("/") === 0 ? "" : "/") + String(path || "");
        const upper = String(method || "GET").toUpperCase();
        const response = upper === "POST" ? await client.post(url, payload || {{}}) : await client.get(url);
        const data = response && response.data;
        const text = typeof data === "string" ? data : JSON.stringify(data || {{}});
        if (upper === "POST") activity.response(upper, url, response.status || 200, text, true);
        reply((response && response.status) || 200, text, "");
      }} catch (err) {{
        const status = err && err.response ? err.response.status : 0;
        const data = err && err.response ? err.response.data : null;
        const body = data ? (typeof data === "string" ? data : JSON.stringify(data)) : "";
        reply(status, body, status ? "" : String((err && err.message) || err));
      }}
    }};
  }}
}})();
"##
    );
    format!(
        "{base}\n{}\n{}",
        include_str!("chat_scripts_overlay.js"),
        include_str!("media_download_overlay.js")
    )
}

fn spawn_reader(app: AppHandle, webview_label: String, model_id: String) {
    use std::sync::Mutex as StdMutex;
    static STARTED: std::sync::OnceLock<StdMutex<HashSet<String>>> = std::sync::OnceLock::new();
    let started = STARTED.get_or_init(|| StdMutex::new(HashSet::new()));
    if !started
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(webview_label.clone())
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut poll_ms = 900_u64;
        let mut misses = 0_u32;
        loop {
            tokio::time::sleep(Duration::from_millis(poll_ms)).await;
            let Some(webview) = app.get_webview(&webview_label) else {
                if let Some(set) = STARTED.get() {
                    set.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&webview_label);
                }
                break;
            };
            let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
            if webview
                .eval_with_callback(
                    "(() => { try { return window.__CF_TICK ? window.__CF_TICK() : null; } catch (error) { return { error: String(error) }; } })()",
                    move |value| {
                        let _ = sender.try_send(value);
                    },
                )
                .is_err()
            {
                if let Some(set) = STARTED.get() {
                    set.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&webview_label);
                }
                break;
            }
            let Ok(Some(raw)) = tokio::time::timeout(Duration::from_secs(4), receiver.recv()).await else {
                continue;
            };
            if raw.contains("\"creator\":true") {
                misses = 0;
            } else if webview_label.ends_with("-of") {
                misses = misses.saturating_add(1);
                if misses == 12 || misses == 30 {
                    let _ = webview.eval("location.assign('https://onlyfans.com/my/chats')");
                }
            }
            poll_ms = if raw.contains("\"active\":true") { 800 } else { 1000 };
            let Some(store) = app.try_state::<SupabaseStore>() else {
                continue;
            };
            let bus = app.try_state::<SyncBus>();
            apply_tick(
                &app,
                store.inner(),
                bus.as_deref(),
                &model_id,
                &webview_label,
                &raw,
            )
            .await;
        }
    });
}

async fn apply_tick(
    app: &AppHandle,
    store: &SupabaseStore,
    bus: Option<&SyncBus>,
    model_id: &str,
    label: &str,
    raw: &str,
) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return;
    };
    let fan_id = value.get("fanId").and_then(|item| item.as_str()).unwrap_or("").trim().to_owned();
    if let Some(items) = value.get("api").and_then(|item| item.as_array()) {
        for item in items {
            let url = item.get("url").and_then(|entry| entry.as_str()).unwrap_or("");
            let status = item.get("status").and_then(|entry| entry.as_u64()).unwrap_or(0) as u16;
            let body = item.get("body").and_then(|entry| entry.as_str()).unwrap_or("");
            if let Some(bus) = bus {
                let _ = record_capture(app, store, bus, label, model_id, url, status, body).await;
            }
        }
    }
    if value.get("widened").and_then(|item| item.as_bool()) == Some(true) {
        if let Some(bus) = bus {
            bus.mark_widened(model_id);
        }
    }
    if fan_id.is_empty() {
        return;
    }
    let profile = value.get("profile").and_then(|item| {
        if item.is_null() {
            return None;
        }
        let observed = crate::sync::ObservedProfile {
            status: item.get("status").and_then(|entry| entry.as_str()).map(str::to_owned),
            duration: item.get("duration").and_then(|entry| entry.as_str()).map(str::to_owned),
            cost: item.get("cost").and_then(|entry| entry.as_f64()),
            total_spend: item
                .get("totalSpend")
                .and_then(|entry| entry.as_f64())
                .or_else(|| item.get("total_spend").and_then(|entry| entry.as_f64())),
            last_spend_at: item
                .get("lastSpendAt")
                .and_then(|entry| entry.as_str())
                .map(str::to_owned)
                .or_else(|| {
                    item.get("last_spend_at")
                        .and_then(|entry| entry.as_str())
                        .map(str::to_owned)
                }),
            highest_spend: item
                .get("highestSpend")
                .and_then(|entry| entry.as_f64())
                .or_else(|| item.get("highest_spend").and_then(|entry| entry.as_f64())),
        };
        if observed.status.is_none()
            && observed.duration.is_none()
            && observed.cost.is_none()
            && observed.total_spend.is_none()
            && observed.last_spend_at.is_none()
            && observed.highest_spend.is_none()
        {
            None
        } else {
            Some(observed)
        }
    });
    let fan_signature = format!("fan:{fan_id}");
    if observation_changed(model_id, "__active_fan__", &fan_signature) {
        let _ = app.emit(
            "fan-selected",
            serde_json::json!({ "modelId": model_id, "ofFanId": fan_id }),
        );
    }
    let Some(profile) = profile else {
        return;
    };
    let signature = format!(
        "{:?}|{}|{:?}|{:?}|{:?}",
        profile.cost,
        profile.duration.clone().unwrap_or_default(),
        profile.total_spend,
        profile.last_spend_at,
        profile.highest_spend
    );
    if !observation_changed(model_id, &fan_id, &signature) {
        return;
    }
    if crate::sync::ingest_observation(store, model_id, &fan_id, Some(&profile))
        .await
        .is_ok()
    {
        let _ = app.emit(
            "fan-insights-changed",
            serde_json::json!({ "modelId": model_id, "ofFanId": fan_id }),
        );
        let _ = app.emit("models-changed", ());
    }
}

fn observation_changed(model_id: &str, fan_id: &str, signature: &str) -> bool {
    use std::sync::Mutex as StdMutex;
    static LAST: std::sync::OnceLock<StdMutex<HashMap<String, String>>> = std::sync::OnceLock::new();
    let map = LAST.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut map = map.lock().unwrap_or_else(|poison| poison.into_inner());
    let key = format!("{model_id}:{fan_id}");
    if map.get(&key).map(String::as_str) == Some(signature) {
        return false;
    }
    map.insert(key, signature.to_owned());
    true
}

#[cfg(test)]
mod tests {
    use super::{message_panes, MessageBarPlacement};

    #[test]
    fn minimized_panes_are_left_alone_and_a_normal_window_splits() {
        assert!(message_panes(0.0, 0.0, MessageBarPlacement::Top, true, false).is_none());
        assert!(message_panes(1280.0, 0.0, MessageBarPlacement::Sidebar, true, false).is_none());

        let top = message_panes(1280.0, 800.0, MessageBarPlacement::Top, true, false).unwrap();
        assert_eq!(top.tabs_x, 0.0);
        assert_eq!(top.tabs_y, 0.0);
        assert_eq!(top.tabs_width, 1280.0);
        assert_eq!(top.tabs_height, 44.0);
        assert_eq!(top.notifs_width, 0.0);
        assert_eq!(top.chat_x, 0.0);
        assert_eq!(top.chat_y, 44.0);
        assert_eq!(top.chat_height, 756.0);
        assert_eq!(top.chat_width, 980.0);
        assert_eq!(top.insights_x, 980.0);
        assert_eq!(top.insights_width, 300.0);
        let collapsed = message_panes(1280.0, 800.0, MessageBarPlacement::Top, false, false).unwrap();
        assert_eq!(collapsed.insights_width, 0.0);
        assert_eq!(collapsed.chat_width, 1280.0);

        let side = message_panes(1280.0, 800.0, MessageBarPlacement::Sidebar, true, false).unwrap();
        assert_eq!(side.tabs_x, 0.0);
        assert_eq!(side.tabs_y, 0.0);
        assert_eq!(side.tabs_width, 60.0);
        assert_eq!(side.tabs_height, 800.0);
        assert_eq!(side.chat_x, 60.0);
        assert_eq!(side.chat_y, 0.0);
        assert_eq!(side.chat_height, 800.0);
        assert!(side.chat_width > 600.0);
        assert_eq!(side.insights_x, side.chat_x + side.chat_width);
        assert_eq!(side.insights_height, 800.0);

        let side_with_notifs =
            message_panes(1280.0, 800.0, MessageBarPlacement::Sidebar, true, true).unwrap();
        assert_eq!(side_with_notifs.notifs_x, 60.0);
        assert_eq!(side_with_notifs.notifs_width, 360.0);
        assert_eq!(side_with_notifs.chat_x, 420.0);
        assert_eq!(side_with_notifs.chat_width, 560.0);
        assert_eq!(side_with_notifs.insights_x, 980.0);
    }

    #[test]
    fn capture_script_includes_clean_composer_and_auto_expiry() {
        let script = super::capture_script("model-uuid-42", false, Some("999001"));
        assert!(script.contains("cleanComposerButtons"));
        assert!(script.contains("mountChatEmoji"));
        assert!(script.contains("__CF_APPLY_THEME"));
        assert!(script.contains("__CF_FORCE_LINK"));
        assert!(script.contains("__CF_REPORT_VISIBLE"));
        assert!(!script.contains("mountChatComposer"));
        assert!(!script.contains("pullPurchases"));
        assert!(!script.contains("pullFanStats"));
        assert!(!script.contains("observeMessages"));
        assert!(!script.contains("cf-msg-tools"));
        assert!(script.contains("/api2/v2/chats/"));
        assert!(!script.contains("ingest_of_response"));
        assert!(!script.contains("__CF_POLL_INBOX"));
        assert!(!script.contains("__CF_WS_HOOKED"));
        assert!(script.contains("__cfNotifWsHooked"));
        assert!(script.contains("window.__cfPollNotifications"));
        assert!(script.contains("__cfNotifPollInFlight"));
        assert!(script.contains("ingest_of_notification_batch"));
        assert!(script.contains("/api2/v2/chats?limit=10&offset=0&order=recent"));
        assert!(script.contains("/api2/v2/users/notifications?limit=15&type=purchases"));
        assert!(script.contains("type=subscribed"));
        assert!(!script.contains("setInterval(() => window.__cfPollNotifications"));
        assert!(script.contains("isHourglassButton"));
        assert!(script.contains("executeAutoExpiry"));
        assert!(script.contains("monitorPublishStatus"));
        assert!(script.contains("find1DayButton"));
        assert!(script.contains("findStatsTab"));
        assert!(script.contains("findTodoElTiempoOption"));
        assert!(script.contains("isQuizButton"));
        assert!(script.contains("puzzle"));
        assert!(script.contains("icon-clock"));
        assert!(script.contains("forceShowHourglass"));
        assert!(script.contains("formato"));
        assert!(script.contains("runComposerPass"));
        assert!(script.contains("scheduleClean"));
        assert!(!script.contains("\"class\", \"hidden\""));
        assert!(!script.contains("|at|"));
        assert!(script.contains("cf-allow-earnings"));
        assert!(script.contains("cf-vault-download"));
        assert!(script.contains("selectedVaultItems"));
        assert!(script.contains("normalizeVaultUrl"));
        assert!(script.contains("viewedVaultSrc"));
        assert!(script.contains("swiper-slide-active"));
        assert!(!script.contains("[class*='active'], [class*='selected'], [class*='checked']"));
        assert!(!script.contains("needle.indexOf(candidate)"));
        assert!(script.contains("endsWith(\".onlyfans.com\")"));
        assert!(script.contains("__CF_API_CALL"));
        assert!(script.contains("of_api_bridge_reply"));
        assert!(script.contains("findSignedClient"));
        assert!(!script.contains("__CF_FETCH_ATTEMPTED"));
        assert!(!script.contains("earnings/chart?startDate"));
        assert!(script.contains("cf-media-dl-wrap"));
        assert!(script.contains("download_viewer_media"));
        assert!(script.contains("720p"));
    }

    #[test]
    fn statements_stay_inside_chats_until_sync_opens_them() {
        let blocked: tauri::Url = "https://onlyfans.com/my/statements/earnings".parse().unwrap();
        let chats: tauri::Url = "https://onlyfans.com/my/chats/chat/42".parse().unwrap();
        let model_id = "model-uuid-9000001";
        super::earnings_gate(model_id).store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(!super::navigation_allowed(model_id, &blocked));
        assert!(super::navigation_allowed(model_id, &chats));
        super::earnings_gate(model_id).store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(super::navigation_allowed(model_id, &blocked));
        super::earnings_gate(model_id).store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(!super::navigation_allowed(model_id, &blocked));
        assert_eq!(
            super::restore_target(Some(chats)),
            "https://onlyfans.com/my/chats/chat/42"
        );
        assert_eq!(
            super::restore_target(Some(blocked)),
            "https://onlyfans.com/my/chats"
        );
    }

    #[test]
    fn chat_composer_keeps_native_ppv_controls_without_custom_bar() {
        let script = super::capture_script("model-uuid-42", true, Some("999001"));
        assert!(script.contains("function isChatPage()"));
        assert!(script.contains("if (isChatPage()) return false;"));
        assert!(script.contains("if (isChatPage()) return;"));
        assert!(!script.contains("createChatTools"));
        assert!(!script.contains("cf-msg-tools"));
        assert!(!script.contains("cf-msg-strip"));
    }

    #[test]
    fn capture_script_guards_null_document_element_at_document_start() {
        let script = super::capture_script("model-uuid-42", false, Some("999001"));
        assert!(script.contains("const root = document.documentElement;\n      if (root) {"));
        assert!(script.contains("DOMContentLoaded"));
    }

    #[test]
    fn authenticated_cookies_require_both_auth_id_and_sess() {
        let guest_only = vec![serde_json::json!({ "name": "sess", "value": "guest-token" })];
        assert!(!super::has_authenticated_cookies(&guest_only));

        let zero_auth_id = vec![
            serde_json::json!({ "name": "sess", "value": "guest-token" }),
            serde_json::json!({ "name": "auth_id", "value": "0" }),
        ];
        assert!(!super::has_authenticated_cookies(&zero_auth_id));

        let real_session = vec![
            serde_json::json!({ "name": "sess", "value": "real-sess-token" }),
            serde_json::json!({ "name": "auth_id", "value": "412345678" }),
        ];
        assert!(super::has_authenticated_cookies(&real_session));
    }

    #[test]
    fn cookie_from_stored_defaults_domain_and_preserves_max_age() {
        let future = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
            + 3600;
        let stored = serde_json::json!({
            "name": "auth_id",
            "value": "412345678",
            "path": "/",
            "secure": true,
            "httpOnly": false,
            "sameSite": "Lax",
            "expires": future,
        });
        let cookie = super::cookie_from_stored(&stored).expect("valid cookie");
        assert_eq!(cookie.name(), "auth_id");
        assert_eq!(cookie.domain(), Some("onlyfans.com"));
        assert!(cookie.max_age().is_some());
    }

    #[test]
    fn dedup_session_cookies_keeps_newest_and_drops_cloudflare_ip_cookies() {
        let raw = vec![
            serde_json::json!({ "name": "__cf_bm", "value": "cf1", "expires": 1900000000 }),
            serde_json::json!({ "name": "_cfuvid", "value": "cf2", "expires": 1900000000 }),
            serde_json::json!({ "name": "cf_clearance", "value": "cf3", "expires": 1900000000 }),
            serde_json::json!({ "name": "ref_src", "value": "", "expires": 1900000000 }),
            serde_json::json!({ "name": "st", "value": "newer-st", "expires": 1830778274 }),
            serde_json::json!({ "name": "st", "value": "older-st", "expires": 1830712238 }),
            serde_json::json!({ "name": "fp", "value": "older-fp", "expires": 1827722514 }),
            serde_json::json!({ "name": "fp", "value": "newer-fp", "expires": 1827754276 }),
            serde_json::json!({ "name": "auth_id", "value": "412345678", "expires": 1830753288 }),
            serde_json::json!({ "name": "sess", "value": "real-sess", "expires": 1797081859 }),
        ];
        let deduped = super::dedup_session_cookies(&raw);
        let names: Vec<&str> = deduped
            .iter()
            .filter_map(|c| c.get("name").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(names, vec!["auth_id", "sess", "fp", "st"]);
        let st = deduped
            .iter()
            .find(|c| c.get("name").and_then(|v| v.as_str()) == Some("st"))
            .and_then(|c| c.get("value").and_then(|v| v.as_str()));
        let fp = deduped
            .iter()
            .find(|c| c.get("name").and_then(|v| v.as_str()) == Some("fp"))
            .and_then(|c| c.get("value").and_then(|v| v.as_str()));
        assert_eq!(st, Some("newer-st"));
        assert_eq!(fp, Some("newer-fp"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn webview_args_include_anti_occlusion_flags() {
        for args in [super::FAST_WEBVIEW_ARGS, super::APP_WEBVIEW_ARGS] {
            assert!(args.contains("CalculateNativeWinOcclusion"));
            assert!(args.contains("IntensiveWakeUpThrottling"));
            assert!(args.contains("--disable-backgrounding-occluded-windows"));
            assert!(args.contains("--disable-renderer-backgrounding"));
            assert!(args.contains("--disable-background-timer-throttling"));
        }
    }
}
