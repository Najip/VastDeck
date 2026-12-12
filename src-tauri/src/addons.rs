//! Add-ons for the chat (Open WebUI on this device), set when presets are applied:
//!
//! - **Trim old tool output**: a filter function of VastDeck's own
//!   (addons/vastdeck_trim_tools.py) that cuts the output of earlier tool calls down
//!   before a chat goes to the model, and Open WebUI's own limit for one tool result
//!   (TOOL_OUTPUT_MAX_CHARS, 100,000 characters as it comes).
//! - **Ghidra**: a connection to the MCP server of the ReVa extension in an open Ghidra
//!   (devtools.rs installs it), so the chat's model can work in that Ghidra window.
//!
//! Both need an admin account in Open WebUI. Nothing here holds a key.

use crate::basics::webui_req;
use crate::host::AppHandle;
use crate::{blocking, build_label, log};
use serde_json::{json, Value};
use std::time::Duration;

/// The filter's id in Open WebUI (letters, digits and underscores only).
pub(crate) const FILTER_ID: &str = "vastdeck_trim_tools";
const FILTER_NAME: &str = "VastDeck: trim old tool output";
const FILTER_SRC: &str = include_str!("../addons/vastdeck_trim_tools.py");
/// The version in the filter's header. Open WebUI may rewrite a function's source when
/// it saves it, so the one there is told from this one by its version line.
const FILTER_VERSION: &str = "version: 1.0.0";
/// VastDeck's Ghidra connection in Open WebUI; a model names it "server:mcp:vastdeck-ghidra".
pub(crate) const GHIDRA_ID: &str = "vastdeck-ghidra";

fn admin(code: u16, what: &str) -> Result<(), String> {
    if code == 401 || code == 403 {
        return Err(format!("{what} needs an admin account in Open WebUI."));
    }
    Ok(())
}

/// The filter's settings, within what makes sense.
pub(crate) fn valves(keep: u32, old: u32) -> Result<Value, String> {
    if keep > 50 || !(old == 0 || (200..=200_000).contains(&old)) {
        return Err("The trim settings are out of range.".into());
    }
    Ok(json!({ "keep_recent": keep, "old_max_chars": old }))
}

/// Sets the filter: created or brought up to date, switched on for every model, with
/// its settings; `on` false switches VastDeck's off when it is there (it stays in
/// Open WebUI's list, where it can be deleted). Answers what was done.
fn filter_set(app: &AppHandle, port: u16, token: &str, on: bool, keep: u32, old: u32) -> Result<&'static str, String> {
    let at = format!("/api/v1/functions/id/{FILTER_ID}");
    // Open WebUI answers 401 both for "not an admin" and for "no such function"; the
    // page asks only for admins, and a create that is refused says which it was.
    let (code, cur) = webui_req(app, port, "GET", &at, Some(token), None)?;
    let there = code == 200 && cur["id"] == json!(FILTER_ID);
    if !on {
        if there && cur["is_active"] == json!(true) {
            let (c, _) = webui_req(app, port, "POST", &format!("{at}/toggle"), Some(token), None)?;
            if c != 200 {
                return Err(format!("Open WebUI did not switch the filter off ({c})."));
            }
            return Ok("off");
        }
        return Ok("absent");
    }
    let v = valves(keep, old)?;
    let form = json!({ "id": FILTER_ID, "name": FILTER_NAME, "content": FILTER_SRC,
        "meta": { "description": "Cuts the output of earlier tool calls down, so long tasks fit the model's context. Set by VastDeck." } });
    let mut did = "same";
    let cur = if !there {
        let (c, made) = webui_req(app, port, "POST", "/api/v1/functions/create", Some(token), Some(form))?;
        if c == 404 || c == 405 {
            return Err("This Open WebUI has no functions.".into());
        }
        admin(c, "Adding a filter")?;
        if c != 200 {
            return Err(format!("Open WebUI refused the filter ({c}{}).", made["detail"].as_str().map(|d| format!(": {d}")).unwrap_or_default()));
        }
        did = "created";
        made
    } else if !cur["content"].as_str().unwrap_or("").contains(FILTER_VERSION) {
        let (c, new) = webui_req(app, port, "POST", &format!("{at}/update"), Some(token), Some(form))?;
        if c != 200 {
            return Err(format!("Open WebUI refused the newer filter ({c})."));
        }
        did = "updated";
        new
    } else {
        cur
    };
    // On, and for every model: both are switches that flip.
    for (field, path) in [("is_active", "toggle"), ("is_global", "toggle/global")] {
        if cur[field] != json!(true) {
            let (c, _) = webui_req(app, port, "POST", &format!("{at}/{path}"), Some(token), None)?;
            if c != 200 {
                return Err(format!("Open WebUI did not switch the filter on ({c})."));
            }
            if did == "same" {
                did = "on";
            }
        }
    }
    let (c, _) = webui_req(app, port, "POST", &format!("{at}/valves/update"), Some(token), Some(v))?;
    if c != 200 {
        return Err(format!("Open WebUI refused the filter's settings ({c})."));
    }
    Ok(did)
}

