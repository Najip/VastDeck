//! Backup and restore. One JSON file carries VastDeck to another device, whatever
//! its system or processor (Windows, macOS, Linux or Android; x64 or arm64): it
//! holds no paths and only plain text, and every build reads it with the same code.
//!
//! It always holds the page's settings (the choice, the options, the guide, the
//! instance followed). With a passphrase it also holds the keys and tokens: the
//! Vast API key, VastDeck's own SSH key and the Cloudflare settings, encrypted with
//! AES-256-GCM under a key made from the passphrase (PBKDF2-HMAC-SHA256, a fresh
//! salt and nonce each time). Without a passphrase they stay out of the file.
//! Nothing secret is ever written to the log.

use crate::host::AppHandle;
use crate::{blocking, build_label, epoch_secs, log, utc_parts};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

const FORMAT: &str = "vastdeck-backup";
/// Raise it only when a change means an older VastDeck could misread the file.
const VERSION: u64 = 1;
/// PBKDF2 rounds for a new backup (a backup names its own, so this can rise).
pub(crate) const ROUNDS: u32 = 600_000;
/// Bound into the encryption: the keys of a backup only open as a VastDeck backup.
const AAD: &[u8] = b"vastdeck-backup-1";
/// A backup is a few KB. The cap keeps every backup small enough for the Android
/// module's page, which hands a chosen file to its program as one argument.
const MAX_SIZE: usize = 64 << 10;
const MIN_PASSPHRASE: usize = 8;

#[cfg(feature = "desktop")]
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };
#[cfg(not(feature = "desktop"))]
const EDITION: &str = "Android module";

/// The page's own settings that a backup carries. Sharing the chat on this
/// device's network (vd.lan) belongs to the device and stays behind.
const PAGE_KEYS: [&str; 13] = [
    "vd.pick", "vd.opt", "vd.models", "vd.gpus", "vd.autochat", "vd.log", "vd.guide.view", "vd.guide.done", "vd.guide.pub",
    "vd.guide.web", "vd.web", "vd.conn", "vd.presets",
];

/// The page's settings as a backup keeps them: the keys above only, and nothing of
/// the running state of the device they came from (its tunnel, its ports, the chat
/// switched on for the web), so a restore never opens anything by itself.
pub fn page_settings(v: &Value) -> Value {
    let mut out = Map::new();
    for k in PAGE_KEYS {
        let Some(x) = v.get(k).filter(|x| !x.is_null()) else { continue };
        let mut x = x.clone();
        if let Some(o) = x.as_object_mut() {
            match k {
                "vd.conn" => {
                    for f in ["sshOk", "liveChat", "liveApi", "shared", "lanIp"] {
                        o.remove(f);
                    }
                    o.insert("wantTunnel".into(), json!(false));
                }
                "vd.web" => {
                    o.insert("on".into(), json!(false));
                }
                _ => {}
            }
        }
        out.insert(k.to_string(), x);
    }
    Value::Object(out)
}

// ---------- the encrypted part ----------

fn derive(pass: &str, salt: &[u8], rounds: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(pass.as_bytes(), salt, rounds, &mut key);
    key
}

fn seal_with(plain: &[u8], pass: &str, rounds: u32, salt: &[u8; 16], nonce: &[u8; 12]) -> Result<Value, String> {
    let cipher = Aes256Gcm::new_from_slice(&derive(pass, salt, rounds)).map_err(|_| "Could not encrypt the backup.")?;
    let nonce = Nonce::try_from(&nonce[..]).map_err(|_| "Could not encrypt the backup.")?;
    let data = cipher.encrypt(&nonce, Payload { msg: plain, aad: AAD }).map_err(|_| "Could not encrypt the backup.")?;
    Ok(json!({
        "cipher": "AES-256-GCM",
        "kdf": "PBKDF2-HMAC-SHA256",
        "rounds": rounds,
        "salt": B64.encode(salt),
        "nonce": B64.encode(nonce),
        "data": B64.encode(data),
    }))
}

/// Encrypts `plain` under the passphrase, with a fresh salt and nonce.
pub fn seal(plain: &[u8], pass: &str, rounds: u32) -> Result<Value, String> {
    let (mut salt, mut nonce) = ([0u8; 16], [0u8; 12]);
    getrandom::fill(&mut salt)
        .and_then(|_| getrandom::fill(&mut nonce))
        .map_err(|e| format!("The system gave no random numbers to lock the backup with: {e}"))?;
    seal_with(plain, pass, rounds, &salt, &nonce)
}

