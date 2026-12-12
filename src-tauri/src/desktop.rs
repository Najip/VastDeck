//! The desktop app: the Tauri window, its commands that only make sense on a PC
//! (opening the browser, the close-window question, the Lite advisory), and where
//! a desktop install keeps its data.

use crate::{blocking, build_label, cloudflared, epoch_secs, log, models, ssh, utc_parts, vast, AppState};
use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use sysinfo::System;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

// Edition is fixed at build time: the Full build is compiled with --features full,
// the default build is Lite. The UI reads this so it labels itself correctly and
// only the Full edition shows the "use Lite" advisory.
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };

// ---------- log ----------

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
        let dir = downloads_dir(&app)?;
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

// ---------- where data lives ----------
// A portable build (file name contains "portable", or a portable.txt sits next to
// the exe) keeps its data beside the executable; an installed build uses the OS
// app-config folder.

pub fn is_portable() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    let name = exe.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    name.contains("portable") || exe.parent().map(|p| p.join("portable.txt").exists()).unwrap_or(false)
}

/// The user's Downloads folder (VastDeck's own folder when there is none).
pub fn downloads_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().download_dir().map_err(|e| e.to_string()).or_else(|_| data_dir(app))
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
    /// The system and processor ("macos", "aarch64"): the page compares the numbers
    /// with the catalog's thresholds for them (`specCheck`).
    os: &'static str,
    arch: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo { name: "VastDeck", version: build_label(), edition: EDITION, os: std::env::consts::OS }
}

// Reads cores + RAM so the UI can suggest the Lite edition on a weak machine. The
// page decides with catalog.json `specCheck`, per system: a Mac (WebKit, unified
// memory) runs Full well on less than a Windows or Linux PC. Advisory only.
#[tauri::command]
fn detect_specs() -> Specs {
    let mut sys = System::new();
    sys.refresh_memory();
    // sysinfo (>= 0.30) reports memory in bytes. Round to the nearest GB: a PC sold
    // as "16 GB" reports a little less than 16 (some is reserved for hardware), and
    // rounding down would call it 15 GB and wrongly suggest Lite.
    let ram_gb = (sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0)).round() as u64;
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0);
    Specs { cores, ram_gb, os: std::env::consts::OS, arch: std::env::consts::ARCH }
}

/// Opens a web address in the user's own browser (the chat and the Vast console
/// always open outside the app).
#[tauri::command]
async fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    blocking(move || {
        if !crate::util::url_ok_to_open(&url) {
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

/// True when this close (or quit) should wait for the answer to "what should
/// happen to the instances still billing?" (the page counts the one it follows and
/// the others VastDeck rented). A second try within half a minute always goes through.
fn hold_close(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    if !state.close_guard.load(Ordering::Relaxed) {
        return false;
    }
    let Ok(mut asked) = state.close_asked.lock() else { return false };
    if asked.is_some_and(|t| t.elapsed() < Duration::from_secs(30)) {
        return false; // second try: close for real
    }
    *asked = Some(Instant::now());
    true
}

// ---------- the Mac's menu bar ----------
// macOS's own Quit (Cmd+Q) would end the app at once, past the question above, so
// the menu is the standard one with a Quit of VastDeck's own.

#[cfg(target_os = "macos")]
const QUIT_ID: &str = "vd-quit";

#[cfg(target_os = "macos")]
fn mac_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};
    let info = app.package_info();
    let name = info.name.clone();
    let about = AboutMetadata { name: Some(name.clone()), version: Some(info.version.to_string()), ..Default::default() };
    let quit = MenuItem::with_id(app, QUIT_ID, format!("Quit {name}"), true, Some("CmdOrCtrl+Q"))?;
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                &name,
                true,
                &[
                    &PredefinedMenuItem::about(app, None, Some(about))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::show_all(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, None)?,
                ],
            )?,
        ],
    )
}

