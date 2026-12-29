use tauri::{AppHandle, Emitter, State};

use crate::notifications::{IncomingNotifEvent, NotifEngine, NotifSource, StoredNotification};
use crate::of_api;
use crate::saved_accounts::{SavedAccountCredentials, SavedAccountSummary, SavedAccountsStore};
use crate::sessions::{self, MessageBarPlacement, ModelAccount, SyncBus, SyncReport};
use crate::supabase::{ScriptFolder, ScriptItem, ScriptMediaItem, ScriptsBundle, SupabaseStore};
use crate::vault::{
    self, VaultDownloadFile, VaultDownloadReport, VaultPage, ViewerDownloadRequest,
    ViewerDownloadResult,
};

#[tauri::command]
pub fn list_saved_accounts(
    store: State<'_, SavedAccountsStore>,
) -> Result<Vec<SavedAccountSummary>, String> {
    store.list()
}

#[tauri::command]
pub fn save_account_credentials(
    store: State<'_, SavedAccountsStore>,
    id: String,
    username: String,
    full_name: String,
    role: String,
    password: String,
) -> Result<(), String> {
    store.save(id, username, full_name, role, password)
}

#[tauri::command]
pub fn get_saved_account_credentials(
    store: State<'_, SavedAccountsStore>,
    id: String,
) -> Result<Option<SavedAccountCredentials>, String> {
    store.get_credentials(&id)
}

#[tauri::command]
pub fn remove_saved_account(
    store: State<'_, SavedAccountsStore>,
    id: String,
) -> Result<(), String> {
    store.remove(&id)
}

#[tauri::command]
pub fn set_supabase_session(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    notif_engine: State<'_, NotifEngine>,
    access_token: Option<String>,
    user_id: Option<String>,
    role: Option<String>,
) {
    let had_session = store.has_session();
    let has_next = access_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty());
    let user_changed = store.set_session(access_token, user_id, role);
    if !has_next || user_changed {
        notif_engine.reset_all_states();
        sessions::revoke_all_model_access_sync(&app);
    }
    if has_next && (!had_session || user_changed) {
        sessions::start_background_monitors(app);
    }
}

#[tauri::command]
pub async fn get_models(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
) -> Result<Vec<ModelAccount>, String> {
    sessions::list_accounts(&app, &store).await
}

#[tauri::command]
pub async fn refresh_models(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    force: Option<bool>,
) -> Result<Vec<ModelAccount>, String> {
    let mut previous = sessions::all_tracked_model_ids(&app);
    for id in store.cached_model_ids() {
        if !previous.contains(&id) {
            previous.push(id);
        }
    }
    if force.unwrap_or(true) {
        store.invalidate_model_list();
    }
    let accounts = sessions::list_accounts(&app, &store).await?;
    let next: Vec<String> = accounts.iter().map(|account| account.model.id.clone()).collect();
    for removed in previous.iter().filter(|id| !next.contains(id)) {
        sessions::revoke_model_access(&app, removed).await;
    }
    for account in &accounts {
        if account.model.of_user_id.is_some() && !previous.contains(&account.model.id) {
            sessions::schedule_background_monitor(&app, account.model.id.clone());
        }
    }
    if previous != next {
        let _ = app.emit("models-changed", ());
    }
    Ok(accounts)
}

#[tauri::command]
pub fn set_app_theme(app: AppHandle, dark: bool) {
    sessions::apply_app_theme(&app, dark);
}

#[tauri::command]
pub async fn open_model_session(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: Option<String>,
) -> Result<ModelAccount, String> {
    let account = sessions::open_model_session(&app, &store, model_id).await?;
    let _ = app.emit("models-changed", ());
    Ok(account)
}

#[tauri::command]
pub async fn open_messages(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
    fan_id: Option<String>,
) -> Result<(), String> {
    sessions::open_messages(&app, &store, &model_id, fan_id.as_deref()).await
}

#[tauri::command]
pub async fn get_message_tabs(app: AppHandle) -> Result<sessions::MessageTabsState, String> {
    Ok(sessions::get_message_tabs(&app).await)
}

