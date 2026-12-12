//! Cloudflare Tunnel: the chat on the web, through cloudflared on this device.
//!
//! Two ways, both run by cloudflared on this PC or phone. Never on the rented
//! machine: it must not hold any token.
//!
//!  * Own address: a tunnel in the user's Cloudflare account and a name on their own
//!    domain (chat.example.com). VastDeck sets both up through the Cloudflare API,
//!    with a token the user makes for it, and runs cloudflared with the tunnel's own
//!    token. When the chat's local port moves (8080 was taken), the tunnel is pointed
//!    at the new one before cloudflared starts, so the address never changes.
//!  * Quick link: a random trycloudflare.com address, no account needed. It can be
//!    limited to listed email addresses, whose owners log in with a code Cloudflare
//!    sends them.
//!
//! Only the chat port is published: the model API has no login and stays local.
//! Before anything goes public the chat itself is asked (chat_web_check) whether it
//! has a login and an administrator already. The tokens are kept in cloudflare.json
//! in VastDeck's folder (owner only), never written to the log, and handed to
//! cloudflared in its environment, not on its command line.
//!
//! Running cloudflared: the desktop app holds it in a thread of its own (below); on
//! Android the tunnel keeper holds it next to the SSH tunnel (cli.rs).

use crate::host::AppHandle;
use crate::util::{
    cf_dns_record, cf_emails, cf_error_text, cf_id_ok, cf_ingress, cf_label, cf_ready_connections, cf_tunnel_name, chat_web_check,
};
use crate::{blocking, data_dir, log};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

const API: &str = "https://api.cloudflare.com/client/v4";
const FILE: &str = "cloudflare.json";

// ---------- settings: cloudflare.json ----------

/// { apiToken, web: { zoneId, zoneName, accountId, hostname, tunnelId, tunnelToken,
/// dnsId, port } }
pub(crate) fn load(app: &AppHandle) -> Value {
    data_dir(app)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join(FILE)).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn save(app: &AppHandle, v: &Value) -> Result<(), String> {
    let path = data_dir(app)?.join(FILE);
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v).unwrap_or_default())
        .map_err(|e| format!("Could not save the Cloudflare settings: {e}"))?;
    // Only the owner may read the file that holds the tokens.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("Could not save the Cloudflare settings: {e}"))
}

