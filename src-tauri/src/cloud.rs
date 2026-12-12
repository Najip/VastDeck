//! Settings sync through a cloud drive. Google Drive comes first; the page shows the
//! other providers as coming soon.
//!
//! VastDeck keeps one file, vastdeck-sync.json, in its own hidden app folder on the
//! person's Google Drive (scope drive.appdata: VastDeck sees only that folder, and
//! the scope needs no review by Google). The file is a backup document without the
//! keys and tokens (backup.rs): the settings a backup holds, minus what belongs to
//! one device. Keys and tokens never go to the cloud.
//!
//! Keys and tokens go to the cloud only when the person turns on "Sync keys too":
//! then they are locked with the sync code (the same encryption as a backup with a
//! passphrase) before they leave the device, and a device opens them with the same
//! code. The code itself never goes to the cloud: it is typed on the other device,
//! or scanned there from a QR code whose link goes to VastDeck on that device itself
//! (127.0.0.1), so no server ever sees it.
//!
//! Signing in follows Google's flow for desktop apps: the browser opens Google's
//! consent page, and Google sends the browser back to http://127.0.0.1:<port>, where
//! VastDeck waits for it, with PKCE. On Android the module's program does the same
//! with the phone's own browser. The person makes the OAuth client (a "Desktop app"
//! client ID and secret) once in a Google Cloud project of their own; the README has
//! the steps. VastDeck keeps the client, the refresh token and the account's email
//! in cloud.json (readable by its owner only), never in settings, backups or the log.

use crate::host::AppHandle;
use crate::{backup, blocking, data_dir, log};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
use base64::Engine;
use reqwest::Url;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

const FILE: &str = "cloud.json";
const SYNC_NAME: &str = "vastdeck-sync.json";
const AUTH: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const REVOKE: &str = "https://oauth2.googleapis.com/revoke";
const USERINFO: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const SCOPES: &str = "openid email https://www.googleapis.com/auth/drive.appdata";
/// How long VastDeck waits for the browser to come back from Google.
const WAIT: Duration = Duration::from_secs(180);
/// The largest sync file VastDeck reads: a backup's limit (backup.rs).
const MAX_FILE: usize = 64 << 10;

// ---------- cloud.json ----------

/// { gdrive: { clientId, clientSecret, refreshToken, account }, keys: bool, code, drop: bool }
fn load(app: &AppHandle) -> Value {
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
        .map_err(|e| format!("Could not save the cloud settings: {e}"))?;
    // Only the owner may read the file that holds the sign-in.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("Could not save the cloud settings: {e}"))
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

// ---------- pieces that need no network (tested below) ----------

/// A Google OAuth client of the "Desktop app" type: an ID ending in
/// .apps.googleusercontent.com, and its secret.
pub(crate) fn client_ok(id: &str, secret: &str) -> Result<(), String> {
    let id_ok = id.len() <= 200
        && id.ends_with(".apps.googleusercontent.com")
        && id.len() > ".apps.googleusercontent.com".len()
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_');
    if !id_ok {
        return Err("That is not a Google client ID: it ends in .apps.googleusercontent.com (step 5 of the guide).".into());
    }
    if secret.is_empty() || secret.len() > 100 || !secret.chars().all(|c| c.is_ascii_graphic()) {
        return Err("Paste the client's secret too (step 5 of the guide).".into());
    }
    Ok(())
}

/// PKCE (RFC 7636): the challenge sent with the sign-in for a verifier kept here.
pub(crate) fn pkce_challenge(verifier: &str) -> String {
    B64URL.encode(Sha256::digest(verifier.as_bytes()).as_slice())
}

fn random_text(bytes: usize) -> Result<String, String> {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).map_err(|e| format!("Could not make a random value: {e}"))?;
    Ok(B64URL.encode(b))
}

/// The query of the request the browser makes when Google sends it back:
/// "GET /?state=..&code=.. HTTP/1.1". None for anything else (a favicon, say).
pub(crate) fn redirect_query(request_line: &str) -> Option<Vec<(String, String)>> {
    let mut parts = request_line.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !(target == "/" || target.starts_with("/?")) {
        return None;
    }
    let url = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    Some(url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect())
}