/// Sets Open WebUI's own limit for one tool result (0: left as it is). The admin
/// settings are read and sent back whole with that one value changed, and only when
/// it differs. Answers the limit before, or null when nothing was changed.
fn limit_set(app: &AppHandle, port: u16, token: &str, limit: u32) -> Result<Value, String> {
    if limit == 0 {
        return Ok(Value::Null);
    }
    if !(1000..=1_000_000).contains(&limit) {
        return Err("The limit for a tool result is out of range.".into());
    }
    let path = "/api/v1/auths/admin/config";
    let (code, mut cur) = webui_req(app, port, "GET", path, Some(token), None)?;
    admin(code, "The limit for a tool result")?;
    if code != 200 || !cur.is_object() {
        return Err(format!("Could not read Open WebUI's admin settings ({code})."));
    }
    if cur.get("TOOL_OUTPUT_MAX_CHARS").is_none() {
        return Err("This Open WebUI has no limit for tool results yet: it came in Open WebUI 0.14.".into());
    }
    let before = cur["TOOL_OUTPUT_MAX_CHARS"].clone();
    if before == json!(limit) {
        return Ok(Value::Null);
    }
    cur["TOOL_OUTPUT_MAX_CHARS"] = json!(limit);
    let (code, _) = webui_req(app, port, "POST", path, Some(token), Some(cur))?;
    if code != 200 {
        return Err(format!("Open WebUI refused the limit for a tool result ({code})."));
    }
    Ok(json!({ "before": before }))
}

/// The trim add-on: VastDeck's filter (`trim`, keeping the `keep` newest tool results
/// whole and cutting older ones to `old` characters) and Open WebUI's limit for one
/// tool result (`limit` characters; 0 leaves it). Each part answers for itself, so one
/// that fails does not hide the other.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_addons(app: AppHandle, port: u16, token: String, trim: bool, keep: u32, old: u32, limit: u32) -> Result<Value, String> {
    blocking(move || {
        let f = filter_set(&app, port, &token, trim, keep, old);
        let l = limit_set(&app, port, &token, limit);
        log(&app, false, format!("chat add-ons: filter {}, limit {}", f.as_ref().map(|s| s.to_string()).unwrap_or_else(|e| e.clone()),
            match &l { Ok(Value::Null) => "as it was".to_string(), Ok(_) => format!("set to {limit}"), Err(e) => e.clone() }));
        Ok(json!({
            "filter": f.as_ref().ok(), "filterError": f.as_ref().err(),
            "limit": l.as_ref().ok().filter(|v| !v.is_null()).map(|_| limit), "limitError": l.as_ref().err(),
        }))
    })
    .await
}

/// Open WebUI's connection to ReVa's MCP server in Ghidra on this device.
pub(crate) fn ghidra_connection(gport: u16) -> Value {
    json!({ "url": format!("http://127.0.0.1:{gport}/mcp/message"), "path": "", "type": "mcp", "auth_type": "none", "key": "",
        "headers": null, "config": { "enable": true },
        "info": { "id": GHIDRA_ID, "name": "Ghidra",
                  "description": "The Ghidra window open on this device, through its ReVa extension: programs, functions, decompiled code, renaming and comments. Set by VastDeck." } })
}

/// The list of connections with VastDeck's Ghidra one replaced (`conn`) or taken out.
/// None when nothing would change.
pub(crate) fn ghidra_merge(list: &[Value], conn: Option<Value>) -> Option<Vec<Value>> {
    let mut out: Vec<Value> = list.iter().filter(|c| c["info"]["id"] != json!(GHIDRA_ID)).cloned().collect();
    match conn {
        None if out.len() == list.len() => return None,
        None => {}
        Some(c) => {
            if list.contains(&c) && out.len() + 1 == list.len() {
                return None;
            }
            out.push(c);
        }
    }
    Some(out)
}