fn api_token(s: &Value) -> Option<String> {
    s["apiToken"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

/// An empty configuration file, given to cloudflared so that no other one (a
/// ~/.cloudflared/config.yml of the user's own) changes what VastDeck runs.
pub(crate) fn config_file(app: &AppHandle) -> Result<PathBuf, String> {
    let path = data_dir(app)?.join("cloudflared.yml");
    if !path.exists() {
        std::fs::write(&path, "# VastDeck runs cloudflared with this file, so no other configuration is read.\n{}\n")
            .map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    }
    Ok(path)
}

// ---------- the Cloudflare API ----------

fn api_base() -> String {
    // Tests point a debug build at a stand-in server; release builds never move.
    #[cfg(debug_assertions)]
    if let Ok(b) = std::env::var("VASTDECK_CF_API") {
        if !b.is_empty() {
            return b;
        }
    }
    API.to_string()
}

/// One API call. Ok((HTTP status, answer)) whenever Cloudflare answered at all.
fn call_raw(app: &AppHandle, token: &str, method: &str, path: &str, query: &[(&str, String)], body: Option<Value>) -> Result<(u16, Value), String> {
    let client = crate::vast::client()?;
    let url = format!("{}{path}", api_base());
    log(app, true, format!("cloudflare api: {method} {path}"));
    let mut req = match method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        _ => return Err("unsupported method".into()),
    };
    req = req.bearer_auth(token);
    if !query.is_empty() {
        req = req.query(query);
    }
    if let Some(b) = &body {
        req = req.json(b);
    }
    let resp = req.send().map_err(|e| {
        let e = e.without_url();
        log(app, false, format!("cloudflare api unreachable on {method} {path}: {e}"));
        format!("Could not reach Cloudflare: {e}")
    })?;
    let code = resp.status().as_u16();
    let v: Value = serde_json::from_str(&resp.text().unwrap_or_default()).unwrap_or(Value::Null);
    Ok((code, v))
}

fn call(app: &AppHandle, token: &str, method: &str, path: &str, query: &[(&str, String)], body: Option<Value>) -> Result<Value, String> {
    let (code, v) = call_raw(app, token, method, path, query, body)?;
    if code < 300 && v["success"] == json!(true) {
        return Ok(v);
    }
    let why = cf_error_text(&v).unwrap_or_else(|| format!("HTTP {code}"));
    log(app, false, format!("cloudflare api {method} {path}: {code} {why}"));
    // A token Cloudflare does not know, or one cut off while pasting.
    let codes: Vec<i64> = v["errors"].as_array().map(|e| e.iter().filter_map(|e| e["code"].as_i64()).collect()).unwrap_or_default();
    let bad_token = (matches!(code, 401 | 403) && codes.iter().any(|c| matches!(c, 9109 | 1000)))
        || (code == 400 && codes.iter().any(|c| (6000..7000).contains(c)));
    Err(if bad_token {
        format!("Cloudflare did not accept the token: {why}.")
    } else if matches!(code, 401 | 403) {
        format!("The token is not allowed to do that: {why}. It needs Account · Cloudflare Tunnel · Edit, Zone · DNS · Edit and Zone · Zone · Read.")
    } else {
        format!("Cloudflare answered {code}: {why}.")
    })
}

/// The domains the token may use (up to 250), sorted by name.
fn list_zones(app: &AppHandle, token: &str) -> Result<Vec<Value>, String> {
    let mut zones = Vec::new();
    for page in 1..=5 {
        let v = call(app, token, "GET", "/zones", &[("per_page", "50".into()), ("page", page.to_string())], None)?;
        zones.extend(crate::util::cf_zones(&v));
        if v["result_info"]["total_pages"].as_u64().unwrap_or(1) <= page {
            break;
        }
    }
    zones.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(zones)
}

// ---------- commands: the account and the address ----------

fn last4(t: &str) -> String {
    let n = t.chars().count();
    t.chars().skip(n.saturating_sub(4)).collect()
}

pub(crate) fn status_value(app: &AppHandle) -> Value {
    let s = load(app);
    let token = api_token(&s).unwrap_or_default();
    let web = &s["web"];
    json!({
        "hasToken": !token.is_empty(),
        "tokenHint": last4(&token),
        "web": if web["hostname"].is_string() && web["tunnelToken"].is_string() {
            json!({ "hostname": web["hostname"], "zone": web["zoneName"], "port": web["port"] })
        } else {
            Value::Null
        },
        "run": run_status(app),
    })
}

/// What is set up and what runs: { hasToken, tokenHint, web: { hostname, zone, port }
/// or null, run: { active, mode, port, running, online, connections, url, error } }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status_value(&app))).await
}

/// Checks a Cloudflare API token by listing the domains it may use, and keeps it
/// only when that works and finds at least one. Returns { zones }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_set_token(app: AppHandle, token: String) -> Result<Value, String> {
    blocking(move || {
        let token = token.trim().to_string();
        if token.is_empty() || token.len() > 300 || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("That does not look like a Cloudflare API token.".into());
        }
        let zones = list_zones(&app, &token).map_err(|e| format!("{e} The token was not kept."))?;
        if zones.is_empty() {
            return Err("The token works, but it sees no domain. Give it Zone · Zone · Read and Zone · DNS · Edit for your domain (or add a domain to Cloudflare first). The token was not kept.".into());
        }
        let mut s = load(&app);
        s["apiToken"] = json!(token);
        save(&app, &s)?;
        log(&app, false, format!("Cloudflare API token saved; it sees {} domain(s)", zones.len()));
        Ok(json!({ "zones": zones }))
    })
    .await
}

/// Forgets the API token. An address that is set up keeps working (it runs on the
/// tunnel's own token); changing or removing it then needs a token again.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_forget_token(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let mut s = load(&app);
        if let Some(o) = s.as_object_mut() {
            o.remove("apiToken");
        }
        save(&app, &s)?;
        log(&app, false, "Cloudflare API token removed");
        Ok(status_value(&app))
    })
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_zones(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let token = api_token(&load(&app)).ok_or("Save a Cloudflare API token first.")?;
        Ok(json!({ "zones": list_zones(&app, &token)? }))
    })
    .await
}