/// Opens what seal made. A wrong passphrase and a changed file look the same.
pub fn open(s: &Value, pass: &str) -> Result<Vec<u8>, String> {
    if s["cipher"] != "AES-256-GCM" || s["kdf"] != "PBKDF2-HMAC-SHA256" {
        return Err("This backup's keys and tokens are locked in a way this VastDeck does not know. Update VastDeck.".into());
    }
    let rounds = s["rounds"].as_u64().filter(|r| (1..=50_000_000).contains(r)).ok_or("This backup is damaged.")? as u32;
    let bytes = |k: &str| s[k].as_str().and_then(|t| B64.decode(t).ok()).ok_or("This backup is damaged.");
    let (salt, nonce, data) = (bytes("salt")?, bytes("nonce")?, bytes("data")?);
    let nonce = Nonce::try_from(&nonce[..]).map_err(|_| "This backup is damaged.")?;
    let cipher = Aes256Gcm::new_from_slice(&derive(pass, &salt, rounds)).map_err(|_| "This backup is damaged.")?;
    cipher
        .decrypt(&nonce, Payload { msg: &data, aad: AAD })
        .map_err(|_| "The passphrase does not open this backup's keys and tokens.".to_string())
}

// ---------- the file ----------

fn stamp() -> (String, String) {
    let (y, m, d, h, mi, s) = utc_parts(epoch_secs());
    (format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z"), format!("{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}"))
}

/// What a backup of this device holds of its keys and tokens.
pub(crate) fn gather_secrets(app: &AppHandle) -> Value {
    let mut s = json!({});
    if let Ok(k) = crate::basics::api_key(app) {
        s["vastApiKey"] = json!(k);
    }
    if let Some(t) = crate::basics::github_token(app) {
        s["githubToken"] = json!(t);
    }
    let search = crate::search::keys_for_backup(app);
    if search.as_object().is_some_and(|o| !o.is_empty()) {
        s["searchKeys"] = search;
    }
    let cf = crate::cloudflare::load(app);
    if cf.as_object().is_some_and(|o| !o.is_empty()) {
        s["cloudflare"] = cf;
    }
    let key = crate::ssh::key_path();
    if let Ok(private) = std::fs::read_to_string(&key) {
        let public = std::fs::read_to_string(format!("{}.pub", key.display())).unwrap_or_default();
        s["sshKey"] = json!({ "private": private, "public": public });
    }
    s
}

/// A backup of this device: the page's settings, and with a passphrase its keys
/// and tokens, encrypted.
pub fn make(app: &AppHandle, settings: &Value, pass: &str, rounds: u32) -> Result<Value, String> {
    let (made, _) = stamp();
    let mut doc = json!({
        "format": FORMAT,
        "version": VERSION,
        "made": made,
        "app": build_label(),
        "from": { "os": std::env::consts::OS, "arch": std::env::consts::ARCH, "edition": EDITION },
        "settings": page_settings(settings),
    });
    if !pass.is_empty() {
        if pass.chars().count() < MIN_PASSPHRASE {
            return Err(format!("Use a passphrase of at least {MIN_PASSPHRASE} characters, or none to leave the keys and tokens out."));
        }
        let plain = serde_json::to_vec(&gather_secrets(app)).map_err(|e| e.to_string())?;
        doc["secrets"] = seal(&plain, pass, rounds)?;
    }
    Ok(doc)
}

/// Reads a backup file's text, made by any VastDeck build on any system.
pub fn parse(text: &str) -> Result<Value, String> {
    const NOT: &str = "That file is not a VastDeck backup.";
    if text.len() > MAX_SIZE {
        return Err(NOT.into());
    }
    let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| NOT)?;
    if v["format"] != FORMAT || !v["settings"].is_object() {
        return Err(NOT.into());
    }
    match v["version"].as_u64() {
        Some(n) if (1..=VERSION).contains(&n) => Ok(v),
        Some(n) if n > VERSION => Err("This backup was made by a newer VastDeck. Update VastDeck to restore it.".into()),
        _ => Err(NOT.into()),
    }
}

