use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::notif_logger::NotifLogger;
use crate::supabase::SupabaseStore;

const MAX_SEEN_IDS_PER_MODEL: usize = 5_000;
const MAX_RECENT_NOTIFICATIONS: usize = 100;
const MAX_STALE_AGE_SECS: i64 = 900;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifSource {
    Ws,
    Poll,
}

impl NotifSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ws => "ws",
            Self::Poll => "poll",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifEventKind {
    Message,
    Tip,
    Purchase,
}

impl NotifEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::Tip => "tip",
            Self::Purchase => "purchase",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingNotifEvent {
    #[serde(alias = "fan_id", default)]
    pub fan_id: String,
    #[serde(alias = "fan_name", default)]
    pub fan_name: String,
    #[serde(alias = "msg_id", default)]
    pub msg_id: String,
    #[serde(alias = "event_type")]
    pub event_type: NotifEventKind,
    #[serde(default)]
    pub text: String,
    #[serde(alias = "created_at_unix", default)]
    pub created_at_unix: i64,
    #[serde(alias = "is_from_creator", default)]
    pub is_from_creator: bool,
    #[serde(alias = "from_user_id", default)]
    pub from_user_id: String,
    /// Destinatario del mensaje. En `messages.sent` OnlyFans manda `toUser`
    /// (el fan) y omite `fromUser`.
    #[serde(alias = "to_user_id", default)]
    pub to_user_id: String,
    /// `false` solo en mensajes escritos por la cuenta (no se pueden reportar).
    #[serde(alias = "can_report", default)]
    pub can_report: Option<bool>,
    #[serde(default)]
    pub amount: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmittedNotification {
    pub model_id: String,
    pub model_name: String,
    pub model_username: String,
    pub model_avatar: Option<String>,
    pub fan_id: String,
    pub fan_name: String,
    pub msg_id: String,
    pub event_type: NotifEventKind,
    pub text: String,
    pub amount: Option<f64>,
    pub created_at_unix: i64,
    pub source: NotifSource,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNotification {
    pub id: String,
    pub model_id: String,
    pub model_name: String,
    pub model_username: String,
    pub model_avatar: Option<String>,
    pub fan_id: String,
    pub fan_name: String,
    pub msg_id: String,
    pub event_type: NotifEventKind,
    pub text: String,
    pub amount: Option<f64>,
    pub timestamp: i64,
    pub read: bool,
    pub source: NotifSource,
}

impl StoredNotification {
    fn from_emitted(payload: &EmittedNotification) -> Self {
        let model_label = if !payload.model_name.trim().is_empty() {
            payload.model_name.trim().to_owned()
        } else if !payload.model_username.trim().is_empty() {
            format!("@{}", payload.model_username.trim())
        } else {
            "Modelo".to_owned()
        };
        let ts_ms = if payload.created_at_unix > 0 {
            payload.created_at_unix.saturating_mul(1000)
        } else {
            chrono::Utc::now().timestamp_millis()
        };
        Self {
            id: format!(
                "{}:{}:{}",
                payload.model_id,
                payload.event_type.as_str(),
                payload.msg_id
            ),
            model_id: payload.model_id.clone(),
            model_name: model_label,
            model_username: payload.model_username.clone(),
            model_avatar: payload.model_avatar.clone(),
            fan_id: payload.fan_id.clone(),
            fan_name: payload.fan_name.clone(),
            msg_id: payload.msg_id.clone(),
            event_type: payload.event_type,
            text: payload.text.clone(),
            amount: payload.amount,
            timestamp: ts_ms,
            read: false,
            source: payload.source,
        }
    }
}

#[derive(Default)]
struct ModelNotifState {
    is_seeded: bool,
    seen_msg_ids: HashSet<String>,
    seen_order: VecDeque<String>,
    last_msg_id_by_fan: HashMap<String, u64>,
}

impl ModelNotifState {
    fn record_seen(&mut self, msg_id: &str) {
        if msg_id.is_empty() || self.seen_msg_ids.contains(msg_id) {
            return;
        }
        let owned = msg_id.to_owned();
        self.seen_msg_ids.insert(owned.clone());
        self.seen_order.push_back(owned);
        while self.seen_order.len() > MAX_SEEN_IDS_PER_MODEL {
            if let Some(oldest) = self.seen_order.pop_front() {
                self.seen_msg_ids.remove(&oldest);
            }
        }
    }

    fn update_fan_watermark(&mut self, fan_id: &str, msg_id_num: Option<u64>) {
        if fan_id.is_empty() {
            return;
        }
        let Some(num) = msg_id_num else {
            return;
        };
        let entry = self
            .last_msg_id_by_fan
            .entry(fan_id.to_owned())
            .or_insert(0);
        if num > *entry {
            *entry = num;
        }
    }
}

const ALERTS_MUTED_RESULT: &str = "alerts_muted";

pub struct NotifEngine {
    states: RwLock<HashMap<String, Arc<Mutex<ModelNotifState>>>>,
    muted_fans: RwLock<HashMap<String, HashSet<String>>>,
    recent: RwLock<VecDeque<StoredNotification>>,
    muted_path: PathBuf,
    alerts_path: PathBuf,
    alerts_muted: AtomicBool,
    muted_persist_lock: Mutex<()>,
    logger: NotifLogger,
}

impl NotifEngine {
    pub fn new(app_data_dir: PathBuf, app_log_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&app_data_dir);
        let muted_path = app_data_dir.join("muted_fans.json");
        let alerts_path = app_data_dir.join("notifications_muted.txt");
        let initial_muted = load_muted_fans_from_disk(&muted_path);
        let alerts_muted = load_alerts_muted(&alerts_path);
        Self {
            states: RwLock::new(HashMap::new()),
            muted_fans: RwLock::new(initial_muted),
            recent: RwLock::new(VecDeque::with_capacity(MAX_RECENT_NOTIFICATIONS)),
            muted_path,
            alerts_path,
            alerts_muted: AtomicBool::new(alerts_muted),
            muted_persist_lock: Mutex::new(()),
            logger: NotifLogger::new(app_log_dir),
        }
    }

    pub fn alerts_muted(&self) -> bool {
        self.alerts_muted.load(Ordering::SeqCst)
    }

    pub fn set_alerts_muted(&self, muted: bool) -> Result<bool, String> {
        let _persist_guard = self
            .muted_persist_lock
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(parent) = self.alerts_path.parent() {
            fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        let tmp_path = self.alerts_path.with_extension("txt.tmp");
        fs::write(&tmp_path, if muted { "1" } else { "0" }).map_err(|err| err.to_string())?;
        if self.alerts_path.exists() {
            let _ = fs::remove_file(&self.alerts_path);
        }
        fs::rename(&tmp_path, &self.alerts_path).map_err(|err| err.to_string())?;
        self.alerts_muted.store(muted, Ordering::SeqCst);
        Ok(muted)
    }

    fn model_state(&self, model_id: &str) -> Arc<Mutex<ModelNotifState>> {
        if let Some(existing) = self
            .states
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_id)
            .cloned()
        {
            return existing;
        }
        let mut write_guard = self
            .states
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        write_guard
            .entry(model_id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(ModelNotifState::default())))
            .clone()
    }

    pub fn is_fan_muted(&self, model_id: &str, fan_id: &str) -> bool {
        let model_key = model_id.trim();
        let fan_key = normalize_fan_id(fan_id);
        if model_key.is_empty() || fan_key.is_empty() {
            return false;
        }
        self.muted_fans
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_key)
            .is_some_and(|set| set.contains(&fan_key))
    }

    pub fn get_muted_fans(&self, model_id: &str) -> Vec<String> {
        let model_key = model_id.trim();
        if model_key.is_empty() {
            return Vec::new();
        }
        let mut list: Vec<String> = self
            .muted_fans
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_key)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default();
        list.sort();
        list
    }

    pub fn toggle_mute_fan(&self, model_id: &str, fan_id: &str) -> Result<bool, String> {
        let model_key = model_id.trim();
        let fan_key = normalize_fan_id(fan_id);
        if model_key.is_empty() || fan_key.is_empty() {
            return Err("Falta model_id o fan_id para silenciar".to_owned());
        }

        let (now_muted, snapshot) = {
            let mut guard = self
                .muted_fans
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            let set = guard.entry(model_key.to_owned()).or_default();
            let now_muted = if set.contains(&fan_key) {
                set.remove(&fan_key);
                false
            } else {
                set.insert(fan_key);
                true
            };
            if set.is_empty() {
                guard.remove(model_key);
            }
            let snapshot: HashMap<String, Vec<String>> = guard
                .iter()
                .map(|(k, v)| {
                    let mut items: Vec<String> = v.iter().cloned().collect();
                    items.sort();
                    (k.clone(), items)
                })
                .collect();
            (now_muted, snapshot)
        };

        self.persist_muted_fans(&snapshot)?;
        Ok(now_muted)
    }

    fn persist_muted_fans(&self, snapshot: &HashMap<String, Vec<String>>) -> Result<(), String> {
        let _persist_guard = self
            .muted_persist_lock
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(parent) = self.muted_path.parent() {
            fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        let json = serde_json::to_string_pretty(snapshot).map_err(|err| err.to_string())?;
        let tmp_path = self.muted_path.with_extension("json.tmp");
        fs::write(&tmp_path, json).map_err(|err| err.to_string())?;
        if self.muted_path.exists() {
            let _ = fs::remove_file(&self.muted_path);
        }
        fs::rename(&tmp_path, &self.muted_path).map_err(|err| err.to_string())?;
        Ok(())
    }

    pub fn reset_model_state(&self, model_id: &str) {
        let model_key = model_id.trim();
        if model_key.is_empty() {
            return;
        }
        self.states
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(model_key);
        self.logger
            .log_decision(model_key, "-", "-", "-", "STATE_RESET");
    }

    pub fn reset_all_states(&self) {
        self.states
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
    }

    pub fn read_logs(&self, max_lines: Option<usize>) -> Result<String, String> {
        self.logger.read_tail_lines(max_lines.unwrap_or(500))
    }

    pub fn log_path(&self) -> String {
        self.logger.log_path().to_string_lossy().into_owned()
    }

    fn record_recent(&self, payload: &EmittedNotification) {
        let item = StoredNotification::from_emitted(payload);
        let mut guard = self
            .recent
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        if guard.iter().any(|existing| existing.id == item.id) {
            return;
        }
        guard.push_front(item);
        while guard.len() > MAX_RECENT_NOTIFICATIONS {
            guard.pop_back();
        }
    }

    pub fn get_recent_notifications(&self) -> Vec<StoredNotification> {
        self.recent
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    pub fn mark_notification_read(&self, id: &str) -> Vec<StoredNotification> {
        let key = id.trim();
        let mut guard = self
            .recent
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        if !key.is_empty() {
            for item in guard.iter_mut() {
                if item.id == key {
                    item.read = true;
                }
            }
        }
        guard.iter().cloned().collect()
    }

    pub fn mark_fan_notifications_read(
        &self,
        model_id: &str,
        fan_id: &str,
    ) -> Option<Vec<StoredNotification>> {
        let model_key = model_id.trim();
        let fan_key = normalize_fan_id(fan_id);
        if model_key.is_empty() || fan_key.is_empty() {
            return None;
        }
        let mut guard = self
            .recent
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        let mut changed = false;
        for item in guard.iter_mut() {
            if !item.read && item.model_id == model_key && item.fan_id == fan_key {
                item.read = true;
                changed = true;
            }
        }
        if changed {
            Some(guard.iter().cloned().collect())
        } else {
            None
        }
    }

    pub fn mark_all_notifications_read(&self) -> Vec<StoredNotification> {
        let mut guard = self
            .recent
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        for item in guard.iter_mut() {
            item.read = true;
        }
        guard.iter().cloned().collect()
    }

    pub fn clear_recent_notifications(&self) -> Vec<StoredNotification> {
        self.recent
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        Vec::new()
    }

    pub fn process_incoming_batch(
        &self,
        app: &AppHandle,
        model_id: &str,
        source: NotifSource,
        mut events: Vec<IncomingNotifEvent>,
    ) -> usize {
        let cached = app
            .try_state::<SupabaseStore>()
            .and_then(|store| store.cached_model(model_id));
        let creator_of_id = cached
            .as_ref()
            .and_then(|model| model.of_user_id.as_deref())
            .map(str::to_owned)
            .filter(|id| !normalize_fan_id(id).is_empty());
        for ev in &mut events {
            mark_outgoing_message(ev, creator_of_id.as_deref());
        }
        let mut replied_fans: Vec<String> = Vec::new();
        for ev in &events {
            if ev.is_from_creator {
                let fan_norm = normalize_fan_id(&ev.fan_id);
                if !fan_norm.is_empty() && !replied_fans.contains(&fan_norm) {
                    replied_fans.push(fan_norm);
                }
            }
        }
        let (model_name, model_username, model_avatar) = match cached {
            Some(model) => (model.display_name, model.username, model.avatar_url),
            None => (String::new(), String::new(), None),
        };
        let now_unix = chrono::Utc::now().timestamp();
        let delivered = self.process_batch_internal(
            model_id,
            (&model_name, &model_username, model_avatar.as_deref()),
            creator_of_id.as_deref(),
            source,
            events,
            now_unix,
            |payload| {
                self.record_recent(payload);
                let _ = app.emit("cf-notification", payload);
                if self.alerts_muted() {
                    return Err(ALERTS_MUTED_RESULT.to_owned());
                }
                let (title, body) = format_os_toast(payload);
                app.notification()
                    .builder()
                    .title(&title)
                    .body(&body)
                    .show()
                    .map_err(|err| err.to_string())
            },
        );
        for fan_id in replied_fans {
            if let Some(snapshot) = self.mark_fan_notifications_read(model_id, &fan_id) {
                let _ = app.emit("cf-notifications-updated", &snapshot);
            }
        }
        delivered
    }

    fn process_batch_internal<F>(
        &self,
        model_id: &str,
        model_meta: (&str, &str, Option<&str>),
        creator_of_id: Option<&str>,
        source: NotifSource,
        mut events: Vec<IncomingNotifEvent>,
        now_unix: i64,
        mut deliver: F,
    ) -> usize
    where
        F: FnMut(&EmittedNotification) -> Result<(), String>,
    {
        let model_key = model_id.trim();
        if model_key.is_empty() {
            return 0;
        }
        let src_str = source.as_str();
        let state_arc = self.model_state(model_key);
        let mut state = state_arc
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());

        // Paso A: Seeding inicial SOLO para `poll` (snapshot histórico de bandeja).
        // Los frames en tiempo real de `ws` nunca se bloquean esperando el primer `poll`:
        // pasan directamente al Paso B (filtrados por seen_msg_ids, watermark, creator, stale_age y mute),
        // manteniendo `is_seeded = false` hasta que el primer `poll` selle el historial sin flood.
        if !state.is_seeded && source == NotifSource::Poll {
            let count = events.len();
            for ev in &events {
                let msg_id = ev.msg_id.trim();
                let fan_id = normalize_fan_id(&ev.fan_id);
                if !msg_id.is_empty() {
                    state.record_seen(msg_id);
                    state.update_fan_watermark(&fan_id, parse_msg_id_u64(msg_id));
                }
            }
            state.is_seeded = true;
            self.logger.log_decision(
                model_key,
                "-",
                "-",
                src_str,
                &format!("SEEDED(count={count})"),
            );
            return 0;
        }

        // Paso B: Evaluación en tiempo real en orden cronológico ascendente.
        events.sort_by_key(|ev| {
            (
                ev.created_at_unix,
                parse_msg_id_u64(ev.msg_id.trim()).unwrap_or(u64::MAX),
            )
        });

        let mut delivered_count = 0usize;
        let (model_name, model_username, model_avatar) = model_meta;

        for mut ev in events {
            mark_outgoing_message(&mut ev, creator_of_id);
            let msg_id = ev.msg_id.trim().to_owned();
            let fan_id = normalize_fan_id(&ev.fan_id);
            let msg_id_num = parse_msg_id_u64(&msg_id);

            // 1. ID vacío
            if msg_id.is_empty() {
                self.logger
                    .log_decision(model_key, &fan_id, "", src_str, "DROPPED:empty_id");
                continue;
            }

            // 2. Mensaje propio de la modelo. Se registra en seen para que un
            // eco posterior del mismo id (a veces sin el flag) no vuelva a notificar.
            if ev.is_from_creator {
                state.record_seen(&msg_id);
                state.update_fan_watermark(&fan_id, msg_id_num);
                self.logger.log_decision(
                    model_key,
                    &fan_id,
                    &msg_id,
                    src_str,
                    "DROPPED:creator_message",
                );
                continue;
            }

            // 3. Ya visto en buffer FIFO
            if state.seen_msg_ids.contains(&msg_id) {
                self.logger.log_decision(
                    model_key,
                    &fan_id,
                    &msg_id,
                    src_str,
                    "DROPPED:already_seen",
                );
                continue;
            }

            // 4. Watermark estricto por fan/chat
            if !fan_id.is_empty() {
                if let (Some(num), Some(&wm)) =
                    (msg_id_num, state.last_msg_id_by_fan.get(&fan_id))
                {
                    if num <= wm {
                        self.logger.log_decision(
                            model_key,
                            &fan_id,
                            &msg_id,
                            src_str,
                            "DROPPED:below_fan_watermark",
                        );
                        continue;
                    }
                }
            }

            // 5. Evento antiguo (> 15 minutos)
            let age = now_unix.saturating_sub(ev.created_at_unix);
            if age > MAX_STALE_AGE_SECS {
                self.logger.log_decision(
                    model_key,
                    &fan_id,
                    &msg_id,
                    src_str,
                    &format!("DROPPED:stale_age({age}s)"),
                );
                continue;
            }

            // 6. Fan silenciado (lectura en memoria en nanosegundos)
            if !fan_id.is_empty() && self.is_fan_muted(model_key, &fan_id) {
                state.record_seen(&msg_id);
                state.update_fan_watermark(&fan_id, msg_id_num);
                self.logger.log_decision(
                    model_key,
                    &fan_id,
                    &msg_id,
                    src_str,
                    "DROPPED:fan_muted",
                );
                continue;
            }

            // 7. Aceptado: registrar seen + watermark y entregar inmediatamente
            state.record_seen(&msg_id);
            state.update_fan_watermark(&fan_id, msg_id_num);

            let clean_text = truncate_preview(&ev.text);
            let clean_fan_name = {
                let trimmed = ev.fan_name.trim();
                if !trimmed.is_empty() {
                    trimmed.to_owned()
                } else if !fan_id.is_empty() {
                    format!("Fan #{fan_id}")
                } else {
                    "Fan".to_owned()
                }
            };
            let payload = EmittedNotification {
                model_id: model_key.to_owned(),
                model_name: model_name.to_owned(),
                model_username: model_username.to_owned(),
                model_avatar: model_avatar.map(str::to_owned),
                fan_id: fan_id.clone(),
                fan_name: clean_fan_name,
                msg_id: msg_id.clone(),
                event_type: ev.event_type,
                text: clean_text,
                amount: ev.amount.filter(|a| a.is_finite() && *a > 0.0),
                created_at_unix: ev.created_at_unix,
                source,
            };

            match deliver(&payload) {
                Ok(()) => {
                    self.logger.log_decision(
                        model_key,
                        &fan_id,
                        &msg_id,
                        src_str,
                        "ENQUEUED -> TOAST_SHOWN",
                    );
                }
                Err(err) if err == ALERTS_MUTED_RESULT => {
                    self.logger.log_decision(
                        model_key,
                        &fan_id,
                        &msg_id,
                        src_str,
                        "ENQUEUED -> TOAST_SUPPRESSED",
                    );
                }
                Err(err) => {
                    self.logger.log_decision(
                        model_key,
                        &fan_id,
                        &msg_id,
                        src_str,
                        &format!("TOAST_ERROR({err})"),
                    );
                }
            }
            delivered_count += 1;
        }

        delivered_count
    }
}