/// Sets up the web address <name>.<domain>: a tunnel (made once, then reused), its
/// routing to the chat's port on this device, and the DNS name pointing at it. A
/// DNS name that is already used by anything else is never touched.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_setup(app: AppHandle, zone_id: String, name: String, port: u16) -> Result<Value, String> {
    blocking(move || {
        let s = load(&app);
        let token = api_token(&s).ok_or("Save a Cloudflare API token first.")?;
        let label = cf_label(&name)?;
        if !cf_id_ok(&zone_id) {
            return Err("Pick one of your domains.".into());
        }
        if port == 0 {
            return Err("The chat port is missing.".into());
        }
        let zone = call(&app, &token, "GET", &format!("/zones/{zone_id}"), &[], None)?["result"].clone();
        let zone_name = zone["name"].as_str().ok_or("Cloudflare did not name that domain.")?.to_ascii_lowercase();
        let account = zone["account"]["id"].as_str().filter(|a| cf_id_ok(a)).ok_or("Cloudflare did not say which account holds that domain.")?.to_string();
        let hostname = format!("{label}.{zone_name}");
        if let Some(old) = s["web"]["hostname"].as_str().filter(|o| *o != hostname) {
            return Err(format!("{old} is set up already. Remove it first, then set up the new address."));
        }
        // Look first, change nothing yet: the name must be free, or already ours.
        let tunnel_name = cf_tunnel_name(&hostname);
        let found = call(&app, &token, "GET", &format!("/accounts/{account}/cfd_tunnel"), &[("name", tunnel_name.clone()), ("is_deleted", "false".into())], None)?;
        let existing_tunnel = found["result"].as_array().and_then(|a| a.iter().find_map(|t| t["id"].as_str().filter(|i| cf_id_ok(i)).map(str::to_string)));
        let records = call(&app, &token, "GET", &format!("/zones/{zone_id}/dns_records"), &[("name", hostname.clone())], None)?;
        let mut dns_id = None;
        for r in records["result"].as_array().into_iter().flatten() {
            let points_at = r["content"].as_str().unwrap_or("");
            let ours = r["type"] == "CNAME" && existing_tunnel.as_deref().is_some_and(|t| points_at == format!("{t}.cfargotunnel.com"));
            if !ours {
                return Err(format!(
                    "{hostname} is already in use in Cloudflare (a {} record pointing at {points_at}). Pick another name, or delete that record in Cloudflare first.",
                    r["type"].as_str().unwrap_or("DNS")
                ));
            }
            dns_id = r["id"].as_str().map(str::to_string);
        }
        let tunnel_id = match existing_tunnel {
            Some(id) => id,
            None => {
                let made = call(&app, &token, "POST", &format!("/accounts/{account}/cfd_tunnel"), &[], Some(json!({ "name": tunnel_name, "config_src": "cloudflare" })))?;
                let id = made["result"]["id"].as_str().filter(|i| cf_id_ok(i)).ok_or("Cloudflare made the tunnel but did not give its id.")?.to_string();
                log(&app, false, format!("Cloudflare tunnel {tunnel_name} made ({id})"));
                id
            }
        };
        call(&app, &token, "PUT", &format!("/accounts/{account}/cfd_tunnel/{tunnel_id}/configurations"), &[], Some(cf_ingress(&hostname, port)))?;
        let dns_id = match dns_id {
            Some(id) => id,
            None => call(&app, &token, "POST", &format!("/zones/{zone_id}/dns_records"), &[], Some(cf_dns_record(&hostname, &tunnel_id)))?["result"]["id"]
                .as_str()
                .unwrap_or("")
                .to_string(),
        };
        let tunnel_token = call(&app, &token, "GET", &format!("/accounts/{account}/cfd_tunnel/{tunnel_id}/token"), &[], None)?["result"]
            .as_str()
            .filter(|t| !t.is_empty())
            .ok_or("Cloudflare did not give the tunnel's token.")?
            .to_string();
        let mut s = load(&app);
        s["web"] = json!({
            "zoneId": zone_id, "zoneName": zone_name, "accountId": account, "hostname": hostname,
            "tunnelId": tunnel_id, "tunnelToken": tunnel_token, "dnsId": dns_id, "port": port,
        });
        save(&app, &s)?;
        log(&app, false, format!("web address set up: https://{hostname} (tunnel {tunnel_id}, chat port {port})"));
        Ok(status_value(&app))
    })
    .await
}

