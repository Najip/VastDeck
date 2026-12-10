//! Thin client for the Vast.ai REST API (https://docs.vast.ai/api-reference).
//! Every call sends the saved API key as a Bearer token. The key itself is never
//! logged; only the method and path are. Endpoints and field names follow the
//! official Vast CLI (github.com/vast-ai/vast-python), which is the reference.

use crate::util::{instance_summary, offer_summary};
use crate::{api_key, blocking, build_label, log};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;

const HOST: &str = "https://console.vast.ai";

/// One HTTP client for the whole run, so connections to Vast are reused.
fn client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(30))
        .user_agent(format!("VastDeck/{}", build_label()))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    Ok(CLIENT.get_or_init(|| c))
}

/// Sends one API request. `retry` allows up to three tries when Vast cannot be
/// reached, is rate-limiting (429) or has a server error (5xx). It must be false
/// for the rent call: repeating that one could rent two machines.
fn call(
    app: &AppHandle,
    method: &str,
    path: &str,
    query: &[(&str, String)],
    body: Option<Value>,
    retry: bool,
) -> Result<Value, String> {
    let key = api_key(app)?;
    let client = client()?;
    // Paths are v0 unless they name another API version themselves.
    let url = if path.starts_with("/api/v") { format!("{HOST}{path}") } else { format!("{HOST}/api/v0{path}") };
    let tries = if retry { 3 } else { 1 };
    let mut attempt = 0;
    loop {
        attempt += 1;
        log(app, true, format!("vast api: {method} {path}{}", if attempt > 1 { format!(" (try {attempt})") } else { String::new() }));
        let mut req = match method {
            "GET" => client.get(&url),
            "POST" => client.post(&url),
            "PUT" => client.put(&url),
            "DELETE" => client.delete(&url),
            _ => return Err("unsupported method".into()),
        }
        .bearer_auth(&key);
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(b) = &body {
            req = req.json(b);
        }
        let resp = match req.send() {
            Ok(r) => r,
            Err(e) => {
                if attempt < tries {
                    std::thread::sleep(Duration::from_millis(1500 * attempt as u64));
                    continue;
                }
                // without_url: the address adds nothing for the user.
                let e = e.without_url();
                log(app, false, format!("vast api unreachable on {method} {path}: {e}"));
                return Err(format!("Could not reach Vast.ai: {e}"));
            }
        };
        let status = resp.status();
        let code = status.as_u16();
        if (code == 429 || code >= 500) && attempt < tries {
            std::thread::sleep(Duration::from_millis(2000 * attempt as u64));
            continue;
        }
        let text = resp.text().unwrap_or_default();
        let value: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        if !status.is_success() || value["success"] == json!(false) {
            let msg = value["msg"]
                .as_str()
                .or(value["detail"].as_str())
                .or(value["error"].as_str())
                .or(value["raw"].as_str())
                .unwrap_or("no details")
                .chars()
                .take(300)
                .collect::<String>();
            let hint = match code {
                401 | 403 => " (check the API key)",
                429 => " (too many requests, wait a few seconds)",
                _ => "",
            };
            log(app, false, format!("vast api error {status} on {method} {path}: {msg}"));
            return Err(format!("Vast.ai answered {code}: {msg}{hint}"));
        }
        return Ok(value);
    }
}

fn is_status(err: &str, code: u16) -> bool {
    err.starts_with(&format!("Vast.ai answered {code}:"))
}

/// The account's credit in dollars (None when Vast does not report it). Nothing
/// else from the account record leaves this function.
#[tauri::command]
pub async fn vast_user(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let v = call(&app, "GET", "/users/current", &[], None, true)?;
        Ok(json!({ "credit": v["credit"].as_f64() }))
    })
    .await
}

fn list_all(app: &AppHandle) -> Result<Vec<Value>, String> {
    // The v1 list is paginated; the old v0 list is deprecated but kept as a fallback.
    let mut rows: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    let v1 = (|| -> Result<(), String> {
        for _ in 0..40 {
            let mut q = vec![
                ("select_filters", "{}".to_string()),
                ("order_by", r#"[{"col":"id","dir":"asc"}]"#.to_string()),
                ("limit", "25".to_string()),
            ];
            if let Some(t) = &after {
                q.push(("after_token", t.clone()));
            }
            let v = call(app, "GET", "/api/v1/instances/", &q, None, true)?;
            if let Some(a) = v["instances"].as_array() {
                rows.extend(a.iter().cloned());
            }
            after = match &v["next_token"] {
                Value::String(s) if !s.is_empty() => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            };
            if after.is_none() {
                break;
            }
        }
        Ok(())
    })();
    match v1 {
        Ok(()) => Ok(rows),
        Err(e) if is_status(&e, 401) || is_status(&e, 403) || e.starts_with("Could not reach") || e.starts_with("No Vast API key") => Err(e),
        Err(_) => {
            let v = call(app, "GET", "/instances/", &[("owner", "me".to_string())], None, true)?;
            Ok(v["instances"].as_array().cloned().unwrap_or_default())
        }
    }
}

/// Lists the account's instances (a short summary of each). Also used to check
/// that the API key works.
#[tauri::command]
pub async fn vast_instances(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let rows = list_all(&app)?;
        Ok(Value::Array(rows.iter().map(instance_summary).collect()))
    })
    .await
}

