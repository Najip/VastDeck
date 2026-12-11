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

// ---------- the chat on this device (Open WebUI) and presets ----------

/// The API addresses a call to the chat may use: only Open WebUI's own API, so
/// nothing else on this device can be reached through `webui_call`.
pub(crate) fn webui_path_ok(path: &str) -> bool {
    let p = path.split('?').next().unwrap_or("");
    (p.starts_with("/api/") || p.starts_with("/openai/") || p.starts_with("/ollama/"))
        && path.len() <= 300
        && !path.contains("..")
        && !path.contains("://")
        && path.chars().all(|c| c.is_ascii_graphic())
}

/// One call to the chat (Open WebUI) on this device, used to apply presets to it.
/// It only ever goes to 127.0.0.1. The page keeps the sign-in token only while it
/// applies; the token and the bodies (prompts, memories) are never logged.
/// Answers { status, body }: body is the parsed JSON, or { raw } when it is not JSON.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_call(
    app: AppHandle,
    port: u16,
    method: String,
    path: String,
    token: Option<String>,
    body: Option<Value>,
) -> Result<Value, String> {
    blocking(move || {
        if port == 0 {
            return Err("No port given for the chat.".into());
        }
        if !webui_path_ok(&path) {
            return Err("That is not an address of the chat's API.".into());
        }
        // no_proxy: a system-wide proxy must never be asked for a localhost address.
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
        let url = format!("http://127.0.0.1:{port}{path}");
        let mut req = match method.as_str() {
            "GET" => client.get(&url),
            "POST" => client.post(&url),
            _ => return Err("Unsupported method.".into()),
        };
        if let Some(t) = token.as_deref().filter(|t| !t.is_empty()) {
            req = req.bearer_auth(t);
        }
        if let Some(b) = body.filter(|b| !b.is_null()) {
            req = req.json(&b);
        }
        let shown = path.split('?').next().unwrap_or("").to_string();
        let resp = req
            .send()
            .map_err(|_| format!("Nothing answered on port {port} of this device. Is the chat running there?"))?;
        let status = resp.status().as_u16();
        let text = resp.text().unwrap_or_default();
        log(&app, true, format!("chat api: {method} {shown} -> {status}"));
        let body: Value = serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "raw": text.chars().take(300).collect::<String>() }));
        Ok(json!({ "status": status, "body": body }))
    })
    .await
}

/// The largest presets file VastDeck writes or reads.
/// A presets file stays small enough for the Android module's page, which hands it
/// to its program as one argument (as backups, backup.rs).
pub(crate) const PRESETS_MAX: usize = 64 << 10;

/// The page's guard against keys and tokens (SECRET in app.js), again here: a
/// presets file never holds one.
pub(crate) fn looks_secret(text: &str) -> bool {
    if ["github_pat_", "ghp_", "gho_", "PRIVATE KEY"].iter().any(|m| text.contains(m)) {
        return true;
    }
    // A marker followed by at least `n` token characters.
    let run = |rest: &str, dash: bool| rest.chars().take_while(|c| c.is_ascii_alphanumeric() || (dash && (*c == '_' || *c == '-'))).count();
    [("eyJ", true, 20), ("BSA", true, 20), ("sk-", false, 16), ("hf_", false, 20), ("cfut_", true, 20)]
        .iter()
        .any(|(m, dash, n)| text.match_indices(m).any(|(i, _)| run(&text[i + m.len()..], *dash) >= *n))
}

/// Writes exported presets (built by the page) to the Downloads folder and
/// returns the file's path. The page formats the file; it is written as it came.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn presets_save(app: AppHandle, text: String) -> Result<String, String> {
    blocking(move || {
        if text.len() > PRESETS_MAX {
            return Err("The presets are over 64 KB, too large to save. Shorten or delete some.".into());
        }
        let v: Value = serde_json::from_str(&text).map_err(|_| "These are not VastDeck presets.".to_string())?;
        if v["format"] != json!("vastdeck-presets") {
            return Err("These are not VastDeck presets.".into());
        }
        if looks_secret(&text) {
            return Err("These presets hold what looks like a key or token, so they were not saved.".into());
        }
        let dir = crate::downloads_dir(&app)?;
        let (y, m, d, h, mi, s) = crate::utc_parts(crate::epoch_secs());
        // Never over an earlier file (two in the same second get -2, -3, ...).
        let base = format!("VastDeck-presets-{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}");
        let (mut path, mut n) = (dir.join(format!("{base}.json")), 1);
        while path.exists() {
            n += 1;
            path = dir.join(format!("{base}-{n}.json"));
        }
        std::fs::write(&path, text.trim_end().to_string() + "\n").map_err(|e| format!("Could not write the presets file: {e}"))?;
        log(&app, false, format!("presets saved to {}", path.display()));
        Ok(path.to_string_lossy().to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{looks_secret, webui_path_ok};

    #[test]
    fn presets_files_never_hold_a_key() {
        for bad in ["ghp_x", "a github_pat_11AB", "-----BEGIN OPENSSH PRIVATE KEY-----", "sk-abcdefghijklmnop1234",
                    "hf_abcdefghijklmnopqrstuvwx", "eyJhbGciOiJIUzI1NiIsInR5cCI6", "BSAabcdefghijklmnopqrstu", "cfut_abcdefghijklmnopqrstuvw"] {
            assert!(looks_secret(bad), "{bad} should be refused");
        }
        for ok in ["Use hf_transfer to download.", "sk-short", "ask-me-anything", "eyJ is how a JWT starts", "OLLAMA_KEEP_ALIVE=-1", "BSA"] {
            assert!(!looks_secret(ok), "{ok} should be allowed");
        }
    }

    #[test]
    fn chat_calls_only_reach_open_webui_api() {
        for ok in ["/api/config", "/api/v1/auths/signin", "/api/v1/models/model?id=vd-chat", "/openai/config", "/ollama/config/update"] {
            assert!(webui_path_ok(ok), "{ok} should be allowed");
        }
        for bad in ["/", "/admin", "api/config", "/api/../etc/passwd", "/api/x?u=http://evil.example", "/api/a b", "/static/x.js", "//evil.example/api/"] {
            assert!(!webui_path_ok(bad), "{bad} should be refused");
        }
        assert!(!webui_path_ok(&format!("/api/{}", "a".repeat(400))));
    }
}
