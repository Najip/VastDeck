//! Signing in to GitHub with a code, the way `gh auth login` does: VastDeck's GitHub
//! App (catalog.json: github.clientId) and GitHub's device flow. VastDeck shows a short
//! code; the person enters it at github.com/login/device and allows VastDeck there.
//! What the chat can then reach is the App's permissions on the repositories the
//! person installed the App on, and never more than the person can reach.
//!
//! A sign-in gives a token for 8 hours and a renewal token for 6 months, kept in
//! settings.json (owner-only). VastDeck renews the token by itself: a token from the
//! device flow renews without a client secret, so none is in VastDeck. Renewing
//! replaces both tokens, so a sign-in belongs to one device: it is never in backups or
//! keys sync, and each device signs in on its own.
//!
//! The relay (desktop): Open WebUI on this PC reaches GitHub's tools at
//! http://127.0.0.1:<port>/mcp with a key of VastDeck's own. The relay checks that key,
//! puts the current GitHub token and the read-only and toolset headers on the request,
//! and passes it to GitHub's MCP server; the answer, events included, streams back.
//! Open WebUI never holds a GitHub token, and the tools work while VastDeck runs.

use crate::basics::{github_token, settings_read, settings_write};
use crate::host::AppHandle;
#[cfg(feature = "desktop")]
use crate::build_label;
use crate::{blocking, data_dir, epoch_secs, log};
use serde_json::{json, Value};
#[cfg(feature = "desktop")]
use std::io::{Read, Write};
#[cfg(feature = "desktop")]
use std::net::{TcpListener, TcpStream};
#[cfg(feature = "desktop")]
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub(crate) const LOGIN: &str = "https://github.com";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// The relay's port on 127.0.0.1, so Open WebUI's address for it stays the same.
#[cfg(feature = "desktop")]
const RELAY_PORT: u16 = 47216;
#[cfg(feature = "desktop")]
/// The largest request the relay passes on (MCP requests are small JSON).
const RELAY_MAX_BODY: usize = 8 << 20;

/// A GitHub App's client ID: "Iv" then letters, digits and dots.
pub(crate) fn client_ok(c: &str) -> bool {
    c.starts_with("Iv") && (6..=40).contains(&c.len()) && c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '.')
}

fn http() -> Result<&'static reqwest::blocking::Client, String> {
    crate::vast::client()
}

/// GitHub's answer at /login/...: JSON, with `error` when refused.
fn login_post(base: &str, path: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    let r = http()?
        .post(format!("{base}{path}"))
        .header("Accept", "application/json")
        .form(form)
        .send()
        .map_err(|e| format!("Could not reach GitHub: {e}"))?;
    let code = r.status().as_u16();
    let v: Value = r.json().unwrap_or(json!({}));
    if code >= 500 {
        return Err(format!("GitHub could not answer ({code}). Try again in a minute."));
    }
    Ok(v)
}

/// GitHub's refusals at the device flow, in words.
fn login_error(e: &str, v: &Value) -> String {
    match e {
        "device_flow_disabled" => "Sign-in with a code is switched off for VastDeck's GitHub App (Enable Device Flow, in the App's settings on GitHub).".into(),
        "incorrect_client_credentials" | "unauthorized_client" => "GitHub does not know VastDeck's GitHub App: its client ID is wrong.".into(),
        "expired_token" => "The code ran out before it was entered. Press Sign in to GitHub for a new one.".into(),
        "access_denied" => "The sign-in was cancelled on GitHub.".into(),
        "bad_refresh_token" => "The GitHub sign-in has ended (it was renewed elsewhere, revoked, or 6 months old). Sign in to GitHub again.".into(),
        _ => format!("GitHub refused the sign-in: {}", v["error_description"].as_str().unwrap_or(e)),
    }
}

/// Asks GitHub for a code: { device_code, user_code, verification_uri, expires_in, interval }.
pub(crate) fn device_start(base: &str, client: &str) -> Result<Value, String> {
    let v = login_post(base, "/login/device/code", &[("client_id", client)])?;
    if let Some(e) = v["error"].as_str() {
        return Err(login_error(e, &v));
    }
    if v["device_code"].as_str().is_none() || v["user_code"].as_str().is_none() {
        return Err("GitHub's answer had no code in it.".into());
    }
    Ok(v)
}

