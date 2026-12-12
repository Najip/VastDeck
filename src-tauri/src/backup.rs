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

// ---------- recovery words (like a wallet's or Brave's sync code) ----------
// VastDeck makes the passphrase itself: 12 words from the BIP39 English list (2048
// words, the list wallets use: each word is told apart by its first 4 letters).
// 128 random bits plus a 4-bit checksum from SHA-256, as BIP39 makes them, so a
// mistyped or swapped word is caught before anything is tried. The words, joined
// by single spaces, are the passphrase for the same AES-256-GCM lock as before.
const WORDLIST: &str = include_str!("../words/bip39-english.txt");
pub(crate) const PHRASE_WORDS: usize = 12;

fn words() -> &'static [&'static str] {
    static W: std::sync::OnceLock<Vec<&'static str>> = std::sync::OnceLock::new();
    W.get_or_init(|| WORDLIST.lines().map(str::trim).filter(|w| !w.is_empty()).collect())
}

/// The phrase for 16 bytes of entropy: 12 words, the last one holding the checksum.
pub fn phrase_from(entropy: &[u8; 16]) -> Vec<&'static str> {
    use sha2::Digest;
    let check = sha2::Sha256::digest(entropy)[0] >> 4;
    let mut bits: u128 = u128::from_be_bytes(*entropy);
    let list = words();
    let mut out = vec![""; PHRASE_WORDS];
    // 132 bits: the 128 of entropy then 4 of checksum, 11 bits a word.
    let mut idx = [0usize; PHRASE_WORDS];
    let last = ((bits & 0x7f) as usize) << 4 | check as usize;
    bits >>= 7;
    idx[PHRASE_WORDS - 1] = last;
    for i in (0..PHRASE_WORDS - 1).rev() {
        idx[i] = (bits & 0x7ff) as usize;
        bits >>= 11;
    }
    for (o, i) in out.iter_mut().zip(idx) {
        *o = list[i];
    }
    out
}

/// A new phrase from the system's random numbers.
pub fn new_phrase() -> Result<Vec<&'static str>, String> {
    let mut e = [0u8; 16];
    getrandom::fill(&mut e).map_err(|e| format!("No random numbers: {e}"))?;
    Ok(phrase_from(&e))
}

/// Reads typed words: any case and spacing, a word given by its first 4 letters (or
/// more) taken as the whole word. Ok(the words) when there are 12 known words whose
/// checksum holds; else Err((the positions of unknown words, 1-based; whether the
/// count is right)) with an empty list when only the checksum fails.
pub fn read_phrase(text: &str) -> Result<Vec<&'static str>, (Vec<usize>, bool)> {
    let list = words();
    let typed: Vec<String> = text.split(|c: char| c.is_whitespace() || c == ',' || c == '.' || c == '-').filter(|w| !w.is_empty())
        .map(|w| w.trim_start_matches(|c: char| c.is_ascii_digit()).to_lowercase()).filter(|w| !w.is_empty()).collect();
    let mut found = Vec::new();
    let mut unknown = Vec::new();
    for (n, w) in typed.iter().enumerate() {
        let hit = list.iter().find(|x| **x == w.as_str()).or_else(|| {
            let m: Vec<_> = list.iter().filter(|x| w.chars().count() >= 4 && x.starts_with(w.as_str())).collect();
            if m.len() == 1 { Some(m[0]) } else { None }
        });
        match hit {
            Some(x) => found.push(*x),
            None => unknown.push(n + 1),
        }
    }
    let count_ok = typed.len() == PHRASE_WORDS;
    if !unknown.is_empty() || !count_ok {
        return Err((unknown, count_ok));
    }
    // The checksum: rebuild the entropy from the first 128 bits and compare.
    let pos = |w: &str| list.iter().position(|x| *x == w).unwrap_or(0) as u128;
    let mut bits: u128 = 0;
    for w in &found[..PHRASE_WORDS - 1] {
        bits = (bits << 11) | pos(w);
    }
    let last = pos(found[PHRASE_WORDS - 1]);
    bits = (bits << 7) | (last >> 4);
    let entropy = bits.to_be_bytes();
    if phrase_from(&entropy) == found {
        Ok(found)
    } else {
        Err((Vec::new(), true))
    }
}

/// What the page says when words do not check out.
fn phrase_problem(unknown: &[usize], count_ok: bool, n: usize) -> String {
    if !unknown.is_empty() {
        let list: Vec<String> = unknown.iter().map(|i| i.to_string()).collect();
        format!("Word{} {} {} not in the word list. Check the spelling (the first 4 letters are enough).", if unknown.len() > 1 { "s" } else { "" }, list.join(", "), if unknown.len() > 1 { "are" } else { "is" })
    } else if !count_ok {
        format!("The recovery phrase has {PHRASE_WORDS} words; {n} were given.")
    } else {
        "These words do not belong together: one of them is wrong, or two are swapped.".into()
    }
}

#[cfg(feature = "desktop")]
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };
#[cfg(not(feature = "desktop"))]
const EDITION: &str = "Android module";

