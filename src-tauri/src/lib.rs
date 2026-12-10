mod cloudflared;
mod models;
mod ssh;
mod util;
mod vast;

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::System;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

// Edition is fixed at build time: the Full build is compiled with --features full,
// the default (no features) build is Lite. The UI reads this so it labels itself
// correctly and only the Full edition shows the "use Lite" advisory.
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };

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
    /// The SSH tunnel process, while one is open (or being opened).
    pub tunnel: Mutex<Option<Child>>,
    /// Only one tunnel may be starting at a time.
    pub tunnel_gate: Mutex<()>,
    /// Scripts running on the instance right now, by id, so they can be cancelled.
    pub jobs: Mutex<HashMap<String, Arc<Mutex<Child>>>>,
    pub log: Mutex<LogState>,
    /// True while an instance is billing: closing the window then asks first.
    pub close_guard: AtomicBool,
    pub close_asked: Mutex<Option<Instant>>,
}

/// Runs slow work (network calls, child processes) on the blocking thread pool, so
/// neither the window nor the async runtime is held up while it waits.
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("An internal task failed: {e}"))?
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
    let _ = app.emit("vd-log", line);
}

fn log_lines(app: &AppHandle) -> Vec<String> {
    let state = app.state::<AppState>();
    let lines = state.log.lock().map(|l| l.lines.iter().cloned().collect()).unwrap_or_default();
    lines
}

#[tauri::command]
fn log_config(app: AppHandle, enabled: bool, diagnostic: bool) {
    {
        let state = app.state::<AppState>();
        if let Ok(mut l) = state.log.lock() {
            l.enabled = enabled;
            l.diagnostic = diagnostic;
        };
    }
    log(&app, false, format!("logging on (level: {})", if diagnostic { "Diagnostic" } else { "Normal" }));
}

#[tauri::command]
fn log_get(app: AppHandle) -> Vec<String> {
    log_lines(&app)
}

#[tauri::command]
fn log_clear(app: AppHandle) {
    let state = app.state::<AppState>();
    if let Ok(mut l) = state.log.lock() {
        l.lines.clear();
    };
}

/// Writes the log to a text file in the Downloads folder and returns its path.
#[tauri::command]
async fn log_save(app: AppHandle) -> Result<String, String> {
    blocking(move || {
        let lines = log_lines(&app);
        let dir = app.path().download_dir().map_err(|e| e.to_string()).or_else(|_| data_dir(&app))?;
        let (y, m, d, h, mi, s) = utc_parts(epoch_secs());
        let path = dir.join(format!("vastdeck-log-{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}.txt"));
        let mut out = format!(
            "VastDeck {} ({} edition) on {} {}\nSaved {y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02} UTC, {} lines\n\n",
            build_label(),
            EDITION,
            std::env::consts::OS,
            std::env::consts::ARCH,
            lines.len()
        );
        out.push_str(&lines.join("\n"));
        out.push('\n');
        std::fs::write(&path, out).map_err(|e| format!("Could not write the log file: {e}"))?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
}

// ---------- settings ----------
// A portable build (file name contains "portable", or a portable.txt sits next to
// the exe) keeps its data beside the executable; an installed build uses the OS
// app-config folder.

pub fn is_portable() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    let name = exe.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    name.contains("portable") || exe.parent().map(|p| p.join("portable.txt").exists()).unwrap_or(false)
}

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = if is_portable() {
        std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|p| p.join("VastDeck-data")))
            .ok_or("Could not find the folder of the app")?
    } else {
        app.path().app_config_dir().map_err(|e| e.to_string())?
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

fn settings_read(app: &AppHandle) -> Value {
    data_dir(app)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("settings.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        // Anything that is not a JSON object (a damaged file) counts as empty settings.
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

pub fn api_key(app: &AppHandle) -> Result<String, String> {
    let key = settings_read(app)["vast_api_key"].as_str().unwrap_or("").trim().to_string();
    if key.is_empty() {
        Err("No Vast API key saved yet. Add it under Connect first.".into())
    } else {
        Ok(key)
    }
}

#[derive(Serialize)]
struct SettingsStatus {
    has_key: bool,
    key_hint: String,
    portable: bool,
    data_dir: String,
}

#[tauri::command]
async fn settings_status(app: AppHandle) -> Result<SettingsStatus, String> {
    blocking(move || {
        let key = api_key(&app).unwrap_or_default();
        let hint: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        Ok(SettingsStatus {
            has_key: !key.is_empty(),
            key_hint: hint,
            portable: is_portable(),
            data_dir: data_dir(&app).map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
        })
    })
    .await
}

/// Saves (or, with an empty string, removes) the Vast API key. The key is kept in
/// settings.json on this computer and is never written to the log.
#[tauri::command]
async fn settings_set_key(app: AppHandle, key: String) -> Result<(), String> {
    blocking(move || {
        let key = key.trim().to_string();
        if key.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("That does not look like an API key (it contains spaces).".into());
        }
        let mut s = settings_read(&app);
        s["vast_api_key"] = json!(key);
        let path = data_dir(&app)?.join("settings.json");
        std::fs::write(&path, serde_json::to_string_pretty(&s).unwrap_or_default())
            .map_err(|e| format!("Could not save settings: {e}"))?;
        log(&app, false, if key.is_empty() { "Vast API key removed" } else { "Vast API key saved" });
        Ok(())
    })
    .await
}

// ---------- app info ----------

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: String,
    edition: &'static str,
    os: &'static str,
}

#[derive(Serialize)]
struct Specs {
    cores: usize,
    ram_gb: u64,
    recommend_lite: bool,
    reason: String,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo { name: "VastDeck", version: build_label(), edition: EDITION, os: std::env::consts::OS }
}

// Reads cores + RAM so the UI can suggest the Lite edition on a weak machine.
// Thresholds mirror catalog.json `specCheck`. Advisory only — the user can proceed.
#[tauri::command]
fn detect_specs() -> Specs {
    let mut sys = System::new();
    sys.refresh_memory();
    // sysinfo (>= 0.30) reports memory in bytes. Round to the nearest GB: a PC sold
    // as "16 GB" reports a little less than 16 (some is reserved for hardware), and
    // rounding down would call it 15 GB and wrongly suggest Lite.
    let ram_gb = (sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0)).round() as u64;
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0);
    let recommend_lite = cores < 6 || ram_gb < 16;
    let reason = if recommend_lite {
        format!("{cores} logical cores / {ram_gb} GB is below Full's recommended 6 cores / 16 GB")
    } else {
        "meets Full's recommended specs".to_string()
    };
    Specs { cores, ram_gb, recommend_lite, reason }
}

