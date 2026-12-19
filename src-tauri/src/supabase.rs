//! Supabase PostgREST persistence layer for CreatorFloww (zero SQLite).

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const SUPABASE_URL: &str = "https://rbkjrektvaifegxusrwt.supabase.co";
pub const SUPABASE_PUBLISHABLE_KEY: &str = "sb_publishable_Isv24nfB0NANyUTWQWddmA_doEZBkgn";

/// OnlyFans keeps 20%. Net = gross × this ratio.
pub const ONLYFANS_NET_RATIO: f64 = 0.8;

const MODELS_LIST_TTL: Duration = Duration::from_secs(120);
const BALANCE_TOUCH_INTERVAL: Duration = Duration::from_secs(45);
const SEEN_FANS_TTL: Duration = Duration::from_secs(30 * 60);
const SEEN_FANS_MAX: usize = 10_000;
const PENDING_FANS_MAX: usize = 5_000;
const FANS_FLUSH_INTERVAL: Duration = Duration::from_secs(20);
const SCRIPTS_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

static PARTITION_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum DbError {
    Auth,
    Http(String),
    Invalid(String),
    NotFound(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DbError::Auth => write!(f, "inicia sesión en CreatorFloww para conectar con Supabase"),
            DbError::Http(message) | DbError::Invalid(message) | DbError::NotFound(message) => {
                write!(f, "{message}")
            }
        }
    }
}

impl std::error::Error for DbError {}

#[derive(Debug, Clone)]
struct SessionAuth {
    access_token: String,
    user_id: String,
    role: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransactionType {
    Sub,
    Tip,
    Post,
    Message,
    Referral,
    Stream,
}

impl TransactionType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sub => "sub",
            Self::Tip => "tip",
            Self::Post => "post",
            Self::Message => "message",
            Self::Referral => "referral",
            Self::Stream => "stream",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RemoteSession {
    pub cookies: Vec<Value>,
    pub fingerprint: String,
    pub local_storage: HashMap<String, String>,
    pub user_agent: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    pub of_user_id: Option<String>,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub current_balance: f64,
    pub pending_balance: f64,
    pub last_synced_at: Option<String>,
    pub partition_id: String,
    pub fans_count: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct EarningDraft {
    pub of_transaction_id: String,
    pub fan_of_id: Option<String>,
    pub fan_username: String,
    pub kind: TransactionType,
    pub gross_amount: f64,
    pub net_amount: f64,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EarningStats {
    pub upserted: u64,
    pub linked: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptFolder {
    pub id: String,
    pub name: String,
    #[serde(alias = "model_id")]
    pub model_id: Option<String>,
    #[serde(default)]
    pub position: i32,
    #[serde(alias = "created_at", default)]
    pub created_at: String,
    #[serde(alias = "updated_at", default)]
    pub updated_at: String,
}

fn default_script_media_kind() -> String {
    "photo".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScriptMediaItem {
    pub id: String,
    #[serde(default = "default_script_media_kind")]
    pub kind: String,
    #[serde(alias = "thumb_url", default)]
    pub thumb_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptItem {
    pub id: String,
    #[serde(alias = "folder_id")]
    pub folder_id: String,
    #[serde(alias = "model_id", default)]
    pub model_id: Option<String>,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub price: Option<f64>,
    #[serde(alias = "media_items", default)]
    pub media_items: Vec<ScriptMediaItem>,
    #[serde(default)]
    pub position: i32,
    #[serde(alias = "created_at", default)]
    pub created_at: String,
    #[serde(alias = "updated_at", default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptsBundle {
    pub folders: Vec<ScriptFolder>,
    pub scripts: Vec<ScriptItem>,
    pub sent_script_ids: Vec<String>,
    pub can_manage: bool,
}

#[derive(Debug, Deserialize)]
struct ScriptSendRow {
    script_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FanListItem {
    pub name: String,
    pub checked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FanLists {
    pub fans: Vec<FanListItem>,
    pub following: Vec<FanListItem>,
}

#[derive(Debug, Clone)]
pub struct FanUpsertOwned {
    pub of_fan_id: String,
    pub username: String,
    pub sub_status: Option<String>,
    pub sub_cost: Option<f64>,
    pub sub_duration: Option<String>,
    pub auto_renewal: Option<bool>,
    pub total_spend: Option<f64>,
    pub lists: Vec<FanListItem>,
    pub messages_summ: Option<f64>,
    pub tips_summ: Option<f64>,
    pub official_spend: bool,
    pub last_spend_at: Option<String>,
    pub highest_spend: Option<f64>,
}

#[derive(Debug, Clone, Copy)]
pub struct PpvUpsertResult {
    pub existed: bool,
    pub prev_purchased: bool,
}

#[derive(Debug, Deserialize)]
struct RemoteModelRow {
    id: String,
    of_user_id: Option<String>,
    #[serde(default)]
    handle: String,
    #[serde(default)]
    name: String,
    avatar_url: Option<String>,
    #[serde(default, deserialize_with = "de_f64")]
    current_balance: f64,
    #[serde(default, deserialize_with = "de_f64")]
    pending_balance: f64,
    last_synced_at: Option<String>,
    #[serde(default)]
    partition_id: String,
    fans_count: Option<i64>,
}

impl From<RemoteModelRow> for Model {
    fn from(row: RemoteModelRow) -> Self {
        let partition_id = if row.partition_id.trim().is_empty() {
            row.id.clone()
        } else {
            row.partition_id
        };
        let of_user_id = row
            .of_user_id
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        Self {
            id: row.id,
            of_user_id,
            username: row.handle,
            display_name: row.name,
            avatar_url: row.avatar_url,
            current_balance: row.current_balance,
            pending_balance: row.pending_balance,
            last_synced_at: row.last_synced_at,
            partition_id,
            fans_count: row.fans_count,
        }
    }
}

pub fn utc_now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Minimum valid dropper timestamp: 2026-11-26 00:00:00 America/Caracas (2026-11-26T04:00:00Z).
pub fn dropper_cutoff_unix() -> i64 {
    chrono::NaiveDate::from_ymd_opt(2026, 11, 26)
        .and_then(|d| d.and_hms_opt(4, 0, 0))
        .map(|dt| dt.and_utc().timestamp())
        .unwrap_or(0)
}

/// Minimum valid chatter timestamp: 2026-11-27 00:00:00 America/Caracas (2026-11-27T04:00:00Z).
pub fn chatter_cutoff_unix() -> i64 {
    chrono::NaiveDate::from_ymd_opt(2026, 11, 27)
        .and_then(|d| d.and_hms_opt(4, 0, 0))
        .map(|dt| dt.and_utc().timestamp())
        .unwrap_or(0)
}

pub fn unix_seconds(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|parsed| parsed.timestamp())
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(|naive| naive.and_utc().timestamp())
        })
        .or_else(|| parse_numeric_epoch_seconds(trimmed))
}

fn parse_numeric_epoch_seconds(text: &str) -> Option<i64> {
    let parsed = text.parse::<f64>().ok()?;
    if !parsed.is_finite() || parsed <= 0.0 {
        return None;
    }
    let seconds = if parsed > 100_000_000_000.0 {
        (parsed / 1000.0).floor() as i64
    } else {
        parsed.floor() as i64
    };
    if seconds > 946_684_800 && seconds < 4_102_444_800 {
        Some(seconds)
    } else {
        None
    }
}

pub fn normalize_timestamp_rfc3339(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some(parsed.with_timezone(&chrono::Utc).to_rfc3339());
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
        return Some(naive.and_utc().to_rfc3339());
    }
    let seconds = parse_numeric_epoch_seconds(trimmed)?;
    chrono::DateTime::<chrono::Utc>::from_timestamp(seconds, 0).map(|dt| dt.to_rfc3339())
}

fn next_partition_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let seq = PARTITION_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("of-{millis}-{}-{seq}", std::process::id())
}

#[derive(Default)]
struct ModelsCache {
    by_id: HashMap<String, Model>,
    ordered_ids: Vec<String>,
    list_fetched_at: Option<Instant>,
    balance_touched_at: HashMap<String, Instant>,
}

type ScriptsCacheEntry = (Instant, Vec<ScriptFolder>, Vec<ScriptItem>);
type SeenFanEntry = (FanUpsertOwned, u64, Instant);

pub struct SupabaseStore {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    session: RwLock<Option<SessionAuth>>,
    models_cache: RwLock<ModelsCache>,
    models_list_gate: tokio::sync::Mutex<()>,
    synced_session_fps: Mutex<HashMap<String, String>>,
    seen_fans: Mutex<HashMap<(String, String), SeenFanEntry>>,
    pending_fans: Mutex<HashMap<String, HashMap<String, FanUpsertOwned>>>,
    fans_flush_notify: tokio::sync::Notify,
    fans_epoch: AtomicU64,
    scripts_cache: RwLock<HashMap<String, ScriptsCacheEntry>>,
    seen_publications: Mutex<HashSet<(String, String, bool)>>,
    seen_arrivals: Mutex<HashSet<(String, String)>>,
    recorded_sale_keys: Mutex<HashSet<String>>,
}

impl SupabaseStore {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(25))
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(16)
            .build()
            .expect("HTTP client for Supabase");
        Self {
            client,
            base_url: SUPABASE_URL.trim_end_matches('/').to_owned(),
            api_key: SUPABASE_PUBLISHABLE_KEY.to_owned(),
            session: RwLock::new(None),
            models_cache: RwLock::new(ModelsCache::default()),
            models_list_gate: tokio::sync::Mutex::new(()),
            synced_session_fps: Mutex::new(HashMap::new()),
            seen_fans: Mutex::new(HashMap::new()),
            pending_fans: Mutex::new(HashMap::new()),
            fans_flush_notify: tokio::sync::Notify::new(),
            fans_epoch: AtomicU64::new(0),
            scripts_cache: RwLock::new(HashMap::new()),
            seen_publications: Mutex::new(HashSet::new()),
            seen_arrivals: Mutex::new(HashSet::new()),
            recorded_sale_keys: Mutex::new(HashSet::new()),
        }
    }

    /// Updates auth session and returns `true` if the authenticated user changed or logged out.
    pub fn set_session(
        &self,
        access_token: Option<String>,
        user_id: Option<String>,
        role: Option<String>,
    ) -> bool {
        let next_user = user_id.unwrap_or_default();
        let next_role = role.unwrap_or_default();
        let mut user_changed = false;
        {
            let mut slot = self
                .session
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            let prev_user = slot.as_ref().map(|auth| auth.user_id.as_str()).unwrap_or("");
            match access_token.filter(|token| !token.trim().is_empty()) {
                Some(token) => {
                    if prev_user != next_user {
                        user_changed = true;
                    }
                    *slot = Some(SessionAuth {
                        access_token: token,
                        user_id: next_user,
                        role: next_role,
                    });
                }
                None => {
                    if !prev_user.is_empty() {
                        user_changed = true;
                    }
                    *slot = None;
                }
            }
        }
        if user_changed {
            self.clear_caches();
        }
        user_changed
    }

    pub fn clear_caches(&self) {
        *self
            .models_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner()) = ModelsCache::default();
        self.synced_session_fps
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.fans_epoch.fetch_add(1, Ordering::SeqCst);
        self.pending_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.seen_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.scripts_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.seen_publications
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.seen_arrivals
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        self.recorded_sale_keys
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
    }