/// One instance, or null when it no longer exists on the account.
#[tauri::command]
pub async fn vast_instance(app: AppHandle, id: u64) -> Result<Value, String> {
    blocking(move || match call(&app, "GET", &format!("/instances/{id}/"), &[("owner", "me".to_string())], None, true) {
        Ok(v) if v["instances"].is_object() => Ok(instance_summary(&v["instances"])),
        Ok(_) => Ok(Value::Null),
        Err(e) if is_status(&e, 404) => Ok(Value::Null),
        Err(e) => Err(e),
    })
    .await
}

/// Searches on-demand single-GPU offers for the given card names, cheapest first.
/// `strict` also asks for a reliable host with fast internet and a directly
/// reachable port, which is what a large model download wants.
#[tauri::command]
pub async fn vast_search(app: AppHandle, gpu_names: Vec<String>, disk: u32, strict: bool) -> Result<Value, String> {
    blocking(move || {
        if gpu_names.is_empty() || gpu_names.iter().any(|n| n.len() > 40) {
            return Err("No GPU chosen.".into());
        }
        let mut body = json!({
            "gpu_name": { "in": gpu_names },
            "num_gpus": { "eq": 1 },
            "rentable": { "eq": true },
            "rented": { "eq": false },
            "verified": { "eq": true },
            "external": { "eq": false },
            "disk_space": { "gte": disk },
            "allocated_storage": disk,
            "type": "on-demand",
            "order": [["dph_total", "asc"]],
            "limit": 10
        });
        if strict {
            body["reliability"] = json!({ "gte": 0.98 });
            body["inet_down"] = json!({ "gte": 200 });
            body["direct_port_count"] = json!({ "gte": 1 });
        }
        let v = call(&app, "POST", "/bundles/", &[], Some(body), true)?;
        let offers: Vec<Value> = v["offers"].as_array().map(|a| a.iter().map(offer_summary).collect()).unwrap_or_default();
        log(&app, false, format!("offer search ({}): {} result(s)", if strict { "preferred hosts" } else { "any verified host" }, offers.len()));
        Ok(Value::Array(offers))
    })
    .await
}

/// Rents an offer. Returns the new instance id. This is the call that starts billing,
/// so it is sent exactly once (never retried).
#[tauri::command]
pub async fn vast_create(
    app: AppHandle,
    offer_id: u64,
    disk: u32,
    image: String,
    onstart: String,
    env: Value,
    label: String,
) -> Result<u64, String> {
    blocking(move || {
        if !(8..=4000).contains(&disk) {
            return Err("Disk size is out of range.".into());
        }
        if !env.is_object() {
            return Err("The settings for the instance are not in the expected form.".into());
        }
        let body = json!({
            "client_id": "me",
            "image": image,
            "disk": disk,
            "runtype": "ssh_direct",
            "label": label,
            "env": env,
            "onstart": onstart,
            "target_state": "running"
        });
        log(&app, false, format!("renting offer {offer_id} ({disk} GB disk, image {image})"));
        let v = call(&app, "PUT", &format!("/asks/{offer_id}/"), &[], Some(body), false)?;
        let id = v["new_contract"].as_u64().ok_or("Vast.ai did not return an instance id.")?;
        log(&app, false, format!("instance {id} created"));
        Ok(id)
    })
    .await
}

/// state is "running" or "stopped".
#[tauri::command]
pub async fn vast_set_state(app: AppHandle, id: u64, state: String) -> Result<(), String> {
    blocking(move || {
        if state != "running" && state != "stopped" {
            return Err("Unknown state.".into());
        }
        call(&app, "PUT", &format!("/instances/{id}/"), &[], Some(json!({ "state": state })), true)?;
        log(&app, false, format!("instance {id}: asked for state {state}"));
        Ok(())
    })
    .await
}

/// Destroys an instance. "Not found" counts as done: it is already gone.
#[tauri::command]
pub async fn vast_destroy(app: AppHandle, id: u64) -> Result<(), String> {
    blocking(move || {
        match call(&app, "DELETE", &format!("/instances/{id}/"), &[], Some(json!({})), true) {
            Ok(_) => {}
            Err(e) if is_status(&e, 404) => {}
            Err(e) => return Err(e),
        }
        log(&app, false, format!("instance {id} destroyed"));
        Ok(())
    })
    .await
}

/// Adds this PC's public SSH key to the Vast account. "Already exists" is fine.
#[tauri::command]
pub async fn vast_add_key(app: AppHandle, pubkey: String) -> Result<String, String> {
    blocking(move || {
        let pubkey = pubkey.trim().to_string();
        if !pubkey.starts_with("ssh-") {
            return Err("That is not a public SSH key.".into());
        }
        // Skip the upload when the account already has this key.
        if let Ok(existing) = call(&app, "GET", "/ssh/", &[], None, true) {
            let body = pubkey.split_whitespace().nth(1).unwrap_or("");
            if !body.is_empty() && existing.to_string().contains(body) {
                return Ok("already on the account".into());
            }
        }
        call(&app, "POST", "/ssh/", &[], Some(json!({ "ssh_key": pubkey })), false)?;
        log(&app, false, "public SSH key added to the Vast account");
        Ok("added".into())
    })
    .await
}

/// Attaches the public key to one instance (covers instances created before the key).
#[tauri::command]
pub async fn vast_attach_key(app: AppHandle, id: u64, pubkey: String) -> Result<(), String> {
    blocking(move || {
        call(&app, "POST", &format!("/instances/{id}/ssh/"), &[], Some(json!({ "ssh_key": pubkey.trim() })), false)?;
        log(&app, false, format!("public SSH key attached to instance {id}"));
        Ok(())
    })
    .await
}