/// Opens a web address in the user's own browser (the chat and the Vast console
/// always open outside the app).
#[tauri::command]
async fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    blocking(move || {
        let ok_scheme = url.starts_with("https://") || url.starts_with("http://localhost:") || url.starts_with("http://127.0.0.1:");
        if !ok_scheme || url.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'' || c.is_control()) {
            return Err("Refusing to open that address.".into());
        }
        log(&app, true, format!("open in browser: {url}"));
        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = Command::new("rundll32");
            c.args(["url.dll,FileProtocolHandler", &url]);
            c
        } else if cfg!(target_os = "macos") {
            let mut c = Command::new("open");
            c.arg(&url);
            c
        } else {
            let mut c = Command::new("xdg-open");
            c.arg(&url);
            c
        };
        ssh::quiet(&mut cmd);
        cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open the browser: {e}"))
    })
    .await
}

/// True when something answers HTTP on this PC's port (any status counts). Used to
/// wait until the chat UI is reachable through the tunnel before opening the browser.
#[tauri::command]
async fn local_http_ready(port: u16) -> Result<bool, String> {
    blocking(move || {
        if port == 0 {
            return Ok(false);
        }
        // no_proxy: a system-wide proxy must never be asked for a localhost address.
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
        Ok(client.get(format!("http://127.0.0.1:{port}/")).send().is_ok())
    })
    .await
}

// ---------- closing the window ----------
// While an instance is billing, the first click on the window's close button does
// not close the app: the UI asks whether to destroy or stop the instance first. A
// second click within half a minute always closes, so the window can never get
// stuck open.

#[tauri::command]
fn close_guard(app: AppHandle, active: bool) {
    let state = app.state::<AppState>();
    state.close_guard.store(active, Ordering::Relaxed);
    if let Ok(mut t) = state.close_asked.lock() {
        *t = None;
    };
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(AppState {
            tunnel: Mutex::new(None),
            tunnel_gate: Mutex::new(()),
            jobs: Mutex::new(HashMap::new()),
            log: Mutex::new(LogState { enabled: true, diagnostic: false, lines: VecDeque::new() }),
            close_guard: AtomicBool::new(false),
            close_asked: Mutex::new(None),
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if !state.close_guard.load(Ordering::Relaxed) {
                    return;
                }
                let Ok(mut asked) = state.close_asked.lock() else { return };
                let again = asked.map(|t| t.elapsed() < Duration::from_secs(30)).unwrap_or(false);
                if again {
                    return; // second click: close for real
                }
                *asked = Some(Instant::now());
                api.prevent_close();
                let _ = window.emit("vd-close-asked", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            detect_specs,
            open_url,
            local_http_ready,
            close_guard,
            app_quit,
            settings_status,
            settings_set_key,
            log_config,
            log_get,
            log_clear,
            log_save,
            ssh::ssh_status,
            ssh::ensure_key,
            ssh::install_ssh,
            ssh::ssh_forget,
            ssh::ssh_test,
            ssh::remote_run,
            ssh::remote_cancel,
            ssh::tunnel_start,
            ssh::tunnel_stop,
            ssh::tunnel_status,
            ssh::lan_rule_remove,
            cloudflared::cloudflared_status,
            cloudflared::cloudflared_install,
            cloudflared::cloudflared_remove,
            vast::vast_user,
            vast::vast_instances,
            vast::vast_instance,
            vast::vast_search,
            vast::vast_gpu_names,
            vast::vast_gpu_info,
            models::model_search,
            models::model_files,
            models::model_check,
            models::ollama_lookup,
            vast::vast_create,
            vast::vast_set_state,
            vast::vast_destroy,
            vast::vast_add_key,
            vast::vast_attach_key,
        ])
        .build(tauri::generate_context!())
        .expect("error while building VastDeck");

    app.run(|handle, event| {
        // Never leave an SSH tunnel or a remote script's ssh process running after
        // the window is closed.
        if let RunEvent::Exit = event {
            ssh::kill_all(handle);
        }
    });
}