/// Adds the Ghidra connection to Open WebUI on this device (`on`), for ReVa on port
/// `gport`, or takes VastDeck's out. Other tool servers stay as they are. Only Open
/// WebUI's admins can use it (it gives no access grants).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_ghidra(app: AppHandle, port: u16, token: String, on: bool, gport: u16) -> Result<Value, String> {
    blocking(move || {
        if on && (gport == 0 || gport == port) {
            return Err(if gport == port {
                format!("Ghidra's port cannot be {port}: that is Open WebUI's. In Ghidra, set ReVa's Server Port to another one (Edit > Tool Options > ReVa Server Options) and type it here.")
            } else {
                "Give the port of ReVa in Ghidra.".into()
            });
        }
        // Open WebUI 0.14 calls them connectors; older ones tool_servers.
        let mut path = "/api/v1/configs/connectors";
        let (mut code, mut cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        // An Open WebUI before 0.14 answers a path it does not know with its web page
        // (200, not JSON), and refuses the save (405): only a list counts as connectors.
        if code == 404 || code == 405 || (code == 200 && !cur["TOOL_SERVER_CONNECTIONS"].is_array()) {
            path = "/api/v1/configs/tool_servers";
            (code, cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        }
        admin(code, "Adding Ghidra")?;
        if code != 200 {
            return Err(format!("Could not read Open WebUI's tool servers ({code})."));
        }
        let list: Vec<Value> = cur["TOOL_SERVER_CONNECTIONS"].as_array().cloned().unwrap_or_default();
        let tool = format!("server:mcp:{GHIDRA_ID}");
        let Some(new) = ghidra_merge(&list, on.then(|| ghidra_connection(gport))) else {
            return Ok(json!({ "on": on, "changed": false, "tool": tool }));
        };
        let (code, _) = webui_req(&app, port, "POST", path, Some(&token), Some(json!({ "TOOL_SERVER_CONNECTIONS": new })))?;
        if code != 200 {
            return Err(format!("Open WebUI refused the tool servers ({code})."));
        }
        log(&app, false, if on { format!("Ghidra (port {gport}) set in the chat on this device") } else { "Ghidra taken out of the chat on this device".to_string() });
        Ok(json!({ "on": on, "changed": true, "tool": tool }))
    })
    .await
}

/// Whether ReVa answers in Ghidra on this device (port `gport`), and with how many
/// tools: an MCP session is started and its tools are listed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ghidra_check(app: AppHandle, gport: u16) -> Result<Value, String> {
    blocking(move || {
        if gport == 0 {
            return Err("Give the port of ReVa in Ghidra.".into());
        }
        // no_proxy: a system-wide proxy must never be asked for a localhost address.
        let c = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().map_err(|e| format!("Could not start the HTTP client: {e}"))?;
        let url = format!("http://127.0.0.1:{gport}/mcp/message");
        let post = |body: Value, session: Option<&str>| {
            let mut q = c.post(&url).header("Accept", "application/json, text/event-stream").header("Content-Type", "application/json");
            if let Some(s) = session {
                q = q.header("Mcp-Session-Id", s);
            }
            q.body(body.to_string()).send()
        };
        let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "VastDeck", "version": build_label() } } });
        let closed = format!("Nothing answers on port {gport} of this device. Open Ghidra with a project, switch the ReVa plugins on (File > Configure, in the project window and in the Code Browser), and check ReVa's Server Port.");
        let r = post(init, None).map_err(|_| closed.clone())?;
        let code = r.status().as_u16();
        let session = r.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
        let body = r.text().unwrap_or_default();
        let info = crate::github::mcp_json(&body).map(|v| v["result"]["serverInfo"].clone()).unwrap_or(Value::Null);
        if code != 200 || info.is_null() {
            return Err(format!("Port {gport} answers, but not as ReVa does ({code}). Another program may use that port (Open WebUI often uses 8080): set ReVa's Server Port in Ghidra to a free one and type it here."));
        }
        let _ = post(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), session.as_deref());
        let tools = post(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }), session.as_deref())
            .ok()
            .and_then(|r| r.text().ok())
            .and_then(|b| crate::github::mcp_json(&b))
            .and_then(|v| v["result"]["tools"].as_array().map(|a| a.len()));
        log(&app, false, format!("Ghidra's ReVa answers on port {gport}"));
        Ok(json!({ "ok": true, "server": info["name"], "version": info["version"], "tools": tools }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_filter_is_one_open_webui_takes() {
        assert!(FILTER_ID.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'));
        assert!(FILTER_SRC.contains("class Filter:") && FILTER_SRC.contains("def inlet(self, body: dict)") && FILTER_SRC.contains("title: VastDeck: trim old tool output") && FILTER_SRC.contains(FILTER_VERSION));
        assert_eq!(valves(2, 1500).unwrap(), json!({"keep_recent": 2, "old_max_chars": 1500}));
        assert!(valves(51, 1500).is_err() && valves(2, 50).is_err() && valves(0, 0).is_ok());
    }

    #[test]
    fn the_ghidra_connection_replaces_only_its_own() {
        let c = ghidra_connection(8765);
        assert_eq!(c["url"], json!("http://127.0.0.1:8765/mcp/message"));
        assert_eq!(c["auth_type"], json!("none"));
        let other = json!({"url": "x", "info": {"id": "vastdeck-github"}});
        let got = ghidra_merge(&[other.clone()], Some(c.clone())).unwrap();
        assert_eq!(got, vec![other.clone(), c.clone()]);
        // The same again changes nothing; another port replaces it; off takes it out.
        assert!(ghidra_merge(&got, Some(c.clone())).is_none());
        assert_eq!(ghidra_merge(&got, Some(ghidra_connection(9000))).unwrap()[1]["url"], json!("http://127.0.0.1:9000/mcp/message"));
        assert_eq!(ghidra_merge(&got, None).unwrap(), vec![other.clone()]);
        assert!(ghidra_merge(&[other], None).is_none());
    }
}