/// Google's answer to a failed call, in words: OAuth errors ({error,
/// error_description}) and Drive errors ({error: {code, message, errors: [{reason}]}}).
pub(crate) fn google_error(v: &Value, status: u16) -> String {
    let reason = v["error"]["errors"][0]["reason"].as_str().or(v["error"]["status"].as_str()).unwrap_or("");
    let message = v["error"]["message"].as_str().or(v["error_description"].as_str()).unwrap_or("");
    let code = v["error"].as_str().unwrap_or("");
    if code == "invalid_grant" {
        return "invalid_grant".into();
    }
    if code == "invalid_client" || code == "unauthorized_client" {
        return "Google does not know this client ID and secret. Check them against your Google Cloud project (step 5 of the guide).".into();
    }
    if reason == "accessNotConfigured" || reason == "SERVICE_DISABLED" || message.contains("has not been used in project") {
        return "The Google Drive API is off in your Google Cloud project. Turn it on (step 2 of the guide), wait a minute, then try again.".into();
    }
    if status == 403 && (reason == "insufficientPermissions" || message.contains("insufficient")) {
        return "Google did not give VastDeck access to its app folder. Disconnect, connect again and allow access.".into();
    }
    let what: String = if !message.is_empty() { message.chars().take(160).collect() } else if !code.is_empty() { code.into() } else { "no details".into() };
    format!("Google Drive answered {status}: {what}")
}

// ---------- the sync code ----------

/// Crockford's base32: no I, L, O or U, so a code read aloud or typed is not mistaken.
const CODE_ABC: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// The port VastDeck on a phone waits on for a scanned sync code (cloud_pair_wait).
pub(crate) const PAIR_PORT: u16 = 47213;

/// 125 random bits as 25 characters in five groups: XXXXX-XXXXX-XXXXX-XXXXX-XXXXX.
pub(crate) fn code_new() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| format!("Could not make a random value: {e}"))?;
    let bits = u128::from_be_bytes(b);
    let raw: String = (0..25).map(|i| CODE_ABC[((bits >> (5 * i)) & 31) as usize] as char).collect();
    Ok(code_group(&raw))
}

fn code_group(raw: &str) -> String {
    raw.as_bytes().chunks(5).map(|c| String::from_utf8_lossy(c).to_string()).collect::<Vec<_>>().join("-")
}

/// A sync code as typed or scanned: any case, with or without dashes and spaces, and
/// O, I and L read as 0, 1 and 1. None when it is not one.
pub(crate) fn code_norm(s: &str) -> Option<String> {
    let mut raw = String::new();
    for c in s.trim().chars() {
        let c = match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            '-' | ' ' => continue,
            c => c,
        };
        if !c.is_ascii() || !CODE_ABC.contains(&(c as u8)) {
            return None;
        }
        raw.push(c);
    }
    (raw.len() == 25).then(|| code_group(&raw))
}

/// The link in the QR code: opened by the phone's camera app, it reaches VastDeck
/// on that phone, which waits for it (cloud_pair_wait).
pub(crate) fn pair_link(code: &str) -> String {
    format!("http://127.0.0.1:{PAIR_PORT}/vastdeck-pair?code={code}")
}

/// A short fingerprint of this device's keys and its sync code, so the page can tell
/// they changed: a new code is a change too, as the keys must be locked with it.
fn keys_hash(app: &AppHandle, code: &str) -> String {
    let mut plain = serde_json::to_vec(&backup::gather_secrets(app)).unwrap_or_default();
    plain.push(0);
    plain.extend_from_slice(code.as_bytes());
    Sha256::digest(&plain).as_slice()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

// ---------- calls to Google ----------

fn client() -> Result<&'static reqwest::blocking::Client, String> {
    crate::vast::client()
}

fn answer_json(r: reqwest::blocking::Response) -> Result<Value, String> {
    let status = r.status().as_u16();
    let v: Value = r.json().unwrap_or_else(|_| json!({}));
    if (200..300).contains(&status) {
        Ok(v)
    } else {
        Err(google_error(&v, status))
    }
}

fn reach(e: reqwest::Error) -> String {
    format!("Could not reach Google: {e}")
}

fn token_call(form: &[(&str, &str)]) -> Result<Value, String> {
    answer_json(client()?.post(TOKEN).form(form).send().map_err(reach)?)
}