fn load_alerts_muted(path: &PathBuf) -> bool {
    fs::read_to_string(path)
        .ok()
        .is_some_and(|raw| raw.trim() == "1")
}

fn load_muted_fans_from_disk(path: &PathBuf) -> HashMap<String, HashSet<String>> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<HashMap<String, Vec<String>>>(&raw) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (model_id, fan_ids) in parsed {
        let model_key = model_id.trim().to_owned();
        if model_key.is_empty() {
            continue;
        }
        let set: HashSet<String> = fan_ids
            .into_iter()
            .map(|f| normalize_fan_id(&f))
            .filter(|f| !f.is_empty())
            .collect();
        if !set.is_empty() {
            out.insert(model_key, set);
        }
    }
    out
}

pub fn start_notification_poller(app: AppHandle) {
    static POLLER_STARTED: AtomicBool = AtomicBool::new(false);
    if POLLER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(3));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            ticker.tick().await;
            if crate::sessions::is_app_quitting() {
                break;
            }
            let webviews = crate::sessions::active_authenticated_model_webviews(&app);
            for (_model_id, webview) in webviews {
                tauri::async_runtime::spawn(async move {
                    let _ = webview.eval("window.__cfPollNotifications?.()");
                });
            }
        }
    });
}

fn normalize_fan_id(raw: &str) -> String {
    raw.trim().trim_start_matches(['u', 'U']).to_owned()
}