/// Quit from the menu: asks first while an instance is billing, like the window.
#[cfg(target_os = "macos")]
fn quit_from_menu(app: &AppHandle) {
    if !hold_close(app) {
        app.exit(0);
        return;
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit("vd-close-asked", ());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // How the window is drawn is chosen before it exists (drawing.rs).
    let mut context = tauri::generate_context!();
    crate::drawing::prepare(&mut context);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(AppState::new(true, false));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(mac_menu).on_menu_event(|app, event| {
        if event.id() == QUIT_ID {
            quit_from_menu(app);
        }
    });
    let app = builder
        // GitHub's tools for the chat on this PC go through VastDeck's relay (ghapp.rs).
        .setup(|app| {
            crate::ghapp::relay_start(app.handle().clone());
            crate::drawing::watch(app.handle().clone());
            crate::terminal::autostart(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if hold_close(window.app_handle()) {
                    api.prevent_close();
                    let _ = window.emit("vd-close-asked", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            detect_specs,
            open_url,
            crate::basics::local_http_ready,
            crate::basics::webui_call,
            crate::basics::webui_signin,
            models::hf_key,
            crate::basics::webui_login_saved,
            crate::basics::webui_compaction,
            crate::basics::presets_save,
            close_guard,
            app_quit,
            crate::basics::settings_status,
            crate::basics::settings_set_key,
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
            crate::cloudflare::cf_status,
            crate::cloudflare::cf_set_token,
            crate::cloudflare::cf_forget_token,
            crate::cloudflare::cf_zones,
            crate::cloudflare::cf_setup,
            crate::cloudflare::cf_remove,
            crate::cloudflare::cf_check_chat,
            crate::cloudflare::cf_start,
            crate::cloudflare::cf_stop,
            crate::backup::backup_save,
            crate::backup::backup_words,
            crate::backup::backup_list,
            crate::backup::backup_read,
            crate::backup::backup_restore,
            crate::cloud::cloud_status,
            crate::cloud::gdrive_connect,
            crate::cloud::gdrive_disconnect,
            crate::cloud::cloud_peek,
            crate::cloud::cloud_push,
            crate::cloud::cloud_pull,
            crate::cloud::cloud_keys,
            crate::cloud::cloud_code,
            crate::cloud::cloud_take_keys,
            crate::cloud::cloud_pair_wait,
            crate::github::github_status,
            crate::github::github_set_token,
            crate::github::github_check,
            crate::github::webui_github,
            crate::addons::webui_addons,
            crate::addons::webui_ghidra,
            crate::addons::ghidra_check,
            crate::ghapp::github_signin_start,
            crate::ghapp::github_signin_wait,
            crate::ghapp::github_signin_cancel,
            crate::ghapp::github_renew,
            crate::ghapp::github_signout,
            crate::search::search_status,
            crate::search::search_set_key,
            crate::search::search_check,
            crate::search::webui_search,
            crate::drawing::drawing_report,
            crate::terminal::terminal_status,
            crate::terminal::terminal_settings,
            crate::terminal::terminal_install,
            crate::terminal::terminal_start,
            crate::terminal::terminal_stop,
            crate::terminal::terminal_tools,
            crate::terminal::terminal_opencode,
            crate::terminal::webui_terminal,
            crate::drawing::drawing_set,
            vast::vast_user,
            vast::vast_instances,
            vast::vast_instance,
            vast::vast_search,
            vast::vast_templates,
            vast::vast_template_save,
            vast::vast_template_delete,
            vast::ssh_probe,
            crate::localchat::local_webui,
            crate::localchat::webui_chats_backup,
            crate::localchat::wsl_model_tunnel,
            vast::vast_update_onstart,
            vast::vast_gpu_names,
            vast::vast_gpu_infos,
            vast::vast_gpu_speeds,
            models::model_search,
            models::model_files,
            models::model_check,
            models::ollama_lookup,
            vast::vast_create,
            vast::vast_set_state,
            vast::vast_destroy,
            vast::vast_prepay,
            vast::vast_deposit,
            vast::vast_restart,
            vast::vast_logs,
            vast::vast_add_key,
            vast::vast_attach_key,
        ])
        .build(context)
        .expect("error while building VastDeck");

    app.run(|handle, event| {
        // Never leave an SSH tunnel or a remote script's ssh process running after
        // the window is closed.
        if let RunEvent::Exit = event {
            ssh::kill_all(handle);
            crate::terminal::stop(handle);
        }
    });
}