#[tauri::command]
pub async fn set_message_bar_placement(
    app: AppHandle,
    placement: MessageBarPlacement,
) -> Result<sessions::MessageTabsState, String> {
    sessions::set_message_bar_placement(&app, placement).await
}

#[tauri::command]
pub async fn set_insights_open(
    app: AppHandle,
    open: bool,
) -> Result<sessions::MessageTabsState, String> {
    sessions::set_insights_open(&app, open).await
}

#[tauri::command]
pub async fn set_notifications_open(
    app: AppHandle,
    open: bool,
) -> Result<sessions::MessageTabsState, String> {
    sessions::set_notifications_open(&app, open).await
}

#[tauri::command]
pub fn set_emoji_picker_open(
    app: AppHandle,
    open: bool,
    toggle: Option<bool>,
    model_id: Option<String>,
    anchor_x: Option<f64>,
    anchor_y: Option<f64>,
) -> Result<bool, String> {
    sessions::set_emoji_picker_open(
        &app,
        open,
        toggle.unwrap_or(false),
        model_id,
        anchor_x,
        anchor_y,
    )
}

#[tauri::command]
pub fn insert_chat_emoji(app: AppHandle, emoji: String) -> Result<(), String> {
    sessions::insert_chat_emoji(&app, &emoji)
}

#[tauri::command]
pub async fn activity_io(
    app: AppHandle,
    webview: tauri::Webview,
    store: State<'_, SupabaseStore>,
    model_id: String,
    actor: Option<String>,
    events: Vec<serde_json::Value>,
    keys: Vec<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if !sessions::capture_window_matches(webview.label(), &model_id)
        || events.len() > 100 || keys.len() > 100 {
        return Err("Solicitud de actividad inválida".into());
    }
    let user = store.active_user_id().ok_or("Sin sesión")?;
    if actor.is_none() && events.is_empty() && keys.is_empty() {
        return Ok(serde_json::Value::String(user));
    }
    if actor.as_deref() != Some(user.as_str()) {
        return Err("La sesión cambió".into());
    }
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    store.activity_io(&effective_model_id, &user,
        serde_json::Value::Array(events), serde_json::Value::Array(keys))
        .await
        .map_err(|err| {
            if crate::supabase::is_forbidden_error(&err) {
                let app_bg = app.clone();
                let failed_model = effective_model_id.clone();
                tauri::async_runtime::spawn(async move {
                    use tauri::Manager;
                    let Some(bg_store) = app_bg.try_state::<SupabaseStore>() else {
                        return;
                    };
                    bg_store.invalidate_model_list();
                    if let Ok(allowed_models) = bg_store.list_models().await {
                        let allowed: std::collections::HashSet<String> =
                            allowed_models.into_iter().map(|m| m.id).collect();
                        let mut revoked_any = false;
                        for tracked_id in sessions::all_tracked_model_ids(&app_bg) {
                            if !allowed.contains(&tracked_id)
                                && !allowed.contains(&sessions::resolve_model_alias(&tracked_id))
                            {
                                sessions::revoke_model_access(&app_bg, &tracked_id).await;
                                revoked_any = true;
                            }
                        }
                        if !allowed.contains(&failed_model) {
                            sessions::revoke_model_access(&app_bg, &failed_model).await;
                            revoked_any = true;
                        }
                        if revoked_any {
                            let _ = app_bg.emit("models-changed", ());
                        }
                    }
                });
            }
            err.to_string()
        })
}

#[tauri::command]
pub fn ingest_of_notification_batch(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
    model_id: String,
    source: NotifSource,
    items: Option<Vec<IncomingNotifEvent>>,
    events: Option<Vec<IncomingNotifEvent>>,
) -> Result<usize, String> {
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    let batch = items.or(events).unwrap_or_default();
    Ok(notif_engine.process_incoming_batch(&app, &effective_model_id, source, batch))
}

#[tauri::command]
pub fn get_notifications_muted(notif_engine: State<'_, NotifEngine>) -> bool {
    notif_engine.alerts_muted()
}

#[tauri::command]
pub fn set_notifications_muted(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
    muted: bool,
) -> Result<bool, String> {
    let stored = notif_engine.set_alerts_muted(muted)?;
    let _ = app.emit("cf-notifications-muted", stored);
    Ok(stored)
}