/// The page's own settings that a backup carries. Sharing the chat on this
/// device's network (vd.lan) belongs to the device and stays behind.
const PAGE_KEYS: [&str; 9] = ["vd.pick", "vd.opt", "vd.models", "vd.gpus", "vd.autochat", "vd.log", "vd.web", "vd.conn", "vd.presets"];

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
pub fn make(app: &AppHandle, settings: &Value, pass: &str, rounds: u32, words_lock: bool) -> Result<Value, String> {
    let (made, _) = stamp();
    let mut doc = json!({
        "format": FORMAT,
        "version": VERSION,
        "made": made,
        "app": build_label(),
        "from": { "os": std::env::consts::OS, "arch": std::env::consts::ARCH, "edition": EDITION },
        "settings": page_settings(settings),
    });
    if !pass.is_empty() && words_lock {
        // Locked with recovery words: only a phrase that checks out, kept as its
        // full words; the file says so (not the words), for the restore's word boxes.
        let w = read_phrase(pass).map_err(|(u, c)| phrase_problem(&u, c, pass.split_whitespace().count()))?;
        let plain = serde_json::to_vec(&gather_secrets(app)).map_err(|e| e.to_string())?;
        doc["secrets"] = seal(&plain, &w.join(" "), rounds)?;
        doc["lock"] = json!({ "kind": "words", "count": PHRASE_WORDS });
    } else if !pass.is_empty() {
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
        "lock": if v["secrets"].is_object() { if v["lock"]["kind"] == "words" { "words" } else { "passphrase" } } else { "none" },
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
pub async fn backup_save(app: AppHandle, settings: Value, passphrase: String, words: Option<bool>) -> Result<Value, String> {
    blocking(move || {
        let doc = make(&app, &settings, &passphrase, ROUNDS, words.unwrap_or(false))?;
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

/// Recovery words: "new" gives a fresh phrase { words }, "list" the whole word list
/// (for the restore's suggestions), "check" reads typed words { ok, words, problem }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn backup_words(action: String, text: Option<String>) -> Result<Value, String> {
    match action.as_str() {
        "new" => Ok(json!({ "words": new_phrase()? })),
        "list" => Ok(json!(words())),
        "check" => {
            let t = text.unwrap_or_default();
            Ok(match read_phrase(&t) {
                Ok(w) => json!({ "ok": true, "words": w }),
                Err((u, c)) => json!({ "ok": false, "unknown": u, "problem": phrase_problem(&u, c, t.split_whitespace().count()) }),
            })
        }
        _ => Err("Unknown action.".into()),
    }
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
            // Recovery words are read as typed (any case, first 4 letters) and checked
            // first, so a typo is named instead of "does not open".
            let pass = if doc["lock"]["kind"] == "words" {
                read_phrase(&passphrase).map_err(|(u, c)| phrase_problem(&u, c, passphrase.split_whitespace().count()))?.join(" ")
            } else {
                passphrase.clone()
            };
            let plain = open(&doc["secrets"], &pass)?;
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
    fn recovery_words_follow_bip39() {
        // The official BIP39 test vectors (English, 128 bits).
        assert_eq!(phrase_from(&[0u8; 16]).join(" "), "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
        assert_eq!(phrase_from(&[0x7f; 16]).join(" "), "legal winner thank year wave sausage worth useful legal winner thank yellow");
        assert_eq!(phrase_from(&[0x80; 16]).join(" "), "letter advice cage absurd amount doctor acoustic avoid letter advice cage above");
        assert_eq!(phrase_from(&[0xff; 16]).join(" "), "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong");
        assert_eq!(words().len(), 2048);
        // Typed loosely: capitals, numbers, commas, first 4 letters.
        let w = read_phrase("1. LEGAL 2. winn, thank year wave saus worth useful legal winner thank yell").unwrap();
        assert_eq!(w.join(" "), "legal winner thank year wave sausage worth useful legal winner thank yellow");
        // Unknown words are named; a short phrase is counted; a swap fails the checksum.
        assert_eq!(read_phrase("legal winner thank year wave sausage worth useful legal winner thank yellowx").unwrap_err(), (vec![12], true));
        assert_eq!(read_phrase("legal winner thank").unwrap_err(), (vec![], false));
        assert_eq!(read_phrase("winner legal thank year wave sausage worth useful legal winner thank yellow").unwrap_err(), (vec![], true));
        assert!(phrase_problem(&[], true, 12).contains("do not belong together"));
        assert!(phrase_problem(&[3, 5], true, 12).starts_with("Words 3, 5 are not in the word list"));
        // "abo" is too short to stand for one word; two new phrases differ.
        assert_eq!(read_phrase("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abo").unwrap_err(), (vec![12], true));
        assert_ne!(new_phrase().unwrap(), new_phrase().unwrap());
        let p = new_phrase().unwrap();
        assert_eq!(read_phrase(&p.join(" ")).unwrap(), p);
    }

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
