use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Utc;
use serde::{Deserialize, Serialize};

pub const MAX_SAVED_ACCOUNTS: usize = 10;
const STORE_FILE_NAME: &str = "saved_accounts.bin";
const TEMP_FILE_NAME: &str = "saved_accounts.bin.tmp";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccount {
    id: String,
    username: String,
    full_name: String,
    role: String,
    password: String,
    last_used_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedAccountSummary {
    pub id: String,
    pub username: String,
    pub full_name: String,
    pub role: String,
    pub last_used_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedAccountCredentials {
    pub id: String,
    pub username: String,
    pub password: String,
}

pub struct SavedAccountsStore {
    file_path: PathBuf,
    temp_path: PathBuf,
    lock: Mutex<()>,
}

impl SavedAccountsStore {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let file_path = app_data_dir.join(STORE_FILE_NAME);
        let temp_path = app_data_dir.join(TEMP_FILE_NAME);
        Self {
            file_path,
            temp_path,
            lock: Mutex::new(()),
        }
    }

    pub fn list(&self) -> Result<Vec<SavedAccountSummary>, String> {
        let _guard = self.lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let accounts = self.read_accounts()?;
        Ok(accounts
            .into_iter()
            .map(|account| SavedAccountSummary {
                id: account.id,
                username: account.username,
                full_name: account.full_name,
                role: account.role,
                last_used_at: account.last_used_at,
            })
            .collect())
    }

    pub fn save(
        &self,
        id: String,
        username: String,
        full_name: String,
        role: String,
        password: String,
    ) -> Result<(), String> {
        let id = id.trim().to_owned();
        let username = username.trim().to_owned();
        let full_name = full_name.trim().to_owned();
        let role = role.trim().to_ascii_lowercase();
        if id.is_empty() || username.is_empty() || password.is_empty() {
            return Err("Faltan datos para guardar el acceso directo".to_owned());
        }
        if !matches!(role.as_str(), "owner" | "admin" | "chatter" | "dropper") {
            return Err("Rol no válido para guardar el acceso directo".to_owned());
        }

        let _guard = self.lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let mut accounts = self.read_accounts()?;
        let normalized_username = username.to_ascii_lowercase();
        accounts.retain(|item| {
            item.id != id && item.username.to_ascii_lowercase() != normalized_username
        });
        accounts.push(StoredAccount {
            id,
            username,
            full_name,
            role,
            password,
            last_used_at: Utc::now().to_rfc3339(),
        });
        normalize_accounts(&mut accounts);
        self.write_accounts(&accounts)
    }

    pub fn get_credentials(&self, id: &str) -> Result<Option<SavedAccountCredentials>, String> {
        let target_id = id.trim();
        if target_id.is_empty() {
            return Ok(None);
        }
        let _guard = self.lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let accounts = self.read_accounts()?;
        Ok(accounts
            .into_iter()
            .find(|item| item.id == target_id)
            .map(|item| SavedAccountCredentials {
                id: item.id,
                username: item.username,
                password: item.password,
            }))
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let target_id = id.trim();
        if target_id.is_empty() {
            return Ok(());
        }
        let _guard = self.lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let mut accounts = self.read_accounts()?;
        let before = accounts.len();
        accounts.retain(|item| item.id != target_id);
        if accounts.len() == before {
            return Ok(());
        }
        if accounts.is_empty() {
            remove_if_exists(&self.file_path);
            remove_if_exists(&self.temp_path);
            return Ok(());
        }
        self.write_accounts(&accounts)
    }

    fn read_accounts(&self) -> Result<Vec<StoredAccount>, String> {
        let encrypted = match std::fs::read(&self.file_path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(format!("No se pudieron leer las cuentas guardadas: {err}")),
        };
        if encrypted.is_empty() {
            return Ok(Vec::new());
        }
        let Ok(mut plaintext) = dpapi_unprotect(&encrypted) else {
            return Ok(Vec::new());
        };
        let parsed = serde_json::from_slice::<Vec<StoredAccount>>(&plaintext).unwrap_or_default();
        plaintext.fill(0);
        let mut valid: Vec<StoredAccount> = parsed
            .into_iter()
            .filter(|item| {
                !item.id.trim().is_empty()
                    && !item.username.trim().is_empty()
                    && !item.password.is_empty()
                    && matches!(item.role.as_str(), "owner" | "admin" | "chatter" | "dropper")
            })
            .collect();
        normalize_accounts(&mut valid);
        Ok(valid)
    }

    fn write_accounts(&self, accounts: &[StoredAccount]) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("No se pudo crear el directorio de datos: {err}"))?;
        }
        let mut plaintext = serde_json::to_vec(accounts)
            .map_err(|err| format!("No se pudieron serializar las cuentas guardadas: {err}"))?;
        let protect_result = dpapi_protect(&plaintext);
        plaintext.fill(0);
        let encrypted = protect_result?;

        std::fs::write(&self.temp_path, &encrypted)
            .map_err(|err| format!("No se pudieron guardar las cuentas: {err}"))?;
        if let Err(err) = std::fs::rename(&self.temp_path, &self.file_path) {
            remove_if_exists(&self.temp_path);
            return Err(format!("No se pudieron actualizar las cuentas guardadas: {err}"));
        }
        Ok(())
    }
}