#[tauri::command]
pub fn toggle_mute_fan(
    notif_engine: State<'_, NotifEngine>,
    model_id: String,
    fan_id: String,
) -> Result<bool, String> {
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    notif_engine.toggle_mute_fan(&effective_model_id, &fan_id)
}

#[tauri::command]
pub fn get_muted_fans(
    notif_engine: State<'_, NotifEngine>,
    model_id: String,
) -> Result<Vec<String>, String> {
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    Ok(notif_engine.get_muted_fans(&effective_model_id))
}

#[tauri::command]
pub fn reset_model_notif_state(
    notif_engine: State<'_, NotifEngine>,
    model_id: String,
) -> Result<(), String> {
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    notif_engine.reset_model_state(&effective_model_id);
    Ok(())
}

#[tauri::command]
pub fn get_notification_logs(
    notif_engine: State<'_, NotifEngine>,
    max_lines: Option<usize>,
) -> Result<String, String> {
    notif_engine.read_logs(max_lines)
}

#[tauri::command]
pub fn get_notification_log_path(
    notif_engine: State<'_, NotifEngine>,
) -> Result<String, String> {
    Ok(notif_engine.log_path())
}

#[tauri::command]
pub fn get_recent_notifications(
    notif_engine: State<'_, NotifEngine>,
) -> Result<Vec<StoredNotification>, String> {
    Ok(notif_engine.get_recent_notifications())
}