pub(crate) enum Poll {
    Waiting,
    /// GitHub asks to wait longer between asks (its new interval, in seconds).
    Slower(u64),
    Done(Value),
}

/// One ask whether the code was entered.
pub(crate) fn device_poll(base: &str, client: &str, device: &str) -> Result<Poll, String> {
    let v = login_post(base, "/login/oauth/access_token", &[("client_id", client), ("device_code", device), ("grant_type", DEVICE_GRANT)])?;
    match v["error"].as_str() {
        None if v["access_token"].as_str().is_some() => Ok(Poll::Done(v)),
        None => Err("GitHub's answer had no token in it.".into()),
        Some("authorization_pending") => Ok(Poll::Waiting),
        Some("slow_down") => Ok(Poll::Slower(v["interval"].as_u64().unwrap_or(10))),
        Some(e) => Err(login_error(e, &v)),
    }
}

/// A new token for the renewal token (which GitHub replaces too).
pub(crate) fn renew_at(base: &str, client: &str, refresh: &str) -> Result<Value, String> {
    let v = login_post(base, "/login/oauth/access_token", &[("client_id", client), ("grant_type", "refresh_token"), ("refresh_token", refresh)])?;
    match v["error"].as_str() {
        None if v["access_token"].as_str().is_some() => Ok(v),
        None => Err("GitHub's answer had no token in it.".into()),
        Some(e) => Err(login_error(e, &v)),
    }
}

/// What is kept of a sign-in: the tokens and when they end (0: never).
pub(crate) fn kept(client: &str, v: &Value, now: u64, who: &Value) -> Value {
    let at = |k: &str| v[k].as_u64().map(|s| now + s).unwrap_or(0);
    json!({
        "client": client,
        "access": v["access_token"],
        "until": at("expires_in"),
        "refresh": v["refresh_token"].as_str().unwrap_or(""),
        "ends": at("refresh_token_expires_in"),
        "login": who["login"], "name": who["name"],
    })
}

/// Whose token it is: { login, name }.
pub(crate) fn who(api: &str, token: &str) -> Value {
    http()
        .ok()
        .and_then(|c| {
            c.get(format!("{api}/user"))
                .bearer_auth(token)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .send()
                .ok()
        })
        .filter(|r| r.status().is_success())
        .and_then(|r| r.json::<Value>().ok())
        .map(|u| json!({ "login": u["login"], "name": u["name"] }))
        .unwrap_or(json!({ "login": null, "name": null }))
}

fn signin(app: &AppHandle) -> Option<Value> {
    Some(settings_read(app)["github_app"].clone()).filter(|v| v["access"].as_str().is_some())
}

fn signin_save(app: &AppHandle, v: Option<Value>) -> Result<(), String> {
    let mut s = settings_read(app);
    match v {
        Some(v) => s["github_app"] = v,
        None => {
            if let Some(o) = s.as_object_mut() {
                o.remove("github_app");
            }
        }
    }
    settings_write(app, &s)
}

/// The sign-in as the page may see it: who, and when it renews and ends. No tokens.
pub(crate) fn signin_status(app: &AppHandle) -> Value {
    match signin(app) {
        Some(v) => json!({ "login": v["login"], "name": v["name"], "until": v["until"], "ends": v["ends"] }),
        None => Value::Null,
    }
}

/// Renewing replaces the renewal token, so only one renewal runs at a time.
static RENEW: Mutex<()> = Mutex::new(());