/// What the page shows about a backup before restoring it (nothing secret).
pub fn info(v: &Value) -> Value {
    json!({
        "made": v["made"],
        "app": v["app"],
        "from": v["from"],
        "secrets": v["secrets"].is_object(),
        "settings": v["settings"].as_object().map(|o| o.len()).unwrap_or(0),
    })
}

/// Writes a private key file readable by its owner only, from the first byte on.
fn write_private(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o.open(path).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    f.write_all(text.as_bytes()).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Puts the backup's SSH key in place. A different key that is already here is
/// kept beside it, never overwritten: an instance may still know that one.
fn restore_ssh(app: &AppHandle, private: &str, public: &str) -> Result<(), String> {
    if !private.contains("PRIVATE KEY-----") {
        return Err("The SSH key in this backup is damaged.".into());
    }
    let path = crate::ssh::key_path();
    let pubpath = PathBuf::from(format!("{}.pub", path.display()));
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    if let Ok(old) = std::fs::read_to_string(&path) {
        if old.trim() != private.trim() {
            let (_, tag) = stamp();
            let aside = PathBuf::from(format!("{}.before-restore-{tag}", path.display()));
            std::fs::rename(&path, &aside).map_err(|e| format!("Could not set the current SSH key aside: {e}"))?;
            let _ = std::fs::rename(&pubpath, format!("{}.pub", aside.display()));
            log(app, false, format!("the SSH key that was here is kept as {}", aside.display()));
        }
    }
    write_private(&path, private)?;
    if !public.trim().is_empty() {
        std::fs::write(&pubpath, public).map_err(|e| format!("Could not write {}: {e}", pubpath.display()))?;
    }
    // Windows' OpenSSH refuses a private key that others may read.
    #[cfg(windows)]
    {
        let user = match (std::env::var("USERDOMAIN"), std::env::var("USERNAME")) {
            (Ok(d), Ok(u)) if !d.is_empty() => format!("{d}\\{u}"),
            (_, Ok(u)) => u,
            _ => String::new(),
        };
        if !user.is_empty() {
            let ok = crate::ssh::quiet(std::process::Command::new("icacls").arg(&path).args(["/inheritance:r", "/grant:r", &format!("{user}:F")]))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            log(app, true, format!("SSH key access limited to {user}: {}", if ok { "done" } else { "icacls failed" }));
        }
    }
    Ok(())
}

/// Puts the backup's keys and tokens in place. Returns what was restored.
pub(crate) fn apply_secrets(app: &AppHandle, s: &Value) -> Result<Vec<&'static str>, String> {
    let mut done = Vec::new();
    if let Some(k) = s["vastApiKey"].as_str().filter(|k| !k.trim().is_empty()) {
        crate::basics::set_api_key(app, k)?;
        done.push("Vast API key");
    }
    if let Some(t) = s["githubToken"].as_str().filter(|t| crate::github::token_ok(t.trim())) {
        crate::basics::set_github_token(app, t)?;
        done.push("GitHub token");
    }
    if s["searchKeys"].is_object() && crate::search::restore(app, &s["searchKeys"])? > 0 {
        done.push("search keys");
    }
    if let Some(private) = s["sshKey"]["private"].as_str() {
        restore_ssh(app, private, s["sshKey"]["public"].as_str().unwrap_or(""))?;
        done.push("SSH key");
    }
    if s["cloudflare"].is_object() {
        crate::cloudflare::restore(app, &s["cloudflare"])?;
        done.push("Cloudflare settings");
    }
    Ok(done)
}

/// A backup file in the Downloads folder (or a folder below it), read for restoring.
fn read_in_downloads(app: &AppHandle, path: &str) -> Result<String, String> {
    let dir = crate::downloads_dir(app)?.canonicalize().map_err(|e| format!("Could not open the Downloads folder: {e}"))?;
    let p = Path::new(path).canonicalize().map_err(|_| "That backup file is gone.")?;
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !p.starts_with(&dir) || !name.starts_with("vastdeck-backup") || !name.ends_with(".json") {
        return Err("Only VastDeck backups in the Downloads folder can be restored from here.".into());
    }
    std::fs::read_to_string(&p).map_err(|e| format!("Could not read the backup: {e}"))
}