/// A fresh access token from the saved refresh token. When Google no longer accepts
/// the refresh token, the sign-in is forgotten and the person is told why.
fn access_token(app: &AppHandle) -> Result<String, String> {
    let mut s = load(app);
    let g = &s["gdrive"];
    let (Some(id), Some(secret), Some(refresh)) = (text(&g["clientId"]), text(&g["clientSecret"]), text(&g["refreshToken"])) else {
        return Err("Google Drive is not connected.".into());
    };
    match token_call(&[("client_id", id), ("client_secret", secret), ("refresh_token", refresh), ("grant_type", "refresh_token")]) {
        Ok(v) => text(&v["access_token"]).map(str::to_string).ok_or_else(|| "Google gave no access token.".to_string()),
        Err(e) if e == "invalid_grant" => {
            if let Some(o) = s["gdrive"].as_object_mut() {
                o.remove("refreshToken");
            }
            let _ = save(app, &s);
            log(app, false, "cloud sync: Google no longer accepts the sign-in; Google Drive is disconnected");
            Err("Google signed VastDeck out of Drive (the sign-in expired or was cancelled), so Drive is disconnected. Connect again. If this happens every 7 days, set your Google app to In production (step 3 of the guide).".into())
        }
        Err(e) => Err(e),
    }
}

/// The sync file in the app folder: { id, version, modifiedTime }, the newest when
/// there are several.
fn find_file(token: &str) -> Result<Option<Value>, String> {
    let q = format!("name = '{SYNC_NAME}' and trashed = false");
    let r = client()?
        .get(FILES)
        .bearer_auth(token)
        .query(&[("spaces", "appDataFolder"), ("q", q.as_str()), ("orderBy", "modifiedTime desc"), ("pageSize", "10"), ("fields", "files(id,version,modifiedTime,size)")])
        .send()
        .map_err(reach)?;
    let v = answer_json(r)?;
    Ok(v["files"].as_array().and_then(|f| f.first()).cloned())
}

fn download(token: &str, id: &str) -> Result<String, String> {
    let r = client()?.get(format!("{FILES}/{id}")).bearer_auth(token).query(&[("alt", "media")]).send().map_err(reach)?;
    let status = r.status().as_u16();
    let bytes = r.bytes().map_err(reach)?;
    if !(200..300).contains(&status) {
        return Err(google_error(&serde_json::from_slice(&bytes).unwrap_or(json!({})), status));
    }
    if bytes.len() > MAX_FILE {
        return Err("The sync file in the cloud is over 64 KB, so it is not a VastDeck sync file.".into());
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| "The sync file in the cloud is not text.".into())
}

/// Writes the sync file: a new one in the app folder, or new content for the one
/// there. Answers { id, version, modifiedTime }.
fn upload(token: &str, existing: Option<&str>, body: &str) -> Result<Value, String> {
    let fields = [("fields", "id,version,modifiedTime")];
    let r = match existing {
        Some(id) => client()?
            .patch(format!("{UPLOAD}/{id}"))
            .bearer_auth(token)
            .query(&[("uploadType", "media")])
            .query(&fields)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send(),
        None => {
            let boundary = format!("vastdeck-{}", random_text(12)?);
            let meta = json!({ "name": SYNC_NAME, "parents": ["appDataFolder"], "mimeType": "application/json" });
            let multipart = format!(
                "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/json\r\n\r\n{body}\r\n--{boundary}--\r\n"
            );
            client()?
                .post(UPLOAD)
                .bearer_auth(token)
                .query(&[("uploadType", "multipart")])
                .query(&fields)
                .header("Content-Type", format!("multipart/related; boundary={boundary}"))
                .body(multipart)
                .send()
        }
    }
    .map_err(reach)?;
    answer_json(r)
}

fn remote_info(file: &Value, text: &str) -> Value {
    let info = backup::parse(text).map(|d| backup::info(&d)).unwrap_or(Value::Null);
    json!({ "exists": true, "version": file["version"], "modified": file["modifiedTime"], "info": info })
}

// ---------- the browser comes back ----------

const PAGE_OK: &str = "VastDeck is connected to Google Drive. You can close this tab and go back to VastDeck.";
const PAGE_NO: &str = "Google Drive is not connected: access was not allowed. You can close this tab.";
const PAGE_BAD: &str = "This is not the answer VastDeck is waiting for. You can close this tab.";

fn answer_browser(s: &mut TcpStream, status: &str, words: &str) {
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>VastDeck</title><body style=\"font:16px system-ui;margin:3em;background:#0b0f17;color:#e6e9ef\"><p>{words}</p>"
    );
    let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len());
    let _ = s.flush();
}

fn request_line(s: &mut TcpStream) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    while buf.len() < 8192 && !buf.windows(2).any(|w| w == b"\r\n") {
        match s.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    String::from_utf8_lossy(&buf).lines().next().unwrap_or("").to_string()
}