/// The signed-in token, renewed when it ends within 5 minutes (or `force`).
/// None when nobody signed in.
pub(crate) fn signin_token(app: &AppHandle, force: bool) -> Result<Option<String>, String> {
    let _one = RENEW.lock().unwrap_or_else(|e| e.into_inner());
    let Some(v) = signin(app) else { return Ok(None) };
    let now = epoch_secs();
    let until = v["until"].as_u64().unwrap_or(0);
    let access = v["access"].as_str().unwrap_or("").to_string();
    if !force && (until == 0 || until > now + 300) {
        return Ok(Some(access));
    }
    let refresh = v["refresh"].as_str().unwrap_or("");
    let ends = v["ends"].as_u64().unwrap_or(0);
    if refresh.is_empty() || (ends != 0 && ends <= now) {
        return Err("The GitHub sign-in has ended. Sign in to GitHub again (Keys for the chat, in Presets).".into());
    }
    let client = v["client"].as_str().unwrap_or("");
    match renew_at(LOGIN, client, refresh) {
        Ok(n) => {
            let mut k = kept(client, &n, epoch_secs(), &json!({ "login": v["login"], "name": v["name"] }));
            if k["refresh"] == json!("") {
                k["refresh"] = json!(refresh);
                k["ends"] = json!(ends);
            }
            signin_save(app, Some(k.clone()))?;
            log(app, false, "GitHub sign-in renewed");
            Ok(k["access"].as_str().map(str::to_string))
        }
        Err(e) => {
            log(app, false, format!("GitHub sign-in could not be renewed: {e}"));
            Err(e)
        }
    }
}

/// The token GitHub's tools use: the sign-in's, else a pasted one. `true` with a sign-in.
pub(crate) fn current_token(app: &AppHandle, force: bool) -> Result<Option<(String, bool)>, String> {
    if let Some(t) = signin_token(app, force)? {
        return Ok(Some((t, true)));
    }
    Ok(github_token(app).map(|t| (t, false)))
}

// ---------- the device flow, as commands ----------

fn device_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(data_dir(app)?.join("github-device.json"))
}

/// Starts a sign-in with VastDeck's GitHub App: { code, url, expires } for the page.
/// The device code stays here, in a file the wait below reads (the Android program
/// runs once per call).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_signin_start(app: AppHandle, client: String) -> Result<Value, String> {
    blocking(move || {
        if !client_ok(&client) {
            return Err("Sign-in with a code is not set up in this VastDeck yet (its GitHub App has no client ID). Paste a token instead.".into());
        }
        let d = device_start(LOGIN, &client)?;
        let path = device_file(&app)?;
        let state = json!({ "client": client, "device": d["device_code"], "interval": d["interval"].as_u64().unwrap_or(5).max(1),
                            "until": epoch_secs() + d["expires_in"].as_u64().unwrap_or(900) });
        std::fs::write(&path, state.to_string()).map_err(|e| format!("Could not keep the sign-in: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        log(&app, false, "GitHub sign-in: a code is shown, waiting for it to be entered");
        Ok(json!({ "code": d["user_code"], "url": d["verification_uri"].as_str().unwrap_or("https://github.com/login/device"),
                   "expires": d["expires_in"].as_u64().unwrap_or(900) }))
    })
    .await
}

/// Waits for the code to be entered (until it runs out or the sign-in is cancelled),
/// then keeps the tokens and answers the status.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_signin_wait(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let path = device_file(&app)?;
        let read = || std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        let state = read().ok_or("No sign-in is waiting. Press Sign in to GitHub.")?;
        let (client, device) = (state["client"].as_str().unwrap_or("").to_string(), state["device"].as_str().unwrap_or("").to_string());
        let (mut interval, until) = (state["interval"].as_u64().unwrap_or(5), state["until"].as_u64().unwrap_or(0));
        let cancelled = || read().map(|s| s["device"] != json!(device)).unwrap_or(true);
        loop {
            for _ in 0..interval {
                std::thread::sleep(Duration::from_secs(1));
                if cancelled() {
                    return Err("Sign-in cancelled.".into());
                }
            }
            if epoch_secs() > until {
                let _ = std::fs::remove_file(&path);
                return Err(login_error("expired_token", &Value::Null));
            }
            match device_poll(LOGIN, &client, &device) {
                Ok(Poll::Waiting) => {}
                Ok(Poll::Slower(n)) => interval = n.max(interval + 5),
                Ok(Poll::Done(v)) => {
                    let token = v["access_token"].as_str().unwrap_or("").to_string();
                    let k = kept(&client, &v, epoch_secs(), &who(crate::github::API, &token));
                    signin_save(&app, Some(k.clone()))?;
                    let _ = std::fs::remove_file(&path);
                    log(&app, false, format!("Signed in to GitHub as {}", k["login"].as_str().unwrap_or("?")));
                    return Ok(crate::github::status(&app));
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&path);
                    log(&app, false, format!("GitHub sign-in stopped: {e}"));
                    return Err(e);
                }
            }
        }
    })
    .await
}

