use tauri::{AppHandle, Emitter, State, WebviewWindow};

use crate::notifications::{AppNotification, NotificationBus};
use crate::of_api;
use crate::sessions::{self, MessageBarPlacement, ModelAccount, SyncBus, SyncReport};
use crate::supabase::{ScriptFolder, ScriptItem, ScriptMediaItem, ScriptsBundle, SupabaseStore};
use crate::vault::{
    self, VaultDownloadFile, VaultDownloadReport, VaultPage, ViewerDownloadRequest,
    ViewerDownloadResult,
};

#[tauri::command]
pub fn set_supabase_session(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    notifications: State<'_, NotificationBus>,
    access_token: Option<String>,
    user_id: Option<String>,
    role: Option<String>,
) {
    let had_session = store.has_session();
    let has_next = access_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty());
    let user_changed = store.set_session(access_token, user_id, role);
    if user_changed {
        notifications.reset_caches();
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
) -> Result<Vec<ModelAccount>, String> {
    let previous = store.cached_model_ids();
    store.invalidate_model_list();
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
) -> Result<(), String> {
    sessions::open_messages(&app, &store, &model_id).await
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
pub async fn get_recent_notifications(
    store: State<'_, SupabaseStore>,
    notifications: State<'_, NotificationBus>,
) -> Result<Vec<AppNotification>, String> {
    notifications.recent(&store).await
}

#[tauri::command]
pub async fn clear_notifications(
    store: State<'_, SupabaseStore>,
    notifications: State<'_, NotificationBus>,
) -> Result<(), String> {
    notifications.clear_history(&store).await
}

#[tauri::command]
pub async fn dismiss_notification(
    store: State<'_, SupabaseStore>,
    notifications: State<'_, NotificationBus>,
    id: String,
) -> Result<(), String> {
    notifications.dismiss(&store, &id).await
}

#[tauri::command]
pub async fn open_incoming_chat(
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    model_id: String,
    of_fan_id: String,
) -> Result<(), String> {
    sessions::open_incoming_chat(&app, &store, &model_id, &of_fan_id).await
}

#[tauri::command]
pub fn set_notification_delivery(
    notifications: State<'_, NotificationBus>,
    messages_enabled: bool,
    sales_enabled: bool,
    os_push_enabled: bool,
) -> Result<(), String> {
    notifications.set_delivery(messages_enabled, sales_enabled, os_push_enabled);
    Ok(())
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
pub fn fan_selected(app: AppHandle, model_id: String, of_fan_id: String) -> Result<(), String> {
    sessions::note_viewing_fan(&model_id, &of_fan_id);
    app.emit(
        "fan-selected",
        serde_json::json!({ "modelId": model_id, "ofFanId": of_fan_id }),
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
pub async fn ingest_of_response(
    window: WebviewWindow,
    app: AppHandle,
    store: State<'_, SupabaseStore>,
    bus: State<'_, SyncBus>,
    model_id: String,
    url: String,
    status: u16,
    body: String,
) -> Result<(), String> {
    sessions::record_capture(
        &app,
        &store,
        &bus,
        window.label(),
        &model_id,
        &url,
        status,
        &body,
    )
    .await
}

#[tauri::command]
pub fn prepare_for_update(app: AppHandle) {
    sessions::shutdown_secondary_windows(&app);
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
