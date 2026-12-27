use crate::{sessions, supabase::SupabaseStore};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::{Duration, Instant};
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

struct SubscriberView(Webview);

impl Drop for SubscriberView {
    fn drop(&mut self) {
        let _ = self.0.close();
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SubscriberBatch {
    Failure { error: String },
    Page { fans: Vec<Fan>, next: Option<u32> },
}

async fn read_page(
    view: &Webview,
    owner: &str,
    offset: u32,
) -> Result<Option<SubscriberBatch>, String> {
    if !valid_id(owner) {
        return Err("Cuenta de OnlyFans inválida.".into());
    }
    let script = format!("window.__cfReadOnline?.('{owner}', {offset}) ?? null");
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    view.eval_with_callback(script, move |raw| {
        let _ = tx.try_send(raw);
    })
    .map_err(|_| "No se pudo consultar la cuenta.")?;
    let raw = tokio::time::timeout(std::time::Duration::from_secs(4), rx.recv())
        .await
        .map_err(|_| "OnlyFans no respondió.")?
        .ok_or("Se cerró la consulta.")?;
    serde_json::from_str(&raw).map_err(|_| "Respuesta de fans inválida.".into())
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
    let model = store
        .get_model(&sessions::resolve_model_alias(&model_id))
        .await
        .map_err(|_| "Cuenta no disponible.")?;
    let label = format!("fans-{model_id}");
    if app.get_webview(&label).is_some() {
        return Err("Ya hay una consulta de fans en curso.".into());
    }
    let view = SubscriberView(sessions::open_fans_view(&app, &model, &label)?);
    let mut seen = HashSet::new();
    let mut offset = 0;
    let mut progress = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(700)).await;
        if store.active_user_id().as_ref() != Some(&actor)
            || check_panel(&app, &webview, &store, &model_id).await? != owner
        {
            return Err("Cambió la sesión de la cuenta.".into());
        }
        match read_page(&view.0, &owner, offset).await? {
            Some(SubscriberBatch::Failure { error }) => {
                return Err(match error.as_str() {
                    "account" => "La sesión de OnlyFans corresponde a otra cuenta.",
                    "limited" => "OnlyFans limitó las consultas. Vuelve a intentarlo más tarde.",
                    _ => "No se pudo consultar la lista de fans.",
                }
                .into())
            }
            Some(SubscriberBatch::Page { mut fans, next }) => {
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
                progress = Instant::now();
            }
            None if progress.elapsed() > Duration::from_secs(22) => {
                return Err("OnlyFans no terminó de cargar todos los fans.".into());
            }
            None => {}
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

#[cfg(debug_assertions)]
pub fn verify_pagination(app: &AppHandle, model: &crate::supabase::Model) {
    if !model.display_name.eq_ignore_ascii_case("Sandysins") && !model.username.eq_ignore_ascii_case("sandysinx") {return}
    let Some(owner) = model.of_user_id.clone() else {return};
    let file=concat!(env!("CARGO_MANIFEST_DIR"),"/target/verify-pages-local.txt");
    let _ = std::fs::write(file,"start");
    let Ok(v)=sessions::open_fans_view(app, model, "fans-diagnostic") else {return};
    let view=SubscriberView(v);
    let app=app.clone();
    let model_id=model.id.clone();
    tauri::async_runtime::spawn(async move {
        let mut seen=HashSet::new();
        let mut offset=0u32;
        let mut summary=String::new();
        for _ in 0..110 {
            tokio::time::sleep(Duration::from_millis(700)).await;
            if !app.state::<SupabaseStore>().has_session(){break;}
            match read_page(&view.0,&owner,offset).await {
                Ok(Some(SubscriberBatch::Page{fans,next}))=>{
                    let len=fans.len();
                    for f in fans {seen.insert(f.id);}
                    summary.push_str(&format!("\n{offset} count {len} unique {} next {next:?}",seen.len()));
                    let _=std::fs::write(file,&summary);
                    if let Some(more)=next {offset=more;}else{
                        if let Some(inbox)=app.get_webview(&sessions::messages_of_label(&model_id)) {
                            let _=inbox.eval_with_callback(include_str!("chat_presence.js"),move |raw|{
                                if let Ok(rows)=serde_json::from_str::<Vec<Fan>>(&raw) {
                                    let loaded=rows.len();
                                    let online=rows.iter().filter(|f|f.online).count();
                                    let overlap=rows.iter().filter(|f|f.online && seen.contains(&f.id)).count();
                                    let additional=seen.iter().filter(|id|!rows.iter().any(|f|&f.id==*id)).count();
                                    let _=std::fs::write(file,format!("{summary}\nloaded {loaded} visibleOnline {online} overlap {overlap} outside {additional}"));
                                }
                            });
                        }
                        return;
                    }
                }
                Ok(None)=>{
                    let summary=summary.clone();
                    let _=view.0.eval_with_callback(r##"({ modal:!!document.querySelector('.filter-modal.show'), cards:document.querySelectorAll('.b-users__item.m-fans').length, dots:document.querySelectorAll('.g-avatar__svg-online-dot').length, stats:window.__stats, active:!!document.querySelector('button.m-active use[href$="#icon-filter"]'),y:scrollY,height:document.documentElement.scrollHeight })"##, move |raw|{let _=std::fs::write(file,format!("{summary}\nwaiting {raw}"));});
                }
                Ok(Some(SubscriberBatch::Failure{error}))|Err(error)=>{let _=std::fs::write(file,format!("error {error}"));return;}
            }
        }
    });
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
    fn empty_pages_may_still_have_more_fans() {
        let page = serde_json::from_str::<SubscriberBatch>(r#"{"fans":[],"next":10}"#).unwrap();
        assert!(matches!(page, SubscriberBatch::Page { next: Some(10), .. }));
        assert!(serde_json::from_str::<SubscriberBatch>("{}").is_err());
    }
}
