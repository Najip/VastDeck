//! Settings (the Vast API key) and the small checks both programs share. Kept out
//! of lib.rs: Tauri commands cannot be public at the crate root.

use crate::host::AppHandle;
use crate::{blocking, data_dir, is_portable, log};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

fn settings_read(app: &AppHandle) -> Value {
    data_dir(app)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("settings.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        // Anything that is not a JSON object (a damaged file) counts as empty settings.
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

pub fn api_key(app: &AppHandle) -> Result<String, String> {
    let key = settings_read(app)["vast_api_key"].as_str().unwrap_or("").trim().to_string();
    if key.is_empty() {
        Err("No Vast API key saved yet. Add it under Vast account first.".into())
    } else {
        Ok(key)
    }
}

#[derive(Serialize)]
pub struct SettingsStatus {
    has_key: bool,
    key_hint: String,
    portable: bool,
    data_dir: String,
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn settings_status(app: AppHandle) -> Result<SettingsStatus, String> {
    blocking(move || {
        let key = api_key(&app).unwrap_or_default();
        let hint: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        Ok(SettingsStatus {
            has_key: !key.is_empty(),
            key_hint: hint,
            portable: is_portable(),
            data_dir: data_dir(&app).map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
        })
    })
    .await
}

/// Saves (or, with an empty string, removes) the Vast API key. The key is kept in
/// settings.json on this device and is never written to the log.
pub(crate) fn set_api_key(app: &AppHandle, key: &str) -> Result<(), String> {
    let key = key.trim().to_string();
    if key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like an API key (it contains spaces).".into());
    }
    let mut s = settings_read(app);
    s["vast_api_key"] = json!(key);
    let path = data_dir(app)?.join("settings.json");
    std::fs::write(&path, serde_json::to_string_pretty(&s).unwrap_or_default()).map_err(|e| format!("Could not save settings: {e}"))?;
    // Only the owner may read the file that holds the key.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    log(app, false, if key.is_empty() { "Vast API key removed" } else { "Vast API key saved" });
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn settings_set_key(app: AppHandle, key: String) -> Result<(), String> {
    blocking(move || set_api_key(&app, &key)).await
}

/// True when something answers HTTP on this device's port (any status counts).
/// Used to wait until the chat UI is reachable through the tunnel before opening
/// the browser.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn local_http_ready(port: u16) -> Result<bool, String> {
    blocking(move || {
        if port == 0 {
            return Ok(false);
        }
        // no_proxy: a system-wide proxy must never be asked for a localhost address.
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
        Ok(client.get(format!("http://127.0.0.1:{port}/")).send().is_ok())
    })
    .await
}