/// OnlyFans avisa al remitente con un eco del mensaje que acaba de enviar.
/// Ese eco no trae `fromUser`: trae `toUser` (el fan) y `canReport: false`.
/// Si no se marca aquí, el toast sale como si el fan hubiera escrito.
fn mark_outgoing_message(ev: &mut IncomingNotifEvent, creator_of_id: Option<&str>) {
    let creator = creator_of_id
        .map(normalize_fan_id)
        .filter(|id| !id.is_empty());
    let from_norm = normalize_fan_id(&ev.from_user_id);
    let to_norm = normalize_fan_id(&ev.to_user_id);
    let fan_norm = normalize_fan_id(&ev.fan_id);
    if let Some(cid) = creator.as_deref() {
        if !fan_norm.is_empty() && fan_norm == cid {
            ev.is_from_creator = true;
        }
    }
    // Propina y compra PPV se notifican aunque el mensaje original sea de la modelo.
    if ev.event_type != NotifEventKind::Message {
        return;
    }
    if let Some(cid) = creator.as_deref() {
        if !from_norm.is_empty() && from_norm == cid {
            ev.is_from_creator = true;
        }
    }
    if ev.can_report == Some(false) {
        ev.is_from_creator = true;
    }
    let to_is_creator = creator
        .as_deref()
        .is_some_and(|cid| !to_norm.is_empty() && to_norm == cid);
    if from_norm.is_empty() && !to_norm.is_empty() && !to_is_creator && ev.can_report != Some(true)
    {
        ev.is_from_creator = true;
    }
}