/// Waits for the browser to come back from Google and answers it with a short page.
/// Gives the authorization code. Requests that are not Google's answer (a favicon,
/// a wrong state) are answered and ignored.
fn wait_for_code(listener: &TcpListener, state: &str) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| format!("Could not wait for the browser: {e}"))?;
    let end = Instant::now() + WAIT;
    loop {
        if Instant::now() > end {
            return Err("Nothing came back from Google within 3 minutes, so Google Drive is not connected. Press Connect to try again.".into());
        }
        let mut s = match listener.accept() {
            Ok((s, _)) => s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            Err(e) => return Err(format!("Could not wait for the browser: {e}")),
        };
        let _ = s.set_nonblocking(false);
        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
        let Some(q) = redirect_query(&request_line(&mut s)) else {
            answer_browser(&mut s, "404 Not Found", PAGE_BAD);
            continue;
        };
        let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
        if get("state").as_deref() != Some(state) {
            answer_browser(&mut s, "400 Bad Request", PAGE_BAD);
            continue;
        }
        if let Some(e) = get("error") {
            answer_browser(&mut s, "200 OK", PAGE_NO);
            return Err(if e == "access_denied" {
                "Access was not allowed in the browser, so Google Drive is not connected.".into()
            } else {
                format!("Google refused the sign-in ({}).", e.chars().take(60).collect::<String>())
            });
        }
        if let Some(code) = get("code").filter(|c| !c.is_empty()) {
            answer_browser(&mut s, "200 OK", PAGE_OK);
            return Ok(code);
        }
        answer_browser(&mut s, "400 Bad Request", PAGE_BAD);
    }
}

/// Opens Google's consent page in the device's own browser.
fn open_browser(url: &str) -> Result<(), String> {
    if !crate::util::url_ok_to_open(url) {
        return Err("Refusing to open that address.".into());
    }
    #[cfg(feature = "desktop")]
    let mut cmd = {
        let mut c = std::process::Command::new(if cfg!(target_os = "windows") {
            "rundll32"
        } else if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        });
        if cfg!(target_os = "windows") {
            c.arg("url.dll,FileProtocolHandler");
        }
        c.arg(url);
        crate::ssh::quiet(&mut c);
        c
    };
    #[cfg(not(feature = "desktop"))]
    let mut cmd = {
        let mut c = std::process::Command::new("am");
        c.args(["start", "--user", "current", "-a", "android.intent.action.VIEW", "-d", url]);
        c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open the browser: {e}"))
}

// ---------- commands ----------

fn status_of(app: &AppHandle, s: &Value) -> Value {
    let g = &s["gdrive"];
    let keys = s["keys"] == json!(true) && text(&s["code"]).is_some();
    json!({
        "provider": "gdrive",
        "hasClient": text(&g["clientId"]).is_some() && text(&g["clientSecret"]).is_some(),
        "clientId": text(&g["clientId"]),
        "connected": text(&g["refreshToken"]).is_some(),
        "account": text(&g["account"]),
        "keys": keys,
        "hasCode": text(&s["code"]).is_some(),
        "keysHash": if keys { json!(keys_hash(app, text(&s["code"]).unwrap_or(""))) } else { Value::Null },
    })
}

/// { provider, hasClient, clientId, connected, account }. The client ID is shown so
/// the person sees which one is in use; the secret and the tokens never leave here.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status_of(&app, &load(&app)))).await
}

