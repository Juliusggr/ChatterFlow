mod commands;
mod notif_logger;
mod notifications;
mod of_api;
mod online_fans;
mod saved_accounts;
mod sessions;
pub mod supabase;
mod sync;
mod vault;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let app_log_dir = app.path().app_log_dir()?;
            app.manage(supabase::SupabaseStore::new());
            app.manage(saved_accounts::SavedAccountsStore::new(app_data_dir.clone()));
            app.manage(sessions::SyncBus::new());
            app.manage(notifications::NotifEngine::new(app_data_dir, app_log_dir));
            sessions::warm_session_environment(app.handle());
            sessions::start_pending_fans_flusher(app.handle().clone());
            notifications::start_notification_poller(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    sessions::shutdown_secondary_windows(window.app_handle());
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_saved_accounts,
            commands::save_account_credentials,
            commands::get_saved_account_credentials,
            commands::remove_saved_account,
            commands::set_supabase_session,
            commands::get_models,
            commands::refresh_models,
            commands::set_app_theme,
            commands::open_model_session,
            commands::open_messages,
            online_fans::list_online_fans,
            online_fans::list_chat_presence,
            online_fans::open_fan_chat,
            commands::get_message_tabs,
            commands::set_message_bar_placement,
            commands::set_insights_open,
            commands::set_notifications_open,
            commands::set_emoji_picker_open,
            commands::insert_chat_emoji,
            commands::select_message_tab,
            commands::close_message_tab,
            commands::ingest_of_notification_batch,
            commands::activity_io,
            commands::get_notifications_muted,
            commands::set_notifications_muted,
            commands::toggle_mute_fan,
            commands::get_muted_fans,
            commands::reset_model_notif_state,
            commands::get_notification_logs,
            commands::get_notification_log_path,
            commands::get_recent_notifications,
            commands::mark_notification_read,
            commands::mark_all_notifications_read,
            commands::clear_recent_notifications,
            commands::fan_selected,
            commands::delete_model,
            commands::sync_model_data,
            of_api::of_api_bridge_reply,
            commands::list_vault_media,
            commands::download_vault_media,
            commands::can_download_media,
            commands::download_viewer_media,
            commands::prepare_for_update,
            commands::list_script_sends,
            commands::list_scripts_bundle,
            commands::create_script_folder,
            commands::update_script_folder,
            commands::delete_script_folder,
            commands::create_script_item,
            commands::update_script_item,
            commands::delete_script_item,
            commands::mark_script_sent,
            commands::send_script_message,
        ])
        .run(tauri::generate_context!())
        .expect("error while running CreatorFloww");
}