    pub fn cached_session_fp(&self, model_id: &str) -> Option<String> {
        self.synced_session_fps
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(model_id)
            .cloned()
    }

    pub fn remember_session_fp(&self, model_id: &str, fingerprint: &str) {
        if fingerprint.trim().is_empty() {
            return;
        }
        self.synced_session_fps
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(model_id.to_owned(), fingerprint.to_owned());
    }

    pub fn forget_session_fp(&self, model_id: &str) {
        self.synced_session_fps
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(model_id);
    }

    pub fn invalidate_scripts_cache(&self) {
        self.scripts_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
    }

    pub fn has_session(&self) -> bool {
        self.session
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .is_some()
    }

    pub async fn activity_io(&self, model: &str, actor: &str, events: Value, keys: Value) -> Result<Value, DbError> {
        let request = self.request(Method::POST, "rpc/cf_activity_io")?;
        if self.active_user_id().as_deref() != Some(actor) {
            return Err(DbError::Auth);
        }
        self.send_json(request.json(&json!({
            "p_model": model, "p_events": events, "p_keys": keys
        }))).await
    }

    pub fn active_dropper_id(&self) -> Option<String> {
        let slot = self
            .session
            .read()
            .unwrap_or_else(|poison| poison.into_inner());
        let auth = slot.as_ref()?;
        if auth.role == "dropper" && !auth.user_id.trim().is_empty() {
            Some(auth.user_id.clone())
        } else {
            None
        }
    }

    pub fn active_chatter_id(&self) -> Option<String> {
        let slot = self
            .session
            .read()
            .unwrap_or_else(|poison| poison.into_inner());
        let auth = slot.as_ref()?;
        if auth.role == "chatter" && !auth.user_id.trim().is_empty() {
            Some(auth.user_id.clone())
        } else {
            None
        }
    }

    fn token(&self) -> Result<String, DbError> {
        self.session
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .map(|auth| auth.access_token.clone())
            .ok_or(DbError::Auth)
    }