/// Signs in to Google in the browser and keeps the refresh token. With an empty
/// client ID, the one saved before is used. Waits up to 3 minutes for the browser.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn gdrive_connect(app: AppHandle, client_id: String, client_secret: String) -> Result<Value, String> {
    blocking(move || {
        let mut s = load(&app);
        let (id, secret) = if client_id.trim().is_empty() {
            match (text(&s["gdrive"]["clientId"]), text(&s["gdrive"]["clientSecret"])) {
                (Some(i), Some(c)) => (i.to_string(), c.to_string()),
                _ => return Err("Paste the client ID and secret from your Google Cloud project first (step 5 of the guide).".into()),
            }
        } else {
            (client_id.trim().to_string(), client_secret.trim().to_string())
        };
        client_ok(&id, &secret)?;
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Could not wait for the browser: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let redirect = format!("http://127.0.0.1:{port}");
        let (verifier, state) = (random_text(48)?, random_text(18)?);
        let url = Url::parse_with_params(
            AUTH,
            &[
                ("client_id", id.as_str()),
                ("redirect_uri", redirect.as_str()),
                ("response_type", "code"),
                ("scope", SCOPES),
                ("code_challenge", pkce_challenge(&verifier).as_str()),
                ("code_challenge_method", "S256"),
                ("state", state.as_str()),
                ("access_type", "offline"),
                ("prompt", "consent"),
            ],
        )
        .map_err(|e| e.to_string())?;
        log(&app, false, "cloud sync: opening Google's sign-in in the browser");
        open_browser(url.as_str())?;
        let code = wait_for_code(&listener, &state)?;
        let t = token_call(&[
            ("client_id", id.as_str()),
            ("client_secret", secret.as_str()),
            ("code", code.as_str()),
            ("code_verifier", verifier.as_str()),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect.as_str()),
        ])
        .map_err(|e| if e == "invalid_grant" { "Google did not accept the sign-in. Press Connect to try again.".to_string() } else { e })?;
        let refresh = text(&t["refresh_token"]).ok_or("Google gave no lasting sign-in. Press Connect to try again.")?.to_string();
        let access = text(&t["access_token"]).unwrap_or("").to_string();
        let account = client()?
            .get(USERINFO)
            .bearer_auth(&access)
            .send()
            .ok()
            .and_then(|r| r.json::<Value>().ok())
            .and_then(|v| text(&v["email"]).map(str::to_string))
            .unwrap_or_default();
        s["gdrive"] = json!({ "clientId": id, "clientSecret": secret, "refreshToken": refresh, "account": account });
        save(&app, &s)?;
        log(&app, false, format!("cloud sync: Google Drive connected{}", if account.is_empty() { String::new() } else { format!(" ({account})") }));
        Ok(status_of(&app, &s))
    })
    .await
}

/// Forgets the sign-in, and asks Google to cancel it too. The client ID and secret
/// stay, so connecting again needs only the browser.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn gdrive_disconnect(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let mut s = load(&app);
        if let Some(refresh) = text(&s["gdrive"]["refreshToken"]).map(str::to_string) {
            if let Ok(c) = client() {
                let _ = c.post(REVOKE).form(&[("token", refresh.as_str())]).send();
            }
        }
        if let Some(o) = s["gdrive"].as_object_mut() {
            o.remove("refreshToken");
            o.remove("account");
        }
        save(&app, &s)?;
        log(&app, false, "cloud sync: Google Drive disconnected");
        Ok(status_of(&app, &s))
    })
    .await
}

/// What the cloud holds now: { exists, version, modified, info }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_peek(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let token = access_token(&app)?;
        match find_file(&token)? {
            None => Ok(json!({ "exists": false })),
            Some(f) => {
                let id = text(&f["id"]).ok_or("Google Drive listed the sync file without its id.")?;
                Ok(remote_info(&f, &download(&token, id)?))
            }
        }
    })
    .await
}

/// Puts this device's settings in the cloud. `base` is the version this device last
/// synced with: when the cloud has another one, nothing is written and the answer is
/// { conflict: true, ... } with what the cloud holds, unless `force`.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_push(app: AppHandle, settings: Value, base: String, force: bool) -> Result<Value, String> {
    blocking(move || {
        // A backup document: with "Sync keys too", the keys locked with the sync code.
        let mut st = load(&app);
        let code = if st["keys"] == json!(true) { text(&st["code"]).unwrap_or("").to_string() } else { String::new() };
        let mut doc = backup::make(&app, &settings, &code, if code.is_empty() { 1 } else { backup::ROUNDS }, false)?;
        let token = access_token(&app)?;
        let found = find_file(&token)?;
        let id = match &found {
            Some(f) => Some(text(&f["id"]).ok_or("Google Drive listed the sync file without its id.")?.to_string()),
            None => None,
        };
        if let (Some(f), Some(id)) = (&found, &id) {
            if !force && f["version"].as_str() != Some(base.as_str()) {
                let mut v = remote_info(f, &download(&token, id)?);
                v["conflict"] = json!(true);
                return Ok(v);
            }
        }
        // Without "Sync keys too", the keys another device put in the cloud stay there as
        // they are (locked with a code this device may not have). Only turning it off
        // here (`drop`) takes them out, at this push.
        let drop = st["drop"] == json!(true);
        if code.is_empty() && !drop {
            if let Some(id) = &id {
                if let Ok(old) = backup::parse(&download(&token, id)?) {
                    if old["secrets"].is_object() {
                        doc["secrets"] = old["secrets"].clone();
                    }
                }
            }
        }
        let body = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        if body.len() > MAX_FILE {
            return Err("These settings are over 64 KB, too large to sync. Remove some of your own models, GPUs or presets.".into());
        }
        let up = upload(&token, id.as_deref(), &body)?;
        if drop {
            st["drop"] = json!(false);
            save(&app, &st)?;
        }
        log(&app, true, format!("cloud sync: settings put in the cloud (version {}){}", up["version"].as_str().unwrap_or("?"),
            if !code.is_empty() { ", with the keys locked" } else if drop { ", keys taken out" } else { "" }));
        Ok(json!({ "conflict": false, "version": up["version"], "modified": up["modifiedTime"] }))
    })
    .await
}