/// Stops a sign-in that waits for its code.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_signin_cancel(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let _ = std::fs::remove_file(device_file(&app)?);
        Ok(crate::github::status(&app))
    })
    .await
}

/// Renews the sign-in now (it renews by itself too) and answers the status.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_renew(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        signin_token(&app, true)?.ok_or("Nobody is signed in to GitHub here.")?;
        Ok(crate::github::status(&app))
    })
    .await
}

/// Forgets the sign-in on this device. Revoking VastDeck's access altogether is done on
/// GitHub (Settings → Applications → Authorized GitHub Apps).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_signout(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        signin_save(&app, None)?;
        let _ = std::fs::remove_file(device_file(&app)?);
        log(&app, false, "Signed out of GitHub on this device");
        Ok(crate::github::status(&app))
    })
    .await
}

/// The App's installations this person can use, and their repositories (first 30 each):
/// [{ account, all, count, repos }].
pub(crate) fn installs(api: &str, token: &str) -> Value {
    let get = |path: &str| -> Option<Value> {
        let r = http()
            .ok()?
            .get(format!("{api}{path}"))
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .ok()?;
        if !r.status().is_success() {
            return None;
        }
        r.json::<Value>().ok()
    };
    let Some(list) = get("/user/installations?per_page=100") else { return Value::Null };
    let out: Vec<Value> = list["installations"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .take(5)
        .map(|i| {
            let repos = i["id"].as_u64().and_then(|id| get(&format!("/user/installations/{id}/repositories?per_page=30"))).unwrap_or(json!({}));
            json!({
                "account": i["account"]["login"],
                "all": i["repository_selection"] == json!("all"),
                "count": repos["total_count"],
                "repos": repos["repositories"].as_array().map(|a| a.iter().map(|r| r["full_name"].clone()).collect::<Vec<_>>()).unwrap_or_default(),
            })
        })
        .collect();
    json!(out)
}

// ---------- the relay ----------

#[cfg(feature = "desktop")]
/// What the relay needs: its key, where to pass requests, the GitHub token (renewed
/// with `true`) and the headers that choose GitHub's tools.
pub(crate) struct Relay {
    pub key: Box<dyn Fn() -> Option<String> + Send + Sync>,
    pub upstream: String,
    pub token: Box<dyn Fn(bool) -> Result<Option<(String, bool)>, String> + Send + Sync>,
    pub headers: Box<dyn Fn() -> Vec<(String, String)> + Send + Sync>,
    pub port: u16,
    pub note: Box<dyn Fn(String) + Send + Sync>,
}

static RELAY_AT: OnceLock<u16> = OnceLock::new();

/// The relay's port, once it runs (desktop).
pub(crate) fn relay_port() -> Option<u16> {
    RELAY_AT.get().copied()
}

#[cfg(feature = "desktop")]
/// The key Open WebUI gives the relay; made the first time it is needed.
pub(crate) fn relay_key(app: &AppHandle) -> Result<String, String> {
    let mut s = settings_read(app);
    if let Some(k) = s["github_relay_key"].as_str().filter(|k| k.len() >= 24) {
        return Ok(k.to_string());
    }
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).map_err(|e| format!("Could not make a random value: {e}"))?;
    let k = format!("vdr_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
    s["github_relay_key"] = json!(k);
    settings_write(app, &s)?;
    Ok(k)
}

#[cfg(feature = "desktop")]
/// The toolsets and read-only choice of the last Apply, as headers for GitHub.
pub(crate) fn relay_headers(app: &AppHandle) -> Vec<(String, String)> {
    let c = &settings_read(app)["github_relay"];
    let mut h = Vec::new();
    if c["readonly"] != json!(false) {
        h.push(("X-MCP-Readonly".to_string(), "true".to_string()));
    }
    let sets: Vec<String> = c["toolsets"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let sets = crate::github::toolsets_ok(&sets);
    if !sets.is_empty() {
        h.push(("X-MCP-Toolsets".to_string(), sets.join(",")));
    }
    h
}

/// Starts the relay on 127.0.0.1 (desktop, at start).
#[cfg(feature = "desktop")]
pub fn relay_start(app: AppHandle) {
    let listener = TcpListener::bind(("127.0.0.1", RELAY_PORT)).or_else(|_| TcpListener::bind(("127.0.0.1", 0)));
    let Ok(listener) = listener else {
        log(&app, false, "GitHub tools relay could not start: no port on 127.0.0.1");
        return;
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let _ = RELAY_AT.set(port);
    let (a1, a2, a3, a4) = (app.clone(), app.clone(), app.clone(), app.clone());
    let relay = Relay {
        key: Box::new(move || settings_read(&a1)["github_relay_key"].as_str().map(str::to_string)),
        upstream: crate::github::MCP_URL.to_string(),
        token: Box::new(move |force| current_token(&a2, force)),
        headers: Box::new(move || relay_headers(&a3)),
        port,
        note: Box::new(move |m| log(&a4, true, m)),
    };
    std::thread::spawn(move || relay_serve(listener, Arc::new(relay)));
}

#[cfg(feature = "desktop")]
pub(crate) fn relay_serve(listener: TcpListener, relay: Arc<Relay>) {
    for s in listener.incoming().flatten() {
        let r = relay.clone();
        std::thread::spawn(move || {
            let _ = relay_one(s, &r);
        });
    }
}

#[cfg(feature = "desktop")]
fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).position(|w| w == n)
}

#[cfg(feature = "desktop")]
/// A short answer from the relay itself, as JSON.
fn relay_answer(s: &mut TcpStream, code: u16, words: &str) -> Result<(), String> {
    let body = json!({ "error": words }).to_string();
    let reason = match code {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        502 => "Bad Gateway",
        _ => "Service Unavailable",
    };
    let head = format!("HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    s.write_all(head.as_bytes()).and_then(|_| s.write_all(body.as_bytes())).map_err(|e| e.to_string())?;
    relay_close(s);
    Ok(())
}

/// Closes after the answer, reading what the request still had first: closing with
/// unread bytes would reset the connection, and the answer could be lost with it.
#[cfg(feature = "desktop")]
fn relay_close(s: &mut TcpStream) {
    let _ = s.flush();
    let _ = s.shutdown(std::net::Shutdown::Write);
    let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
    let mut sink = [0u8; 8192];
    let mut left = 1 << 20;
    while left > 0 {
        match s.read(&mut sink) {
            Ok(0) | Err(_) => break,
            Ok(n) => left -= n.min(left),
        }
    }
}

#[cfg(feature = "desktop")]
/// Two keys compared without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(feature = "desktop")]
fn relay_client() -> Result<&'static reqwest::blocking::Client, String> {
    static C: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(c) = C.get() {
        return Ok(c);
    }
    // No overall time limit: GitHub's events stream for as long as the chat listens.
    let c = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(None)
        .user_agent(format!("VastDeck/{}", build_label()))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    Ok(C.get_or_init(|| c))
}

#[cfg(feature = "desktop")]
/// One request from Open WebUI, passed to GitHub with the token, its answer streamed back.
fn relay_one(mut s: TcpStream, r: &Relay) -> Result<(), String> {
    s.set_read_timeout(Some(Duration::from_secs(60))).ok();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let end = loop {
        if let Some(i) = find(&buf, b"\r\n\r\n") {
            break i;
        }
        if buf.len() > 64 * 1024 {
            return relay_answer(&mut s, 400, "The request's head is too long.");
        }
        let n = s.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (method, target) = (first.next().unwrap_or("").to_string(), first.next().unwrap_or("").to_string());
    let headers: Vec<(String, String)> =
        lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    let get = |k: &str| headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    // Only this PC's own address: a web page that renamed a site to 127.0.0.1 (DNS
    // rebinding) sends its own name as the host.
    let host_ok = get("host").map(|h| h == format!("127.0.0.1:{}", r.port) || h == format!("localhost:{}", r.port)).unwrap_or(false);
    if !host_ok {
        return relay_answer(&mut s, 403, "Only Open WebUI on this PC may use VastDeck's GitHub relay.");
    }
    let path = target.split('?').next().unwrap_or("");
    if path != "/mcp" && path != "/mcp/" {
        return relay_answer(&mut s, 404, "VastDeck's GitHub relay answers at /mcp only.");
    }
    if !["GET", "POST", "DELETE"].contains(&method.as_str()) {
        return relay_answer(&mut s, 405, "Only GET, POST and DELETE are passed on.");
    }
    let key = (r.key)().unwrap_or_default();
    let given = get("authorization").and_then(|a| a.strip_prefix("Bearer ")).unwrap_or("");
    if key.is_empty() || !same(given.trim(), &key) {
        return relay_answer(&mut s, 401, "Wrong key for VastDeck's GitHub relay. Apply presets again in VastDeck.");
    }
    if get("transfer-encoding").is_some() {
        return relay_answer(&mut s, 411, "Send the request with a Content-Length.");
    }
    let len: usize = get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > RELAY_MAX_BODY {
        return relay_answer(&mut s, 413, "The request is too large.");
    }
    let mut body = buf[end + 4..].to_vec();
    while body.len() < len {
        let n = s.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(len);
    let send = |token: &str| {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::POST);
        let mut q = relay_client()?.request(m, &r.upstream).bearer_auth(token);
        for k in ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"] {
            if let Some(v) = get(k) {
                q = q.header(k, v);
            }
        }
        for (k, v) in (r.headers)() {
            q = q.header(k, v);
        }
        if !body.is_empty() {
            q = q.body(body.clone());
        }
        q.send().map_err(|e| format!("Could not reach GitHub's tools: {e}"))
    };
    let (token, signed) = match (r.token)(false) {
        Ok(Some(t)) => t,
        Ok(None) => return relay_answer(&mut s, 503, "VastDeck has no GitHub sign-in or token. Sign in to GitHub in VastDeck (Presets, Keys for the chat)."),
        Err(e) => return relay_answer(&mut s, 503, &e),
    };
    let mut up = match send(&token) {
        Ok(u) => u,
        Err(e) => return relay_answer(&mut s, 502, &e),
    };
    // A signed-in token GitHub no longer takes: renewed once, and asked again.
    if up.status().as_u16() == 401 && signed {
        if let Ok(Some((t, _))) = (r.token)(true) {
            if let Ok(u) = send(&t) {
                up = u;
            }
        }
    }
    (r.note)(format!("GitHub relay: {method} {} ({})", path, up.status().as_u16()));
    let code = up.status();
    let mut out = format!("HTTP/1.1 {} {}\r\n", code.as_u16(), code.canonical_reason().unwrap_or(""));
    for k in ["content-type", "mcp-session-id", "cache-control"] {
        if let Some(v) = up.headers().get(k).and_then(|v| v.to_str().ok()) {
            out.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    if let Some(n) = up.content_length() {
        out.push_str(&format!("Content-Length: {n}\r\n"));
    }
    out.push_str("Connection: close\r\n\r\n");
    s.write_all(out.as_bytes()).map_err(|e| e.to_string())?;
    // Events go out as they come: the body is passed on piece by piece.
    let mut piece = [0u8; 8192];
    loop {
        let n = up.read(&mut piece).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        s.write_all(&piece[..n]).map_err(|e| e.to_string())?;
        s.flush().ok();
    }
    relay_close(&mut s);
    Ok(())
}

// The stand-ins below use the relay's helpers, which only desktop builds have.
#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A stand-in for GitHub: answers each request with `reply(method, path, head,
    /// body)` and keeps what it was asked.
    fn fake(reply: impl Fn(&str, &str, &str, &str) -> (u16, String, String) + Send + Sync + 'static) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (seen2, reply) = (seen.clone(), Arc::new(reply));
        std::thread::spawn(move || {
            for mut s in l.incoming().flatten() {
                let mut buf = Vec::new();
                let mut c = [0u8; 4096];
                let end = loop {
                    if let Some(i) = find(&buf, b"\r\n\r\n") {
                        break i;
                    }
                    let n = s.read(&mut c).unwrap_or(0);
                    if n == 0 {
                        break buf.len();
                    }
                    buf.extend_from_slice(&c[..n]);
                };
                let head = String::from_utf8_lossy(&buf[..end]).to_string();
                let len: usize = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0)))
                    .unwrap_or(0);
                let mut body = buf[(end + 4).min(buf.len())..].to_vec();
                while body.len() < len {
                    let n = s.read(&mut c).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&c[..n]);
                }
                let mut first = head.split(' ');
                let (m, p) = (first.next().unwrap_or("").to_string(), first.next().unwrap_or("").to_string());
                let b = String::from_utf8_lossy(&body).to_string();
                seen2.lock().unwrap().push(format!("{m} {p} {b}"));
                let (code, ctype, out) = reply(&m, &p, &head, &b);
                let _ = s.write_all(
                    format!("HTTP/1.1 {code} X\r\nContent-Type: {ctype}\r\nMcp-Session-Id: sess-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                        .as_bytes(),
                );
            }
        });
        (base, seen)
    }

    #[test]
    fn app_client_ids_are_checked() {
        assert!(client_ok("Iv23liAbCdEf0123") && client_ok("Iv1.0123456789abcdef"));
        assert!(!client_ok("Ov23liAbCdEf") && !client_ok("Iv1") && !client_ok("Iv23li abc") && !client_ok(""));
    }

    #[test]
    fn the_device_flow_against_a_stand_in() {
        let asks = Arc::new(AtomicUsize::new(0));
        let a = asks.clone();
        let (base, seen) = fake(move |_m, p, _h, b| {
            if p == "/login/device/code" {
                return (200, "application/json".into(), r#"{"device_code":"dev-1","user_code":"WDJB-MJHT","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#.into());
            }
            if b.contains("grant_type=refresh_token") {
                return (200, "application/json".into(), r#"{"access_token":"ghu_new","expires_in":28800,"refresh_token":"ghr_new","refresh_token_expires_in":15897600}"#.into());
            }
            match a.fetch_add(1, Ordering::SeqCst) {
                0 => (200, "application/json".into(), r#"{"error":"authorization_pending"}"#.into()),
                1 => (200, "application/json".into(), r#"{"error":"slow_down","interval":10}"#.into()),
                _ => (200, "application/json".into(), r#"{"access_token":"ghu_one","expires_in":28800,"refresh_token":"ghr_one","refresh_token_expires_in":15897600,"token_type":"bearer","scope":""}"#.into()),
            }
        });
        let d = device_start(&base, "Iv23liTest01").unwrap();
        assert_eq!(d["user_code"], "WDJB-MJHT");
        assert!(matches!(device_poll(&base, "Iv23liTest01", "dev-1").unwrap(), Poll::Waiting));
        assert!(matches!(device_poll(&base, "Iv23liTest01", "dev-1").unwrap(), Poll::Slower(10)));
        let Poll::Done(v) = device_poll(&base, "Iv23liTest01", "dev-1").unwrap() else { panic!("not done") };
        let k = kept("Iv23liTest01", &v, 1_000, &json!({ "login": "octo", "name": "Octo" }));
        assert_eq!((k["access"].as_str(), k["until"].as_u64(), k["refresh"].as_str(), k["ends"].as_u64()), (Some("ghu_one"), Some(29_800), Some("ghr_one"), Some(15_898_600)));
        let n = renew_at(&base, "Iv23liTest01", "ghr_one").unwrap();
        assert_eq!(n["access_token"], "ghu_new");
        let seen = seen.lock().unwrap().join("\n");
        assert!(seen.contains("client_id=Iv23liTest01") && seen.contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"));
        // A renewal sends no client secret: a device-flow token needs none.
        assert!(seen.contains("refresh_token=ghr_one") && !seen.contains("client_secret"));
    }

    #[test]
    fn refusals_in_words() {
        let (base, _) = fake(|_m, p, _h, _b| {
            if p == "/login/device/code" {
                (200, "application/json".into(), r#"{"error":"device_flow_disabled"}"#.into())
            } else {
                (200, "application/json".into(), r#"{"error":"access_denied"}"#.into())
            }
        });
        assert!(device_start(&base, "Iv23liTest01").unwrap_err().contains("Enable Device Flow"));
        assert!(device_poll(&base, "Iv23liTest01", "d").err().unwrap().contains("cancelled on GitHub"));
    }

    #[test]
    fn the_relay_adds_the_token_and_streams_back() {
        let (up, seen) = fake(|m, _p, h, b| {
            let auth = h.lines().find(|l| l.to_ascii_lowercase().starts_with("authorization:")).unwrap_or("").to_string();
            let ro = h.to_ascii_lowercase().contains("x-mcp-readonly: true");
            let sets = h.lines().find(|l| l.to_ascii_lowercase().starts_with("x-mcp-toolsets:")).unwrap_or("").to_string();
            if auth.ends_with("ghu_old") {
                return (401, "application/json".into(), r#"{"message":"Bad credentials"}"#.into());
            }
            (200, "text/event-stream".into(), format!("event: message\ndata: {{\"m\":\"{m}\",\"auth\":\"{auth}\",\"ro\":{ro},\"sets\":\"{sets}\",\"body\":{b}}}\n\n"))
        });
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let renewed = Arc::new(AtomicUsize::new(0));
        let rn = renewed.clone();
        let relay = Relay {
            key: Box::new(|| Some("vdr_secret_key_0123456789ab".to_string())),
            upstream: format!("{up}/mcp/"),
            token: Box::new(move |force| {
                if force {
                    rn.fetch_add(1, Ordering::SeqCst);
                }
                Ok(Some((if rn.load(Ordering::SeqCst) > 0 { "ghu_fresh" } else { "ghu_old" }.to_string(), true)))
            }),
            headers: Box::new(|| vec![("X-MCP-Readonly".into(), "true".into()), ("X-MCP-Toolsets".into(), "repos,issues".into())]),
            port,
            note: Box::new(|_| {}),
        };
        std::thread::spawn(move || relay_serve(l, Arc::new(relay)));
        let ask = |host: &str, key: &str, path: &str| -> String {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
            write!(s, "POST {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {key}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        };
        let host = format!("127.0.0.1:{port}");
        let out = ask(&host, "vdr_secret_key_0123456789ab", "/mcp");
        assert!(out.starts_with("HTTP/1.1 200"), "{out}");
        assert!(out.contains("text/event-stream") && out.to_ascii_lowercase().contains("mcp-session-id: sess-1"), "{out}");
        // GitHub saw the fresh token (renewed after its 401), never the relay's key.
        assert!(out.contains("Bearer ghu_fresh") && !out.contains("vdr_secret") && out.contains(r#""ro":true"#) && out.contains("repos,issues"), "{out}");
        assert!(out.contains(r#""body":{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#), "{out}");
        assert_eq!(renewed.load(Ordering::SeqCst), 1);
        assert!(ask(&host, "wrong", "/mcp").starts_with("HTTP/1.1 401"));
        assert!(ask("evil.example:80", "vdr_secret_key_0123456789ab", "/mcp").starts_with("HTTP/1.1 403"));
        assert!(ask(&host, "vdr_secret_key_0123456789ab", "/other").starts_with("HTTP/1.1 404"));
        assert!(!seen.lock().unwrap().iter().any(|l| l.contains("vdr_secret")));
    }
}