    fn request(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder, DbError> {
        let token = self.token()?;
        let url = format!("{}/rest/v1/{}", self.base_url, path.trim_start_matches('/'));
        Ok(self
            .client
            .request(method, url)
            .header("apikey", &self.api_key)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json"))
    }

    async fn send_json<T: for<'de> Deserialize<'de>>(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> Result<T, DbError> {
        let response = builder
            .send()
            .await
            .map_err(|err| DbError::Http(format!("error de red con Supabase: {err}")))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| DbError::Http(format!("error leyendo respuesta de Supabase: {err}")))?;
        if !status.is_success() {
            return Err(parse_postgrest_error(status.as_u16(), &text));
        }
        serde_json::from_str(&text)
            .map_err(|err| DbError::Http(format!("respuesta JSON inesperada de Supabase: {err}")))
    }

    async fn send_empty(&self, builder: reqwest::RequestBuilder) -> Result<(), DbError> {
        let response = builder
            .send()
            .await
            .map_err(|err| DbError::Http(format!("error de red con Supabase: {err}")))?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            return Err(parse_postgrest_error(status.as_u16(), &text));
        }
        Ok(())
    }

    fn cache_put_model(&self, model: Model, invalidate_list: bool) {
        let mut cache = self
            .models_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        cache.by_id.insert(model.id.clone(), model);
        if invalidate_list {
            cache.list_fetched_at = None;
        }
    }

    fn read_cached_models_list(&self) -> Option<Vec<Model>> {
        let cache = self
            .models_cache
            .read()
            .unwrap_or_else(|poison| poison.into_inner());
        let fetched_at = cache.list_fetched_at?;
        if fetched_at.elapsed() >= MODELS_LIST_TTL {
            return None;
        }
        let cached: Vec<Model> = cache
            .ordered_ids
            .iter()
            .filter_map(|id| cache.by_id.get(id).cloned())
            .collect();
        if cached.len() == cache.ordered_ids.len() {
            Some(cached)
        } else {
            None
        }
    }

    pub async fn list_models(&self) -> Result<Vec<Model>, DbError> {
        if let Some(cached) = self.read_cached_models_list() {
            return Ok(cached);
        }
        let _guard = self.models_list_gate.lock().await;
        if let Some(cached) = self.read_cached_models_list() {
            return Ok(cached);
        }

        let req = self.request(Method::GET, "models")?.query(&[
            (
                "select",
                "id,of_user_id,handle,name,avatar_url,current_balance,pending_balance,last_synced_at,partition_id,fans_count",
            ),
            ("order", "name.asc,handle.asc,id.asc"),
        ]);
        let rows: Vec<RemoteModelRow> = self.send_json(req).await?;
        let models: Vec<Model> = rows.into_iter().map(Model::from).collect();
        {
            let mut cache = self
                .models_cache
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            let next_ids: HashSet<String> = models.iter().map(|m| m.id.clone()).collect();
            cache.by_id.retain(|id, _| next_ids.contains(id));
            cache.ordered_ids = models.iter().map(|m| m.id.clone()).collect();
            for model in &models {
                cache.by_id.insert(model.id.clone(), model.clone());
            }
            cache.list_fetched_at = Some(Instant::now());
        }
        Ok(models)
    }

    pub async fn get_model(&self, id: &str) -> Result<Model, DbError> {
        if let Some(cached) = self.cached_model(id) {
            return Ok(cached);
        }
        self.fetch_model_uncached(id).await
    }

    pub fn cached_model(&self, id: &str) -> Option<Model> {
        self.models_cache
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .by_id
            .get(id)
            .cloned()
    }

    pub async fn fetch_model_uncached(&self, id: &str) -> Result<Model, DbError> {
        let id_eq = format!("eq.{id}");
        let req = self.request(Method::GET, "models")?.query(&[
            (
                "select",
                "id,of_user_id,handle,name,avatar_url,current_balance,pending_balance,last_synced_at,partition_id,fans_count",
            ),
            ("id", id_eq.as_str()),
            ("limit", "1"),
        ]);
        let mut rows: Vec<RemoteModelRow> = self.send_json(req).await?;
        let model = rows
            .pop()
            .map(Model::from)
            .ok_or_else(|| DbError::NotFound(format!("no existe la modelo {id}")))?;
        self.cache_put_model(model.clone(), false);
        Ok(model)
    }

    pub fn cached_model_ids(&self) -> Vec<String> {
        self.models_cache
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .ordered_ids
            .clone()
    }

    pub fn invalidate_model_list(&self) {
        self.models_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .list_fetched_at = None;
    }

    pub async fn fetch_model_session(&self, id: &str) -> Result<RemoteSession, DbError> {
        let req = self
            .request(Method::POST, "rpc/get_model_session")?
            .json(&json!({ "p_model_id": id }));
        let session: Value = self.send_json(req).await?;
        let cookies = session
            .get("cookies")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();
        let fingerprint = session
            .get("cookies_fp")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_owned();
        let local_storage = session
            .get("local_storage")
            .and_then(|value| value.as_object())
            .map(|map| {
                map.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        let user_agent = session
            .get("user_agent")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_owned();
        if !fingerprint.is_empty() && !cookies.is_empty() {
            self.remember_session_fp(id, &fingerprint);
        }
        Ok(RemoteSession {
            cookies,
            fingerprint,
            local_storage,
            user_agent,
        })
    }

    pub async fn save_model_cookies(
        &self,
        id: &str,
        cookies: &[Value],
        fingerprint: &str,
        local_storage: &HashMap<String, String>,
        user_agent: &str,
    ) -> Result<(), DbError> {
        if !fingerprint.trim().is_empty()
            && self.cached_session_fp(id).as_deref() == Some(fingerprint)
        {
            return Ok(());
        }
        let req = self
            .request(Method::POST, "rpc/save_model_cookies")?
            .json(&json!({
                "p_model_id": id,
                "p_cookies": cookies,
                "p_fingerprint": fingerprint,
                "p_local_storage": local_storage,
                "p_user_agent": user_agent,
            }));
        self.send_empty(req).await?;
        self.remember_session_fp(id, fingerprint);
        Ok(())
    }

    pub async fn create_model_partition(&self) -> Result<Model, DbError> {
        let partition_id = next_partition_id();
        let external_key = format!("partition:{partition_id}");
        let body = json!({
            "name": "",
            "handle": "",
            "partition_id": partition_id,
            "external_key": external_key,
            "session_data": { "partition_id": partition_id }
        });
        let req = self
            .request(Method::POST, "models")?
            .header("Prefer", "return=representation")
            .query(&[(
                "select",
                "id,of_user_id,handle,name,avatar_url,current_balance,pending_balance,last_synced_at,partition_id,fans_count",
            )])
            .json(&body);
        let mut rows: Vec<RemoteModelRow> = self.send_json(req).await?;
        let created = rows
            .pop()
            .map(Model::from)
            .ok_or_else(|| DbError::Http("Supabase no devolvió la modelo creada".to_owned()))?;
        self.cache_put_model(created.clone(), true);
        Ok(created)
    }

    pub async fn find_reusable_empty_model(
        &self,
        open_model_ids: &[String],
    ) -> Result<Option<Model>, DbError> {
        let models = self.list_models().await?;
        Ok(models.into_iter().rev().find(|model| {
            model.of_user_id.is_none()
                && model.username.trim().is_empty()
                && model.display_name.trim().is_empty()
                && !open_model_ids.iter().any(|open| open == &model.id)
        }))
    }

    pub async fn delete_model(&self, id: &str) -> Result<(), DbError> {
        let id_eq = format!("eq.{id}");
        let req = self
            .request(Method::DELETE, "models")?
            .query(&[("id", id_eq.as_str())]);
        self.send_empty(req).await?;
        let mut cache = self
            .models_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        cache.by_id.remove(id);
        cache.ordered_ids.retain(|item| item != id);
        cache.list_fetched_at = None;
        drop(cache);
        self.forget_session_fp(id);
        self.pending_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(id);
        self.seen_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .retain(|(mid, _), _| mid != id);
        self.invalidate_scripts_cache();
        Ok(())
    }

    pub async fn save_onlyfans_profile(
        &self,
        model_id: &str,
        of_user_id: &str,
        username: &str,
        display_name: &str,
        avatar_url: Option<&str>,
        fans_count: Option<i64>,
    ) -> Result<(Model, bool), DbError> {
        let of_user_id = of_user_id.trim();
        if of_user_id.is_empty() {
            return Err(DbError::Invalid(
                "OnlyFans no devolvió el id de la cuenta".to_owned(),
            ));
        }

        // Fast skip if the cached model already has identical profile fields and was synced recently.
        if let Some(cached) = self
            .models_cache
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .by_id
            .get(model_id)
            .cloned()
        {
            let same_user = cached.of_user_id.as_deref() == Some(of_user_id);
            let same_handle = username.trim().is_empty() || cached.username == username.trim();
            let same_name =
                display_name.trim().is_empty() || cached.display_name == display_name.trim();
            let same_avatar = avatar_url
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .is_none_or(|u| cached.avatar_url.as_deref() == Some(u));
            let same_fans = fans_count
                .map(|v| v.max(0))
                .is_none_or(|v| cached.fans_count == Some(v));
            if same_user && same_handle && same_name && same_avatar && same_fans {
                return Ok((cached, false));
            }
        }

        let of_eq = format!("eq.{of_user_id}");
        let id_neq = format!("neq.{model_id}");
        let check = self.request(Method::GET, "models")?.query(&[
            ("select", "id"),
            ("of_user_id", of_eq.as_str()),
            ("id", id_neq.as_str()),
            ("limit", "1"),
        ]);
        let owners: Vec<Value> = self.send_json(check).await?;
        if !owners.is_empty() {
            return Err(DbError::Invalid(
                "esa cuenta de OnlyFans ya está agregada".to_owned(),
            ));
        }

        let mut patch = serde_json::Map::new();
        patch.insert("of_user_id".to_owned(), json!(of_user_id));
        if !username.trim().is_empty() {
            patch.insert("handle".to_owned(), json!(username.trim()));
        }
        if !display_name.trim().is_empty() {
            patch.insert("name".to_owned(), json!(display_name.trim()));
        }
        if let Some(url) = avatar_url.map(str::trim).filter(|url| !url.is_empty()) {
            patch.insert("avatar_url".to_owned(), json!(url));
        }
        if let Some(fans) = fans_count {
            patch.insert("fans_count".to_owned(), json!(fans.max(0)));
        }
        patch.insert("last_synced_at".to_owned(), json!(utc_now()));

        let id_filter = format!("eq.{model_id}");
        let req = self
            .request(Method::PATCH, "models")?
            .header("Prefer", "return=representation")
            .query(&[
                ("id", id_filter.as_str()),
                (
                    "select",
                    "id,of_user_id,handle,name,avatar_url,current_balance,pending_balance,last_synced_at,partition_id,fans_count",
                ),
            ])
            .json(&Value::Object(patch));
        let mut rows: Vec<RemoteModelRow> = self.send_json(req).await?;
        let updated = rows
            .pop()
            .map(Model::from)
            .ok_or_else(|| DbError::NotFound(format!("no existe la modelo {model_id}")))?;
        self.cache_put_model(updated.clone(), true);
        Ok((updated, true))
    }

    pub async fn adopt_partition_into_existing_model(
        &self,
        placeholder_id: &str,
        of_user_id: &str,
        username: &str,
        display_name: &str,
        avatar_url: Option<&str>,
    ) -> Result<Option<(Model, String)>, DbError> {
        let req = self
            .request(Method::POST, "rpc/adopt_model_partition")?
            .json(&json!({
                "p_placeholder_id": placeholder_id,
                "p_of_user_id": of_user_id.trim(),
                "p_username": username.trim(),
                "p_display_name": display_name.trim(),
                "p_avatar_url": avatar_url,
            }));
        let value: Value = self.send_json(req).await?;
        if value.is_null() {
            return Ok(None);
        }
        let Some(model_val) = value.get("model") else {
            return Ok(None);
        };
        let row: RemoteModelRow = serde_json::from_value(model_val.clone())
            .map_err(|err| DbError::Http(err.to_string()))?;
        let old_partition = value
            .get("old_partition")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let adopted = Model::from(row);
        {
            let mut cache = self
                .models_cache
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            cache.by_id.remove(placeholder_id);
            cache.ordered_ids.retain(|id| id != placeholder_id);
            cache.by_id.insert(adopted.id.clone(), adopted.clone());
            cache.list_fetched_at = None;
        }
        Ok(Some((adopted, old_partition)))
    }

    pub async fn save_onlyfans_balances(
        &self,
        model_id: &str,
        current: Option<f64>,
        pending: Option<f64>,
    ) -> Result<bool, DbError> {
        let cur_clean = current.filter(|v| v.is_finite()).map(round2);
        let pend_clean = pending.filter(|v| v.is_finite()).map(round2);
        if cur_clean.is_none() && pend_clean.is_none() {
            return Ok(false);
        }

        {
            let cache = self
                .models_cache
                .read()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(existing) = cache.by_id.get(model_id) {
                let same_cur = cur_clean.is_none_or(|v| (existing.current_balance - v).abs() < 0.005);
                let same_pend =
                    pend_clean.is_none_or(|v| (existing.pending_balance - v).abs() < 0.005);
                let recently_touched = cache
                    .balance_touched_at
                    .get(model_id)
                    .is_some_and(|t| t.elapsed() < BALANCE_TOUCH_INTERVAL);
                if same_cur && same_pend && recently_touched {
                    return Ok(false);
                }
            }
        }

        let now = utc_now();
        let mut patch = serde_json::Map::new();
        if let Some(value) = cur_clean {
            patch.insert("current_balance".to_owned(), json!(value));
        }
        if let Some(value) = pend_clean {
            patch.insert("pending_balance".to_owned(), json!(value));
        }
        patch.insert("last_synced_at".to_owned(), json!(now));
        let id_eq = format!("eq.{model_id}");
        let req = self
            .request(Method::PATCH, "models")?
            .header("Prefer", "return=minimal")
            .query(&[("id", id_eq.as_str())])
            .json(&Value::Object(patch));
        self.send_empty(req).await?;

        let mut changed = false;
        let mut cache = self
            .models_cache
            .write()
            .unwrap_or_else(|poison| poison.into_inner());
        cache
            .balance_touched_at
            .insert(model_id.to_owned(), Instant::now());
        if let Some(existing) = cache.by_id.get_mut(model_id) {
            if let Some(v) = cur_clean {
                if (existing.current_balance - v).abs() >= 0.005 {
                    changed = true;
                }
                existing.current_balance = v;
            }
            if let Some(v) = pend_clean {
                if (existing.pending_balance - v).abs() >= 0.005 {
                    changed = true;
                }
                existing.pending_balance = v;
            }
            existing.last_synced_at = Some(now);
        } else {
            changed = true;
            cache.list_fetched_at = None;
        }
        Ok(changed)
    }

    pub async fn record_publications_batch(
        &self,
        model_id: &str,
        items: &[(String, String)],
        author_user_id: Option<&str>,
    ) -> Result<bool, DbError> {
        if items.is_empty() {
            return Ok(false);
        }
        let min_unix = dropper_cutoff_unix();
        let has_author = author_user_id.is_some_and(|a| !a.trim().is_empty());
        let mut pending = Vec::new();
        {
            let mut seen = self
                .seen_publications
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            for (post_id, created_at) in items {
                let clean_id = post_id.trim();
                if clean_id.is_empty() {
                    continue;
                }
                let already = seen.contains(&(model_id.to_owned(), clean_id.to_owned(), true))
                    || (!has_author
                        && seen.contains(&(model_id.to_owned(), clean_id.to_owned(), false)));
                if !already {
                    let norm = normalize_timestamp_rfc3339(created_at).unwrap_or_else(utc_now);
                    if unix_seconds(&norm).is_some_and(|ts| ts < min_unix) {
                        seen.insert((model_id.to_owned(), clean_id.to_owned(), true));
                        continue;
                    }
                    pending.push((clean_id.to_owned(), norm));
                }
            }
        }
        if pending.is_empty() {
            return Ok(false);
        }

        let json_items: Vec<Value> = pending
            .iter()
            .map(|(post_id, created_at)| {
                json!({
                    "of_post_id": post_id,
                    "created_at": created_at,
                })
            })
            .collect();

        let batch_req = self
            .request(Method::POST, "rpc/record_publications_batch")?
            .json(&json!({
                "p_model_id": model_id,
                "p_items": json_items,
                "p_author_user_id": author_user_id,
            }));

        let changed = match self.send_json::<Value>(batch_req).await {
            Ok(val) => val.as_i64().unwrap_or(0) > 0 || val.as_bool().unwrap_or(false),
            Err(err) if is_missing_rpc(&err) => {
                let mut any = false;
                for (post_id, created_at) in &pending {
                    let req = self
                        .request(Method::POST, "rpc/record_publication")?
                        .json(&json!({
                            "p_model_id": model_id,
                            "p_of_post_id": post_id,
                            "p_created_at": created_at,
                            "p_author_user_id": author_user_id,
                        }));
                    if self
                        .send_json::<Value>(req)
                        .await
                        .map(|v| v.as_bool().unwrap_or(true))
                        .unwrap_or(false)
                    {
                        any = true;
                    }
                }
                any
            }
            Err(err) => return Err(err),
        };

        {
            let mut seen = self
                .seen_publications
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            for (post_id, _) in pending {
                seen.insert((model_id.to_owned(), post_id, has_author));
            }
        }
        Ok(changed)
    }

    pub async fn record_fan_arrivals_batch(
        &self,
        model_id: &str,
        items: &[(String, String)],
    ) -> Result<bool, DbError> {
        if items.is_empty() {
            return Ok(false);
        }
        let min_unix = dropper_cutoff_unix();
        let mut pending = Vec::new();
        let mut local_dedup = HashSet::new();
        {
            let mut seen = self
                .seen_arrivals
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            for (fan_id, arrived_at) in items {
                let clean_id = fan_id.trim();
                if clean_id.is_empty() || !local_dedup.insert(clean_id.to_owned()) {
                    continue;
                }
                if !seen.contains(&(model_id.to_owned(), clean_id.to_owned())) {
                    let Some(norm) = normalize_timestamp_rfc3339(arrived_at) else {
                        continue;
                    };
                    if unix_seconds(&norm).is_some_and(|ts| ts < min_unix) {
                        seen.insert((model_id.to_owned(), clean_id.to_owned()));
                        continue;
                    }
                    pending.push((clean_id.to_owned(), norm));
                }
            }
        }
        if pending.is_empty() {
            return Ok(false);
        }

        let json_items: Vec<Value> = pending
            .iter()
            .map(|(fan_id, arrived_at)| {
                json!({
                    "of_fan_id": fan_id,
                    "arrived_at": arrived_at,
                })
            })
            .collect();

        let batch_req = self
            .request(Method::POST, "rpc/record_fan_arrivals_batch")?
            .json(&json!({
                "p_model_id": model_id,
                "p_items": json_items,
            }));

        let inserted = match self.send_json::<Value>(batch_req).await {
            Ok(val) => val.as_i64().unwrap_or(0) > 0 || val.as_bool().unwrap_or(false),
            Err(err) if is_missing_rpc(&err) => {
                let mut any = false;
                for (fan_id, arrived_at) in &pending {
                    let req = self
                        .request(Method::POST, "rpc/record_fan_arrival")?
                        .json(&json!({
                            "p_model_id": model_id,
                            "p_of_fan_id": fan_id,
                            "p_arrived_at": arrived_at,
                        }));
                    if self
                        .send_json::<Value>(req)
                        .await
                        .map(|v| v.as_bool().unwrap_or(false))
                        .unwrap_or(false)
                    {
                        any = true;
                    }
                }
                any
            }
            Err(err) => return Err(err),
        };

        {
            let mut seen = self
                .seen_arrivals
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            for (fan_id, _) in pending {
                seen.insert((model_id.to_owned(), fan_id));
            }
        }
        Ok(inserted)
    }

    pub fn queue_fans_batch(&self, model_id: &str, fans: &[FanUpsertOwned]) {
        if fans.is_empty() || !self.has_session() {
            return;
        }
        let staged = self.prepare_changed_fans(model_id, fans);
        if staged.is_empty() {
            return;
        }
        let mut notify = false;
        {
            let mut pending = self
                .pending_fans
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            let total_existing: usize = pending.values().map(HashMap::len).sum();
            let was_empty = total_existing == 0;
            if total_existing > PENDING_FANS_MAX {
                pending.clear();
            }
            let by_fan = pending.entry(model_id.to_owned()).or_default();
            for (of_fan_id, _, fan, _) in staged {
                if let Some(existing) = by_fan.get_mut(&of_fan_id) {
                    merge_fan_upsert(existing, &fan);
                } else {
                    by_fan.insert(of_fan_id, fan);
                }
            }
            if was_empty && !pending.is_empty() {
                notify = true;
            }
        }
        if notify {
            self.fans_flush_notify.notify_one();
        }
    }

    pub async fn wait_for_pending_fans_flush(&self) {
        let has_pending = !self
            .pending_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .is_empty();
        if !has_pending {
            self.fans_flush_notify.notified().await;
        }
        tokio::time::sleep(FANS_FLUSH_INTERVAL).await;
    }

    pub async fn flush_pending_fans(&self) -> Vec<String> {
        let epoch = self.fans_epoch.load(Ordering::SeqCst);
        let drained = {
            let mut pending = self
                .pending_fans
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            std::mem::take(&mut *pending)
        };
        if drained.is_empty() || !self.has_session() {
            return Vec::new();
        }
        let mut revoked_models = Vec::new();
        for (model_id, by_fan) in drained {
            if self.fans_epoch.load(Ordering::SeqCst) != epoch {
                break;
            }
            let batch: Vec<FanUpsertOwned> = by_fan.into_values().collect();
            if let Err(err) = self.send_fans_batch(&model_id, &batch, epoch).await {
                if is_forbidden_error(&err) {
                    revoked_models.push(model_id);
                }
            }
        }
        revoked_models
    }

    fn prepare_changed_fans(
        &self,
        model_id: &str,
        fans: &[FanUpsertOwned],
    ) -> Vec<(String, u64, FanUpsertOwned, Value)> {
        let mut by_id: HashMap<String, FanUpsertOwned> = HashMap::with_capacity(fans.len());
        for fan in fans {
            let clean = fan.of_fan_id.trim();
            if clean.is_empty() {
                continue;
            }
            if let Some(existing) = by_id.get_mut(clean) {
                merge_fan_upsert(existing, fan);
            } else {
                let mut owned = fan.clone();
                owned.of_fan_id = clean.to_owned();
                owned.username = owned.username.trim().to_owned();
                by_id.insert(clean.to_owned(), owned);
            }
        }
        if by_id.is_empty() {
            return Vec::new();
        }

        let mut pending = Vec::with_capacity(by_id.len());
        let seen = self
            .seen_fans
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        for (of_fan_id, incoming) in by_id {
            let key = (model_id.to_owned(), of_fan_id.clone());
            let (merged, prev_match) = match seen.get(&key) {
                Some((prev_fan, prev_hash, seen_at)) if seen_at.elapsed() < SEEN_FANS_TTL => {
                    let mut next = prev_fan.clone();
                    merge_fan_upsert(&mut next, &incoming);
                    (next, Some(*prev_hash))
                }
                _ => (incoming, None),
            };
            let item = fan_json_item(&of_fan_id, &merged);
            let hash = hash_fan_item(&of_fan_id, &item);
            if prev_match == Some(hash) {
                continue;
            }
            pending.push((of_fan_id, hash, merged, item));
        }
        pending
    }

    pub async fn upsert_fans_batch(
        &self,
        model_id: &str,
        fans: &[FanUpsertOwned],
    ) -> Result<(), DbError> {
        let epoch = self.fans_epoch.load(Ordering::SeqCst);
        self.send_fans_batch(model_id, fans, epoch).await
    }

    async fn send_fans_batch(
        &self,
        model_id: &str,
        fans: &[FanUpsertOwned],
        epoch: u64,
    ) -> Result<(), DbError> {
        if fans.is_empty() {
            return Ok(());
        }
        let pending = self.prepare_changed_fans(model_id, fans);
        if pending.is_empty() {
            return Ok(());
        }

        for chunk in pending.chunks(200) {
            let chunk_items: Vec<&Value> = chunk.iter().map(|(_, _, _, item)| item).collect();
            let req = self
                .request(Method::POST, "rpc/upsert_fans_batch")?
                .json(&json!({
                    "p_model_id": model_id,
                    "p_items": chunk_items,
                }));
            match self.send_empty(req).await {
                Ok(()) => {
                    if self.fans_epoch.load(Ordering::SeqCst) == epoch {
                        let now = Instant::now();
                        let mut seen = self
                            .seen_fans
                            .lock()
                            .unwrap_or_else(|poison| poison.into_inner());
                        if seen.len() + chunk.len() > SEEN_FANS_MAX {
                            seen.retain(|_, (_, _, ts)| ts.elapsed() < SEEN_FANS_TTL);
                            if seen.len() + chunk.len() > SEEN_FANS_MAX {
                                seen.clear();
                            }
                        }
                        for (fan_id, hash, merged, _) in chunk {
                            seen.insert(
                                (model_id.to_owned(), fan_id.clone()),
                                (merged.clone(), *hash, now),
                            );
                        }
                    }
                }
                Err(err) if is_missing_rpc(&err) => {
                    let now_iso = utc_now();
                    let fallback_rows: Vec<Value> = pending
                        .iter()
                        .map(|(of_fan_id, _, fan, _)| {
                            json!({
                                "model_id": model_id,
                                "of_fan_id": of_fan_id,
                                "username": fan.username.trim(),
                                "sub_status": fan.sub_status,
                                "sub_cost": fan.sub_cost.filter(|v| v.is_finite()).map(round2),
                                "sub_duration": fan.sub_duration,
                                "auto_renewal": fan.auto_renewal,
                                "total_spend": fan.total_spend.filter(|v| v.is_finite()).map(round2).unwrap_or(0.0),
                                "ppv_total": fan.messages_summ.filter(|v| v.is_finite()).map(round2).unwrap_or(0.0),
                                "tip_total": fan.tips_summ.filter(|v| v.is_finite()).map(round2).unwrap_or(0.0),
                                "official_spend": fan.official_spend,
                                "last_spend_at": fan.last_spend_at.as_deref().and_then(normalize_timestamp_rfc3339),
                                "highest_spend": fan.highest_spend.filter(|v| v.is_finite()).map(round2).unwrap_or(0.0),
                                "lists_json": FanLists {
                                    fans: fan.lists.clone(),
                                    following: Vec::new(),
                                },
                                "updated_at": now_iso,
                            })
                        })
                        .collect();
                    for fb_chunk in fallback_rows.chunks(200) {
                        let fb_req = self
                            .request(Method::POST, "fans")?
                            .header("Prefer", "resolution=merge-duplicates,return=minimal")
                            .query(&[("on_conflict", "model_id,of_fan_id")])
                            .json(&fb_chunk);
                        self.send_empty(fb_req).await?;
                    }
                    if self.fans_epoch.load(Ordering::SeqCst) == epoch {
                        let inserted_at = Instant::now();
                        let mut seen = self
                            .seen_fans
                            .lock()
                            .unwrap_or_else(|poison| poison.into_inner());
                        if seen.len() + pending.len() > SEEN_FANS_MAX {
                            seen.clear();
                        }
                        for (fan_id, hash, merged, _) in &pending {
                            seen.insert(
                                (model_id.to_owned(), fan_id.clone()),
                                (merged.clone(), *hash, inserted_at),
                            );
                        }
                    }
                    break;
                }
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    pub async fn refresh_fan_spend_peaks(&self, model_id: &str) -> Result<(), DbError> {
        let req = self
            .request(Method::POST, "rpc/refresh_fan_spend_peaks")?
            .json(&json!({ "p_model_id": model_id }));
        match self.send_empty(req).await {
            Ok(()) => Ok(()),
            Err(err) if is_missing_rpc(&err) => Ok(()),
            Err(err) => Err(err),
        }
    }

    pub async fn delete_chart_span(
        &self,
        model_id: &str,
        kind: &str,
        start_unix: i64,
        end_unix: i64,
    ) -> Result<(), DbError> {
        let Some(start_iso) = chrono::DateTime::<chrono::Utc>::from_timestamp(start_unix, 0)
            .map(|dt| dt.to_rfc3339())
        else {
            return Ok(());
        };
        let Some(end_iso) = chrono::DateTime::<chrono::Utc>::from_timestamp(end_unix, 0)
            .map(|dt| dt.to_rfc3339())
        else {
            return Ok(());
        };
        let req = self
            .request(Method::DELETE, "model_transactions")?
            .query(&[
                ("model_id", format!("eq.{model_id}")),
                ("type", format!("eq.{kind}")),
                ("of_transaction_id", format!("like.chart:{model_id}:*")),
                ("created_at", format!("gte.{start_iso}")),
                ("created_at", format!("lt.{end_iso}")),
            ]);
        self.send_empty(req).await
    }

    pub async fn upsert_earnings_with_new(
        &self,
        model_id: &str,
        drafts: &[EarningDraft],
    ) -> Result<(EarningStats, Vec<EarningDraft>), DbError> {
        if drafts.is_empty() {
            return Ok((EarningStats { upserted: 0, linked: 0 }, Vec::new()));
        }
        let mut unique = Vec::new();
        let mut seen = HashSet::new();
        for draft in drafts {
            let tx_id = draft.of_transaction_id.trim();
            if tx_id.is_empty() || !seen.insert(tx_id.to_owned()) {
                continue;
            }
            unique.push(draft.clone());
        }
        if unique.is_empty() {
            return Ok((EarningStats { upserted: 0, linked: 0 }, Vec::new()));
        }

        let mut payload = Vec::with_capacity(unique.len());
        for draft in &unique {
            let created_at =
                normalize_timestamp_rfc3339(&draft.created_at).unwrap_or_else(utc_now);
            payload.push(json!({
                "of_transaction_id": draft.of_transaction_id,
                "model_id": model_id,
                "of_fan_id": draft.fan_of_id,
                "fan_username": draft.fan_username,
                "type": draft.kind.as_str(),
                "gross_amount": round2(draft.gross_amount),
                "net_amount": round2(draft.net_amount),
                "created_at": created_at,
            }));
        }

        let mut inserted_ids = HashSet::new();
        let mut used_fallback = false;
        for chunk in payload.chunks(250) {
            let rpc_req = self
                .request(Method::POST, "rpc/upsert_model_transactions_batch")?
                .json(&json!({
                    "p_model_id": model_id,
                    "p_items": chunk,
                }));
            match self.send_json::<Vec<Value>>(rpc_req).await {
                Ok(rows) => {
                    for row in rows {
                        if let Some(id) = row.get("of_transaction_id").and_then(Value::as_str) {
                            inserted_ids.insert(id.to_owned());
                        }
                    }
                }
                Err(err) if is_missing_rpc(&err) => {
                    used_fallback = true;
                    break;
                }
                Err(err) => return Err(err),
            }
        }

        let newly_inserted: Vec<EarningDraft> = if used_fallback {
            let has_non_chart = unique
                .iter()
                .any(|item| !item.of_transaction_id.starts_with("chart:"));
            let mut existing_ids = HashSet::new();
            if has_non_chart {
                let non_chart: Vec<&EarningDraft> = unique
                    .iter()
                    .filter(|item| !item.of_transaction_id.starts_with("chart:"))
                    .collect();
                for chunk in non_chart.chunks(100) {
                    let filter_list = chunk
                        .iter()
                        .map(|item| format!("\"{}\"", item.of_transaction_id.replace('"', "")))
                        .collect::<Vec<_>>()
                        .join(",");
                    let req = self.request(Method::GET, "model_transactions")?.query(&[
                        ("select", "of_transaction_id".to_owned()),
                        ("of_transaction_id", format!("in.({filter_list})")),
                    ]);
                    let rows: Vec<Value> = self.send_json(req).await?;
                    for row in rows {
                        if let Some(id) = row.get("of_transaction_id").and_then(Value::as_str) {
                            existing_ids.insert(id.to_owned());
                        }
                    }
                }
            }
            for chunk in payload.chunks(250) {
                let req = self
                    .request(Method::POST, "model_transactions")?
                    .header("Prefer", "resolution=merge-duplicates,return=minimal")
                    .query(&[("on_conflict", "of_transaction_id")])
                    .json(&chunk);
                self.send_empty(req).await?;
            }
            unique
                .iter()
                .filter(|draft| {
                    !draft.of_transaction_id.starts_with("chart:")
                        && !existing_ids.contains(&draft.of_transaction_id)
                })
                .cloned()
                .collect()
        } else {
            unique
                .iter()
                .filter(|draft| inserted_ids.contains(&draft.of_transaction_id))
                .cloned()
                .collect()
        };

        if unique.iter().any(|item| {
            item.fan_of_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty())
        }) {
            let _ = self.refresh_fan_spend_peaks(model_id).await;
        }

        Ok((
            EarningStats {
                upserted: unique.len() as u64,
                linked: newly_inserted.len() as u64,
            },
            newly_inserted,
        ))
    }

    pub async fn insert_chat_tips_batch(
        &self,
        model_id: &str,
        tips: &[(String, String, f64, String)],
    ) -> Result<HashSet<String>, DbError> {
        if tips.is_empty() {
            return Ok(HashSet::new());
        }
        let mut seen = HashSet::new();
        let mut payload = Vec::with_capacity(tips.len());
        for (of_fan_id, of_message_id, amount, created_at) in tips {
            if !seen.insert(of_message_id.clone()) {
                continue;
            }
            let created_norm = normalize_timestamp_rfc3339(created_at).unwrap_or_else(utc_now);
            payload.push(json!({
                "model_id": model_id,
                "of_fan_id": of_fan_id,
                "of_message_id": of_message_id,
                "amount": round2(*amount),
                "created_at": created_norm,
            }));
        }
        let req = self
            .request(Method::POST, "chat_tips")?
            .header("Prefer", "resolution=ignore-duplicates,return=representation")
            .query(&[
                ("on_conflict", "model_id,of_message_id"),
                ("select", "of_message_id"),
            ])
            .json(&payload);
        let rows: Vec<Value> = self.send_json(req).await?;
        let mut inserted = HashSet::new();
        for row in rows {
            if let Some(id) = row.get("of_message_id").and_then(Value::as_str) {
                inserted.insert(id.to_owned());
            }
        }
        let _ = self.refresh_fan_spend_peaks(model_id).await;
        Ok(inserted)
    }

    pub async fn upsert_ppv_timeline_batch(
        &self,
        model_id: &str,
        items: &[(String, String, f64, bool, String)],
    ) -> Result<HashMap<String, PpvUpsertResult>, DbError> {
        if items.is_empty() {
            return Ok(HashMap::new());
        }
        let mut dedup: HashMap<String, &(String, String, f64, bool, String)> =
            HashMap::with_capacity(items.len());
        for item in items {
            dedup.insert(item.1.clone(), item);
        }

        let rpc_items: Vec<Value> = dedup
            .iter()
            .map(|(msg_id, (fan_id, _, price, purchased, created_at))| {
                let created_norm = normalize_timestamp_rfc3339(created_at).unwrap_or_else(utc_now);
                json!({
                    "of_fan_id": fan_id,
                    "of_message_id": msg_id,
                    "price": round2(*price),
                    "purchased": *purchased,
                    "created_at": created_norm,
                })
            })
            .collect();

        let mut results = HashMap::with_capacity(dedup.len());
        let mut used_fallback = false;
        for chunk in rpc_items.chunks(200) {
            let rpc_req = self
                .request(Method::POST, "rpc/upsert_ppv_timeline_batch")?
                .json(&json!({
                    "p_model_id": model_id,
                    "p_items": chunk,
                }));
            match self.send_json::<Vec<Value>>(rpc_req).await {
                Ok(rows) => {
                    for row in rows {
                        if let Some(msg_id) = row.get("of_message_id").and_then(Value::as_str) {
                            let existed = row
                                .get("existed")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let prev_purchased = row
                                .get("prev_purchased")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            results.insert(
                                msg_id.to_owned(),
                                PpvUpsertResult {
                                    existed,
                                    prev_purchased,
                                },
                            );
                        }
                    }
                }
                Err(err) if is_missing_rpc(&err) => {
                    used_fallback = true;
                    break;
                }
                Err(err) => return Err(err),
            }
        }

        if used_fallback {
            results.clear();
            let msg_ids: Vec<&String> = dedup.keys().collect();
            let mut existing_map: HashMap<String, bool> = HashMap::new();
            for chunk in msg_ids.chunks(100) {
                let filter_list = chunk
                    .iter()
                    .map(|id| format!("\"{}\"", id.replace('"', "")))
                    .collect::<Vec<_>>()
                    .join(",");
                let check = self.request(Method::GET, "ppv_timeline")?.query(&[
                    ("select", "of_message_id,purchased".to_owned()),
                    ("model_id", format!("eq.{model_id}")),
                    ("of_message_id", format!("in.({filter_list})")),
                ]);
                let rows: Vec<Value> = self.send_json(check).await?;
                for row in rows {
                    if let Some(msg_id) = row.get("of_message_id").and_then(Value::as_str) {
                        let prev_purchased = row
                            .get("purchased")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        existing_map.insert(msg_id.to_owned(), prev_purchased);
                    }
                }
            }

            let mut payload = Vec::with_capacity(dedup.len());
            for (msg_id, (fan_id, _, price, purchased, created_at)) in &dedup {
                let prev = existing_map.get(msg_id).copied();
                let existed = prev.is_some();
                let prev_purchased = prev.unwrap_or(false);
                let next_purchased = prev_purchased || *purchased;
                let created_norm = normalize_timestamp_rfc3339(created_at).unwrap_or_else(utc_now);
                payload.push(json!({
                    "model_id": model_id,
                    "of_fan_id": fan_id,
                    "of_message_id": msg_id,
                    "price": round2(*price),
                    "purchased": next_purchased,
                    "created_at": created_norm,
                }));
                results.insert(
                    msg_id.clone(),
                    PpvUpsertResult {
                        existed,
                        prev_purchased,
                    },
                );
            }

            for chunk in payload.chunks(200) {
                let req = self
                    .request(Method::POST, "ppv_timeline")?
                    .header("Prefer", "resolution=merge-duplicates,return=minimal")
                    .query(&[("on_conflict", "model_id,of_message_id")])
                    .json(&chunk);
                self.send_empty(req).await?;
            }
        }
        let _ = self.refresh_fan_spend_peaks(model_id).await;

        Ok(results)
    }

    pub async fn record_employee_sale(
        &self,
        external_key: &str,
        fan_platform_id: &str,
        amount_gross: f64,
        amount_net: f64,
        category: &str,
        recorded_at: &str,
        source_id: &str,
        timezone: &str,
    ) -> Result<(), DbError> {
        if self.active_chatter_id().is_none() {
            return Ok(());
        }
        if external_key.trim().is_empty() || source_id.trim().is_empty() {
            return Ok(());
        }
        if unix_seconds(recorded_at).is_some_and(|ts| ts < chatter_cutoff_unix()) {
            return Ok(());
        }
        {
            let seen = self
                .recorded_sale_keys
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if seen.contains(source_id) {
                return Ok(());
            }
        }
        let req = self
            .request(Method::POST, "rpc/record_sale")?
            .json(&json!({
                "p_external_key": external_key,
                "p_fan_platform_id": fan_platform_id,
                "p_amount_gross": round2(amount_gross),
                "p_amount_net": round2(amount_net),
                "p_category": category,
                "p_recorded_at": recorded_at,
                "p_source_id": source_id,
                "p_timezone": if timezone.trim().is_empty() {
                    "America/Caracas"
                } else {
                    timezone.trim()
                },
            }));
        match self.send_json::<Value>(req).await {
            Ok(_) => {
                self.recorded_sale_keys
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .insert(source_id.to_owned());
                Ok(())
            }
            Err(err) if sale_record_suppressed(&err) => Ok(()),
            Err(err) => Err(err),
        }
    }

    pub fn is_manager_session(&self) -> bool {
        self.session
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|auth| {
                let role = auth.role.trim().to_ascii_lowercase();
                role == "owner" || role == "admin"
            })
    }

    pub fn can_manage_scripts(&self) -> bool {
        self.session
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|auth| {
                let role = auth.role.trim().to_ascii_lowercase();
                role == "owner" || role == "admin" || role == "chatter"
            })
    }

    pub fn active_user_id(&self) -> Option<String> {
        self.session
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .map(|auth| auth.user_id.trim().to_owned())
            .filter(|id| !id.is_empty())
    }

    pub async fn list_script_sends(
        &self,
        model_id: &str,
        fan_platform_id: &str,
    ) -> Result<Vec<String>, DbError> {
        let mid = model_id.trim();
        let fan_id = fan_platform_id.trim().trim_start_matches(['u', 'U']);
        if mid.is_empty() || fan_id.is_empty() {
            return Ok(Vec::new());
        }
        let sends_req = self.request(Method::GET, "script_sends")?.query(&[
            ("select", "script_id"),
            ("model_id", &format!("eq.{mid}")),
            ("fan_platform_id", &format!("eq.{fan_id}")),
        ]);
        let rows: Vec<ScriptSendRow> = self.send_json(sends_req).await?;
        Ok(rows.into_iter().map(|row| row.script_id).collect())
    }

    pub async fn list_scripts_bundle(
        &self,
        model_id: Option<&str>,
        fan_platform_id: Option<&str>,
    ) -> Result<ScriptsBundle, DbError> {
        let model_filter = model_id.map(str::trim).filter(|value| !value.is_empty());
        let cache_key = model_filter.unwrap_or("__all__").to_owned();

        let cached_pair = self
            .scripts_cache
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(&cache_key)
            .and_then(|(fetched_at, folders, scripts)| {
                if fetched_at.elapsed() < SCRIPTS_CACHE_TTL {
                    Some((folders.clone(), scripts.clone()))
                } else {
                    None
                }
            });

        let (folders, scripts) = if let Some(pair) = cached_pair {
            pair
        } else {
            let mut folders_req = self.request(Method::GET, "script_folders")?.query(&[
                ("select", "id,name,model_id,position,created_at,updated_at"),
                ("order", "position.asc,created_at.asc"),
            ]);
            if let Some(mid) = model_filter {
                folders_req = folders_req
                    .query(&[("or", format!("(model_id.is.null,model_id.eq.{mid})"))]);
            }
            let folders: Vec<ScriptFolder> = self.send_json(folders_req).await?;

            let scripts: Vec<ScriptItem> = if let Some(mid) = model_filter {
                if folders.is_empty() {
                    Vec::new()
                } else {
                    let folder_list = folders
                        .iter()
                        .map(|f| format!("\"{}\"", f.id.replace('"', "")))
                        .collect::<Vec<_>>()
                        .join(",");
                    let scripts_req = self.request(Method::GET, "scripts")?.query(&[
                        (
                            "select",
                            "id,folder_id,model_id,title,body,price,media_items,position,created_at,updated_at"
                                .to_owned(),
                        ),
                        ("order", "position.asc,created_at.asc".to_owned()),
                        ("folder_id", format!("in.({folder_list})")),
                        ("or", format!("(model_id.is.null,model_id.eq.{mid})")),
                    ]);
                    let filtered_scripts: Vec<ScriptItem> = self.send_json(scripts_req).await?;
                    filtered_scripts
                        .into_iter()
                        .filter(|item| {
                            if !item.media_items.is_empty() {
                                item.model_id.as_deref() == Some(mid)
                            } else {
                                item.model_id.is_none() || item.model_id.as_deref() == Some(mid)
                            }
                        })
                        .collect()
                }
            } else {
                let scripts_req = self.request(Method::GET, "scripts")?.query(&[
                    (
                        "select",
                        "id,folder_id,model_id,title,body,price,media_items,position,created_at,updated_at",
                    ),
                    ("order", "position.asc,created_at.asc"),
                ]);
                self.send_json(scripts_req).await?
            };

            self.scripts_cache
                .write()
                .unwrap_or_else(|poison| poison.into_inner())
                .insert(cache_key, (Instant::now(), folders.clone(), scripts.clone()));
            (folders, scripts)
        };

        let mut sent_script_ids = Vec::new();
        if let (Some(mid), Some(fan_id)) = (
            model_filter,
            fan_platform_id
                .map(|value| value.trim().trim_start_matches(['u', 'U']))
                .filter(|value| !value.is_empty()),
        ) {
            if let Ok(ids) = self.list_script_sends(mid, fan_id).await {
                sent_script_ids = ids;
            }
        }

        Ok(ScriptsBundle {
            folders,
            scripts,
            sent_script_ids,
            can_manage: self.can_manage_scripts(),
        })
    }

    pub async fn create_script_folder(
        &self,
        name: &str,
        model_id: Option<&str>,
    ) -> Result<ScriptFolder, DbError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(DbError::Invalid("El nombre de la carpeta es obligatorio".to_owned()));
        }
        let clean_model = model_id.map(str::trim).filter(|value| !value.is_empty());
        let mut payload = json!({
            "name": trimmed,
            "model_id": clean_model,
            "updated_at": utc_now(),
        });
        if let Some(uid) = self.active_user_id() {
            payload["created_by"] = json!(uid);
        }
        let req = self
            .request(Method::POST, "script_folders")?
            .header("Prefer", "return=representation")
            .query(&[("select", "id,name,model_id,position,created_at,updated_at")])
            .json(&payload);
        let rows: Vec<ScriptFolder> = self.send_json(req).await?;
        let created = rows
            .into_iter()
            .next()
            .ok_or_else(|| DbError::Http("No se pudo crear la carpeta".to_owned()))?;
        self.invalidate_scripts_cache();
        Ok(created)
    }

    pub async fn update_script_folder(
        &self,
        id: &str,
        name: &str,
        model_id: Option<&str>,
    ) -> Result<ScriptFolder, DbError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(DbError::Invalid("El nombre de la carpeta es obligatorio".to_owned()));
        }
        let clean_model = model_id.map(str::trim).filter(|value| !value.is_empty());
        let req = self
            .request(Method::PATCH, "script_folders")?
            .query(&[
                ("id", format!("eq.{}", id.trim())),
                ("select", "id,name,model_id,position,created_at,updated_at".to_owned()),
            ])
            .header("Prefer", "return=representation")
            .json(&json!({
                "name": trimmed,
                "model_id": clean_model,
                "updated_at": utc_now(),
            }));
        let rows: Vec<ScriptFolder> = self.send_json(req).await?;
        let updated = rows
            .into_iter()
            .next()
            .ok_or_else(|| DbError::NotFound("Carpeta no encontrada".to_owned()))?;
        self.invalidate_scripts_cache();
        Ok(updated)
    }

    pub async fn delete_script_folder(&self, id: &str) -> Result<(), DbError> {
        let req = self
            .request(Method::DELETE, "script_folders")?
            .query(&[("id", &format!("eq.{}", id.trim()))]);
        self.send_empty(req).await?;
        self.invalidate_scripts_cache();
        Ok(())
    }

    async fn get_script_folder(&self, id: &str) -> Result<Option<ScriptFolder>, DbError> {
        let req = self
            .request(Method::GET, "script_folders")?
            .query(&[
                ("select", "id,name,model_id,position,created_at,updated_at"),
                ("id", &format!("eq.{}", id.trim())),
                ("limit", "1"),
            ]);
        let rows: Vec<ScriptFolder> = self.send_json(req).await?;
        Ok(rows.into_iter().next())
    }

    pub async fn get_script_item(&self, id: &str) -> Result<Option<ScriptItem>, DbError> {
        let req = self.request(Method::GET, "scripts")?.query(&[
            ("select", "id,folder_id,model_id,title,body,price,media_items,position,created_at,updated_at"),
            ("id", &format!("eq.{}", id.trim())),
            ("limit", "1"),
        ]);
        let rows: Vec<ScriptItem> = self.send_json(req).await?;
        Ok(rows.into_iter().next())
    }

    fn normalize_script_media(media_items: Vec<ScriptMediaItem>) -> Vec<ScriptMediaItem> {
        let mut seen = HashSet::new();
        let mut clean = Vec::new();
        for item in media_items {
            let id = item.id.trim().to_owned();
            if id.is_empty() || !id.chars().all(|ch| ch.is_ascii_digit()) {
                continue;
            }
            if !seen.insert(id.clone()) {
                continue;
            }
            let kind = match item.kind.trim().to_ascii_lowercase().as_str() {
                "video" => "video".to_owned(),
                "gif" => "gif".to_owned(),
                _ => "photo".to_owned(),
            };
            let thumb_url = item
                .thumb_url
                .map(|url| url.trim().to_owned())
                .filter(|url| url.starts_with("https://"));
            clean.push(ScriptMediaItem {
                id,
                kind,
                thumb_url,
            });
            if clean.len() >= 30 {
                break;
            }
        }
        clean
    }

    fn normalize_script_price(price: Option<f64>) -> Result<Option<f64>, DbError> {
        match price {
            None => Ok(None),
            Some(value) if !value.is_finite() || value < 0.0 => {
                Err(DbError::Invalid("El precio debe ser un número válido".to_owned()))
            }
            Some(value) if value == 0.0 => Ok(None),
            Some(value) => {
                let rounded = (value * 100.0).round() / 100.0;
                if rounded < 3.99 {
                    return Err(DbError::Invalid(
                        "El precio mínimo PPV es $3.99 (o déjalo vacío para enviarlo gratis)".to_owned(),
                    ));
                }
                Ok(Some(rounded))
            }
        }
    }

    async fn resolve_script_model(
        &self,
        folder_id: &str,
        requested_model_id: Option<&str>,
        has_media: bool,
    ) -> Result<Option<String>, DbError> {
        let clean_model = requested_model_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        let folder = self
            .get_script_folder(folder_id)
            .await?
            .ok_or_else(|| DbError::NotFound("Carpeta no encontrada".to_owned()))?;
        let folder_model = folder
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);

        let effective = match (folder_model, clean_model) {
            (Some(fm), Some(cm)) if fm != cm => {
                return Err(DbError::Invalid(
                    "La carpeta seleccionada pertenece a otra modelo".to_owned(),
                ));
            }
            (Some(fm), _) => Some(fm),
            (None, Some(cm)) => Some(cm),
            (None, None) => None,
        };

        if has_media && effective.is_none() {
            return Err(DbError::Invalid(
                "Los scripts con fotos o videos del vault deben asignarse a una modelo específica".to_owned(),
            ));
        }

        Ok(effective)
    }

    pub async fn create_script_item(
        &self,
        folder_id: &str,
        title: &str,
        body: &str,
        model_id: Option<&str>,
        price: Option<f64>,
        media_items: Vec<ScriptMediaItem>,
    ) -> Result<ScriptItem, DbError> {
        let clean_folder = folder_id.trim();
        let clean_title = title.trim();
        let clean_body = body.trim();
        let clean_media = Self::normalize_script_media(media_items);
        let clean_price = Self::normalize_script_price(price)?;
        if clean_folder.is_empty() {
            return Err(DbError::Invalid("Selecciona una carpeta".to_owned()));
        }
        if clean_title.is_empty() {
            return Err(DbError::Invalid("El título del script es obligatorio".to_owned()));
        }
        if clean_body.is_empty() && clean_media.is_empty() {
            return Err(DbError::Invalid("Agrega un texto o al menos un archivo del vault".to_owned()));
        }
        if clean_price.is_some() && clean_media.is_empty() {
            return Err(DbError::Invalid("Para poner precio PPV debes seleccionar al menos una foto o video del vault".to_owned()));
        }
        let effective_model = self
            .resolve_script_model(clean_folder, model_id, !clean_media.is_empty())
            .await?;
        let mut payload = json!({
            "folder_id": clean_folder,
            "model_id": effective_model,
            "title": clean_title,
            "body": clean_body,
            "price": clean_price,
            "media_items": clean_media,
            "updated_at": utc_now(),
        });
        if let Some(uid) = self.active_user_id() {
            payload["created_by"] = json!(uid);
        }
        let req = self
            .request(Method::POST, "scripts")?
            .header("Prefer", "return=representation")
            .query(&[(
                "select",
                "id,folder_id,model_id,title,body,price,media_items,position,created_at,updated_at",
            )])
            .json(&payload);
        let rows: Vec<ScriptItem> = self.send_json(req).await?;
        let created = rows
            .into_iter()
            .next()
            .ok_or_else(|| DbError::Http("No se pudo crear el script".to_owned()))?;
        self.invalidate_scripts_cache();
        Ok(created)
    }

    pub async fn update_script_item(
        &self,
        id: &str,
        folder_id: &str,
        title: &str,
        body: &str,
        model_id: Option<&str>,
        price: Option<f64>,
        media_items: Vec<ScriptMediaItem>,
    ) -> Result<ScriptItem, DbError> {
        let clean_folder = folder_id.trim();
        let clean_title = title.trim();
        let clean_body = body.trim();
        let clean_media = Self::normalize_script_media(media_items);
        let clean_price = Self::normalize_script_price(price)?;
        if clean_folder.is_empty() || clean_title.is_empty() {
            return Err(DbError::Invalid("Carpeta y título son obligatorios".to_owned()));
        }
        if clean_body.is_empty() && clean_media.is_empty() {
            return Err(DbError::Invalid("Agrega un texto o al menos un archivo del vault".to_owned()));
        }
        if clean_price.is_some() && clean_media.is_empty() {
            return Err(DbError::Invalid("Para poner precio PPV debes seleccionar al menos una foto o video del vault".to_owned()));
        }
        let effective_model = self
            .resolve_script_model(clean_folder, model_id, !clean_media.is_empty())
            .await?;
        let req = self
            .request(Method::PATCH, "scripts")?
            .query(&[
                ("id", format!("eq.{}", id.trim())),
                (
                    "select",
                    "id,folder_id,model_id,title,body,price,media_items,position,created_at,updated_at"
                        .to_owned(),
                ),
            ])
            .header("Prefer", "return=representation")
            .json(&json!({
                "folder_id": clean_folder,
                "model_id": effective_model,
                "title": clean_title,
                "body": clean_body,
                "price": clean_price,
                "media_items": clean_media,
                "updated_at": utc_now(),
            }));
        let rows: Vec<ScriptItem> = self.send_json(req).await?;
        let updated = rows
            .into_iter()
            .next()
            .ok_or_else(|| DbError::NotFound("Script no encontrado".to_owned()))?;
        self.invalidate_scripts_cache();
        Ok(updated)
    }

    pub async fn delete_script_item(&self, id: &str) -> Result<(), DbError> {
        let req = self
            .request(Method::DELETE, "scripts")?
            .query(&[("id", &format!("eq.{}", id.trim()))]);
        self.send_empty(req).await?;
        self.invalidate_scripts_cache();
        Ok(())
    }

    pub async fn mark_script_sent(
        &self,
        script_id: &str,
        model_id: &str,
        fan_platform_id: &str,
    ) -> Result<(), DbError> {
        let clean_script = script_id.trim();
        let clean_model = model_id.trim();
        let clean_fan = fan_platform_id.trim().trim_start_matches(['u', 'U']);
        if clean_script.is_empty() || clean_model.is_empty() || clean_fan.is_empty() {
            return Ok(());
        }
        let mut payload = json!({
            "script_id": clean_script,
            "model_id": clean_model,
            "fan_platform_id": clean_fan,
            "sent_at": utc_now(),
        });
        if let Some(uid) = self.active_user_id() {
            payload["sent_by"] = json!(uid);
        }
        let req = self
            .request(Method::POST, "script_sends")?
            .query(&[("on_conflict", "script_id,model_id,fan_platform_id")])
            .header("Prefer", "resolution=merge-duplicates,return=minimal")
            .json(&payload);
        self.send_empty(req).await
    }
}