/// The settings in the cloud: { text, version, modified, info }. The page puts them
/// in use as it does a restored backup's.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_pull(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let token = access_token(&app)?;
        let f = find_file(&token)?.ok_or("There is nothing in the cloud yet. Sync from a device first.")?;
        let id = text(&f["id"]).ok_or("Google Drive listed the sync file without its id.")?;
        let body = download(&token, id)?;
        let doc = backup::parse(&body).map_err(|_| "The file in the cloud is not VastDeck's sync file.".to_string())?;
        // Its keys: opened with this device's sync code when "Sync keys too" is on.
        let st = load(&app);
        let keys = if !doc["secrets"].is_object() {
            Value::Null
        } else if let (true, Some(code)) = (st["keys"] == json!(true), text(&st["code"])) {
            match backup::open(&doc["secrets"], code) {
                Ok(plain) => {
                    let secrets: Value = serde_json::from_slice(&plain).map_err(|_| "The keys in the cloud are damaged.".to_string())?;
                    json!({ "restored": backup::apply_secrets(&app, &secrets)? })
                }
                Err(_) => {
                    forget_code(&app)?;
                    json!({ "wrong": true })
                }
            }
        } else {
            json!({ "locked": true })
        };
        log(&app, true, format!("cloud sync: settings taken from the cloud (version {}){}", f["version"].as_str().unwrap_or("?"),
            if keys["restored"].is_array() { ", with its keys" } else { "" }));
        Ok(json!({ "settings": backup::page_settings(&doc["settings"]), "version": f["version"], "modified": f["modifiedTime"], "info": backup::info(&doc), "keys": keys }))
    })
    .await
}

/// This device's code does not open the keys in the cloud (another device made a new
/// one): it is forgotten and keys sync turned off, without taking the cloud's keys
/// out, so this device never puts its keys back locked with the old code.
fn forget_code(app: &AppHandle) -> Result<(), String> {
    let mut s = load(app);
    s["keys"] = json!(false);
    s["drop"] = json!(false);
    if let Some(o) = s.as_object_mut() {
        o.remove("code");
    }
    save(app, &s)?;
    log(app, false, "cloud sync: this device's sync code does not open the keys in the cloud; keys sync off");
    Ok(())
}

/// "Sync keys too": on with the given code (typed or scanned), or with the code this
/// device has, or a new one; off keeps the code for the next time. A new code means
/// the next sync puts the keys in the cloud locked with it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_keys(app: AppHandle, on: bool, code: String) -> Result<Value, String> {
    blocking(move || {
        let mut s = load(&app);
        if on {
            let code = if code.trim() == "new" {
                code_new()?
            } else if !code.trim().is_empty() {
                code_norm(&code).ok_or("That is not a sync code: it has 25 letters and digits, in five groups.")?
            } else if let Some(c) = text(&s["code"]) {
                c.to_string()
            } else {
                code_new()?
            };
            s["code"] = json!(code);
        }
        s["keys"] = json!(on);
        // Turned off here: the next push takes the keys out of the cloud (cloud_push).
        s["drop"] = json!(!on);
        save(&app, &s)?;
        log(&app, false, if on { "cloud sync: keys sync on" } else { "cloud sync: keys sync off" });
        Ok(status_of(&app, &s))
    })
    .await
}