/// VastDeck backups in the Downloads folder and the folders below it (downloaders
/// often sort files into folders of their own), newest first.
fn find_backups(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let Ok(t) = e.file_type() else { continue };
        if t.is_dir() && depth > 0 {
            find_backups(&p, depth - 1, out);
        } else if t.is_file() {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if n.starts_with("vastdeck-backup") && n.ends_with(".json") {
                out.push(p);
            }
        }
    }
}

// ---------- commands (both programs) ----------

/// Saves a backup in the Downloads folder: { path, name, secrets }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn backup_save(app: AppHandle, settings: Value, passphrase: String) -> Result<Value, String> {
    blocking(move || {
        let doc = make(&app, &settings, &passphrase, ROUNDS)?;
        let dir = crate::downloads_dir(&app)?;
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        // Named after the moment it was made; never over an earlier backup (two in
        // the same second get -2, -3, ...).
        let made = doc["made"].as_str().unwrap_or("").replace(['-', ':'], "").replace('T', "-");
        let base = format!("VastDeck-backup-{}", made.trim_end_matches('Z'));
        let (mut name, mut n) = (format!("{base}.json"), 1);
        while dir.join(&name).exists() {
            n += 1;
            name = format!("{base}-{n}.json");
        }
        let path = dir.join(&name);
        let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        if text.len() + 1 > MAX_SIZE {
            return Err("This backup would be over 64 KB, too large to restore on every device. Remove some of your own models, GPUs or presets and try again.".into());
        }
        std::fs::write(&path, text + "\n").map_err(|e| format!("Could not save the backup: {e}"))?;
        let secrets = doc["secrets"].is_object();
        log(&app, false, format!("backup saved: {} ({})", path.display(), if secrets { "with keys and tokens, encrypted" } else { "settings only" }));
        Ok(json!({ "path": path.to_string_lossy(), "name": name, "secrets": secrets }))
    })
    .await
}

/// The backups found in the Downloads folder: [{ name, path, info }], newest first.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn backup_list(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let dir = crate::downloads_dir(&app)?;
        let mut files = Vec::new();
        find_backups(&dir, 3, &mut files);
        let mut found: Vec<Value> = files
            .iter()
            .filter(|p| std::fs::metadata(p).map(|m| m.len() as usize <= MAX_SIZE).unwrap_or(false))
            .filter_map(|p| {
                let doc = parse(&std::fs::read_to_string(p).ok()?).ok()?;
                Some(json!({ "name": p.file_name()?.to_string_lossy(), "path": p.to_string_lossy(), "info": info(&doc) }))
            })
            .collect();
        found.sort_by(|a, b| b["info"]["made"].as_str().unwrap_or("").cmp(a["info"]["made"].as_str().unwrap_or("")));
        found.truncate(20);
        Ok(Value::Array(found))
    })
    .await
}

/// Reads a backup chosen in the page (its text) or found in Downloads (its path):
/// { text, info }. Nothing is decrypted or changed yet.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn backup_read(app: AppHandle, path: Option<String>, text: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let text = match (path.filter(|p| !p.is_empty()), text.filter(|t| !t.is_empty())) {
            (Some(p), _) => read_in_downloads(&app, &p)?,
            (None, Some(t)) => t,
            _ => return Err("Choose a backup first.".into()),
        };
        let doc = parse(&text)?;
        Ok(json!({ "info": info(&doc), "text": text }))
    })
    .await
}

