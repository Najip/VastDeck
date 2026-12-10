//! Thin client for the Vast.ai REST API (https://docs.vast.ai/api-reference).
//! Every call sends the saved API key as a Bearer token. The key itself is never
//! logged; only the method and path are.

use crate::{api_key, log};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::AppHandle;

const BASE: &str = "https://console.vast.ai/api/v0";

fn call(app: &AppHandle, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let key = api_key(app)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(40))
        .user_agent(concat!("VastDeck/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    let url = format!("{BASE}{path}");
    log(app, true, format!("vast api: {method} {path}"));
    let mut req = match method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        _ => return Err("unsupported method".into()),
    }
    .bearer_auth(key);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().map_err(|e| format!("Could not reach Vast.ai: {e}"))?;
    let status = resp.status();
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
        let hint = match status.as_u16() {
            401 | 403 => " (check the API key)",
            429 => " (too many requests, wait a few seconds)",
            _ => "",
        };
        log(app, false, format!("vast api error {status} on {method} {path}: {msg}"));
        return Err(format!("Vast.ai answered {}: {msg}{hint}", status.as_u16()));
    }
    Ok(value)
}

/// Lists the account's instances. Also used to check that the API key works.
#[tauri::command(async)]
pub fn vast_instances(app: AppHandle) -> Result<Value, String> {
    let v = call(&app, "GET", "/instances/", None)?;
    Ok(v["instances"].clone())
}

#[tauri::command(async)]
pub fn vast_instance(app: AppHandle, id: u64) -> Result<Value, String> {
    let v = call(&app, "GET", &format!("/instances/{id}/"), None)?;
    Ok(v["instances"].clone())
}

/// Searches on-demand single-GPU offers for the given card names, cheapest first.
#[tauri::command(async)]
pub fn vast_search(app: AppHandle, gpu_names: Vec<String>, disk: u32) -> Result<Value, String> {
    if gpu_names.is_empty() || gpu_names.iter().any(|n| n.len() > 40) {
        return Err("No GPU chosen.".into());
    }
    let body = json!({
        "gpu_name": { "in": gpu_names },
        "num_gpus": { "eq": 1 },
        "rentable": { "eq": true },
        "verified": { "eq": true },
        "disk_space": { "gte": disk },
        "allocated_storage": disk,
        "type": "on-demand",
        "order": [["dph_total", "asc"]],
        "limit": 8
    });
    let v = call(&app, "POST", "/bundles/", Some(body))?;
    let offers = v["offers"].clone();
    log(&app, false, format!("offer search: {} result(s)", offers.as_array().map(|a| a.len()).unwrap_or(0)));
    Ok(offers)
}

/// Rents an offer. Returns the new instance id. This is the call that starts billing.
#[tauri::command(async)]
pub fn vast_create(
    app: AppHandle,
    offer_id: u64,
    disk: u32,
    image: String,
    onstart: String,
    env: Value,
    label: String,
) -> Result<u64, String> {
    if !(8..=4000).contains(&disk) {
        return Err("Disk size is out of range.".into());
    }
    let body = json!({
        "image": image,
        "disk": disk,
        "runtype": "ssh_direct",
        "label": label,
        "env": env,
        "onstart": onstart,
        "target_state": "running"
    });
    log(&app, false, format!("renting offer {offer_id} ({disk} GB disk, image {image})"));
    let v = call(&app, "PUT", &format!("/asks/{offer_id}/"), Some(body))?;
    let id = v["new_contract"].as_u64().ok_or("Vast.ai did not return an instance id.")?;
    log(&app, false, format!("instance {id} created"));
    Ok(id)
}

/// state is "running" or "stopped".
#[tauri::command(async)]
pub fn vast_set_state(app: AppHandle, id: u64, state: String) -> Result<(), String> {
    if state != "running" && state != "stopped" {
        return Err("Unknown state.".into());
    }
    call(&app, "PUT", &format!("/instances/{id}/"), Some(json!({ "state": state })))?;
    log(&app, false, format!("instance {id}: asked for state {state}"));
    Ok(())
}

#[tauri::command(async)]
pub fn vast_destroy(app: AppHandle, id: u64) -> Result<(), String> {
    call(&app, "DELETE", &format!("/instances/{id}/"), None)?;
    log(&app, false, format!("instance {id} destroyed"));
    Ok(())
}

/// Adds this PC's public SSH key to the Vast account. "Already exists" is fine.
#[tauri::command(async)]
pub fn vast_add_key(app: AppHandle, pubkey: String) -> Result<String, String> {
    let pubkey = pubkey.trim().to_string();
    if !pubkey.starts_with("ssh-") {
        return Err("That is not a public SSH key.".into());
    }
    // Skip the upload when the account already has this key.
    if let Ok(existing) = call(&app, "GET", "/ssh/", None) {
        let body = pubkey.split_whitespace().nth(1).unwrap_or("");
        if !body.is_empty() && existing.to_string().contains(body) {
            return Ok("already on the account".into());
        }
    }
    call(&app, "POST", "/ssh/", Some(json!({ "ssh_key": pubkey })))?;
    log(&app, false, "public SSH key added to the Vast account");
    Ok("added".into())
}

/// Attaches the public key to one instance (covers instances created before the key).
#[tauri::command(async)]
pub fn vast_attach_key(app: AppHandle, id: u64, pubkey: String) -> Result<(), String> {
    call(&app, "POST", &format!("/instances/{id}/ssh/"), Some(json!({ "ssh_key": pubkey.trim() })))?;
    Ok(())
}
