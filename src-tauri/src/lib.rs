mod ssh;
mod vast;

use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use sysinfo::System;
use tauri::{AppHandle, Emitter, Manager, RunEvent};

// Edition is fixed at build time: the Full build is compiled with --features full,
// the default (no features) build is Lite. The UI reads this so it labels itself
// correctly and only the Full edition shows the "use Lite" advisory.
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };

const LOG_CAP: usize = 5000;

pub struct LogState {
    enabled: bool,
    diagnostic: bool,
    lines: Vec<String>,
}

pub struct AppState {
    pub tunnel: Mutex<Option<Child>>,
    pub log: Mutex<LogState>,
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
            l.lines.remove(0);
        }
        l.lines.push(line.clone());
        line
    };
    let _ = app.emit("vd-log", line);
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
    let state = app.state::<AppState>();
    let lines = state.log.lock().map(|l| l.lines.clone()).unwrap_or_default();
    lines
}

#[tauri::command]
fn log_clear(app: AppHandle) {
    let state = app.state::<AppState>();
    if let Ok(mut l) = state.log.lock() {
        l.lines.clear();
    };
}

/// Writes the log to a text file in the Downloads folder and returns its path.
#[tauri::command(async)]
fn log_save(app: AppHandle) -> Result<String, String> {
    let lines = log_get(app.clone());
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| data_dir(&app).map_err(|e| tauri::Error::Io(std::io::Error::other(e))))
        .map_err(|e| e.to_string())?;
    let (y, m, d, h, mi, s) = utc_parts(epoch_secs());
    let path = dir.join(format!("vastdeck-log-{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}.txt"));
    let mut out = format!(
        "VastDeck {} ({} edition) on {} {}\nSaved {y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02} UTC, {} lines\n\n",
        env!("CARGO_PKG_VERSION"),
        EDITION,
        std::env::consts::OS,
        std::env::consts::ARCH,
        lines.len()
    );
    out.push_str(&lines.join("\n"));
    out.push('\n');
    std::fs::write(&path, out).map_err(|e| format!("Could not write the log file: {e}"))?;
    Ok(path.to_string_lossy().to_string())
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
        .and_then(|t| serde_json::from_str(&t).ok())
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

#[tauri::command(async)]
fn settings_status(app: AppHandle) -> SettingsStatus {
    let key = api_key(&app).unwrap_or_default();
    let hint: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    SettingsStatus {
        has_key: !key.is_empty(),
        key_hint: hint,
        portable: is_portable(),
        data_dir: data_dir(&app).map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
    }
}

/// Saves (or, with an empty string, removes) the Vast API key. The key is kept in
/// settings.json on this computer and is never written to the log.
#[tauri::command(async)]
fn settings_set_key(app: AppHandle, key: String) -> Result<(), String> {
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
}

// ---------- app info ----------

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: &'static str,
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
    AppInfo {
        name: "VastDeck",
        version: env!("CARGO_PKG_VERSION"),
        edition: EDITION,
        os: std::env::consts::OS,
    }
}

// Reads cores + RAM so the UI can suggest the Lite edition on a weak machine.
// Thresholds mirror catalog.json `specCheck`. Advisory only — the user can proceed.
#[tauri::command]
fn detect_specs() -> Specs {
    let mut sys = System::new();
    sys.refresh_memory();
    // sysinfo (>= 0.30) reports memory in bytes.
    let ram_gb = sys.total_memory() / (1024 * 1024 * 1024);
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
#[tauri::command(async)]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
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
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(AppState {
            tunnel: Mutex::new(None),
            log: Mutex::new(LogState { enabled: true, diagnostic: false, lines: Vec::new() }),
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            detect_specs,
            open_url,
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
            ssh::tunnel_start,
            ssh::tunnel_stop,
            ssh::tunnel_status,
            vast::vast_instances,
            vast::vast_instance,
            vast::vast_search,
            vast::vast_create,
            vast::vast_set_state,
            vast::vast_destroy,
            vast::vast_add_key,
            vast::vast_attach_key,
        ])
        .build(tauri::generate_context!())
        .expect("error while building VastDeck");

    app.run(|handle, event| {
        // Never leave an SSH tunnel running after the window is closed.
        if let RunEvent::Exit = event {
            let state = handle.state::<AppState>();
            let child = state.tunnel.lock().ok().and_then(|mut t| t.take());
            if let Some(mut child) = child {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
