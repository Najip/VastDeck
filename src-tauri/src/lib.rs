//! VastDeck's back end. The same code serves two programs:
//!
//! * the desktop app (feature "desktop"): a Tauri window, see desktop.rs;
//! * the Android command-line program (feature "cli"): run by the KernelSU WebUI,
//!   which calls it once per step, see cli.rs.
//!
//! What both share (the Vast API, model search, SSH, settings and the log) only
//! needs a few things from the program around it; host.rs names them.

#[cfg(not(any(feature = "desktop", feature = "cli")))]
compile_error!("Build VastDeck with the \"desktop\" or the \"cli\" feature.");

mod backup;
#[cfg(feature = "cli")]
pub mod cli;
mod cloud;
mod cloudflare;
#[cfg(feature = "desktop")]
mod cloudflared;
#[cfg(feature = "desktop")]
mod desktop;
#[cfg(feature = "desktop")]
mod drawing;
mod addons;
mod devtools;
#[cfg(feature = "desktop")]
mod terminal;
#[cfg(feature = "desktop")]
mod wslbridge;
#[cfg(feature = "desktop")]
mod localchat;
mod terminal_core;
#[cfg(feature = "cli")]
mod termux;
mod basics;
mod ghapp;
mod github;
mod host;
mod models;
mod search;
mod ssh;
mod util;
mod vast;

pub use basics::api_key;
#[cfg(feature = "desktop")]
pub use desktop::run;

use host::{AppHandle, Emitter, Manager};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

// CI sets VASTDECK_BUILD_TAG to the build's tag (for example v0.1.0-canary-1a2b3c4)
// so one test build can be told apart from the next. A local build has no tag and
// shows the plain crate version.
const BUILD_TAG: Option<&str> = option_env!("VASTDECK_BUILD_TAG");

pub fn build_label() -> String {
    match BUILD_TAG.map(str::trim) {
        Some(t) if !t.is_empty() => t.trim_start_matches('v').to_string(),
        _ => env!("CARGO_PKG_VERSION").to_string(),
    }
}

const LOG_CAP: usize = 5000;

pub struct LogState {
    enabled: bool,
    diagnostic: bool,
    lines: VecDeque<String>,
}

pub struct AppState {
    /// The SSH tunnel process, while one is open (or being opened). Desktop only:
    /// on Android the tunnel keeper owns it (cli.rs).
    pub tunnel: Mutex<Option<Child>>,
    /// Only one tunnel may be starting at a time.
    pub tunnel_gate: Mutex<()>,
    /// Scripts running on the instance right now, by id, so they can be cancelled.
    pub jobs: Mutex<HashMap<String, Arc<Mutex<Child>>>>,
    pub log: Mutex<LogState>,
    /// True while an instance is billing: closing the window then asks first.
    pub close_guard: AtomicBool,
    pub close_asked: Mutex<Option<Instant>>,
    /// cloudflared, while the chat is on the web (desktop; on Android the keeper has it).
    #[cfg(feature = "desktop")]
    pub cf: cloudflare::CfShared,
}

impl AppState {
    pub fn new(enabled: bool, diagnostic: bool) -> Self {
        AppState {
            tunnel: Mutex::new(None),
            tunnel_gate: Mutex::new(()),
            jobs: Mutex::new(HashMap::new()),
            log: Mutex::new(LogState { enabled, diagnostic, lines: VecDeque::new() }),
            close_guard: AtomicBool::new(false),
            close_asked: Mutex::new(None),
            #[cfg(feature = "desktop")]
            cf: Default::default(),
        }
    }
}

/// Runs slow work (network calls, child processes) on the blocking thread pool, so
/// neither the window nor the async runtime is held up while it waits.
#[cfg(feature = "desktop")]
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("An internal task failed: {e}"))?
}

/// The command-line program does one thing per run, so slow work simply runs.
#[cfg(not(feature = "desktop"))]
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    f()
}

// ---------- time helpers (no date crate: keeps the binary small) ----------

fn epoch_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// (year, month, day, hour, minute, second) in UTC.
fn utc_parts(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m, d, (rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32)
}

// ---------- logging ----------
// One log stream. "Diagnostic" lines (every command, API call and line of remote
// output) are only kept when the Diagnostic level is on. Secrets are never passed
// to this function: the API key travels in a header and the private key stays on disk.

pub fn log(app: &AppHandle, diag: bool, msg: impl AsRef<str>) {
    let state = app.state::<AppState>();
    let line = {
        let mut l = match state.log.lock() {
            Ok(l) => l,
            Err(_) => return,
        };
        if !l.enabled || (diag && !l.diagnostic) {
            return;
        }
        let (_, _, _, h, mi, s) = utc_parts(epoch_secs());
        let line = format!(
            "{:02}:{:02}:{:02}Z {} {}",
            h,
            mi,
            s,
            if diag { "DIAG" } else { "INFO" },
            msg.as_ref()
        );
        if l.lines.len() >= LOG_CAP {
            l.lines.pop_front();
        }
        l.lines.push_back(line.clone());
        line
    };
    // The command-line program keeps its log in a file, where the next run (and
    // the WebUI) can read it.
    #[cfg(feature = "cli")]
    cli::append_log(app, &line);
    let _ = app.emit("vd-log", line);
}

// ---------- settings ----------

/// How messages name the device VastDeck runs on.
pub const THIS_DEVICE: &str = if cfg!(feature = "cli") {
    "this phone"
} else if cfg!(target_os = "macos") {
    "this Mac"
} else {
    "this PC"
};

/// Where saved files go (logs, backups): the Downloads folder, on Android the
/// phone's Download folder. VASTDECK_DOWNLOADS points the Android program
/// elsewhere (tests run it on Linux).
#[cfg(feature = "desktop")]
pub fn downloads_dir(app: &AppHandle) -> Result<PathBuf, String> {
    desktop::downloads_dir(app)
}

#[cfg(not(feature = "desktop"))]
pub fn downloads_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    Ok(std::env::var_os("VASTDECK_DOWNLOADS").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/sdcard/Download")))
}

/// The folder VastDeck keeps its settings, key and log in.
#[cfg(feature = "desktop")]
pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    desktop::data_dir(app)
}

#[cfg(not(feature = "desktop"))]
pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.home().to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(feature = "desktop")]
fn is_portable() -> bool {
    desktop::is_portable()
}

#[cfg(not(feature = "desktop"))]
fn is_portable() -> bool {
    false
}