#[tauri::command]
pub fn mark_notification_read(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
    id: String,
) -> Result<Vec<StoredNotification>, String> {
    let snapshot = notif_engine.mark_notification_read(&id);
    let _ = app.emit("cf-notifications-updated", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn mark_all_notifications_read(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
) -> Result<Vec<StoredNotification>, String> {
    let snapshot = notif_engine.mark_all_notifications_read();
    let _ = app.emit("cf-notifications-updated", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn clear_recent_notifications(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
) -> Result<Vec<StoredNotification>, String> {
    let snapshot = notif_engine.clear_recent_notifications();
    let _ = app.emit("cf-notifications-updated", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn select_message_tab(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
) -> Result<(), String> {
    sessions::select_message_tab(&app, &store, &model_id).await
}

#[tauri::command]
pub async fn close_message_tab(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
) -> Result<(), String> {
    sessions::close_message_tab(&app, Some(&store), &model_id).await
}

#[tauri::command]
pub async fn delete_model(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    id: String,
) -> Result<(), String> {
    sessions::delete_model_session(&app, &store, &id).await
}

#[tauri::command]
pub async fn sync_model_data(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    bus: State<'_, SyncBus>,
    id: String,
) -> Result<SyncReport, String> {
    sessions::sync_model_data(&app, &store, &bus, &id).await
}

#[tauri::command]
pub fn fan_selected(
    app: AppHandle,
    notif_engine: State<'_, NotifEngine>,
    model_id: String,
    of_fan_id: String,
) -> Result<(), String> {
    let effective_model_id = sessions::resolve_model_alias(&model_id);
    if let Some(snapshot) = notif_engine.mark_fan_notifications_read(&effective_model_id, &of_fan_id)
    {
        let _ = app.emit("cf-notifications-updated", &snapshot);
    }
    app.emit(
        "fan-selected",
        serde_json::json!({ "modelId": effective_model_id, "ofFanId": of_fan_id }),
    )
    .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn list_vault_media(
    app: AppHandle,
    model_id: String,
    offset: u32,
    kind: String,
) -> Result<VaultPage, String> {
    vault::list_vault_media(&app, &model_id, offset, &kind).await
}

#[tauri::command]
pub async fn download_vault_media(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
    files: Vec<VaultDownloadFile>,
) -> Result<VaultDownloadReport, String> {
    vault::download_vault_media(&app, &store, &model_id, files).await
}

#[tauri::command]
pub fn can_download_media(store: State<'_, SupabaseStore>) -> bool {
    store.is_manager_session()
}

#[tauri::command]
pub async fn download_viewer_media(
    store: State<'_, SupabaseStore>,
    file: ViewerDownloadRequest,
) -> Result<ViewerDownloadResult, String> {
    vault::download_viewer_media(&store, file).await
}

#[tauri::command]
pub async fn prepare_for_update(app: AppHandle) {
    sessions::prepare_for_update(&app).await;
}

#[tauri::command]
pub async fn list_script_sends(
    store: State<'_, SupabaseStore>,
    model_id: String,
    fan_platform_id: String,
) -> Result<Vec<String>, String> {
    store
        .list_script_sends(&model_id, &fan_platform_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn list_scripts_bundle(
    store: State<'_, SupabaseStore>,
    model_id: Option<String>,
    fan_platform_id: Option<String>,
) -> Result<ScriptsBundle, String> {
    store
        .list_scripts_bundle(model_id.as_deref(), fan_platform_id.as_deref())
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn create_script_folder(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    name: String,
    model_id: Option<String>,
) -> Result<ScriptFolder, String> {
    let created = store
        .create_script_folder(&name, model_id.as_deref())
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(created)
}

#[tauri::command]
pub async fn update_script_folder(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    id: String,
    name: String,
    model_id: Option<String>,
) -> Result<ScriptFolder, String> {
    let updated = store
        .update_script_folder(&id, &name, model_id.as_deref())
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(updated)
}

#[tauri::command]
pub async fn delete_script_folder(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    id: String,
) -> Result<(), String> {
    store
        .delete_script_folder(&id)
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(())
}

#[tauri::command]
pub async fn create_script_item(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    folder_id: String,
    title: String,
    body: String,
    model_id: Option<String>,
    price: Option<f64>,
    media_items: Option<Vec<ScriptMediaItem>>,
) -> Result<ScriptItem, String> {
    let created = store
        .create_script_item(
            &folder_id,
            &title,
            &body,
            model_id.as_deref(),
            price,
            media_items.unwrap_or_default(),
        )
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(created)
}

#[tauri::command]
pub async fn update_script_item(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    id: String,
    folder_id: String,
    title: String,
    body: String,
    model_id: Option<String>,
    price: Option<f64>,
    media_items: Option<Vec<ScriptMediaItem>>,
) -> Result<ScriptItem, String> {
    let updated = store
        .update_script_item(
            &id,
            &folder_id,
            &title,
            &body,
            model_id.as_deref(),
            price,
            media_items.unwrap_or_default(),
        )
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(updated)
}

#[tauri::command]
pub async fn send_script_message(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
    fan_platform_id: String,
    script_id: Option<String>,
    text: String,
    price: Option<f64>,
    media_ids: Vec<String>,
) -> Result<(), String> {
    if let Some(sid) = script_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(Some(script)) = store.get_script_item(sid).await {
            if let Some(script_model) = script.model_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if script_model != model_id.trim() {
                    return Err("Este script pertenece a otra modelo y no puede enviarse en este chat".to_owned());
                }
            }
        }
    }
    let mut parsed_ids = Vec::with_capacity(media_ids.len());
    for raw in media_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let id = trimmed
            .parse::<u64>()
            .map_err(|_| format!("ID de media inválido: {trimmed}"))?;
        if !parsed_ids.contains(&id) {
            parsed_ids.push(id);
        }
    }
    of_api::send_chat_message(
        &app,
        &model_id,
        &fan_platform_id,
        &text,
        price,
        parsed_ids,
    )
    .await?;
    if let Some(sid) = script_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let _ = store.mark_script_sent(sid, &model_id, &fan_platform_id).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_script_item(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    id: String,
) -> Result<(), String> {
    store
        .delete_script_item(&id)
        .await
        .map_err(|err| err.to_string())?;
    let _ = app.emit("scripts-changed", ());
    sessions::refresh_scripts_overlays(&app);
    Ok(())
}

#[tauri::command]
pub async fn mark_script_sent(
    store: State<'_, SupabaseStore>,
    script_id: String,
    model_id: String,
    fan_platform_id: String,
) -> Result<(), String> {
    store
        .mark_script_sent(&script_id, &model_id, &fan_platform_id)
        .await
        .map_err(|err| err.to_string())
}