/// Points the address at the chat's port on this device when it moved since it
/// was set up (8080 was taken, say). Needs the API token for that.
pub(crate) fn reroute(app: &AppHandle, port: u16) -> Result<(), String> {
    let mut s = load(app);
    let web = s["web"].clone();
    if web["port"].as_u64() == Some(u64::from(port)) {
        return Ok(());
    }
    let host = web["hostname"].as_str().unwrap_or("");
    let (account, tunnel) = (web["accountId"].as_str().unwrap_or(""), web["tunnelId"].as_str().unwrap_or(""));
    if !cf_id_ok(account) || !cf_id_ok(tunnel) {
        return Err("Set up the web address first.".into());
    }
    let token = api_token(&s).ok_or_else(|| {
        format!("The chat now uses port {port} on this device, and {host} still leads to port {}. Save a Cloudflare API token again so VastDeck can change that.", web["port"])
    })?;
    call(app, &token, "PUT", &format!("/accounts/{account}/cfd_tunnel/{tunnel}/configurations"), &[], Some(cf_ingress(host, port)))?;
    s["web"]["port"] = json!(port);
    save(app, &s)?;
    log(app, false, format!("{host} now leads to the chat on port {port}"));
    Ok(())
}

/// Takes the address down for good: stops cloudflared, deletes the DNS name and
/// the tunnel in Cloudflare. Anything already gone there counts as removed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_remove(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let s = load(&app);
        let web = s["web"].clone();
        if !web.is_object() {
            return Ok(status_value(&app));
        }
        let token = api_token(&s).ok_or("Save a Cloudflare API token again first: VastDeck needs it to delete the DNS name and the tunnel.")?;
        if run_status(&app)["mode"] == "own" {
            run_stop(&app);
        }
        let (zone, account, tunnel) = (web["zoneId"].as_str().unwrap_or(""), web["accountId"].as_str().unwrap_or(""), web["tunnelId"].as_str().unwrap_or(""));
        let gone = |r: Result<(u16, Value), String>, what: &str| -> Result<(), String> {
            let (code, v) = r?;
            if code < 300 || code == 404 {
                Ok(())
            } else {
                Err(format!("Cloudflare would not delete {what}: {}.", cf_error_text(&v).unwrap_or_else(|| format!("HTTP {code}"))))
            }
        };
        if let Some(dns) = web["dnsId"].as_str().filter(|d| cf_id_ok(d) && cf_id_ok(zone)) {
            gone(call_raw(&app, &token, "DELETE", &format!("/zones/{zone}/dns_records/{dns}"), &[], None), "the DNS name")?;
        }
        if cf_id_ok(account) && cf_id_ok(tunnel) {
            // Connections Cloudflare still remembers would keep the tunnel from going.
            let _ = call_raw(&app, &token, "DELETE", &format!("/accounts/{account}/cfd_tunnel/{tunnel}/connections"), &[], None);
            gone(call_raw(&app, &token, "DELETE", &format!("/accounts/{account}/cfd_tunnel/{tunnel}"), &[], None), "the tunnel")?;
        }
        let mut s = load(&app);
        if let Some(o) = s.as_object_mut() {
            o.remove("web");
        }
        save(&app, &s)?;
        log(&app, false, format!("web address {} removed", web["hostname"].as_str().unwrap_or("")));
        Ok(status_value(&app))
    })
    .await
}

/// Asks the chat (Open WebUI, through the tunnel) about its login before it goes on
/// the web: { stop: [reasons not to], note: [things to know] }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_check_chat(port: u16) -> Result<Value, String> {
    blocking(move || {
        // no_proxy: a system-wide proxy must never be asked for a localhost address.
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
        let v = client
            .get(format!("http://127.0.0.1:{port}/api/config"))
            .send()
            .ok()
            .and_then(|r| r.json::<Value>().ok())
            .unwrap_or(Value::Null);
        let (stop, note) = chat_web_check(&v);
        Ok(json!({ "stop": stop, "note": note }))
    })
    .await
}

