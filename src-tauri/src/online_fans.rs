use crate::{sessions, supabase::SupabaseStore};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, Webview};

#[derive(Serialize, Deserialize, Debug)]
pub struct Fan {
    id: String,
    name: String,
    username: String,
    online: bool,
}

fn valid_id(id: &str) -> bool {
    (1..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) && id != "0"
}

#[tauri::command]
pub async fn list_chat_presence(
    app: AppHandle,
    webview: Webview,
    store: State<'_, SupabaseStore>,
    model_id: String,
) -> Result<Vec<Fan>, String> {
    let creator = check_panel(&app, &webview, &store, &model_id).await?;
    let chat = app
        .get_webview(&sessions::messages_of_label(&model_id))
        .ok_or("Abre Mensajes para esta cuenta.")?;
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    chat.eval_with_callback(include_str!("chat_presence.js"), move |raw| {
        let _ = tx.try_send(raw);
    })
    .map_err(|_| "No se pudo consultar la bandeja.")?;
    let raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
        .await
        .map_err(|_| "La bandeja no respondió.")?
        .ok_or("Se cerró la bandeja.")?;
    let mut rows: Vec<Fan> =
        serde_json::from_str(&raw).map_err(|_| "Abre la bandeja de mensajes en OnlyFans.")?;
    rows.retain(|fan| valid_id(&fan.id) && fan.id != creator);
    Ok(rows)
}

async fn check_panel(
    app: &AppHandle,
    view: &Webview,
    store: &SupabaseStore,
    model_id: &str,
) -> Result<String, String> {
    if view.label() != sessions::messages_insights_label(model_id)
        || store.active_user_id().is_none()
    {
        return Err("Panel de cuenta no autorizado.".into());
    }
    let tabs = sessions::get_message_tabs(app).await;
    if !tabs.insights_open || tabs.active_model_id.as_deref() != Some(model_id) {
        return Err("Abre el panel de la cuenta activa.".into());
    }
    store
        .get_model(&sessions::resolve_model_alias(model_id))
        .await
        .map_err(|_| "Cuenta no disponible.")?
        .of_user_id
        .ok_or_else(|| "Inicia sesión en la cuenta de OnlyFans.".into())
}

fn scans() -> &'static Mutex<HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

struct Scan(String);

impl Scan {
    fn start(model: String) -> Result<Self, String> {
        if !scans()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(model.clone())
        {
            return Err("Ya hay una consulta de fans en curso.".into());
        }
        Ok(Self(model))
    }
}

impl Drop for Scan {
    fn drop(&mut self) {
        scans()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SubscriberBatch {
    Failure { error: String },
    Page { fans: Vec<Fan>, next: Option<u32> },
}

#[tauri::command]
pub async fn list_online_fans(
    app: AppHandle,
    webview: Webview,
    store: State<'_, SupabaseStore>,
    model_id: String,
    on_page: tauri::ipc::Channel<Vec<Fan>>,
) -> Result<(), String> {
    let owner = check_panel(&app, &webview, &store, &model_id).await?;
    let actor = store.active_user_id().ok_or("Sin sesión")?;
    if !valid_id(&owner) {
        return Err("Cuenta de OnlyFans inválida.".into());
    }
    let account = sessions::resolve_model_alias(&model_id);
    let _scan = Scan::start(account.clone())?;
    let chat = app
        .get_webview(&sessions::messages_of_label(&model_id))
        .ok_or("Abre Mensajes para esta cuenta.")?;
    let mut seen = HashSet::new();
    let mut offset = 0;
    loop {
        let raw = crate::of_api::online_fans_page(&chat, &account, &owner, offset).await?;
        if store.active_user_id().as_ref() != Some(&actor)
            || check_panel(&app, &webview, &store, &model_id).await? != owner
        {
            return Err("Cambió la sesión de la cuenta.".into());
        }
        match serde_json::from_str::<SubscriberBatch>(&raw)
            .map_err(|_| "Respuesta de fans inválida.")?
        {
            SubscriberBatch::Failure { error } => {
                return Err(match error.as_str() {
                    "session" => {
                        "Comprueba la sesión de OnlyFans en Mensajes y vuelve a actualizar."
                    }
                    "account" => "La sesión de OnlyFans corresponde a otra cuenta.",
                    "limited" => "OnlyFans limitó las consultas. Vuelve a intentarlo más tarde.",
                    _ => "No se pudo consultar la lista de fans.",
                }
                .into())
            }
            SubscriberBatch::Page { mut fans, next } => {
                fans.retain(|fan| {
                    fan.online
                        && valid_id(&fan.id)
                        && fan.id != owner
                        && seen.insert(fan.id.clone())
                });
                on_page.send(fans).map_err(|_| "Se cerró el panel.")?;
                let Some(next) = next else { return Ok(()) };
                if next <= offset {
                    return Err("La lista de fans no avanzó.".into());
                }
                offset = next;
            }
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
        if store.active_user_id().as_ref() != Some(&actor)
            || check_panel(&app, &webview, &store, &model_id).await? != owner
        {
            return Err("Cambió la sesión de la cuenta.".into());
        }
    }
}

#[tauri::command]
pub async fn open_fan_chat(
    app: AppHandle,
    webview: Webview,
    store: State<'_, SupabaseStore>,
    model_id: String,
    fan_id: String,
) -> Result<(), String> {
    let creator = check_panel(&app, &webview, &store, &model_id).await?;
    if !valid_id(&fan_id) || fan_id == creator {
        return Err("ID de fan inválido.".into());
    }
    let chat = app
        .get_webview(&sessions::messages_of_label(&model_id))
        .ok_or("Abre Mensajes para esta cuenta.")?;
    let url = format!("https://onlyfans.com/my/chats/chat/{fan_id}");
    if chat.url().ok().as_ref().map(|url| url.as_str()) != Some(url.as_str()) {
        chat.navigate(url.parse().map_err(|_| "Chat inválido.")?)
            .map_err(|e| e.to_string())?;
    }
    chat.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_numeric_chat_targets_are_allowed() {
        for id in ["", "0", "1?x", "42/3", "u123", "1234567890123456789012345"] {
            assert!(!valid_id(id));
        }
        assert!(valid_id("123"));
    }

    #[test]
    fn scans_are_exclusive_per_account_and_release_on_drop() {
        let scan = Scan::start("one".into()).unwrap();
        assert!(Scan::start("one".into()).is_err());
        assert!(Scan::start("two".into()).is_ok());
        drop(scan);
        assert!(Scan::start("one".into()).is_ok());
    }

    #[test]
    fn empty_pages_may_still_have_more_fans() {
        let page = serde_json::from_str::<SubscriberBatch>(r#"{"fans":[],"next":10}"#).unwrap();
        assert!(matches!(page, SubscriberBatch::Page { next: Some(10), .. }));
        assert!(serde_json::from_str::<SubscriberBatch>("{}").is_err());
    }
}
