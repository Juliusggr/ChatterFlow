use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::supabase::{utc_now, NotificationRow, NotifyStateRow, SupabaseStore, ONLYFANS_NET_RATIO};

static NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(1);
const MAX_RECENT_NOTIFICATIONS: usize = 50;
const SALE_DEDUP_WINDOW: Duration = Duration::from_secs(120);
const BURST_WINDOW: Duration = Duration::from_secs(8);
const NOTIFIED_EVENT_TTL: Duration = Duration::from_secs(14 * 24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationKind {
    Message,
    Ppv,
    Tip,
}

impl NotificationKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::Ppv => "ppv",
            Self::Tip => "tip",
        }
    }

    fn parse(raw: &str) -> Self {
        match raw {
            "ppv" => Self::Ppv,
            "tip" => Self::Tip,
            _ => Self::Message,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaleKind {
    Ppv,
    Tip,
}

impl SaleKind {
    pub fn into_notification_kind(self) -> NotificationKind {
        match self {
            Self::Ppv => NotificationKind::Ppv,
            Self::Tip => NotificationKind::Tip,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Ppv => "ppv",
            Self::Tip => "tip",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchSource {
    None,
    WebSocket,
    Inbox { max_msg_id: u64 },
    ChatThread { max_msg_id: u64 },
    Transactions,
}

#[derive(Debug, Clone)]
pub struct NotificationBatch {
    pub source: BatchSource,
    pub candidates: Vec<CandidateEvent>,
}

impl NotificationBatch {
    pub fn empty() -> Self {
        Self {
            source: BatchSource::None,
            candidates: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNotification {
    pub id: String,
    pub kind: NotificationKind,
    pub model_id: String,
    pub model_name: String,
    pub model_username: String,
    pub model_avatar: Option<String>,
    pub of_fan_id: String,
    pub fan_name: String,
    pub amount: Option<f64>,
    pub net_amount: Option<f64>,
    pub preview: String,
    pub created_at: String,
}

impl From<NotificationRow> for AppNotification {
    fn from(row: NotificationRow) -> Self {
        Self {
            id: row.id,
            kind: NotificationKind::parse(&row.kind),
            model_id: row.model_id,
            model_name: row.model_name,
            model_username: row.model_username,
            model_avatar: row.model_avatar,
            of_fan_id: row.of_fan_id,
            fan_name: row.fan_name,
            amount: row.amount,
            net_amount: row.net_amount,
            preview: row.preview,
            created_at: row.created_at,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LiveFocus {
    pub model_id: String,
    pub of_fan_id: String,
}

#[derive(Debug, Clone)]
pub enum CandidateEvent {
    IncomingMessage {
        of_message_id: String,
        of_fan_id: String,
        fan_name: String,
        preview: String,
        created_at: String,
    },
    Sale {
        sale_kind: SaleKind,
        of_event_id: String,
        of_fan_id: String,
        fan_name: String,
        gross_amount: f64,
        net_amount: f64,
        preview: String,
        created_at: String,
        live_transition: bool,
    },
}

struct SaleFingerprint {
    model_id: String,
    sale_kind: SaleKind,
    of_fan_id: String,
    amount_cents: i64,
    event_unix: i64,
    recorded_at: Instant,
}

#[derive(Debug, Clone)]
struct Burst {
    count: u32,
    generation: u64,
    model_name: String,
    fan_name: String,
    started: Instant,
}

pub struct NotificationBus {
    bursts: Arc<Mutex<HashMap<(String, String), Burst>>>,
    burst_seq: Arc<AtomicU64>,
    recent_sales: Mutex<VecDeque<SaleFingerprint>>,
    notify_states: Mutex<HashMap<String, NotifyStateRow>>,
    unread_cache: Mutex<Option<HashMap<String, u32>>>,
    messages_enabled: AtomicBool,
    sales_enabled: AtomicBool,
    os_push_enabled: AtomicBool,
    process_gate: tokio::sync::Mutex<()>,
}

impl NotificationBus {
    pub fn new() -> Self {
        Self {
            bursts: Arc::new(Mutex::new(HashMap::new())),
            burst_seq: Arc::new(AtomicU64::new(1)),
            recent_sales: Mutex::new(VecDeque::new()),
            notify_states: Mutex::new(HashMap::new()),
            unread_cache: Mutex::new(None),
            messages_enabled: AtomicBool::new(true),
            sales_enabled: AtomicBool::new(true),
            os_push_enabled: AtomicBool::new(true),
            process_gate: tokio::sync::Mutex::new(()),
        }
    }

    pub fn reset_caches(&self) {
        self.notify_states
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        *self
            .unread_cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
    }

    pub fn set_delivery(&self, messages_enabled: bool, sales_enabled: bool, os_push_enabled: bool) {
        self.messages_enabled.store(messages_enabled, Ordering::Relaxed);
        self.sales_enabled.store(sales_enabled, Ordering::Relaxed);
        self.os_push_enabled.store(os_push_enabled, Ordering::Relaxed);
    }

    pub async fn recent(&self, store: &SupabaseStore) -> Result<Vec<AppNotification>, String> {
        store
            .list_recent_notifications(MAX_RECENT_NOTIFICATIONS)
            .await
            .map(|rows| rows.into_iter().map(AppNotification::from).collect())
            .map_err(|err| err.to_string())
    }

    pub async fn clear_history(&self, store: &SupabaseStore) -> Result<(), String> {
        store
            .clear_notification_history()
            .await
            .map_err(|err| err.to_string())
    }

    pub async fn dismiss(&self, store: &SupabaseStore, id: &str) -> Result<(), String> {
        store
            .dismiss_notification(id)
            .await
            .map_err(|err| err.to_string())
    }

    pub async fn unread_counts(&self, store: &SupabaseStore) -> HashMap<String, u32> {
        if let Some(cached) = self
            .unread_cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
        {
            return cached;
        }
        let fetched = store.unread_counts().await.unwrap_or_default();
        *self
            .unread_cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(fetched.clone());
        fetched
    }

    pub async fn clear_unread(&self, store: &SupabaseStore, model_id: &str) -> bool {
        let had_cached_unread = self
            .unread_cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_none_or(|map| map.get(model_id).copied().unwrap_or(0) > 0);
        if !had_cached_unread {
            return false;
        }
        let cleared = store.clear_unread(model_id).await.unwrap_or(false);
        {
            let mut states = self
                .notify_states
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(row) = states.get_mut(model_id) {
                row.unread_count = 0;
            }
        }
        if let Some(map) = self
            .unread_cache
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_mut()
        {
            map.remove(model_id);
        }
        cleared
    }

    pub async fn process_batch(
        &self,
        app: Option<&AppHandle>,
        store: &SupabaseStore,
        model_id: &str,
        batch: NotificationBatch,
        viewing: Option<&LiveFocus>,
    ) -> Vec<AppNotification> {
        if batch.source == BatchSource::None {
            return Vec::new();
        }
        let seeds_when_empty =
            matches!(batch.source, BatchSource::Inbox { .. } | BatchSource::Transactions);
        if batch.candidates.is_empty() && !seeds_when_empty {
            return Vec::new();
        }

        let _guard = self.process_gate.lock().await;

        let Ok(model) = store.get_model(model_id).await else {
            return Vec::new();
        };
        let session_started = model
            .of_user_id
            .as_ref()
            .is_some_and(|id| !id.trim().is_empty());
        if !session_started {
            return Vec::new();
        }
        let model_name = if !model.display_name.trim().is_empty() {
            model.display_name.trim().to_owned()
        } else if !model.username.trim().is_empty() {
            format!("@{}", model.username.trim())
        } else {
            format!("Modelo #{model_id}")
        };
        let model_username = model.username.trim().to_owned();
        let model_avatar = model.avatar_url.clone();
        let now_iso = utc_now();
        let cutoff = (chrono::Utc::now()
            - chrono::Duration::from_std(NOTIFIED_EVENT_TTL).unwrap_or_default())
        .to_rfc3339();

        store.prune_notified_events_throttled(&cutoff).await;
        let cached_row = self
            .notify_states
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_id)
            .cloned();
        let mut row = match cached_row {
            Some(existing) => existing,
            None => {
                let Ok(loaded) = store.load_notify_state(model_id).await else {
                    return Vec::new();
                };
                self.notify_states
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .insert(model_id.to_owned(), loaded.clone());
                loaded
            }
        };
        let initial_row = row.clone();
        let mut candidates = batch.candidates;

        if let BatchSource::Inbox { .. } = batch.source {
            if !row.inbox_seeded {
                let (fresh, baseline) = partition_fresh(candidates);
                let keys: Vec<String> = baseline
                    .iter()
                    .map(|cand| event_key(model_id, cand))
                    .collect();
                let _ = store
                    .claim_notified_events_batch(model_id, &keys, &now_iso)
                    .await;
                raise_watermark_num(&mut row, max_candidate_id(&baseline));
                for cand in &baseline {
                    if let CandidateEvent::IncomingMessage {
                        of_message_id,
                        created_at,
                        ..
                    } = cand
                    {
                        raise_watermark(&mut row, of_message_id, created_at);
                    }
                }
                row.inbox_seeded = true;
                self.persist_notify_row_if_changed(store, model_id, &initial_row, &row)
                    .await;
                if fresh.is_empty() {
                    return Vec::new();
                }
                candidates = fresh;
            }
        }
        if matches!(batch.source, BatchSource::Transactions) && !row.transactions_seeded {
            let mut live = Vec::new();
            let mut parked = Vec::new();
            for cand in candidates.drain(..) {
                if sale_within_recent_window(&cand) {
                    live.push(cand);
                } else {
                    parked.push(cand);
                }
            }
            let keys: Vec<String> = parked
                .iter()
                .map(|cand| event_key(model_id, cand))
                .collect();
            let _ = store
                .claim_notified_events_batch(model_id, &keys, &now_iso)
                .await;
            row.transactions_seeded = true;
            self.persist_notify_row_if_changed(store, model_id, &initial_row, &row)
                .await;
            if live.is_empty() {
                return Vec::new();
            }
            candidates = live;
        }
        if let BatchSource::ChatThread { .. } = batch.source {
            if !row.inbox_seeded {
                let mut live = Vec::new();
                let mut parked = Vec::new();
                for cand in candidates.drain(..) {
                    let live_sale =
                        matches!(cand, CandidateEvent::Sale { live_transition: true, .. });
                    if live_sale || candidate_is_fresh(&cand) {
                        live.push(cand);
                    } else {
                        parked.push(cand);
                    }
                }
                let keys: Vec<String> = parked
                    .iter()
                    .map(|cand| event_key(model_id, cand))
                    .collect();
                let _ = store
                    .claim_notified_events_batch(model_id, &keys, &now_iso)
                    .await;
                raise_watermark_num(&mut row, max_candidate_id(&parked));
                self.persist_notify_row_if_changed(store, model_id, &initial_row, &row)
                    .await;
                if live.is_empty() {
                    return Vec::new();
                }
                candidates = live;
            }
        }

        let external_key = if model.partition_id.trim().is_empty() {
            String::new()
        } else {
            format!("partition:{}", model.partition_id.trim())
        };
        let mut emitted = Vec::new();
        let mut history_rows = Vec::new();
        let mut unread_changed = false;
        let pre_loop_row = row.clone();
        for candidate in candidates {
            if let Some(notification) = self
                .accept_candidate(
                    store,
                    &mut row,
                    model_id,
                    &external_key,
                    &model_name,
                    &model_username,
                    &model_avatar,
                    &now_iso,
                    batch.source,
                    candidate,
                    viewing,
                    &mut unread_changed,
                )
                .await
            {
                history_rows.push(NotificationRow {
                    id: notification.id.clone(),
                    model_id: notification.model_id.clone(),
                    kind: notification.kind.as_str().to_owned(),
                    model_name: notification.model_name.clone(),
                    model_username: notification.model_username.clone(),
                    model_avatar: notification.model_avatar.clone(),
                    of_fan_id: notification.of_fan_id.clone(),
                    fan_name: notification.fan_name.clone(),
                    amount: notification.amount,
                    net_amount: notification.net_amount,
                    preview: notification.preview.clone(),
                    created_at: notification.created_at.clone(),
                });
                emitted.push(notification);
            }
        }
        let _ = store.insert_notification_history_batch(&history_rows).await;
        self.persist_notify_row_if_changed(store, model_id, &pre_loop_row, &row)
            .await;

        if unread_changed {
            if let Some(map) = self
                .unread_cache
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .as_mut()
            {
                if row.unread_count > 0 {
                    map.insert(model_id.to_owned(), row.unread_count as u32);
                } else {
                    map.remove(model_id);
                }
            }
        }

        if let Some(app) = app {
            for item in &emitted {
                let _ = app.emit("cf-notification", item);
                self.queue_os_toast(app, item);
                if store.active_chatter_id().is_some()
                    && matches!(item.kind, NotificationKind::Ppv | NotificationKind::Tip)
                {
                    if let (Some(gross), Some(net)) = (item.amount, item.net_amount) {
                        let category = item.kind.as_str();
                        let _ = store
                            .record_employee_sale(
                                &external_key,
                                &item.of_fan_id,
                                gross,
                                net,
                                category,
                                &item.created_at,
                                &item.id,
                                "America/Caracas",
                            )
                            .await;
                    }
                }
            }
            if unread_changed {
                let counts = self.unread_counts(store).await;
                let _ = app.emit("unread-counts-changed", counts);
            }
        }
        emitted
    }

    async fn persist_notify_row_if_changed(
        &self,
        store: &SupabaseStore,
        model_id: &str,
        before: &NotifyStateRow,
        after: &NotifyStateRow,
    ) {
        if before == after {
            return;
        }
        self.notify_states
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(model_id.to_owned(), after.clone());
        let _ = store.save_notify_state(model_id, after).await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn accept_candidate(
        &self,
        store: &SupabaseStore,
        row: &mut NotifyStateRow,
        model_id: &str,
        external_key: &str,
        model_name: &str,
        model_username: &str,
        model_avatar: &Option<String>,
        now_iso: &str,
        source: BatchSource,
        candidate: CandidateEvent,
        viewing: Option<&LiveFocus>,
        unread_changed: &mut bool,
    ) -> Option<AppNotification> {
        let historical_message = message_is_historical(&candidate, &row.last_seen_message_id);
        match candidate {
            CandidateEvent::IncomingMessage {
                of_message_id,
                of_fan_id,
                fan_name,
                preview,
                created_at,
            } => {
                let msg_id = of_message_id.trim();
                if msg_id.is_empty() {
                    return None;
                }
                let key = format!("msg:{model_id}:{msg_id}");
                if historical_message {
                    return None;
                }
                let fan_id = of_fan_id.trim().to_owned();
                if !fan_id.is_empty() && store.is_fan_muted(model_id, &fan_id).await {
                    let _ = store.claim_notified_event(model_id, &key, now_iso).await;
                    return None;
                }
                let viewing_this = is_viewing(viewing, model_id, &fan_id);
                if !store
                    .claim_notified_event(model_id, &key, now_iso)
                    .await
                    .unwrap_or(false)
                {
                    return None;
                }
                raise_watermark(row, msg_id, &created_at);
                if !viewing_this {
                    row.unread_count = row.unread_count.saturating_add(1);
                    *unread_changed = true;
                }
                let resolved_fan = resolve_fan_label(store, model_id, &fan_id, &fan_name).await;
                let clean_preview = clean_preview_or(&preview, "Nuevo mensaje en el chat");
                Some(AppNotification {
                    id: next_notification_id(),
                    kind: NotificationKind::Message,
                    model_id: model_id.to_owned(),
                    model_name: model_name.to_owned(),
                    model_username: model_username.to_owned(),
                    model_avatar: model_avatar.clone(),
                    of_fan_id: fan_id,
                    fan_name: resolved_fan,
                    amount: None,
                    net_amount: None,
                    preview: clean_preview,
                    created_at: timestamp_or(&created_at, now_iso),
                })
            }
            CandidateEvent::Sale {
                sale_kind,
                of_event_id,
                of_fan_id,
                fan_name,
                gross_amount,
                net_amount,
                preview,
                created_at,
                live_transition,
            } => {
                if !gross_amount.is_finite() || gross_amount <= 0.0 {
                    return None;
                }
                let ev_id = of_event_id.trim();
                if ev_id.is_empty() {
                    return None;
                }
                let sale_ids: Vec<&str> = ev_id
                    .split('|')
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .collect();
                if sale_ids.is_empty() {
                    return None;
                }
                let numeric_id = sale_ids.iter().find_map(|id| parse_numeric_id(id));
                let watermark = parse_numeric_id(&row.last_seen_message_id).unwrap_or(0);
                let passes_watermark = if live_transition
                    || matches!(source, BatchSource::Transactions | BatchSource::WebSocket)
                {
                    true
                } else if watermark > 0 {
                    numeric_id.map(|id| id > watermark).unwrap_or(true)
                } else {
                    true
                };
                if !passes_watermark {
                    for id in &sale_ids {
                        let key = format!("{}:{model_id}:{id}", sale_kind.key());
                        let _ = store.claim_notified_event(model_id, &key, now_iso).await;
                    }
                    return None;
                }
                let fan_id = of_fan_id.trim().to_owned();
                let rounded_gross = (gross_amount * 100.0).round() / 100.0;
                let rounded_net = if net_amount.is_finite() && net_amount > 0.0 {
                    (net_amount * 100.0).round() / 100.0
                } else {
                    (rounded_gross * ONLYFANS_NET_RATIO * 100.0).round() / 100.0
                };
                let resolved_created_at = if live_transition || created_at.trim().is_empty() {
                    now_iso.to_owned()
                } else {
                    created_at.clone()
                };
                let deterministic_source_id = format!(
                    "sale:{}:{}:{}",
                    sale_kind.key(),
                    model_id,
                    sale_ids[0]
                );

                let mut already_seen = false;
                let mut claimed_new = false;
                for id in &sale_ids {
                    let key = format!("{}:{model_id}:{id}", sale_kind.key());
                    match store.claim_notified_event(model_id, &key, now_iso).await {
                        Ok(true) => claimed_new = true,
                        Ok(false) => already_seen = true,
                        Err(_) => return None,
                    }
                }
                if already_seen || !claimed_new {
                    // Another user (e.g. Owner or teammate) may have claimed the shared visual notification first.
                    // Still allow an active chatter on shift to record the sale idempotently in public.sales!
                    if store.active_chatter_id().is_some() && !external_key.is_empty() {
                        let _ = store
                            .record_employee_sale(
                                external_key,
                                &fan_id,
                                rounded_gross,
                                rounded_net,
                                sale_kind.into_notification_kind().as_str(),
                                &resolved_created_at,
                                &deterministic_source_id,
                                "America/Caracas",
                            )
                            .await;
                    }
                    return None;
                }
                let slot_unix = if live_transition {
                    chrono::Utc::now().timestamp()
                } else {
                    sale_event_unix(&created_at).unwrap_or_else(|| chrono::Utc::now().timestamp())
                };
                if sale_kind == SaleKind::Ppv
                    && ppv_amount_already_seen(
                        store,
                        model_id,
                        &fan_id,
                        gross_amount,
                        slot_unix,
                        now_iso,
                    )
                    .await
                {
                    return None;
                }
                if self.is_duplicate_sale(model_id, sale_kind, &fan_id, gross_amount, &created_at) {
                    return None;
                }
                if !fan_id.is_empty() && store.is_fan_muted(model_id, &fan_id).await {
                    let _ = store
                        .record_employee_sale(
                            external_key,
                            &fan_id,
                            rounded_gross,
                            rounded_net,
                            sale_kind.into_notification_kind().as_str(),
                            &resolved_created_at,
                            &deterministic_source_id,
                            "America/Caracas",
                        )
                        .await;
                    return None;
                }
                let resolved_fan = resolve_fan_label(store, model_id, &fan_id, &fan_name).await;
                let clean_preview = {
                    let stripped = strip_html_preview(&preview);
                    if !stripped.is_empty() {
                        stripped
                    } else {
                        match sale_kind {
                            SaleKind::Ppv => format!("PPV desbloqueado por ${rounded_gross:.2}"),
                            SaleKind::Tip => format!("Propina recibida de ${rounded_gross:.2}"),
                        }
                    }
                };
                Some(AppNotification {
                    id: deterministic_source_id,
                    kind: sale_kind.into_notification_kind(),
                    model_id: model_id.to_owned(),
                    model_name: model_name.to_owned(),
                    model_username: model_username.to_owned(),
                    model_avatar: model_avatar.clone(),
                    of_fan_id: fan_id,
                    fan_name: resolved_fan,
                    amount: Some(rounded_gross),
                    net_amount: Some(rounded_net),
                    preview: clean_preview,
                    created_at: resolved_created_at,
                })
            }
        }
    }

    fn is_duplicate_sale(
        &self,
        model_id: &str,
        sale_kind: SaleKind,
        of_fan_id: &str,
        gross_amount: f64,
        created_at: &str,
    ) -> bool {
        let mut recent = self
            .recent_sales
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let now = Instant::now();
        while let Some(front) = recent.front() {
            if now.duration_since(front.recorded_at) > SALE_DEDUP_WINDOW {
                recent.pop_front();
            } else {
                break;
            }
        }
        let amount_cents = (gross_amount * 100.0).round() as i64;
        if amount_cents <= 0 {
            return false;
        }
        let fan_norm = of_fan_id.trim();
        let event_unix = sale_event_unix(created_at).unwrap_or(0);
        let duplicate = recent.iter().any(|entry| {
            entry.model_id == model_id
                && entry.sale_kind == sale_kind
                && entry.amount_cents == amount_cents
                && (fan_norm.is_empty() || entry.of_fan_id.is_empty() || entry.of_fan_id == fan_norm)
                && (event_unix == 0
                    || entry.event_unix == 0
                    || (event_unix - entry.event_unix).abs() <= 120)
        });
        if !duplicate {
            recent.push_back(SaleFingerprint {
                model_id: model_id.to_owned(),
                sale_kind,
                of_fan_id: fan_norm.to_owned(),
                amount_cents,
                event_unix,
                recorded_at: now,
            });
        }
        duplicate
    }

    fn queue_os_toast(&self, app: &AppHandle, item: &AppNotification) {
        if !self.os_push_enabled.load(Ordering::Relaxed) {
            return;
        }
        let is_sale = matches!(item.kind, NotificationKind::Ppv | NotificationKind::Tip);
        if is_sale && !self.sales_enabled.load(Ordering::Relaxed) {
            return;
        }
        if !is_sale && !self.messages_enabled.load(Ordering::Relaxed) {
            return;
        }
        if is_sale {
            let amount = item.amount.map(|value| format!(" ${value:.2}")).unwrap_or_default();
            let title = if item.kind == NotificationKind::Ppv {
                format!("Venta PPV{amount} · {}", item.model_name)
            } else {
                format!("Nueva propina{amount} · {}", item.model_name)
            };
            let body = format!("{} — {}", item.fan_name, item.preview);
            show_os_toast(app, &title, &body, &item.model_id, &item.of_fan_id);
            return;
        }

        let key = (item.model_id.clone(), item.of_fan_id.clone());
        let generation = {
            let mut bursts = self.bursts.lock().unwrap_or_else(|poison| poison.into_inner());
            let now = Instant::now();
            if let Some(burst) = bursts.get_mut(&key) {
                if now.duration_since(burst.started) < BURST_WINDOW {
                    burst.count = burst.count.saturating_add(1);
                    burst.fan_name = item.fan_name.clone();
                    if burst.count == 2 {
                        let generation = burst.generation;
                        let fan_name = burst.fan_name.clone();
                        let model_name = burst.model_name.clone();
                        drop(bursts);
                        self.schedule_burst_summary(app.clone(), key, generation, model_name, fan_name);
                    }
                    return;
                }
            }
            let generation = self.burst_seq.fetch_add(1, Ordering::Relaxed);
            bursts.insert(
                key.clone(),
                Burst {
                    count: 1,
                    generation,
                    model_name: item.model_name.clone(),
                    fan_name: item.fan_name.clone(),
                    started: now,
                },
            );
            generation
        };
        let _ = generation;
        let title = format!("Nuevo mensaje · {}", item.model_name);
        let body = format!("{}: {}", item.fan_name, item.preview);
        show_os_toast(app, &title, &body, &item.model_id, &item.of_fan_id);
    }

    fn schedule_burst_summary(
        &self,
        app: AppHandle,
        key: (String, String),
        generation: u64,
        model_name: String,
        fan_name: String,
    ) {
        let bursts = Arc::clone(&self.bursts);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BURST_WINDOW).await;
            let summary = {
                let map = bursts.lock().unwrap_or_else(|poison| poison.into_inner());
                map.get(&key).and_then(|burst| {
                    if burst.generation == generation && burst.count > 1 {
                        Some((burst.count, burst.model_name.clone(), burst.fan_name.clone()))
                    } else {
                        None
                    }
                })
            };
            if let Some((count, stored_model, stored_fan)) = summary {
                let model_name = if stored_model.is_empty() { model_name } else { stored_model };
                let fan_name = if stored_fan.is_empty() { fan_name } else { stored_fan };
                show_os_toast(
                    &app,
                    &format!("{count} mensajes · {model_name}"),
                    &format!("{count} mensajes de {fan_name}"),
                    &key.0,
                    &key.1,
                );
            }
        });
    }
}

fn show_os_toast(app: &AppHandle, title: &str, body: &str, model_id: &str, of_fan_id: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(err) = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .extra("modelId", model_id.to_owned())
        .extra("ofFanId", of_fan_id.to_owned())
        .show()
    {
        eprintln!("creatorfloww: no se pudo preparar el toast de Windows: {err}");
    }
}

fn is_viewing(viewing: Option<&LiveFocus>, model_id: &str, of_fan_id: &str) -> bool {
    let Some(focus) = viewing else {
        return false;
    };
    focus.model_id == model_id
        && !focus.of_fan_id.trim().is_empty()
        && focus.of_fan_id.trim() == of_fan_id.trim()
}

fn event_key(model_id: &str, cand: &CandidateEvent) -> String {
    match cand {
        CandidateEvent::IncomingMessage { of_message_id, .. } => {
            let id = of_message_id.trim();
            if id.is_empty() {
                String::new()
            } else {
                format!("msg:{model_id}:{id}")
            }
        }
        CandidateEvent::Sale {
            sale_kind,
            of_event_id,
            ..
        } => {
            let id = of_event_id.trim();
            if id.is_empty() {
                String::new()
            } else {
                format!("{}:{model_id}:{id}", sale_kind.key())
            }
        }
    }
}

const FRESH_WINDOW_SECS: i64 = 180;

fn candidate_created_at(cand: &CandidateEvent) -> &str {
    match cand {
        CandidateEvent::IncomingMessage { created_at, .. }
        | CandidateEvent::Sale { created_at, .. } => created_at,
    }
}

fn candidate_is_fresh(cand: &CandidateEvent) -> bool {
    let Ok(stamp) = chrono::DateTime::parse_from_rfc3339(candidate_created_at(cand).trim()) else {
        return false;
    };
    let age = chrono::Utc::now().signed_duration_since(stamp.with_timezone(&chrono::Utc));
    age < chrono::Duration::seconds(FRESH_WINDOW_SECS) && age > chrono::Duration::seconds(-600)
}

fn message_is_historical(candidate: &CandidateEvent, watermark: &str) -> bool {
    let CandidateEvent::IncomingMessage { of_message_id, .. } = candidate else {
        return false;
    };
    let (Some(id), Some(last_seen)) = (parse_numeric_id(of_message_id), parse_numeric_id(watermark)) else {
        return false;
    };
    // Recent inbox and WebSocket messages may arrive out of order; deduplicate them by event ID.
    last_seen > 0 && id <= last_seen && !candidate_is_fresh(candidate)
}

fn sale_within_recent_window(cand: &CandidateEvent) -> bool {
    let CandidateEvent::Sale { created_at, .. } = cand else {
        return false;
    };
    let Ok(stamp) = chrono::DateTime::parse_from_rfc3339(created_at.trim()) else {
        return false;
    };
    let age = chrono::Utc::now().signed_duration_since(stamp.with_timezone(&chrono::Utc));
    age < chrono::Duration::hours(36) && age > chrono::Duration::seconds(-600)
}

pub fn extract_sales_from_notifications_payload(value: &Value) -> Vec<CandidateEvent> {
    let list = value
        .get("list")
        .or_else(|| value.get("items"))
        .or_else(|| value.get("notifications"))
        .and_then(Value::as_array);
    let Some(list) = list else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in list {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        if let Some(ev) = sale_from_notification_object(obj) {
            out.push(ev);
        }
    }
    out
}

fn sale_kind_from_notification_object(obj: &serde_json::Map<String, Value>) -> Option<SaleKind> {
    let kind_str = obj
        .get("type")
        .or_else(|| obj.get("subType"))
        .or_else(|| obj.get("category"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let text = obj
        .get("text")
        .or_else(|| obj.get("description"))
        .or_else(|| obj.get("replacedText"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lower_text = text.to_lowercase();
    if kind_str.contains("tip")
        || lower_text.contains("sent you a tip")
        || lower_text.contains("propina")
        || lower_text.contains("te pagó una propina")
        || lower_text.contains("paid you a tip")
    {
        return Some(SaleKind::Tip);
    }
    if kind_str.contains("purchas")
        || (kind_str.contains("message")
            && (kind_str.contains("pay") || lower_text.contains("comprado")))
        || lower_text.contains("ha comprado")
        || lower_text.contains("purchased")
        || lower_text.contains("paid for")
        || lower_text.contains("message para")
    {
        return Some(SaleKind::Ppv);
    }
    None
}

fn sale_from_notification_object(obj: &serde_json::Map<String, Value>) -> Option<CandidateEvent> {
    let sale_kind = sale_kind_from_notification_object(obj)?;
    sale_from_ws_object(obj, sale_kind)
}

fn max_candidate_id(candidates: &[CandidateEvent]) -> u64 {
    candidates
        .iter()
        .filter_map(|cand| {
            let id = match cand {
                CandidateEvent::IncomingMessage { of_message_id, .. } => of_message_id.as_str(),
                CandidateEvent::Sale { of_event_id, .. } => of_event_id.as_str(),
            };
            parse_numeric_id(id)
        })
        .max()
        .unwrap_or(0)
}

fn partition_fresh(candidates: Vec<CandidateEvent>) -> (Vec<CandidateEvent>, Vec<CandidateEvent>) {
    let mut fresh = Vec::new();
    let mut baseline = Vec::new();
    for cand in candidates {
        if candidate_is_fresh(&cand) {
            fresh.push(cand);
        } else {
            baseline.push(cand);
        }
    }
    (fresh, baseline)
}

fn raise_watermark(row: &mut NotifyStateRow, message_id: &str, created_at: &str) {
    let Some(next) = parse_numeric_id(message_id) else {
        return;
    };
    raise_watermark_num(row, next);
    let created = created_at.trim();
    if !created.is_empty() && parse_numeric_id(&row.last_seen_message_id) == Some(next) {
        row.last_message_timestamp = Some(created.to_owned());
    }
}

fn raise_watermark_num(row: &mut NotifyStateRow, next: u64) {
    let current = parse_numeric_id(&row.last_seen_message_id).unwrap_or(0);
    if next >= current {
        row.last_seen_message_id = next.to_string();
    }
}

fn timestamp_or(created_at: &str, now_iso: &str) -> String {
    if created_at.trim().is_empty() {
        now_iso.to_owned()
    } else {
        created_at.to_owned()
    }
}

fn clean_preview_or(preview: &str, fallback: &str) -> String {
    let stripped = strip_html_preview(preview);
    if stripped.is_empty() {
        fallback.to_owned()
    } else {
        stripped
    }
}

async fn resolve_fan_label(
    store: &SupabaseStore,
    model_id: &str,
    of_fan_id: &str,
    hint: &str,
) -> String {
    let trimmed_hint = hint.trim();
    if !trimmed_hint.is_empty() {
        return trimmed_hint.to_owned();
    }
    let fan_id = of_fan_id.trim();
    if fan_id.is_empty() {
        return "Fan".to_owned();
    }
    if let Ok(Some((nickname, username))) = store.lookup_fan_label(model_id, fan_id).await {
        if !nickname.trim().is_empty() {
            return nickname.trim().to_owned();
        }
        if !username.trim().is_empty() {
            return format!("@{}", username.trim());
        }
    }
    format!("Fan #{fan_id}")
}

pub fn parse_numeric_id(raw: &str) -> Option<u64> {
    let trimmed = raw.trim().trim_start_matches(['u', 'U']);
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

fn next_notification_id() -> String {
    let seq = NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = chrono::Utc::now().timestamp_millis();
    format!("cf-notif-{ts}-{seq}")
}

pub fn strip_html_preview(raw: &str) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len().min(240));
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                if !out.ends_with(' ') && !out.is_empty() {
                    out.push(' ');
                }
            }
            '>' => {
                in_tag = false;
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'");
    let collapsed = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut truncated = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= 140 {
            truncated.push('…');
            break;
        }
        truncated.push(ch);
    }
    truncated
}

pub fn extract_user_ref(val: Option<&Value>) -> (Option<String>, String) {
    let Some(val) = val else {
        return (None, String::new());
    };
    match val {
        Value::Object(obj) => {
            let id = json_id(obj.get("id"));
            let label = user_label(obj);
            (id, label)
        }
        Value::Number(n) => (Some(n.to_string()), String::new()),
        Value::String(s) if !s.trim().is_empty() => (Some(s.trim().to_owned()), String::new()),
        _ => (None, String::new()),
    }
}

pub fn parse_live_ws_payload(creator_of_id: Option<&str>, body: &str) -> Vec<CandidateEvent> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let Some(root) = value.as_object() else {
        return Vec::new();
    };
    let creator_id = creator_of_id.map(str::trim).filter(|s| !s.is_empty());
    let mut out = Vec::new();

    for purchase_key in [
        "pay_message",
        "message_purchased",
        "ppv_purchased",
        "purchased_message",
        "chat_message_purchased",
    ] {
        if let Some(item) = root.get(purchase_key).and_then(Value::as_object) {
            if let Some(ev) = sale_from_ws_object(item, SaleKind::Ppv) {
                out.push(ev);
            }
        }
    }

    let msg_obj = root
        .get("api2_chat_message")
        .or_else(|| root.get("chat_message"))
        .or_else(|| root.get("new_message"))
        .or_else(|| root.get("message"))
        .and_then(Value::as_object)
        .or_else(|| {
            if root.contains_key("fromUser")
                && (root.contains_key("text") || root.contains_key("isTip") || root.contains_key("price"))
            {
                Some(root)
            } else {
                None
            }
        });

    if let Some(msg) = msg_obj {
        if let Some(msg_id) = json_id(msg.get("id")) {
            let (from_id, from_label) = extract_user_ref(
                msg.get("fromUser")
                    .or_else(|| msg.get("user"))
                    .or_else(|| msg.get("author")),
            );
            let from_is_creator = match (creator_id, from_id.as_deref()) {
                (Some(cid), Some(fid)) => cid == fid,
                _ => msg.get("isFromQueue").and_then(Value::as_bool) == Some(true),
            };
            let (partner_id, partner_label) = if from_is_creator {
                extract_user_ref(msg.get("toUser").or_else(|| msg.get("withUser")))
            } else {
                (from_id.clone(), from_label)
            };
            let fan_id = partner_id
                .or_else(|| json_id(msg.get("chatUserId")))
                .unwrap_or_default();
            let fan_name = partner_label;
            let text = msg
                .get("text")
                .or_else(|| msg.get("rawText"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let created_at = msg
                .get("createdAt")
                .or_else(|| msg.get("created_at"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(utc_now);

            let tip_amount = msg
                .get("tipAmount")
                .or_else(|| msg.get("tipSumm"))
                .and_then(json_num)
                .filter(|v| *v > 0.0);
            let is_tip = msg.get("isTip").and_then(json_bool) == Some(true) || tip_amount.is_some();
            let price = msg.get("price").and_then(json_num).filter(|v| *v > 0.0);
            let is_opened = msg.get("isOpened").and_then(json_bool) == Some(true);
            let ws_muted = ws_payload_is_muted(root, msg);

            if is_tip && !from_is_creator {
                if let Some(amount) = tip_amount.or_else(|| money_from_text(text)) {
                    out.push(CandidateEvent::Sale {
                        sale_kind: SaleKind::Tip,
                        of_event_id: msg_id,
                        of_fan_id: fan_id,
                        fan_name,
                        gross_amount: amount,
                        net_amount: (amount * ONLYFANS_NET_RATIO * 100.0).round() / 100.0,
                        preview: text.to_owned(),
                        created_at,
                        live_transition: true,
                    });
                }
            } else if let Some(ppv_price) = price {
                if is_opened {
                    out.push(CandidateEvent::Sale {
                        sale_kind: SaleKind::Ppv,
                        of_event_id: msg_id,
                        of_fan_id: fan_id,
                        fan_name,
                        gross_amount: ppv_price,
                        net_amount: (ppv_price * ONLYFANS_NET_RATIO * 100.0).round() / 100.0,
                        preview: format!("PPV desbloqueado (${ppv_price:.2})"),
                        created_at,
                        live_transition: true,
                    });
                }
            } else if !ws_muted && !from_is_creator && from_id.is_some() {
                out.push(CandidateEvent::IncomingMessage {
                    of_message_id: msg_id,
                    of_fan_id: fan_id,
                    fan_name,
                    preview: text.to_owned(),
                    created_at,
                });
            }
        }
    }

    for notif_key in ["new_notification", "notification", "toast"] {
        if let Some(notif) = root.get(notif_key).and_then(Value::as_object) {
            let kind_str = notif
                .get("type")
                .or_else(|| notif.get("subType"))
                .or_else(|| notif.get("category"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let text = notif
                .get("text")
                .or_else(|| notif.get("description"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let lower_text = text.to_lowercase();
            let sale_kind = if kind_str.contains("tip")
                || lower_text.contains("sent you a tip")
                || lower_text.contains("propina")
            {
                Some(SaleKind::Tip)
            } else if kind_str.contains("message")
                && (kind_str.contains("pay")
                    || kind_str.contains("purchas")
                    || lower_text.contains("paid")
                    || lower_text.contains("pagado")
                    || lower_text.contains("purchased"))
            {
                Some(SaleKind::Ppv)
            } else {
                None
            };
            if let Some(sale_kind) = sale_kind {
                if let Some(ev) = sale_from_ws_object(notif, sale_kind) {
                    out.push(ev);
                }
            }
        }
    }

    out
}

fn ws_payload_is_muted(
    root: &serde_json::Map<String, Value>,
    msg: &serde_json::Map<String, Value>,
) -> bool {
    let checks = [
        Some(msg),
        Some(root),
        msg.get("chat").and_then(Value::as_object),
        root.get("chat").and_then(Value::as_object),
        msg.get("fromUser").and_then(Value::as_object),
        msg.get("withUser").and_then(Value::as_object),
    ];
    for candidate in checks.into_iter().flatten() {
        if crate::sync::extract_mute_flag(candidate) == Some(true) {
            return true;
        }
    }
    false
}

fn sale_from_ws_object(obj: &serde_json::Map<String, Value>, sale_kind: SaleKind) -> Option<CandidateEvent> {
    let raw_id = json_id(obj.get("id"))
        .or_else(|| json_id(obj.get("messageId")))
        .or_else(|| json_id(obj.get("transactionId")))?;
    let ev_id = join_event_ids(message_id_from_notification(obj), Some(raw_id))?;
    let text = obj
        .get("text")
        .or_else(|| obj.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let amount = obj
        .get("price")
        .or_else(|| obj.get("amount"))
        .or_else(|| obj.get("tipAmount"))
        .or_else(|| obj.get("gross"))
        .and_then(json_num)
        .filter(|v| *v > 0.0)
        .or_else(|| amount_from_replace_pairs(obj))
        .or_else(|| money_from_text(text))?;
    let (user_id, fan_name) = extract_user_ref(
        obj.get("user")
            .or_else(|| obj.get("fromUser"))
            .or_else(|| obj.get("withUser")),
    );
    let fan_id = user_id
        .or_else(|| json_id(obj.get("userId")))
        .unwrap_or_default();
    let created_at = obj
        .get("createdAt")
        .or_else(|| obj.get("created_at"))
        .or_else(|| obj.get("date"))
        .and_then(Value::as_str)
        .filter(|stamp| !stamp.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(utc_now);
    Some(CandidateEvent::Sale {
        sale_kind,
        of_event_id: ev_id,
        of_fan_id: fan_id,
        fan_name,
        gross_amount: amount,
        net_amount: (amount * ONLYFANS_NET_RATIO * 100.0).round() / 100.0,
        preview: text.to_owned(),
        created_at,
        live_transition: false,
    })
}

fn user_label(user: &serde_json::Map<String, Value>) -> String {
    if let Some(name) = user
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_owned();
    }
    if let Some(username) = user
        .get("username")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("@{username}");
    }
    String::new()
}

fn sale_event_unix(created_at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(created_at.trim())
        .ok()
        .map(|stamp| stamp.timestamp())
}

async fn ppv_amount_already_seen(
    store: &SupabaseStore,
    model_id: &str,
    fan_id: &str,
    gross_amount: f64,
    event_unix: i64,
    now_iso: &str,
) -> bool {
    let fan = fan_id.trim();
    if fan.is_empty() {
        return false;
    }
    let cents = (gross_amount * 100.0).round() as i64;
    if cents <= 0 {
        return false;
    }
    let bucket = event_unix.div_euclid(60);
    for offset in -1i64..=1 {
        let key = format!("ppvamt:{fan}:{cents}:{}", bucket + offset);
        if store
            .notified_event_exists(model_id, &key)
            .await
            .unwrap_or(false)
        {
            return true;
        }
    }
    let key = format!("ppvamt:{fan}:{cents}:{bucket}");
    let _ = store.claim_notified_event(model_id, &key, now_iso).await;
    false
}

fn join_event_ids(message_id: Option<String>, raw_id: Option<String>) -> Option<String> {
    let message_id = message_id.filter(|id| !id.is_empty());
    let raw_id = raw_id.filter(|id| !id.is_empty());
    match (message_id, raw_id) {
        (Some(message_id), Some(raw_id)) if message_id != raw_id => {
            Some(format!("{message_id}|{raw_id}"))
        }
        (Some(message_id), _) => Some(message_id),
        (None, Some(raw_id)) => Some(raw_id),
        (None, None) => None,
    }
}

fn message_id_from_notification(obj: &serde_json::Map<String, Value>) -> Option<String> {
    json_id(obj.get("messageId"))
        .or_else(|| json_id(obj.get("entityId")))
        .or_else(|| first_id_in_value(obj.get("replacePairs")))
        .or_else(|| first_id_in_value(obj.get("replace_pairs")))
        .or_else(|| {
            obj.get("text")
                .or_else(|| obj.get("description"))
                .and_then(Value::as_str)
                .and_then(first_id_in_text)
        })
}

fn first_id_in_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => first_id_in_text(text),
        Value::Object(map) => map.values().find_map(|item| first_id_in_value(Some(item))),
        Value::Array(items) => items.iter().find_map(|item| first_id_in_value(Some(item))),
        _ => None,
    }
}

fn first_id_in_text(text: &str) -> Option<String> {
    let marker = "firstId=";
    let start = text.find(marker)? + marker.len();
    let digits: String = text[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    if digits.is_empty() { None } else { Some(digits) }
}

fn amount_from_replace_pairs(obj: &serde_json::Map<String, Value>) -> Option<f64> {
    let pairs = obj
        .get("replacePairs")
        .or_else(|| obj.get("replace_pairs"))
        .and_then(Value::as_object)?;
    for (key, value) in pairs {
        let label = key.to_ascii_uppercase();
        if !label.contains("AMOUNT") && !label.contains("PRICE") {
            continue;
        }
        let Some(text) = value.as_str() else {
            continue;
        };
        if let Some(amount) = money_from_text(text) {
            return Some(amount);
        }
        let cleaned = text.trim().trim_start_matches('$').replace(',', "");
        if let Ok(amount) = cleaned.parse::<f64>() {
            if amount.is_finite() && amount > 0.0 {
                return Some(amount);
            }
        }
    }
    None
}

fn json_id(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn json_num(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().trim_start_matches('$').replace(',', "").parse().ok(),
        _ => None,
    }
}

fn json_bool(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n.as_i64().map(|v| v != 0),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" => Some(true),
            "false" | "0" | "no" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn money_from_text(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'$' {
            let rest = text[index + 1..].trim_start();
            let cleaned: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == ',' || *c == '.')
                .collect();
            let parsed = cleaned.trim_matches(|c| c == ',' || c == '.').replace(',', "");
            if let Ok(amount) = parsed.parse::<f64>() {
                if amount.is_finite() && amount > 0.0 {
                    return Some(amount);
                }
            }
        }
        index += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn incoming_message(id: &str, fan_id: &str, created_at: &str) -> CandidateEvent {
        CandidateEvent::IncomingMessage {
            of_message_id: id.to_owned(),
            of_fan_id: fan_id.to_owned(),
            fan_name: "Fan".to_owned(),
            preview: "Hola".to_owned(),
            created_at: created_at.to_owned(),
        }
    }

    #[test]
    fn recent_inbox_messages_survive_newest_first_order() {
        let now = utc_now();
        let mut watermark = "100".to_owned();
        for id in ["103", "102", "101"] {
            let message = incoming_message(id, id, &now);
            assert!(!message_is_historical(&message, &watermark));
            if parse_numeric_id(id) > parse_numeric_id(&watermark) {
                watermark = id.to_owned();
            }
        }
        assert_eq!(watermark, "103");
    }

    #[test]
    fn late_recent_messages_reach_event_dedup_across_chats_and_models() {
        let message = incoming_message("102", "fan-a", &utc_now());
        assert!(!message_is_historical(&message, "103"));
        assert!(!message_is_historical(&message, "102"));
        assert_eq!(event_key("model-a", &message), "msg:model-a:102");
        assert_ne!(event_key("model-a", &message), event_key("model-b", &message));
    }

    #[test]
    fn old_chat_history_stays_silent_below_the_watermark() {
        let old = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
        let message = incoming_message("99", "fan-a", &old);
        assert!(message_is_historical(&message, "100"));
        assert!(message_is_historical(&message, "99"));
        assert!(!message_is_historical(&message, "98"));
        assert!(!message_is_historical(&message, ""));
        assert!(message_is_historical(&incoming_message("99", "fan-a", ""), "100"));
    }

    #[test]
    fn parses_live_ws_message_and_sale_frames() {
        let msg = json!({
            "api2_chat_message": {
                "id": 9001,
                "fromUser": { "id": 77, "name": "Alex" },
                "text": "<p>Hola &amp; gracias</p>",
                "createdAt": "2026-11-26T06:00:00Z"
            }
        });
        let events = parse_live_ws_payload(Some("100"), &msg.to_string());
        assert_eq!(events.len(), 1);
        assert_eq!(strip_html_preview("<p>Hola &amp; gracias</p>"), "Hola & gracias");

        let ppv = json!({
            "pay_message": {
                "id": 9002,
                "price": 25.0,
                "user": { "id": 77, "username": "alex" }
            }
        });
        let sale_events = parse_live_ws_payload(Some("100"), &ppv.to_string());
        assert_eq!(sale_events.len(), 1);

        let muted_msg = json!({
            "api2_chat_message": {
                "id": 9003,
                "isMutedNotifications": true,
                "text": "no deberia notificar",
                "fromUser": { "id": 88, "username": "muted88" }
            }
        });
        assert!(parse_live_ws_payload(Some("100"), &muted_msg.to_string()).is_empty());
    }

    #[test]
    fn extracts_spanish_purchase_and_tip_notification_rows() {
        let payload = json!({
            "list": [
                {
                    "id": "9010",
                    "type": "paided_message",
                    "text": "Dan ha comprado su message para $21.99!",
                    "createdAt": "2026-11-27T12:48:00+00:00",
                    "user": { "id": 69342824, "username": "u69342824" }
                },
                {
                    "id": "9011",
                    "text": "Carlos te pagó una propina de $25",
                    "createdAt": "2026-11-27T16:05:00+00:00",
                    "user": { "id": 525027223, "username": "carlos" }
                }
            ]
        });
        let sales = extract_sales_from_notifications_payload(&payload);
        assert_eq!(sales.len(), 2);
        match &sales[0] {
            CandidateEvent::Sale {
                sale_kind: SaleKind::Ppv,
                gross_amount,
                created_at,
                ..
            } => {
                assert!((*gross_amount - 21.99).abs() < 0.01);
                assert_eq!(created_at.as_str(), "2026-11-27T12:48:00+00:00");
            }
            _ => panic!("expected ppv"),
        }
    }

    #[test]
    fn purchase_notification_reuses_message_id_from_the_chat_link() {
        let payload = json!({
            "list": [{
                "id": "9010",
                "type": "paided_message",
                "text": "{NAME} ha comprado su {MESSAGE_LINK} para {AMOUNT}!",
                "replacePairs": {
                    "{NAME}": "Dan",
                    "{MESSAGE_LINK}": "<a href='https://onlyfans.com/my/chats/chat/69342824?firstId=555'>message</a>",
                    "{AMOUNT}": "$21.99"
                },
                "createdAt": "2026-11-27T16:03:00+00:00",
                "user": { "id": 69342824, "username": "u69342824" }
            }]
        });
        let sales = extract_sales_from_notifications_payload(&payload);
        assert_eq!(sales.len(), 1);
        match &sales[0] {
            CandidateEvent::Sale {
                sale_kind: SaleKind::Ppv,
                of_event_id,
                gross_amount,
                ..
            } => {
                assert_eq!(of_event_id, "555|9010");
                assert!((*gross_amount - 21.99).abs() < 0.01);
            }
            _ => panic!("expected ppv"),
        }
    }
}