/// Replaces the Cloudflare settings with those of a backup (backup.rs). A running
/// cloudflared is stopped first: it ran with the old ones.
pub(crate) fn restore(app: &AppHandle, v: &Value) -> Result<(), String> {
    run_stop(app);
    save(app, v)
}

// ---------- commands: running cloudflared ----------

/// What should run: { mode: "own" | "quick", port, emails }. Checked here, so the
/// runners only ever see something valid.
fn want(app: &AppHandle, mode: &str, port: u16, emails: &str) -> Result<Value, String> {
    if port == 0 {
        return Err("The chat port is missing.".into());
    }
    match mode {
        "own" => {
            if !status_value(app)["web"].is_object() {
                return Err("Set up your web address first.".into());
            }
            Ok(json!({ "mode": "own", "port": port, "emails": [] }))
        }
        "quick" => Ok(json!({ "mode": "quick", "port": port, "emails": cf_emails(emails)? })),
        _ => Err("Unknown way to put the chat on the web.".into()),
    }
}

/// Starts cloudflared for the chat on `port` (or leaves it alone when it already
/// runs exactly that). Returns { started, run }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_start(app: AppHandle, mode: String, port: u16, emails: String) -> Result<Value, String> {
    blocking(move || {
        let w = want(&app, &mode, port, &emails)?;
        let started = run_start(&app, w)?;
        Ok(json!({ "started": started, "run": run_status(&app) }))
    })
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cf_stop(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        run_stop(&app);
        Ok(run_status(&app))
    })
    .await
}

/// The command line for a wish, and the tunnel token for its environment. For the
/// own address, the tunnel is first pointed at the chat's current port.
pub(crate) fn launch(app: &AppHandle, w: &Value, metrics: u16) -> Result<(Vec<String>, Option<String>), String> {
    let port = w["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p > 0).ok_or("The chat port is missing.")?;
    let config = config_file(app)?;
    let mut args: Vec<String> = vec![
        "tunnel".into(),
        "--no-autoupdate".into(),
        "--config".into(),
        config.to_string_lossy().to_string(),
        "--metrics".into(),
        format!("127.0.0.1:{metrics}"),
    ];
    match w["mode"].as_str() {
        Some("own") => {
            reroute(app, port)?;
            let token = load(app)["web"]["tunnelToken"].as_str().filter(|t| !t.is_empty()).ok_or("Set up your web address first.")?.to_string();
            args.push("run".into());
            Ok((args, Some(token)))
        }
        Some("quick") => {
            args.push("--url".into());
            args.push(format!("http://127.0.0.1:{port}"));
            for e in w["emails"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                args.push("--allowed-mail".into());
                args.push(e.to_string());
            }
            Ok((args, None))
        }
        _ => Err("Unknown way to put the chat on the web.".into()),
    }
}

/// A free port on this device for cloudflared's status page (metrics).
pub(crate) fn free_local_port() -> Option<u16> {
    std::net::TcpListener::bind(("127.0.0.1", 0)).ok().and_then(|l| l.local_addr().ok()).map(|a| a.port())
}

/// Asks a running cloudflared how it is doing: (connections to Cloudflare, the
/// quick link's host name when it has one).
pub(crate) fn probe(metrics: u16) -> (u64, Option<String>) {
    let Ok(client) = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_millis(1500)).build() else {
        return (0, None);
    };
    let get = |path: &str| client.get(format!("http://127.0.0.1:{metrics}{path}")).send().ok().and_then(|r| r.text().ok());
    let conns = get("/ready").map(|b| cf_ready_connections(&b)).unwrap_or(0);
    let quick = get("/quicktunnel")
        .and_then(|b| serde_json::from_str::<Value>(&b).ok())
        .and_then(|v| v["hostname"].as_str().filter(|h| h.ends_with(".trycloudflare.com")).map(|h| format!("https://{h}")));
    (conns, quick)
}

/// The address a running wish is reached at, as far as it is known.
pub(crate) fn address(app: &AppHandle, w: &Value, quick_url: Option<String>) -> Option<String> {
    match w["mode"].as_str() {
        Some("own") => load(app)["web"]["hostname"].as_str().map(|h| format!("https://{h}")),
        _ => quick_url,
    }
}