fn normalize_accounts(accounts: &mut Vec<StoredAccount>) {
    accounts.sort_by(|a, b| {
        let ta = chrono::DateTime::parse_from_rfc3339(&a.last_used_at)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0);
        let tb = chrono::DateTime::parse_from_rfc3339(&b.last_used_at)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0);
        tb.cmp(&ta)
    });
    let mut seen_ids = std::collections::HashSet::new();
    accounts.retain(|item| seen_ids.insert(item.id.clone()));
    accounts.truncate(MAX_SAVED_ACCOUNTS);
}

fn remove_if_exists(path: &Path) {
    let _ = std::fs::remove_file(path);
}

#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"CreatorFloww.SavedAccounts.v1";

#[cfg(windows)]
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

#[cfg(windows)]
#[repr(C)]
struct DataBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

#[cfg(windows)]
#[link(name = "crypt32")]
extern "system" {
    fn CryptProtectData(
        p_data_in: *const DataBlob,
        sz_data_descr: *const u16,
        p_optional_entropy: *const DataBlob,
        pv_reserved: *mut core::ffi::c_void,
        p_prompt_struct: *mut core::ffi::c_void,
        dw_flags: u32,
        p_data_out: *mut DataBlob,
    ) -> i32;

    fn CryptUnprotectData(
        p_data_in: *const DataBlob,
        ppsz_data_descr: *mut *mut u16,
        p_optional_entropy: *const DataBlob,
        pv_reserved: *mut core::ffi::c_void,
        p_prompt_struct: *mut core::ffi::c_void,
        dw_flags: u32,
        p_data_out: *mut DataBlob,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
}

#[cfg(windows)]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cb_in = u32::try_from(plaintext.len()).map_err(|_| "Datos demasiado grandes".to_owned())?;
    let cb_entropy =
        u32::try_from(DPAPI_ENTROPY.len()).map_err(|_| "Entropía inválida".to_owned())?;
    let data_in = DataBlob {
        cb_data: cb_in,
        pb_data: plaintext.as_ptr() as *mut u8,
    };
    let entropy = DataBlob {
        cb_data: cb_entropy,
        pb_data: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = DataBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &data_in,
            std::ptr::null(),
            &entropy,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pb_data.is_null() {
        return Err("No se pudieron cifrar las credenciales".to_owned());
    }
    let slice = unsafe { std::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize) };
    let encrypted = slice.to_vec();
    unsafe {
        LocalFree(data_out.pb_data.cast());
    }
    Ok(encrypted)
}

