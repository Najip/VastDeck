//! cloudflared, Cloudflare's tunnel program, which puts the chat on the web
//! (cloudflare.rs). Desktop only (Windows, Linux, macOS).
//!
//! VastDeck does not ship cloudflared (the Windows file alone is 56 MB, ten times
//! the app). The first time it is needed, the official release file for this
//! system is downloaded from Cloudflare's GitHub releases and kept only when its
//! size and SHA-256 match the values pinned in cloudflared.json. A cloudflared that
//! is already installed on the system (winget, Homebrew, a package manager) is used
//! in preference, so each system keeps its own copy up to date its own way.
//!
//! To run a tunnel (cloudflare.rs), a system copy is only used when it is recent
//! enough for everything VastDeck asks of it; otherwise VastDeck's own copy is.

use crate::ssh::{quiet, which};
use crate::util::{cloudflared_asset, cloudflared_version, version_at_least};
use crate::{blocking, build_label, data_dir, log};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const PIN: &str = include_str!("../cloudflared.json");

fn pin() -> Value {
    serde_json::from_str(PIN).unwrap_or(Value::Null)
}

fn exe_name() -> &'static str {
    if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" }
}

/// VastDeck's own copy: in the app's data folder (beside the program in the
/// portable build, so nothing is written to the system).
fn own_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("bin"))
}

/// The version a cloudflared program reports, or None when it does not run.
fn version_of(path: &str) -> Option<String> {
    let out = quiet(Command::new(path).arg("--version")).stdin(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    cloudflared_version(&String::from_utf8_lossy(&out.stdout))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The oldest cloudflared that has everything VastDeck uses (--allowed-mail for
/// protected quick links came in 2026.9.2).
const MIN_VERSION: &str = "2026.9.2";

fn own_path(app: &AppHandle) -> Option<String> {
    own_dir(app).ok().map(|d| d.join(exe_name())).filter(|f| f.exists()).map(|f| f.to_string_lossy().to_string())
}

/// The cloudflared to run a tunnel with: the system's own copy when it is recent
/// enough (the system's tools keep it up to date), otherwise VastDeck's. None when
/// neither is there yet (cloudflared_install fetches VastDeck's copy).
pub(crate) fn binary(app: &AppHandle) -> Option<String> {
    let own = own_path(app);
    let system = which("cloudflared").filter(|s| Some(s) != own.as_ref());
    if let Some(s) = system {
        if version_of(&s).is_some_and(|v| version_at_least(&v, MIN_VERSION)) {
            return Some(s);
        }
    }
    own
}

fn status(app: &AppHandle) -> Value {
    let p = pin();
    let asset = cloudflared_asset(&p, std::env::consts::OS, std::env::consts::ARCH);
    let own = own_path(app);
    let system = which("cloudflared").filter(|s| Some(s) != own.as_ref());
    // The system's own copy first: it is kept up to date by the system's tools.
    let (path, source) = match (&system, &own) {
        (Some(s), _) => (Some(s.clone()), "system"),
        (None, Some(o)) => (Some(o.clone()), "vastdeck"),
        _ => (None, "none"),
    };
    json!({
        "installed": path.is_some(),
        "path": path,
        "source": source,
        "version": path.as_deref().and_then(version_of),
        "pinned": p["version"],
        "supported": asset.is_some(),
        // Ready to run a tunnel without a download first.
        "usable": binary(app).is_some(),
    })
}

/// Where cloudflared is and which version: { installed, path, source: "system" |
/// "vastdeck" | "none", version, pinned, supported, usable }.
#[tauri::command]
pub async fn cloudflared_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status(&app))).await
}

/// Shows a progress line in Activity (the same channel as the instance's output).
fn progress(app: &AppHandle, line: String, replace: bool) {
    let _ = app.emit("vd-out", json!({ "id": "cloudflared", "line": line, "replace": replace, "err": false }));
}