fn sale_record_suppressed(err: &DbError) -> bool {
    match err {
        DbError::Auth => true,
        DbError::Http(message) | DbError::Invalid(message) => {
            let lower = message.to_ascii_lowercase();
            lower.contains("turno activo")
                || lower.contains("fuera del horario del turno")
                || lower.contains("no asignado")
                || lower.contains("not allowed")
                || lower.contains("droppers no registran")
                || lower.contains("solo los chatters")
        }
        DbError::NotFound(_) => false,
    }
}

pub fn is_forbidden_error(err: &DbError) -> bool {
    match err {
        DbError::Http(msg) | DbError::Invalid(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("not allowed")
                || lower.contains("forbidden")
                || lower.contains("cuenta no disponible")
        }
        _ => false,
    }
}

fn is_missing_rpc(err: &DbError) -> bool {
    match err {
        DbError::Http(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("could not find the function")
                || lower.contains("pgrst202")
                || lower.contains("404")
        }
        _ => false,
    }
}

fn merge_fan_upsert(base: &mut FanUpsertOwned, incoming: &FanUpsertOwned) {
    let incoming_user = incoming.username.trim();
    if !incoming_user.is_empty() {
        base.username = incoming_user.to_owned();
    }
    if incoming.sub_status.is_some() {
        base.sub_status = incoming.sub_status.clone();
    }
    if let Some(cost) = incoming.sub_cost.filter(|v| v.is_finite()) {
        base.sub_cost = Some(cost);
    }
    if incoming.sub_duration.is_some() {
        base.sub_duration = incoming.sub_duration.clone();
    }
    if incoming.auto_renewal.is_some() {
        base.auto_renewal = incoming.auto_renewal;
    }
    if incoming.official_spend {
        let next = incoming.total_spend.filter(|v| v.is_finite()).unwrap_or(0.0);
        let prev = base.total_spend.filter(|v| v.is_finite()).unwrap_or(0.0);
        base.total_spend = Some(prev.max(next));
        base.official_spend = true;
    } else if !base.official_spend {
        if let Some(next) = incoming.total_spend.filter(|v| v.is_finite() && *v > 0.0) {
            base.total_spend = Some(next);
        }
    }
    if let Some(v) = incoming.messages_summ.filter(|v| v.is_finite() && *v > 0.0) {
        base.messages_summ = Some(v);
    }
    if let Some(v) = incoming.tips_summ.filter(|v| v.is_finite() && *v > 0.0) {
        base.tips_summ = Some(v);
    }
    if incoming.last_spend_at.is_some() {
        base.last_spend_at = incoming.last_spend_at.clone();
    }
    if let Some(v) = incoming.highest_spend.filter(|v| v.is_finite()) {
        base.highest_spend = Some(
            base.highest_spend
                .filter(|prev| prev.is_finite())
                .map_or(v, |prev| prev.max(v)),
        );
    }
    if !incoming.lists.is_empty() {
        base.lists = incoming.lists.clone();
    }
}

