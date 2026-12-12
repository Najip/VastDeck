//! Settings (the Vast API key) and the small checks both programs share. Kept out
//! of lib.rs: Tauri commands cannot be public at the crate root.

use crate::host::AppHandle;
use crate::{blocking, data_dir, is_portable, log};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

pub(crate) fn settings_read(app: &AppHandle) -> Value {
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

/// Writes settings.json, readable by its owner only (it holds the keys).
pub(crate) fn settings_write(app: &AppHandle, s: &Value) -> Result<(), String> {
    let path = data_dir(app)?.join("settings.json");
    std::fs::write(&path, serde_json::to_string_pretty(s).unwrap_or_default()).map_err(|e| format!("Could not save settings: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// The GitHub token for the chat's GitHub tools, kept beside the Vast API key.
pub(crate) fn github_token(app: &AppHandle) -> Option<String> {
    settings_read(app)["github_token"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

/// The Hugging Face access token, for gated models (models.rs, hf_key). Kept beside
/// the other keys; never in presets, never on the page, never logged.
pub(crate) fn hf_token(app: &AppHandle) -> Option<String> {
    settings_read(app)["hf_token"].as_str().map(str::trim).filter(|t| hf_token_ok(t)).map(str::to_string)
}

/// A Hugging Face token's form: hf_ and letters and digits.
pub(crate) fn hf_token_ok(t: &str) -> bool {
    t.starts_with("hf_") && (20..=200).contains(&t.len()) && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Saves (or, with an empty string, removes) the GitHub token. Never logged.
pub(crate) fn set_github_token(app: &AppHandle, token: &str) -> Result<(), String> {
    let token = token.trim();
    if !token.is_empty() && !crate::github::token_ok(token) {
        return Err("That is not a GitHub token: a fine-grained one starts with github_pat_, a classic one with ghp_.".into());
    }
    let mut s = settings_read(app);
    if token.is_empty() {
        if let Some(o) = s.as_object_mut() {
            o.remove("github_token");
        }
    } else {
        s["github_token"] = json!(token);
    }
    settings_write(app, &s)?;
    log(app, false, if token.is_empty() { "GitHub token removed" } else { "GitHub token saved" });
    Ok(())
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

/// One request to the chat (Open WebUI) on this device: only 127.0.0.1, only its API
/// (webui_path_ok). Logs the method, the path and the status; never the sign-in or
/// the bodies (prompts, memories, tokens). Answers the status and the parsed JSON,
/// or { raw } when the answer is not JSON.
pub(crate) fn webui_req(app: &AppHandle, port: u16, method: &str, path: &str, token: Option<&str>, body: Option<Value>) -> Result<(u16, Value), String> {
    if port == 0 {
        return Err("No port given for the chat.".into());
    }
    if !webui_path_ok(path) {
        return Err("That is not an address of the chat's API.".into());
    }
    // no_proxy: a system-wide proxy must never be asked for a localhost address.
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    let url = format!("http://127.0.0.1:{port}{path}");
    let mut req = match method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        _ => return Err("Unsupported method.".into()),
    };
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        req = req.bearer_auth(t);
    }
    if let Some(b) = body.filter(|b| !b.is_null()) {
        req = req.json(&b);
    }
    let shown = path.split('?').next().unwrap_or("").to_string();
    let resp = req.send().map_err(|_| format!("Nothing answered on port {port} of this device. Is the chat running there?"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    log(app, true, format!("chat api: {method} {shown} -> {status}"));
    let body: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text.chars().take(300).collect::<String>() }));
    Ok((status, body))
}

/// A model id as Open WebUI shows it: letters, digits and . _ : / @ + -; empty means
/// the chat's own model.
pub(crate) fn model_id_ok(m: &str) -> bool {
    m.len() <= 200 && m.chars().all(|c| c.is_ascii_alphanumeric() || "._:/@+-".contains(c))
}

/// Context compaction in Open WebUI's chat settings on this device: read, changed and
/// written back whole. Those settings hold other things too, API keys among them, which
/// stay as they are and never reach the page. `threshold` is the chat model's (its own
/// params.compact_token_threshold); Open WebUI compacts at the lower of a model's
/// threshold and the cap, so a cap below it is raised to it. An empty `model` means
/// each chat's own model; a model Open WebUI does not list falls back to that too.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_compaction(app: AppHandle, port: u16, token: String, on: bool, model: String, threshold: u32, keep: u32) -> Result<Value, String> {
    blocking(move || {
        if !model_id_ok(&model) {
            return Err("That is not a model id.".into());
        }
        if !(10..=50).contains(&keep) || !(1024..=10_485_760).contains(&threshold) {
            return Err("The compaction settings are out of range.".into());
        }
        let (code, cur) = webui_req(&app, port, "GET", "/api/v1/chats/config", Some(&token), None)?;
        if code == 401 || code == 403 {
            return Err("Context compaction is set with an admin account in Open WebUI.".into());
        }
        if code == 404 || code == 405 {
            return Err("This Open WebUI has no context compaction yet: it came in Open WebUI 0.14.".into());
        }
        if code != 200 || !cur.is_object() {
            return Err(format!("Could not read the chat settings ({code})."));
        }
        let mut c = cur;
        let cap = c["CONTEXT_COMPACTION_TOKEN_CAP"].as_u64().unwrap_or(80_000).max(threshold as u64);
        c["ENABLE_CONTEXT_COMPACTION"] = json!(on);
        c["CONTEXT_COMPACTION_MODEL"] = json!(model);
        c["CONTEXT_COMPACTION_RETENTION_PERCENTAGE"] = json!(keep);
        c["CONTEXT_COMPACTION_TOKEN_CAP"] = json!(cap);
        let (code, _) = webui_req(&app, port, "POST", "/api/v1/chats/config", Some(&token), Some(c))?;
        if code != 200 {
            return Err(format!("Open WebUI refused the compaction settings ({code})."));
        }
        log(&app, false, format!("Context compaction {} in the chat on this device", if on { "set" } else { "turned off" }));
        Ok(json!({ "on": on, "cap": cap }))
    })
    .await
}

/// One call to the chat (Open WebUI) on this device, used to apply presets to it.
/// The page keeps the sign-in token only while it applies.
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
        let (status, body) = webui_req(&app, port, &method, &path, token.as_deref(), body)?;
        Ok(json!({ "status": status, "body": body }))
    })
    .await
}

/// Signs in to Open WebUI on this device. With `remember` the password is kept in
/// settings.json (readable by this account only, like the keys) for this port and
/// email, and an empty `password` then uses it; `remember` false forgets it. The
/// page never gets a saved password back, only the sign-in's answer, as webui_call
/// gives it ({status, body}). A saved password Open WebUI no longer takes is forgotten.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_signin(app: AppHandle, port: u16, email: String, password: String, remember: Option<bool>) -> Result<Value, String> {
    blocking(move || {
        let email = email.trim().to_string();
        let saved = settings_read(&app)["webui_login"].clone();
        let mine = saved["port"].as_u64() == Some(port as u64) && saved["email"].as_str() == Some(email.as_str());
        let from_saved = password.is_empty();
        let pass = if from_saved {
            saved["password"].as_str().filter(|_| mine).map(str::to_string).ok_or("Enter the password of your Open WebUI account.")?
        } else {
            password
        };
        let (status, body) = webui_req(&app, port, "POST", "/api/v1/auths/signin", None, Some(json!({ "email": email, "password": pass })))?;
        let ok = status == 200 && body["token"].is_string();
        let mut s = settings_read(&app);
        if ok && remember == Some(true) {
            s["webui_login"] = json!({ "port": port, "email": email, "password": pass });
            settings_write(&app, &s)?;
        } else if (remember == Some(false) || (from_saved && !ok && [400, 401, 403].contains(&status))) && s.get("webui_login").is_some() {
            if let Some(o) = s.as_object_mut() {
                o.remove("webui_login");
            }
            settings_write(&app, &s)?;
        }
        Ok(json!({ "status": status, "body": body, "saved": from_saved }))
    })
    .await
}

/// Which Open WebUI login is saved (its port and email; never the password), or null.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_login_saved(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let s = settings_read(&app)["webui_login"].clone();
        Ok(if s["password"].is_string() { json!({ "port": s["port"], "email": s["email"] }) } else { Value::Null })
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