/// Restores a backup: its keys and tokens when the passphrase is given (and right),
/// then hands the page its settings: { settings, restored, keysLeft }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn backup_restore(app: AppHandle, text: String, passphrase: String) -> Result<Value, String> {
    blocking(move || {
        let doc = parse(&text)?;
        let mut restored = vec!["settings"];
        let keys_left = doc["secrets"].is_object() && passphrase.is_empty();
        if doc["secrets"].is_object() && !passphrase.is_empty() {
            let plain = open(&doc["secrets"], &passphrase)?;
            let secrets: Value = serde_json::from_slice(&plain).map_err(|_| "The keys and tokens in this backup are damaged.")?;
            restored.extend(apply_secrets(&app, &secrets)?);
        }
        log(
            &app,
            false,
            format!(
                "restored a backup made {} on {} {} ({}): {}",
                doc["made"].as_str().unwrap_or("?"),
                doc["from"]["os"].as_str().unwrap_or("?"),
                doc["from"]["arch"].as_str().unwrap_or("?"),
                doc["from"]["edition"].as_str().unwrap_or("?"),
                restored.join(", ")
            ),
        );
        Ok(json!({ "settings": page_settings(&doc["settings"]), "restored": restored, "keysLeft": keys_left }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_open_only_with_their_passphrase() {
        let plain = br#"{"vastApiKey":"k-123"}"#;
        let s = seal(plain, "correct horse", 1000).unwrap();
        assert_eq!(open(&s, "correct horse").unwrap(), plain);
        assert!(open(&s, "wrong horse").unwrap_err().contains("passphrase does not open"));
        // a fresh salt and nonce each time
        let s2 = seal(plain, "correct horse", 1000).unwrap();
        assert_ne!(s["salt"], s2["salt"]);
        assert_ne!(s["nonce"], s2["nonce"]);
        // any change to the file is refused, like a wrong passphrase
        let mut t = s.clone();
        let mut data = B64.decode(t["data"].as_str().unwrap()).unwrap();
        data[0] ^= 1;
        t["data"] = json!(B64.encode(data));
        assert!(open(&t, "correct horse").is_err());
        let mut u = s.clone();
        u["cipher"] = json!("ROT13");
        assert!(open(&u, "correct horse").unwrap_err().contains("Update VastDeck"));
    }

    #[test]
    fn the_format_stays_readable() {
        // A fixed salt and nonce give a fixed file. If this ever changes, backups
        // made by older builds (on any system) could no longer be opened.
        let s = seal_with(b"VastDeck", "passphrase", 1000, &[7u8; 16], &[9u8; 12]).unwrap();
        assert_eq!(s["salt"], "BwcHBwcHBwcHBwcHBwcHBw==");
        assert_eq!(s["nonce"], "CQkJCQkJCQkJCQkJ");
        assert_eq!(s["data"], FIXED_DATA);
        assert_eq!(open(&s, "passphrase").unwrap(), b"VastDeck");
    }
    // Checked against an independent AES-GCM (Python's cryptography package).
    const FIXED_DATA: &str = "PY9xpFXB1TVHQcO2uxvUjj62b7pChmLY";

    #[test]
    fn settings_leave_the_device_state_behind() {
        let s = page_settings(&json!({
            "vd.pick": { "model": "q4" },
            "vd.lan": true,
            "vd.secret": "x",
            "vd.opt": null,
            "vd.conn": { "id": 7, "host": "ssh4.vast.ai", "port": 12345, "wantTunnel": true, "liveChat": 8081, "liveApi": 11435, "shared": true, "lanIp": "192.168.1.5", "sshOk": "a:1" },
            "vd.web": { "on": true, "mode": "own", "emails": "a@b.c" }
        }));
        let o = s.as_object().unwrap();
        assert!(o.contains_key("vd.pick") && !o.contains_key("vd.lan") && !o.contains_key("vd.secret") && !o.contains_key("vd.opt"));
        assert_eq!(s["vd.conn"], json!({ "id": 7, "host": "ssh4.vast.ai", "port": 12345, "wantTunnel": false }));
        assert_eq!(s["vd.web"], json!({ "on": false, "mode": "own", "emails": "a@b.c" }));
    }

    #[test]
    fn only_backups_are_read() {
        let ok = json!({ "format": FORMAT, "version": 1, "made": "2026-12-10T14:20:00Z", "app": "0.1.0", "from": { "os": "windows", "arch": "x86_64" }, "settings": {} });
        let text = ok.to_string();
        assert!(parse(&text).is_ok());
        assert!(parse(&format!("\u{feff}{text}")).is_ok(), "a byte order mark from a Windows editor is fine");
        assert_eq!(info(&parse(&text).unwrap())["secrets"], false);
        let mut newer = ok.clone();
        newer["version"] = json!(VERSION + 1);
        assert!(parse(&newer.to_string()).unwrap_err().contains("newer VastDeck"));
        for bad in ["", "{}", "[1]", r#"{"format":"vastdeck-backup","version":1}"#, r#"{"format":"x","version":1,"settings":{}}"#] {
            assert!(parse(bad).unwrap_err().contains("not a VastDeck backup"), "{bad}");
        }
        assert!(parse(&" ".repeat(MAX_SIZE + 1)).is_err());
    }
}