fn fan_json_item(of_fan_id: &str, fan: &FanUpsertOwned) -> Value {
    let lists_json = if fan.lists.is_empty() {
        Value::Null
    } else {
        json!(FanLists {
            fans: fan.lists.clone(),
            following: Vec::new(),
        })
    };
    json!({
        "of_fan_id": of_fan_id,
        "username": fan.username.trim(),
        "sub_status": fan.sub_status,
        "sub_cost": fan.sub_cost.filter(|v| v.is_finite()).map(round2),
        "sub_duration": fan.sub_duration,
        "auto_renewal": fan.auto_renewal,
        "total_spend": fan.total_spend.filter(|v| v.is_finite()).map(round2),
        "ppv_total": fan.messages_summ.filter(|v| v.is_finite()).map(round2),
        "tip_total": fan.tips_summ.filter(|v| v.is_finite()).map(round2),
        "official_spend": fan.official_spend,
        "last_spend_at": fan.last_spend_at.as_deref().and_then(normalize_timestamp_rfc3339),
        "highest_spend": fan.highest_spend.filter(|v| v.is_finite()).map(round2),
        "lists_json": lists_json,
    })
}

fn hash_fan_item(of_fan_id: &str, item: &Value) -> u64 {
    let mut hasher = DefaultHasher::new();
    if let Ok(encoded) = serde_json::to_string(item) {
        encoded.hash(&mut hasher);
    } else {
        of_fan_id.hash(&mut hasher);
    }
    hasher.finish()
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn parse_postgrest_error(status: u16, body: &str) -> DbError {
    if status == 401 {
        return DbError::Auth;
    }
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(message) = value.get("message").and_then(Value::as_str) {
            if !message.trim().is_empty() {
                return DbError::Http(message.trim().to_owned());
            }
        }
    }
    DbError::Http(format!("Supabase respondió {status}"))
}