// ---------- the desktop runner ----------

#[cfg(feature = "desktop")]
pub use desktop_run::CfShared;
#[cfg(feature = "desktop")]
use desktop_run::{run_start, run_status, run_stop};
#[cfg(feature = "desktop")]
pub(crate) use desktop_run::stop_for_exit;

#[cfg(feature = "cli")]
use crate::cli::{cf_run_start as run_start, cf_run_status as run_status, cf_run_stop as run_stop};

#[cfg(feature = "desktop")]
mod desktop_run {
    //! The desktop app runs cloudflared as a child process, watched by a thread of
    //! its own that restarts it (waiting longer each time) if it ever stops.
    use super::{address, free_local_port, launch, probe};
    use crate::host::{AppHandle, Manager};
    use crate::ssh::quiet;
    use crate::util::{cf_log_parts, cf_quick_url};
    use crate::{log, AppState};
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    pub struct CfRun {
        /// Bumped on every start and stop: a watcher thread of an older run ends.
        gen: u64,
        want: Option<Value>,
        /// The run's watcher is at work: cloudflared runs, or it waits to start it
        /// again. Asking again for the same thing then changes nothing, so the page
        /// asking every few seconds never cuts the wait short.
        watching: bool,
        child: Option<Child>,
        metrics: u16,
        url: Option<String>,
        error: Option<String>,
    }

    /// The runner, shared by the app and its watcher thread.
    pub type CfShared = Arc<Mutex<CfRun>>;
    /// Writes a line to VastDeck's log: (diagnostic only, text).
    type Say = Arc<dyn Fn(bool, String) + Send + Sync>;

    fn with<T>(run: &CfShared, f: impl FnOnce(&mut CfRun) -> T) -> Option<T> {
        run.lock().ok().map(|mut r| f(&mut r))
    }

    fn shared(app: &AppHandle) -> CfShared {
        app.state::<AppState>().cf.clone()
    }

    pub fn run_status(app: &AppHandle) -> Value {
        let snap = with(&shared(app), |r| {
            let alive = r.child.as_mut().map(|c| matches!(c.try_wait(), Ok(None))).unwrap_or(false);
            (r.want.clone(), r.metrics, r.url.clone(), r.error.clone(), alive)
        });
        let Some((Some(w), metrics, url, error, alive)) = snap else {
            return json!({ "active": false });
        };
        let (conns, quick) = if alive { probe(metrics) } else { (0, None) };
        json!({
            "active": true,
            "mode": w["mode"],
            "port": w["port"],
            "running": alive,
            "online": conns > 0,
            "connections": conns,
            "url": address(app, &w, url.or(quick)),
            "error": if conns > 0 { Value::Null } else { json!(error) },
        })
    }

    /// Ends the run: its watcher stops, and cloudflared with it. True when
    /// cloudflared was running.
    fn stop(run: &CfShared) -> bool {
        let child = with(run, |r| {
            r.gen += 1;
            r.want = None;
            r.watching = false;
            r.url = None;
            r.error = None;
            r.child.take()
        })
        .flatten();
        let Some(mut c) = child else { return false };
        let _ = c.kill();
        let _ = c.wait();
        true
    }

    /// True when exactly this is being run already (or tried again after a pause).
    fn same(run: &CfShared, w: &Value) -> bool {
        with(run, |r| r.watching && r.want.as_ref() == Some(w)).unwrap_or(false)
    }

    /// Makes `w` the run, and gives the number its watcher goes by.
    fn begin(run: &CfShared, w: &Value, metrics: u16) -> Option<u64> {
        with(run, |r| {
            r.gen += 1;
            r.want = Some(w.clone());
            r.watching = true;
            r.metrics = metrics;
            r.url = None;
            r.error = None;
            r.gen
        })
    }

    pub fn run_stop(app: &AppHandle) {
        if stop(&shared(app)) {
            log(app, false, "cloudflared stopped");
        }
    }

    pub(crate) fn stop_for_exit(app: &AppHandle) {
        run_stop(app);
    }