fn parse_msg_id_u64(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

fn truncate_preview(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= 140 {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn format_os_toast(payload: &EmittedNotification) -> (String, String) {
    let model_label = if !payload.model_name.trim().is_empty() {
        payload.model_name.trim().to_owned()
    } else if !payload.model_username.trim().is_empty() {
        format!("@{}", payload.model_username.trim())
    } else {
        "OnlyFans".to_owned()
    };
    let fan_label = payload.fan_name.as_str();

    match payload.event_type {
        NotifEventKind::Message => {
            let title = format!("{model_label} · {fan_label}");
            let body = if payload.text.is_empty() {
                "Nuevo mensaje en el chat".to_owned()
            } else {
                payload.text.clone()
            };
            (title, body)
        }
        NotifEventKind::Tip => {
            let title = match payload.amount {
                Some(amount) => format!("{model_label} · Propina ${amount:.2}"),
                None => format!("{model_label} · Propina recibida"),
            };
            let body = if payload.text.is_empty() {
                format!("{fan_label} envió una propina")
            } else {
                format!("{fan_label}: {}", payload.text)
            };
            (title, body)
        }
        NotifEventKind::Purchase => {
            let title = match payload.amount {
                Some(amount) => format!("{model_label} · Compra PPV ${amount:.2}"),
                None => format!("{model_label} · PPV desbloqueado"),
            };
            let body = if payload.text.is_empty() {
                format!("{fan_label} compró contenido PPV")
            } else {
                format!("{fan_label}: {}", payload.text)
            };
            (title, body)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dirs(name: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "cf_notif_engine_{name}_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        (base.join("data"), base.join("logs"))
    }

    fn msg_event(fan_id: &str, msg_id: &str, created_at_unix: i64) -> IncomingNotifEvent {
        IncomingNotifEvent {
            fan_id: fan_id.to_owned(),
            fan_name: format!("Fan {fan_id}"),
            msg_id: msg_id.to_owned(),
            event_type: NotifEventKind::Message,
            text: format!("hola {msg_id}"),
            created_at_unix,
            is_from_creator: false,
            from_user_id: fan_id.to_owned(),
            to_user_id: String::new(),
            can_report: None,
            amount: None,
        }
    }

    #[test]
    fn seeds_silently_and_enforces_per_fan_watermarks_and_filters() {
        let (data_dir, log_dir) = temp_dirs("filters");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        let now = 1_700_000_000_i64;

        // Paso A: seeding inicial no dispara notificaciones y fija watermark por fan
        let mut delivered = Vec::new();
        let seeded_count = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Poll,
            vec![
                msg_event("fanA", "500", now - 20),
                msg_event("fanB", "100", now - 20),
            ],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(seeded_count, 0);
        assert!(delivered.is_empty());

        // Paso B: fanB con msg_id=150 (menor al watermark 500 de fanA, pero mayor al 100 de fanB) SÍ pasa
        // fanA con msg_id=450 cae por watermark; vacío, creador, ya visto y antiguo caen por sus filtros.
        let mut creator_ev = msg_event("fanA", "600", now - 5);
        creator_ev.is_from_creator = true;

        let batch = vec![
            msg_event("fanA", "", now - 6),             // empty_id
            creator_ev,                                 // creator_message (now-5: sube watermark fanA a 600)
            msg_event("fanA", "500", now - 4),          // already_seen
            msg_event("fanA", "550", now - 3),          // below_fan_watermark (550 <= 600)
            msg_event("fanB", "150", now - 10),         // OK
            msg_event("fanB", "151", now - 901),        // stale_age (901s)
            msg_event("fanA", "601", now - 2),          // OK
        ];

        let count = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Ws,
            batch,
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(count, 2);
        assert_eq!(delivered, vec!["150", "601"]);

        let log_text = fs::read_to_string(log_dir.join("notifications.log")).unwrap();
        assert!(log_text.contains("SEEDED(count=2)"));
        assert!(log_text.contains("DROPPED:empty_id"));
        assert!(log_text.contains("DROPPED:creator_message"));
        assert!(log_text.contains("DROPPED:already_seen"));
        assert!(log_text.contains("DROPPED:below_fan_watermark"));
        assert!(log_text.contains("DROPPED:stale_age(901s)"));
        assert!(log_text.contains("ENQUEUED -> TOAST_SHOWN"));

        // reset_model_state vuelve is_seeded a false
        engine.reset_model_state("m1");
        delivered.clear();
        let reseeded = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Poll,
            vec![msg_event("fanB", "200", now)],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(reseeded, 0);
        assert!(delivered.is_empty());

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn muted_fans_persist_locally_and_suppress_notifications() {
        let (data_dir, log_dir) = temp_dirs("muted");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        let now = 1_700_000_000_i64;

        assert_eq!(engine.toggle_mute_fan("m1", "u777").unwrap(), true);
        assert!(engine.is_fan_muted("m1", "777"));
        assert_eq!(engine.get_muted_fans("m1"), vec!["777".to_owned()]);

        // Recarga desde disco en una nueva instancia
        let reloaded = NotifEngine::new(data_dir.clone(), log_dir.clone());
        assert!(reloaded.is_fan_muted("m1", "777"));

        // Seeding + evento de fan silenciado
        reloaded.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Poll,
            vec![],
            now,
            |_| Ok(()),
        );
        let mut delivered = Vec::new();
        let count = reloaded.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Ws,
            vec![msg_event("777", "900", now - 1)],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(count, 0);
        assert!(delivered.is_empty());

        // Unmute y verificar persistencia
        assert_eq!(reloaded.toggle_mute_fan("m1", "777").unwrap(), false);
        assert!(!reloaded.is_fan_muted("m1", "777"));
        assert!(reloaded.get_muted_fans("m1").is_empty());

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn seen_buffer_evicts_fifo_at_5000_limit_and_logs_toast_errors() {
        let (data_dir, log_dir) = temp_dirs("fifo");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        let now = 1_700_000_000_i64;

        let seed_events: Vec<IncomingNotifEvent> = (1..=5_005)
            .map(|i| msg_event("fan1", &i.to_string(), now - 10))
            .collect();
        engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Poll,
            seed_events,
            now,
            |_| Ok(()),
        );

        {
            let arc = engine.model_state("m1");
            let state = arc.lock().unwrap();
            assert_eq!(state.seen_msg_ids.len(), MAX_SEEN_IDS_PER_MODEL);
            assert_eq!(state.seen_order.len(), MAX_SEEN_IDS_PER_MODEL);
            assert!(!state.seen_msg_ids.contains("1"));
            assert!(!state.seen_msg_ids.contains("5"));
            assert!(state.seen_msg_ids.contains("6"));
            assert!(state.seen_msg_ids.contains("5005"));
        }

        let delivered = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Ws,
            vec![IncomingNotifEvent {
                fan_id: "fan2".to_owned(),
                fan_name: "Bob".to_owned(),
                msg_id: "3".to_owned(),
                event_type: NotifEventKind::Tip,
                text: "".to_owned(),
                created_at_unix: now - 1,
                is_from_creator: false,
                from_user_id: "fan2".to_owned(),
                to_user_id: String::new(),
                can_report: None,
                amount: Some(25.0),
            }],
            now,
            |_| Err("os toast unavailable".to_owned()),
        );
        assert_eq!(delivered, 1);
        let log_text = fs::read_to_string(log_dir.join("notifications.log")).unwrap();
        assert!(log_text.contains("TOAST_ERROR(os toast unavailable)"));

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn live_ws_delivers_before_first_poll_while_first_poll_still_seeds_silently() {
        let (data_dir, log_dir) = temp_dirs("pre_seed_ws");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        let now = 1_700_000_000_i64;
        let mut delivered = Vec::new();

        // Live WS arrives before first Poll: delivers immediately without sealing Poll's initial seed
        let ws_pre = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Ws,
            vec![msg_event("fan1", "100", now - 1)],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(ws_pre, 1);
        assert_eq!(delivered, vec!["100"]);
        delivered.clear();

        // First Poll snapshot must STILL seed silently rather than flooding historical inbox
        let poll_seed = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Poll,
            vec![
                msg_event("fan2", "200", now - 5),
                msg_event("fan3", "300", now - 3),
            ],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(poll_seed, 0);
        assert!(delivered.is_empty());

        // Real-time event after initial Poll delivers cleanly
        let live = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            None,
            NotifSource::Ws,
            vec![msg_event("fan2", "201", now)],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(live, 1);
        assert_eq!(delivered, vec!["201"]);

        let log_text = fs::read_to_string(log_dir.join("notifications.log")).unwrap();
        assert!(log_text.contains("SEEDED(count=2)"));
        assert!(log_text.contains("ENQUEUED -> TOAST_SHOWN"));

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn sent_message_echo_does_not_notify_and_blocks_a_later_duplicate() {
        let (data_dir, log_dir) = temp_dirs("own_send");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        let now = 1_700_000_000_i64;

        engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            Some("555"),
            NotifSource::Poll,
            vec![],
            now,
            |_| Ok(()),
        );

        let sent_with_can_report = IncomingNotifEvent {
            fan_id: "fanA".to_owned(),
            fan_name: "Fan A".to_owned(),
            msg_id: "700".to_owned(),
            event_type: NotifEventKind::Message,
            text: "yo escribí esto".to_owned(),
            created_at_unix: now - 4,
            is_from_creator: false,
            from_user_id: "fanA".to_owned(),
            to_user_id: String::new(),
            can_report: Some(false),
            amount: None,
        };
        let sent_with_to_user = IncomingNotifEvent {
            fan_id: "fanA".to_owned(),
            fan_name: "Fan A".to_owned(),
            msg_id: "702".to_owned(),
            event_type: NotifEventKind::Message,
            text: "otro envío".to_owned(),
            created_at_unix: now - 3,
            is_from_creator: false,
            from_user_id: String::new(),
            to_user_id: "fanA".to_owned(),
            can_report: None,
            amount: None,
        };
        let duplicate = IncomingNotifEvent {
            fan_id: "fanA".to_owned(),
            fan_name: "Fan A".to_owned(),
            msg_id: "700".to_owned(),
            event_type: NotifEventKind::Message,
            text: "yo escribí esto".to_owned(),
            created_at_unix: now - 2,
            is_from_creator: false,
            from_user_id: "fanA".to_owned(),
            to_user_id: String::new(),
            can_report: Some(true),
            amount: None,
        };
        let mut delivered = Vec::new();
        let count = engine.process_batch_internal(
            "m1",
            ("Mia", "mia", None),
            Some("555"),
            NotifSource::Ws,
            vec![
                sent_with_can_report,
                sent_with_to_user,
                duplicate,
                msg_event("fanA", "703", now - 1),
            ],
            now,
            |n| {
                delivered.push(n.msg_id.clone());
                Ok(())
            },
        );
        assert_eq!(count, 1);
        assert_eq!(delivered, vec!["703"]);

        let log_text = fs::read_to_string(log_dir.join("notifications.log")).unwrap();
        assert!(log_text.contains("DROPPED:creator_message"));
        assert!(log_text.contains("DROPPED:already_seen"));

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn alerts_mute_persists_and_reloads() {
        let (data_dir, log_dir) = temp_dirs("alerts_mute");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());
        assert!(!engine.alerts_muted());
        assert_eq!(engine.set_alerts_muted(true).unwrap(), true);
        assert!(engine.alerts_muted());

        let reloaded = NotifEngine::new(data_dir.clone(), log_dir.clone());
        assert!(reloaded.alerts_muted());
        assert_eq!(reloaded.set_alerts_muted(false).unwrap(), false);

        let cleared = NotifEngine::new(data_dir.clone(), log_dir);
        assert!(!cleared.alerts_muted());

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }

    #[test]
    fn recent_history_sync_caps_at_100_and_tracks_read_state() {
        let (data_dir, log_dir) = temp_dirs("recent");
        let engine = NotifEngine::new(data_dir.clone(), log_dir.clone());

        for i in 1..=105 {
            engine.record_recent(&EmittedNotification {
                model_id: "m1".to_owned(),
                model_name: "Mia".to_owned(),
                model_username: "mia".to_owned(),
                model_avatar: None,
                fan_id: "fan1".to_owned(),
                fan_name: "Fan 1".to_owned(),
                msg_id: i.to_string(),
                event_type: NotifEventKind::Message,
                text: format!("msg {i}"),
                amount: None,
                created_at_unix: 1_700_000_000 + i,
                source: NotifSource::Ws,
            });
        }

        let recent = engine.get_recent_notifications();
        assert_eq!(recent.len(), 100);
        assert_eq!(recent[0].msg_id, "105");
        assert!(!recent[0].read);

        let after_one = engine.mark_notification_read("m1:message:105");
        assert!(after_one[0].read);
        assert!(!after_one[1].read);

        let after_fan = engine
            .mark_fan_notifications_read("m1", "u1")
            .is_none();
        assert!(after_fan);
        let after_real_fan = engine
            .mark_fan_notifications_read("m1", "fan1")
            .expect("marks remaining fan1 items read");
        assert!(after_real_fan.iter().all(|item| item.read));

        let after_all = engine.mark_all_notifications_read();
        assert!(after_all.iter().all(|item| item.read));

        let cleared = engine.clear_recent_notifications();
        assert!(cleared.is_empty());

        let _ = fs::remove_dir_all(data_dir.parent().unwrap());
    }
}