fn de_f64<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(match value {
        Value::Number(num) => num.as_f64().unwrap_or(0.0),
        Value::String(text) => text.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_rfc3339_sql_and_unix_epoch_timestamps() {
        assert_eq!(
            normalize_timestamp_rfc3339("2026-11-26T06:36:52+00:00").as_deref(),
            Some("2026-11-26T06:36:52+00:00")
        );
        assert_eq!(
            normalize_timestamp_rfc3339("2026-11-26 06:36:52").as_deref(),
            Some("2026-11-26T06:36:52+00:00")
        );
        let precise = normalize_timestamp_rfc3339("1795588612.000000").unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(&precise).is_ok());
        assert_eq!(unix_seconds("1795588612.000000"), Some(1795588612));
    }

    #[test]
    fn merge_fan_upsert_ignores_partial_empty_updates() {
        let full = FanUpsertOwned {
            of_fan_id: "123".to_owned(),
            username: "fan_a".to_owned(),
            sub_status: Some("active".to_owned()),
            sub_cost: Some(9.99),
            sub_duration: Some("1 month".to_owned()),
            auto_renewal: Some(true),
            total_spend: Some(50.0),
            lists: vec![FanListItem {
                name: "VIP".to_owned(),
                checked: true,
            }],
            messages_summ: Some(30.0),
            tips_summ: Some(20.0),
            official_spend: true,
            last_spend_at: Some("2026-12-18T12:00:00Z".to_owned()),
            highest_spend: Some(25.0),
        };
        let before = hash_fan_item("123", &fan_json_item("123", &full));
        let partial = FanUpsertOwned {
            of_fan_id: "123".to_owned(),
            username: String::new(),
            sub_status: None,
            sub_cost: None,
            sub_duration: None,
            auto_renewal: None,
            total_spend: Some(10.0),
            lists: Vec::new(),
            messages_summ: None,
            tips_summ: None,
            official_spend: false,
            last_spend_at: None,
            highest_spend: Some(5.0),
        };
        let mut merged = full.clone();
        merge_fan_upsert(&mut merged, &partial);
        let after = hash_fan_item("123", &fan_json_item("123", &merged));
        assert_eq!(before, after);
        assert_eq!(merged.username, "fan_a");
        assert_eq!(merged.total_spend, Some(50.0));
        assert_eq!(merged.lists.len(), 1);
    }
}