/// Downloads the pinned cloudflared for this system into VastDeck's data folder,
/// unless a working copy is already there. The file is checked against the pinned
/// size and SHA-256 before it is kept; anything else is deleted. Returns the same
/// answer as cloudflared_status.
#[tauri::command]
pub async fn cloudflared_install(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let p = pin();
        let version = p["version"].as_str().unwrap_or("").to_string();
        let a = cloudflared_asset(&p, std::env::consts::OS, std::env::consts::ARCH).ok_or_else(|| {
            format!("Cloudflare publishes no cloudflared for this system ({} {}).", std::env::consts::OS, std::env::consts::ARCH)
        })?;
        let dir = own_dir(&app)?;
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        let target = dir.join(exe_name());
        let marker = dir.join("cloudflared.pin");
        // Already there, from the same pinned file: nothing to do.
        if target.exists() && std::fs::read_to_string(&marker).map(|m| m.trim() == a.sha256).unwrap_or(false) {
            return Ok(status(&app));
        }
        log(&app, false, format!("downloading cloudflared {version} ({})", a.name));
        let part = dir.join(format!("{}.download", a.name));
        let got = download(&app, &a.url, &part, a.size, &version);
        let sha = match got {
            Ok(s) => s,
            Err(e) => {
                let _ = std::fs::remove_file(&part);
                return Err(e);
            }
        };
        if sha != a.sha256 {
            let _ = std::fs::remove_file(&part);
            log(&app, false, format!("cloudflared download rejected: SHA-256 {sha} is not the pinned {}", a.sha256));
            return Err("The downloaded cloudflared did not match its pinned checksum, so it was deleted. Try again later.".into());
        }
        let ready = if a.archive.as_deref() == Some("tgz") { unpack(&part, &dir)? } else { part.clone() };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&ready, std::fs::Permissions::from_mode(0o755));
        }
        if ready != target {
            let _ = std::fs::remove_file(&target);
            std::fs::rename(&ready, &target).map_err(|e| format!("Could not put cloudflared in place: {e}"))?;
        }
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::write(&marker, &a.sha256);
        log(&app, false, format!("cloudflared {version} is ready in {}", dir.display()));
        progress(&app, format!("cloudflared {version} is ready."), false);
        Ok(status(&app))
    })
    .await
}

/// Streams the file to `to`, hashing it on the way. Returns the SHA-256 (hex).
fn download(app: &AppHandle, url: &str, to: &Path, size: u64, version: &str) -> Result<String, String> {
    // A client of its own: the shared one gives up after 30 seconds, and this file
    // takes minutes on a slow line.
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(45 * 60))
        .user_agent(format!("VastDeck/{}", build_label()))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    let mut resp = client.get(url).send().map_err(|e| format!("Could not reach GitHub: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub answered {} for cloudflared {version}.", resp.status().as_u16()));
    }
    let mut file = std::fs::File::create(to).map_err(|e| format!("Could not write {}: {e}", to.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let (mut done, mut shown) = (0u64, Instant::now() - Duration::from_secs(5));
    let mb = |b: u64| b as f64 / 1_000_000.0;
    loop {
        let n = resp.read(&mut buf).map_err(|e| format!("The download of cloudflared broke off: {e}"))?;
        if n == 0 {
            break;
        }
        done += n as u64;
        if done > size {
            return Err("The cloudflared download is larger than it should be, so it was stopped.".into());
        }
        hasher.update(&buf[..n]);
        file.write_all(&buf[..n]).map_err(|e| format!("Could not write {}: {e}", to.display()))?;
        if shown.elapsed() >= Duration::from_millis(500) {
            shown = Instant::now();
            progress(app, format!("Downloading cloudflared {version}: {:.0} of {:.0} MB", mb(done), mb(size)), true);
        }
    }
    file.flush().map_err(|e| format!("Could not write {}: {e}", to.display()))?;
    if done != size {
        return Err(format!("The cloudflared download stopped early ({:.0} of {:.0} MB). Try again.", mb(done), mb(size)));
    }
    Ok(hex(&hasher.finalize()))
}

/// macOS files come as .tgz with the program inside: unpacked with the system's tar.
fn unpack(tgz: &Path, dir: &Path) -> Result<PathBuf, String> {
    let work = dir.join("cloudflared.unpack");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| format!("Could not create {}: {e}", work.display()))?;
    let ok = quiet(Command::new("tar").arg("-xzf").arg(tgz).arg("-C").arg(&work).arg("cloudflared"))
        .stdin(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let inner = work.join("cloudflared");
    if !ok || !inner.is_file() {
        let _ = std::fs::remove_dir_all(&work);
        return Err("Could not unpack the cloudflared download.".into());
    }
    let out = dir.join("cloudflared.unpacked");
    std::fs::rename(&inner, &out).map_err(|e| format!("Could not unpack cloudflared: {e}"))?;
    let _ = std::fs::remove_dir_all(&work);
    Ok(out)
}

/// Deletes VastDeck's own copy (a copy installed on the system is left alone).
#[tauri::command]
pub async fn cloudflared_remove(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let dir = own_dir(&app)?;
        for f in [exe_name(), "cloudflared.pin"] {
            let _ = std::fs::remove_file(dir.join(f));
        }
        log(&app, false, "VastDeck's copy of cloudflared removed");
        Ok(status(&app))
    })
    .await
}