/// Takes the keys in the cloud, opened with this device's sync code, and leaves the
/// settings as they are: when a device joins (its code typed or scanned), the cloud's
/// keys are taken before its own go up. { restored } or { wrong } or { none }. A code
/// that does not open them is forgotten and keys sync turned off again, so this
/// device's keys never go over the cloud's locked with it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_take_keys(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let st = load(&app);
        let code = text(&st["code"]).ok_or("This device has no sync code yet.")?.to_string();
        let token = access_token(&app)?;
        let Some(f) = find_file(&token)? else { return Ok(json!({ "none": true })) };
        let id = text(&f["id"]).ok_or("Google Drive listed the sync file without its id.")?;
        let doc = backup::parse(&download(&token, id)?).map_err(|_| "The file in the cloud is not VastDeck's sync file.".to_string())?;
        if !doc["secrets"].is_object() {
            return Ok(json!({ "none": true }));
        }
        match backup::open(&doc["secrets"], &code) {
            Ok(plain) => {
                let secrets: Value = serde_json::from_slice(&plain).map_err(|_| "The keys in the cloud are damaged.".to_string())?;
                let done = backup::apply_secrets(&app, &secrets)?;
                log(&app, false, format!("cloud sync: keys taken from the cloud: {}", done.join(", ")));
                Ok(json!({ "restored": done }))
            }
            Err(_) => {
                forget_code(&app)?;
                Ok(json!({ "wrong": true }))
            }
        }
    })
    .await
}

/// This device's sync code and the link for its QR code, to set up another device.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_code(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let s = load(&app);
        let code = text(&s["code"]).ok_or("This device has no sync code yet.")?;
        Ok(json!({ "code": code, "link": pair_link(code) }))
    })
    .await
}

const PAIR_OK: &str = "VastDeck has the sync code now. Go back to VastDeck.";
const PAIR_BAD: &str = "That is not a VastDeck sync code. Scan the QR code on your other device again.";

/// Waits up to 3 minutes for the phone's browser to open the QR code's link
/// (pair_link), then takes its sync code and turns "Sync keys too" on. The page the
/// browser gets drops the code from its address at once.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cloud_pair_wait(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let listener = TcpListener::bind(("127.0.0.1", PAIR_PORT))
            .map_err(|_| format!("Port {PAIR_PORT} is busy on this device, so a scan cannot reach VastDeck now. Type the code instead."))?;
        let code = pair_code_from(&listener)?;
        let mut s = load(&app);
        s["code"] = json!(code);
        s["keys"] = json!(true);
        s["drop"] = json!(false);
        save(&app, &s)?;
        log(&app, false, "cloud sync: sync code taken from a scan; keys sync on");
        Ok(status_of(&app, &s))
    })
    .await
}

/// Answers the browser until it brings a sync code (the QR code's link), or for up
/// to 3 minutes. Other requests are answered and ignored.
fn pair_code_from(listener: &TcpListener) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let end = Instant::now() + WAIT;
    let code = loop {
        if Instant::now() > end {
            return Err("No scan came within 3 minutes. Press Scan to try again, or type the code.".into());
        }
        let mut st = match listener.accept() {
            Ok((st, _)) => st,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            Err(e) => return Err(format!("Could not wait for the scan: {e}")),
        };
        let _ = st.set_nonblocking(false);
        let _ = st.set_read_timeout(Some(Duration::from_secs(5)));
        let line = request_line(&mut st);
        let target = line.split_whitespace().nth(1).unwrap_or("");
        let got = target
            .strip_prefix("/vastdeck-pair?")
            .and_then(|q| Url::parse(&format!("http://127.0.0.1/?{q}")).ok())
            .and_then(|u| u.query_pairs().find(|(k, _)| k == "code").map(|(_, v)| v.into_owned()))
            .and_then(|c| code_norm(&c));
        match got {
            Some(c) => {
                answer_pair(&mut st, "200 OK", PAIR_OK);
                break c;
            }
            None => answer_pair(&mut st, if target.starts_with("/vastdeck-pair") { "400 Bad Request" } else { "404 Not Found" }, PAIR_BAD),
        }
    };
    Ok(code)
}