    pub fn run_start(app: &AppHandle, w: Value) -> Result<bool, String> {
        let run = shared(app);
        if same(&run, &w) {
            return Ok(false);
        }
        run_stop(app);
        let exe = crate::cloudflared::binary(app).ok_or_else(|| format!("cloudflared is not on {} yet.", crate::THIS_DEVICE))?;
        let metrics = free_local_port().ok_or_else(|| format!("No free port on {} for cloudflared's status.", crate::THIS_DEVICE))?;
        let (args, token) = launch(app, &w, metrics)?;
        let gen = begin(&run, &w, metrics).ok_or("The Cloudflare runner is busy.")?;
        log(app, false, format!("starting cloudflared ({}, chat port {})", w["mode"].as_str().unwrap_or(""), w["port"]));
        let say: Say = {
            let app = app.clone();
            Arc::new(move |diag, text| log(&app, diag, text))
        };
        std::thread::spawn(move || watch(run, say, gen, exe, args, token));
        Ok(true)
    }

    fn current(run: &CfShared, gen: u64) -> bool {
        with(run, |r| r.gen == gen).unwrap_or(false)
    }

    /// Runs cloudflared and starts it again when it stops, until the run is replaced.
    fn watch(run: CfShared, say: Say, gen: u64, exe: String, args: Vec<String>, token: Option<String>) {
        let mut fails = 0u32;
        loop {
            if !current(&run, gen) {
                return;
            }
            let mut cmd = Command::new(&exe);
            quiet(&mut cmd).args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
            if let Some(t) = &token {
                cmd.env("TUNNEL_TOKEN", t);
            }
            let started = Instant::now();
            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    // Not tried again here: the next start (the page asks on every
                    // tunnel check) looks for the program again.
                    with(&run, |r| {
                        if r.gen == gen {
                            r.error = Some(format!("Could not run cloudflared: {e}"));
                            r.watching = false;
                        }
                    });
                    return;
                }
            };
            let stderr = child.stderr.take();
            let kept = with(&run, |r| {
                if r.gen == gen {
                    r.child = Some(child);
                    None
                } else {
                    Some(child)
                }
            });
            if let Some(Some(mut c)) = kept {
                let _ = c.kill();
                let _ = c.wait();
                return;
            }
            // The last error line, or else the first plain line (cloudflared prints
            // "Provided Tunnel token is not valid." without a time stamp, then help).
            let (mut last_err, mut plain): (Option<String>, Option<String>) = (None, None);
            if let Some(se) = stderr {
                for line in BufReader::new(se).lines().map_while(Result::ok) {
                    let (is_err, text) = cf_log_parts(&line);
                    if text.is_empty() {
                        continue;
                    }
                    say(true, format!("cloudflared: {text}"));
                    if let Some(u) = cf_quick_url(&line) {
                        with(&run, |r| if r.gen == gen { r.url = Some(u.clone()) });
                    }
                    if text.starts_with("Registered tunnel connection") {
                        fails = 0;
                        with(&run, |r| if r.gen == gen { r.error = None });
                    } else if is_err {
                        // Shown while there is no connection yet: cloudflared keeps
                        // trying by itself (a network that blocks it, say).
                        with(&run, |r| if r.gen == gen { r.error = Some(text.clone()) });
                        last_err = Some(text);
                    } else if plain.is_none() && !line.starts_with(|c: char| c.is_ascii_digit()) {
                        plain = Some(text);
                    }
                }
            }
            // Its output ended: cloudflared is ending.
            let child = with(&run, |r| if r.gen == gen { r.child.take() } else { None }).flatten();
            let Some(mut child) = child else { return };
            let code = child.wait().ok().and_then(|s| s.code());
            if !current(&run, gen) {
                return;
            }
            // A run that held for a while counts as a drop, not as a failure to start.
            fails = if started.elapsed() > Duration::from_secs(60) { 1 } else { fails + 1 };
            let why = last_err.or(plain).unwrap_or_else(|| format!("cloudflared stopped (exit {code:?})"));
            say(false, format!("cloudflared stopped: {why}"));
            with(&run, |r| if r.gen == gen { r.error = Some(why) });
            let wait = Duration::from_secs((3u64 << fails.min(5).saturating_sub(1)).min(60));
            let until = Instant::now() + wait;
            while Instant::now() < until {
                if !current(&run, gen) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }

    #[cfg(all(test, unix))]
    mod tests {
        //! The runner with stand-ins for cloudflared: shell scripts that print what
        //! cloudflared prints, and note each time they are run.
        use super::*;
        use std::path::Path;
        use std::thread::JoinHandle;

        fn fake(dir: &Path, name: &str, body: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\necho run >> \"$0.runs\"\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p.to_string_lossy().to_string()
        }
        fn runs(exe: &str) -> usize {
            std::fs::read_to_string(format!("{exe}.runs")).map(|t| t.lines().count()).unwrap_or(0)
        }
        fn until(secs: u64, f: impl Fn() -> bool) -> bool {
            let end = Instant::now() + Duration::from_secs(secs);
            while Instant::now() < end {
                if f() {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            f()
        }
        fn go(run: &CfShared, w: &Value, exe: &str) -> JoinHandle<()> {
            stop(run);
            let gen = begin(run, w, 0).unwrap();
            let (run, exe) = (run.clone(), exe.to_string());
            let say: Say = Arc::new(|_, _| {});
            std::thread::spawn(move || watch(run, say, gen, exe, Vec::new(), None))
        }
        /// (quick link, error, cloudflared running)
        fn state(run: &CfShared) -> (Option<String>, Option<String>, bool) {
            with(run, |r| (r.url.clone(), r.error.clone(), r.child.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None))))).unwrap()
        }

        #[test]
        fn desktop_runner_keeps_cloudflared_going() {
            let dir = std::env::temp_dir().join(format!("vd-cf-run-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let run: CfShared = Default::default();
            let w = json!({ "mode": "quick", "port": 8080, "emails": [] });

            // A quick link: an error while it looks for Cloudflare, then the link.
            let ok = fake(
                &dir,
                "ok",
                "echo '2026-12-10T10:00:00Z ERR Failed to dial a quic connection' >&2\nsleep 1\n\
                 echo '2026-12-10T10:00:01Z INF |  https://abc-def-ghi.trycloudflare.com   |' >&2\n\
                 echo '2026-12-10T10:00:02Z INF Registered tunnel connection connIndex=0 protocol=quic' >&2\nexec sleep 30",
            );
            let h = go(&run, &w, &ok);
            assert!(until(3, || state(&run).1.as_deref() == Some("Failed to dial a quic connection")), "{:?}", state(&run));
            assert!(
                until(5, || state(&run) == (Some("https://abc-def-ghi.trycloudflare.com".into()), None, true)),
                "{:?}",
                state(&run)
            );
            assert!(same(&run, &w), "asking again for the same leaves it running");
            assert!(!same(&run, &json!({ "mode": "quick", "port": 8081, "emails": [] })));
            assert!(stop(&run), "stop ends cloudflared");
            assert!(until(3, || h.is_finished()), "the watcher ends with its run");
            assert_eq!(runs(&ok), 1);

            // A bad token: the reason shows, the next try waits, and asking again
            // in the meantime does not cut the wait short.
            let bad = fake(&dir, "bad", "echo 'Provided Tunnel token is not valid.' >&2\necho \"See 'cloudflared tunnel run --help'.\" >&2\nexit 1");
            let h = go(&run, &w, &bad);
            assert!(until(3, || state(&run).1.as_deref() == Some("Provided Tunnel token is not valid.")), "{:?}", state(&run));
            assert!(same(&run, &w), "still at work while it waits");
            std::thread::sleep(Duration::from_millis(1500));
            assert_eq!(runs(&bad), 1, "waits before trying again");
            assert!(until(4, || runs(&bad) == 2), "then tries again");
            stop(&run);
            assert!(until(3, || h.is_finished()), "the watcher ends with its run");

            // No program at all: the reason shows, and the next start looks again.
            let missing = dir.join("missing").to_string_lossy().to_string();
            let h = go(&run, &w, &missing);
            assert!(until(3, || h.is_finished()));
            assert!(state(&run).1.unwrap_or_default().starts_with("Could not run cloudflared"), "{:?}", state(&run));
            assert!(!same(&run, &w), "a new start tries again");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