#[cfg(windows)]
fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let cb_in = u32::try_from(ciphertext.len()).map_err(|_| "Datos demasiado grandes".to_owned())?;
    let cb_entropy =
        u32::try_from(DPAPI_ENTROPY.len()).map_err(|_| "Entropía inválida".to_owned())?;
    let data_in = DataBlob {
        cb_data: cb_in,
        pb_data: ciphertext.as_ptr() as *mut u8,
    };
    let entropy = DataBlob {
        cb_data: cb_entropy,
        pb_data: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = DataBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &data_in,
            std::ptr::null_mut(),
            &entropy,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pb_data.is_null() {
        return Err("No se pudieron descifrar las credenciales".to_owned());
    }
    let slice = unsafe { std::slice::from_raw_parts_mut(data_out.pb_data, data_out.cb_data as usize) };
    let plaintext = slice.to_vec();
    slice.fill(0);
    unsafe {
        LocalFree(data_out.pb_data.cast());
    }
    Ok(plaintext)
}

#[cfg(not(windows))]
fn dpapi_protect(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("El guardado cifrado de credenciales solo está disponible en Windows".to_owned())
}

#[cfg(not(windows))]
fn dpapi_unprotect(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("El guardado cifrado de credenciales solo está disponible en Windows".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("creatorfloww-{name}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn dpapi_encrypts_and_decrypts_without_plaintext_on_disk() {
        let dir = temp_dir("dpapi");
        let store = SavedAccountsStore::new(dir.clone());
        let secret = "S3cr3t!Pass With Spaces";

        store
            .save(
                "owner-1".to_owned(),
                "juliocesar".to_owned(),
                "Julio Cesar".to_owned(),
                "owner".to_owned(),
                secret.to_owned(),
            )
            .unwrap();

        let disk_bytes = std::fs::read(dir.join(STORE_FILE_NAME)).unwrap();
        let disk_lossy = String::from_utf8_lossy(&disk_bytes);
        assert!(!disk_lossy.contains(secret));
        assert!(!disk_lossy.contains("juliocesar"));

        let list = store.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "owner-1");
        assert_eq!(list[0].username, "juliocesar");
        assert_eq!(list[0].role, "owner");

        let creds = store.get_credentials("owner-1").unwrap().unwrap();
        assert_eq!(creds.username, "juliocesar");
        assert_eq!(creds.password, secret);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn save_deduplicates_orders_caps_and_remove_deletes_file() {
        let dir = temp_dir("ops");
        let store = SavedAccountsStore::new(dir.clone());

        store
            .save(
                "owner-1".to_owned(),
                "owner1".to_owned(),
                "Owner".to_owned(),
                "owner".to_owned(),
                "pw-owner".to_owned(),
            )
            .unwrap();
        store
            .save(
                "dropper-1".to_owned(),
                "dropper1".to_owned(),
                "Dropper".to_owned(),
                "dropper".to_owned(),
                "pw-dropper".to_owned(),
            )
            .unwrap();
        assert_eq!(store.list().unwrap().len(), 2);

        // Updating by same username replaces stale entry and updates password.
        store
            .save(
                "owner-2".to_owned(),
                "OWNER1".to_owned(),
                "Owner New".to_owned(),
                "owner".to_owned(),
                "pw-owner-2".to_owned(),
            )
            .unwrap();
        let list = store.list().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "owner-2");
        assert_eq!(
            store.get_credentials("owner-2").unwrap().unwrap().password,
            "pw-owner-2"
        );
        assert!(store.get_credentials("owner-1").unwrap().is_none());

        store.remove("owner-2").unwrap();
        store.remove("dropper-1").unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(!dir.join(STORE_FILE_NAME).exists());

        for i in 0..(MAX_SAVED_ACCOUNTS + 3) {
            store
                .save(
                    format!("user-{i}"),
                    format!("user{i}"),
                    format!("User {i}"),
                    "chatter".to_owned(),
                    format!("pw-{i}"),
                )
                .unwrap();
        }
        assert_eq!(store.list().unwrap().len(), MAX_SAVED_ACCOUNTS);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn tampered_ciphertext_returns_empty_without_panicking() {
        let dir = temp_dir("tampered");
        let store = SavedAccountsStore::new(dir.clone());
        std::fs::write(dir.join(STORE_FILE_NAME), b"corrupt-ciphertext").unwrap();
        assert!(store.list().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