fn answer_pair(s: &mut TcpStream, status: &str, words: &str) {
    // The code is in this page's address: the page takes it out of the browser's
    // address bar and history entry at once.
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>VastDeck</title>\
         <script>try{{history.replaceState(null,'','/vastdeck-paired')}}catch(e){{}}</script>\
         <body style=\"font:17px system-ui;margin:2em;background:#0b0f17;color:#e6e9ef\"><p>{words}</p>"
    );
    let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len());
    let _ = s.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_codes_are_made_and_read_back() {
        let c = code_new().unwrap();
        assert_eq!(c.len(), 29);
        assert_eq!(c.split('-').count(), 5);
        assert_eq!(code_norm(&c).unwrap(), c);
        assert_eq!(code_norm(&c.to_lowercase().replace('-', " ")).unwrap(), c);
        assert_ne!(code_new().unwrap(), c, "each code is new");
        // O, I and L are read as 0, 1 and 1; U is not a code character.
        assert_eq!(code_norm("ooooo-iiiii-lllll-00000-11111").unwrap(), "00000-11111-11111-00000-11111");
        assert!(code_norm("UUUUU-00000-00000-00000-00000").is_none());
        assert!(code_norm("00000-00000").is_none());
        assert!(code_norm("00000-00000-00000-00000-0000é").is_none());
        assert_eq!(pair_link("ABCDE-FGHJK-MNPQR-STVWX-YZ012"), "http://127.0.0.1:47213/vastdeck-pair?code=ABCDE-FGHJK-MNPQR-STVWX-YZ012");
    }

    #[test]
    fn a_scanned_code_comes_back_to_vastdeck() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || (browser(port, "/favicon.ico"), browser(port, "/vastdeck-pair?code=nope"),
            browser(port, "/vastdeck-pair?code=abcde-fghjk-mnpqr-stvwx-yz012")));
        assert_eq!(pair_code_from(&l).unwrap(), "ABCDE-FGHJK-MNPQR-STVWX-YZ012");
        let (a, b, c) = t.join().unwrap();
        assert!(a.starts_with("HTTP/1.1 404") && b.starts_with("HTTP/1.1 400") && c.starts_with("HTTP/1.1 200"), "{a} / {b} / {c}");
        assert!(c.contains("has the sync code") && c.contains("replaceState") && c.contains("no-store"), "{c}");
    }

    #[test]
    fn pkce_matches_the_rfc_example() {
        // RFC 7636, appendix B.
        assert_eq!(pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn only_googles_answer_is_taken() {
        let q = redirect_query("GET /?state=abc&code=4%2F0AX-y_z&scope=email%20openid HTTP/1.1").unwrap();
        assert!(q.contains(&("code".into(), "4/0AX-y_z".into())) && q.contains(&("state".into(), "abc".into())));
        assert!(redirect_query("GET /favicon.ico HTTP/1.1").is_none());
        assert!(redirect_query("POST /?code=x HTTP/1.1").is_none());
        assert!(redirect_query("").is_none());
        assert_eq!(redirect_query("GET / HTTP/1.1").unwrap().len(), 0);
    }

    #[test]
    fn a_desktop_client_is_asked_for() {
        assert!(client_ok("123-abc.apps.googleusercontent.com", "GOCSPX-x1").is_ok());
        assert!(client_ok(".apps.googleusercontent.com", "s").is_err());
        assert!(client_ok("123-abc.example.com", "s").is_err());
        assert!(client_ok("123 abc.apps.googleusercontent.com", "s").is_err());
        assert!(client_ok("123-abc.apps.googleusercontent.com", "").is_err());
        assert!(client_ok("123-abc.apps.googleusercontent.com", "has space").is_err());
    }

    // The browser's side of the redirect, as a test sees it.
    fn browser(port: u16, path: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    #[test]
    fn the_browser_is_answered_and_the_code_taken() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || (browser(port, "/favicon.ico"), browser(port, "/?state=wrong&code=nope"), browser(port, "/?state=s1&code=4%2Fabc")));
        assert_eq!(wait_for_code(&l, "s1").unwrap(), "4/abc");
        let (a, b, c) = t.join().unwrap();
        assert!(a.starts_with("HTTP/1.1 404") && b.starts_with("HTTP/1.1 400"), "{a} / {b}");
        assert!(c.starts_with("HTTP/1.1 200") && c.contains("connected to Google Drive"), "{c}");
    }

    #[test]
    fn a_refusal_in_the_browser_is_reported() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || browser(port, "/?state=s2&error=access_denied"));
        assert!(wait_for_code(&l, "s2").unwrap_err().contains("not allowed"));
        assert!(t.join().unwrap().contains("not connected"));
    }

    #[test]
    fn googles_errors_in_words() {
        assert_eq!(google_error(&json!({"error": "invalid_grant", "error_description": "Token has been expired or revoked."}), 400), "invalid_grant");
        assert!(google_error(&json!({"error": "invalid_client"}), 401).contains("client ID and secret"));
        let off = json!({"error": {"code": 403, "message": "Google Drive API has not been used in project 1 before or it is disabled.", "errors": [{"reason": "accessNotConfigured"}]}});
        assert!(google_error(&off, 403).contains("step 2"));
        assert!(google_error(&json!({}), 500).contains("500"));
    }
}
