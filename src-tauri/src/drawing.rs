//! How VastDeck's window is drawn: by the GPU (Vulkan or DirectX on Windows, the
//! system's own way elsewhere) or by the CPU alone, so the window works without a GPU
//! driver too. The person chooses on card 2; "Automatic" takes the steadiest way for
//! the edition and system, and falls back by itself to the next way when one fails:
//!
//! - Windows, Full: Vulkan, else DirectX, else the CPU (a stronger PC, newer drivers);
//! - Windows, Lite: DirectX, else the CPU (DirectX is what Windows' own WebView2 uses
//!   and is the most tested; Vulkan stays a choice);
//! - Linux: the GPU, else the CPU; macOS: the system's own way (Metal), no choice.
//!
//! Windows: WebView2 takes Chromium switches when the window is made, so the way is
//! chosen before the app starts (`prepare`): Vulkan is `--use-angle=vulkan` (ANGLE on
//! Vulkan), only offered when the system has the Vulkan loader; DirectX is WebView2's
//! default (ANGLE on Direct3D 11); the CPU is `--disable-gpu --disable-gpu-compositing`.
//! Linux: WebKitGTK reads WEBKIT_DISABLE_DMABUF_RENDERER (set for every way: it is the
//! usual cure for blank windows with some GPU drivers) and
//! WEBKIT_DISABLE_COMPOSITING_MODE (the CPU way). Microsoft does not promise to keep
//! such switches, which is one more reason the fallback below exists.
//!
//! WebView2 runs one browser per data folder and gives a new window to it only when the
//! switches match. Right after VastDeck closes its browser can still be ending, so a start
//! whose way differs from the last one waits for it (`settle`); if it keeps running
//! (another VastDeck window is open), the new window takes the same way, so it opens.
//!
//! After start the page tells which renderer WebGL got (`drawing_report`). A GPU way
//! that did not come up (another API, or software in its place), or a window that says
//! nothing within 30 seconds, is noted as failed on this PC, and the next start takes
//! the next way. Choosing a way again clears what failed. Kept in settings.json, "drawing".
//! A window that stays black cannot be seen to choose with, so `--draw=cpu` (or another
//! choice) on the command line chooses before the window opens.

use crate::basics::{settings_read, settings_write};
use crate::host::AppHandle;
use crate::{blocking, log};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

/// What wry passes to WebView2 when given nothing: arguments set here replace it.
const WRY_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
/// Every way also keeps the page's timers at their pace while the window is minimized,
/// so an instance that becomes ready is noticed (and its alarm rings) at once.
const AWAKE: &str = "--disable-background-timer-throttling --disable-renderer-backgrounding";
const OS: &str = std::env::consts::OS;
const FULL: bool = cfg!(feature = "full");

/// The ways this system and edition can draw, in Automatic's order of preference.
pub(crate) fn ways(os: &str, full: bool, mode: &str) -> Vec<&'static str> {
    match os {
        "windows" => match mode {
            "cpu" => vec!["cpu"],
            "directx" => vec!["directx", "cpu"],
            "vulkan" => vec!["vulkan", "directx", "cpu"],
            _ if full => vec!["vulkan", "directx", "cpu"],
            _ => vec!["directx", "cpu"],
        },
        "linux" => match mode {
            "cpu" => vec!["cpu"],
            _ => vec!["gpu", "cpu"],
        },
        _ => vec!["gpu"],
    }
}

/// The choices card 2 offers here.
pub(crate) fn choices(os: &str) -> Vec<&'static str> {
    match os {
        "windows" => vec!["auto", "vulkan", "directx", "cpu"],
        "linux" => vec!["auto", "cpu"],
        _ => vec![],
    }
}

/// The way this start takes: the first of the mode's ways that has not failed here
/// (Vulkan only with the Vulkan loader). The last way is always possible.
pub(crate) fn plan(os: &str, full: bool, mode: &str, failed: &[String], vulkan: bool) -> &'static str {
    let all = ways(os, full, mode);
    let last = *all.last().unwrap_or(&"gpu");
    all.into_iter().find(|w| (*w != "vulkan" || vulkan) && !failed.iter().any(|f| f == w)).unwrap_or(last)
}

/// Which way drew, from the renderer WebGL names: "vulkan", "directx", "metal", "gpu"
/// (OpenGL and the like) or "cpu" (none, or a software renderer standing in).
pub(crate) fn kind_of(renderer: &str) -> &'static str {
    let r = renderer.to_lowercase();
    if r.trim().is_empty() || ["swiftshader", "basic render", "llvmpipe", "softpipe", "software"].iter().any(|s| r.contains(s)) {
        "cpu"
    } else if r.contains("vulkan") {
        "vulkan"
    } else if r.contains("direct3d") || r.contains("d3d11") || r.contains("d3d9") {
        "directx"
    } else if r.contains("metal") || r.starts_with("apple") {
        "metal"
    } else {
        "gpu"
    }
}

/// What drew, and the GPU's name, from the renderer WebGL names. WebKit (macOS, Linux)
/// calls every GPU "Apple GPU" for privacy: on macOS that is Metal; on Linux it tells
/// nothing, so the way asked for stands.
pub(crate) fn seen(os: &str, way: &str, renderer: &str) -> (&'static str, String) {
    if renderer.trim().eq_ignore_ascii_case("apple gpu") {
        let kind = match (os, way) {
            ("macos", _) => "metal",
            (_, "cpu") => "cpu",
            _ => "gpu",
        };
        return (kind, String::new());
    }
    (kind_of(renderer), gpu_name(renderer))
}

/// The GPU's own name in a renderer string, such as "Intel(R) HD Graphics 530" in
/// "ANGLE (Intel, Intel(R) HD Graphics 530 (0x00001912) Direct3D11 vs_5_0 ps_5_0, D3D11)".
pub(crate) fn gpu_name(renderer: &str) -> String {
    let mut s = renderer.trim().to_string();
    if let Some(inner) = s.strip_prefix("ANGLE (").map(str::to_string) {
        let inner = inner.strip_suffix(')').unwrap_or(&inner).to_string();
        s = inner.split_once(", ").map_or(inner.as_str(), |x| x.1).to_string();
    }
    if s.starts_with("Vulkan ") {
        if let Some(i) = s.find('(') {
            s = s[i + 1..].to_string();
        }
    }
    for cut in [" (0x", " Direct3D", ", D3D", " vs_"] {
        if let Some(i) = s.find(cut) {
            s.truncate(i);
        }
    }
    // A ")" left over from what was cut goes too; a name's own "(...)" stays.
    let mut s = s.trim().to_string();
    while s.ends_with(')') && s.matches(')').count() > s.matches('(').count() {
        s.pop();
        s = s.trim_end().to_string();
    }
    s.chars().take(80).collect()
}

/// The way to start with, after waiting for the browser of the last start: one still
/// running only takes windows drawn its own way. Answers (way, shared with it).
pub(crate) fn settle(planned: &'static str, last: Option<&str>, still_running: bool) -> (&'static str, bool) {
    match ["vulkan", "directx", "cpu"].into_iter().find(|w| Some(*w) == last) {
        Some(l) if l != planned && still_running => (l, true),
        _ => (planned, false),
    }
}

/// Whether a way came up as asked, by what WebGL reports.
pub(crate) fn came_up(way: &str, kind: &str) -> bool {
    match way {
        "cpu" => true,
        "vulkan" => kind == "vulkan",
        "directx" => kind == "directx",
        _ => kind != "cpu",
    }
}

/// The choice given as `--draw=<choice>` on the command line, if this system offers it.
pub(crate) fn chosen_on_command_line(args: impl IntoIterator<Item = String>, os: &str) -> Option<String> {
    let m = args.into_iter().find_map(|a| a.strip_prefix("--draw=").map(|m| m.trim().to_lowercase()))?;
    choices(os).contains(&m.as_str()).then_some(m)
}

fn mode_of(d: &Value) -> &str {
    d["mode"].as_str().filter(|m| ["auto", "vulkan", "directx", "cpu"].contains(m)).unwrap_or("auto")
}

fn failed_of(d: &Value) -> Vec<String> {
    d["failed"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

// ---------- before the app starts ----------

/// settings.json where data_dir() keeps it, found before the app (and its handle)
/// exists: beside the program when portable, else the system's config folder.
fn settings_file(identifier: &str) -> Option<PathBuf> {
    let dir = if crate::desktop::is_portable() {
        std::env::current_exe().ok()?.parent()?.join("VastDeck-data")
    } else {
        dirs::config_dir()?.join(identifier)
    };
    Some(dir.join("settings.json"))
}

/// Whether Windows has the Vulkan loader (put there by GPU drivers that have Vulkan).
fn vulkan_loader() -> bool {
    if OS != "windows" {
        return false;
    }
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join("vulkan-1.dll").exists()
}

/// Windows: whether WebView2's browser still runs in VastDeck's data folder. Chromium
/// holds EBWebView\lockfile open while it runs and deletes it at the end; one left
/// behind by a crash is not held, so it can be removed.
fn browser_running(lock: &std::path::Path) -> bool {
    lock.exists() && std::fs::remove_file(lock).is_err()
}

/// Windows: the way for this start, given the way the last start took (kept beside the
/// WebView2 folder, which is the same for the installed and the portable program).
fn settle_windows(identifier: &str, planned: &'static str) -> (&'static str, bool) {
    let Some(dir) = dirs::data_local_dir().map(|d| d.join(identifier)) else { return (planned, false) };
    let lastf = dir.join("window-drawing-last.txt");
    let last = std::fs::read_to_string(&lastf).ok().map(|t| t.trim().to_string());
    let lock = dir.join("EBWebView").join("lockfile");
    let mut running = false;
    if last.as_deref().is_some_and(|l| l != planned) {
        // Usually it ends within a second or two of the window closing.
        for _ in 0..50 {
            running = browser_running(&lock);
            if !running {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let (way, shared) = settle(planned, last.as_deref(), running);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&lastf, way);
    (way, shared)
}

/// This start: the mode chosen, the way taken, and whether the window answered.
struct ThisStart {
    mode: String,
    way: &'static str,
    vulkan: bool,
    /// Drawn like another VastDeck window that was open, not as planned.
    shared: bool,
}
static THIS: OnceLock<ThisStart> = OnceLock::new();
static ANSWERED: AtomicBool = AtomicBool::new(false);

/// Chooses the way for this start and sets what WebView2 or WebKitGTK reads for it.
/// Called before the app is built.
pub fn prepare(context: &mut tauri::Context<tauri::Wry>) {
    let identifier = context.config().identifier.clone();
    let file = settings_file(&identifier);
    let mut s = file
        .as_ref()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if let (Some(m), Some(p)) = (chosen_on_command_line(std::env::args(), OS), &file) {
        // Kept as if chosen on card 2, so the next starts draw the same way.
        s["drawing"] = json!({ "mode": m, "failed": [] });
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, serde_json::to_string_pretty(&s).unwrap_or_default());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
        }
    }
    let d = s["drawing"].clone();
    let vulkan = vulkan_loader();
    let mode = mode_of(&d).to_string();
    let planned = plan(OS, FULL, &mode, &failed_of(&d), vulkan);
    let (way, shared) = if OS == "windows" { settle_windows(&identifier, planned) } else { (planned, false) };
    match (OS, way) {
        ("windows", "vulkan") => browser_args(context, format!("{WRY_ARGS} {AWAKE} --use-angle=vulkan")),
        ("windows", "cpu") => browser_args(context, format!("{WRY_ARGS} {AWAKE} --disable-gpu --disable-gpu-compositing")),
        ("windows", _) => browser_args(context, format!("{WRY_ARGS} {AWAKE}")),
        ("linux", w) => {
            // Each only when the person has not set it already.
            if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
                std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            }
            if w == "cpu" && std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
                std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
            }
        }
        _ => {}
    }
    let _ = THIS.set(ThisStart { mode, way, vulkan, shared });
}

fn browser_args(context: &mut tauri::Context<tauri::Wry>, args: String) {
    for w in context.config_mut().app.windows.iter_mut() {
        w.additional_browser_args = Some(args.clone());
    }
}

/// Once the app runs: a GPU way whose window says nothing within 30 seconds counts
/// as failed, so the next start takes the next way.
pub fn watch(app: AppHandle) {
    let Some(t) = THIS.get() else { return };
    if t.way == "cpu" || choices(OS).is_empty() {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        if !ANSWERED.load(Ordering::SeqCst) {
            let _ = mark_failed(&app, "no answer from the window within 30 seconds");
        }
    });
}

/// Notes this start's way as failed here; answers the way the next start takes.
fn mark_failed(app: &AppHandle, why: &str) -> Result<&'static str, String> {
    let t = THIS.get().ok_or("not started yet")?;
    let mut s = settings_read(app);
    let mut d = Some(s["drawing"].clone()).filter(Value::is_object).unwrap_or(json!({}));
    let mut failed = failed_of(&d);
    if !failed.iter().any(|f| f == t.way) {
        failed.push(t.way.to_string());
    }
    d["mode"] = json!(t.mode);
    d["failed"] = json!(failed);
    s["drawing"] = d;
    settings_write(app, &s)?;
    let next = plan(OS, FULL, &t.mode, &failed, t.vulkan);
    log(app, false, format!("Window drawing: {} did not come up ({why}); the next start uses {next}", t.way));
    Ok(next)
}

fn status(app: &AppHandle, renderer: Option<&str>) -> Value {
    let d = settings_read(app)["drawing"].clone();
    let (mode, failed) = (mode_of(&d).to_string(), failed_of(&d));
    let vulkan = THIS.get().map(|t| t.vulkan).unwrap_or(false);
    let now = THIS.get().map(|t| t.way).unwrap_or("gpu");
    let shared = THIS.get().is_some_and(|t| t.shared);
    json!({
        "os": OS, "full": FULL, "mode": mode, "way": now, "failed": failed, "vulkan": vulkan, "shared": shared,
        "choices": choices(OS), "next": plan(OS, FULL, &mode, &failed, vulkan),
        // What each Automatic means here, for the page's words.
        "auto": ways(OS, FULL, "auto"),
        "renderer": renderer.map(|r| {
            let (kind, gpu) = seen(OS, now, r);
            json!({ "kind": kind, "gpu": gpu })
        }).unwrap_or(Value::Null),
    })
}

/// The page's report of the renderer WebGL got. A GPU way that did not come up is
/// noted as failed: { ..status, fellBack: { from, next } }.
#[tauri::command]
pub async fn drawing_report(app: AppHandle, renderer: String) -> Result<Value, String> {
    blocking(move || {
        ANSWERED.store(true, Ordering::SeqCst);
        let r: String = renderer.chars().take(300).collect();
        let mut v = status(&app, Some(&r));
        if let Some(t) = THIS.get() {
            let (kind, _) = seen(OS, t.way, &r);
            if !came_up(t.way, kind) && !choices(OS).is_empty() {
                let next = mark_failed(&app, &format!("the window got {kind}"))?;
                v = status(&app, Some(&r));
                v["fellBack"] = json!({ "from": t.way, "next": next });
            }
        }
        Ok(v)
    })
    .await
}

/// Chooses the way from the next start on; what failed here before is tried again.
#[tauri::command]
pub async fn drawing_set(app: AppHandle, mode: String) -> Result<Value, String> {
    blocking(move || {
        if !choices(OS).contains(&mode.as_str()) {
            return Err("That way of drawing is not offered here.".into());
        }
        let mut s = settings_read(&app);
        s["drawing"] = json!({ "mode": mode, "failed": [] });
        settings_write(&app, &s)?;
        log(&app, false, format!("Window drawing: {mode} from the next start"));
        Ok(status(&app, None))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn automatic_takes_the_steadiest_way_for_the_edition() {
        assert_eq!(plan("windows", true, "auto", &[], true), "vulkan");
        assert_eq!(plan("windows", true, "auto", &[], false), "directx");
        assert_eq!(plan("windows", false, "auto", &[], true), "directx");
        assert_eq!(plan("linux", true, "auto", &[], false), "gpu");
        assert_eq!(plan("macos", true, "auto", &[], false), "gpu");
    }

    #[test]
    fn a_way_that_failed_is_passed_over() {
        assert_eq!(plan("windows", true, "auto", &f(&["vulkan"]), true), "directx");
        assert_eq!(plan("windows", true, "auto", &f(&["vulkan", "directx"]), true), "cpu");
        assert_eq!(plan("windows", false, "directx", &f(&["directx"]), true), "cpu");
        assert_eq!(plan("windows", false, "vulkan", &[], true), "vulkan");
        assert_eq!(plan("windows", false, "cpu", &[], true), "cpu");
        assert_eq!(plan("linux", false, "auto", &f(&["gpu"]), false), "cpu");
        // The last way stays, even marked: there is nothing after it.
        assert_eq!(plan("windows", false, "cpu", &f(&["cpu"]), true), "cpu");
        assert_eq!(plan("macos", false, "auto", &f(&["gpu"]), false), "gpu");
    }

    #[test]
    fn renderers_are_told_apart() {
        let d3d = "ANGLE (Intel, Intel(R) HD Graphics 530 (0x00001912) Direct3D11 vs_5_0 ps_5_0, D3D11)";
        let vk = "ANGLE (Intel, Vulkan 1.3.215 (Intel(R) HD Graphics 530 (0x00001912)), Intel Corporation-31.0.101.2115)";
        let sw = "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)";
        assert_eq!((kind_of(d3d), kind_of(vk), kind_of(sw), kind_of("")), ("directx", "vulkan", "cpu", "cpu"));
        assert_eq!(kind_of("ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)"), "cpu");
        assert_eq!((kind_of("Mesa Intel(R) UHD Graphics 620 (KBL GT2)"), kind_of("llvmpipe (LLVM 15.0.7, 256 bits)")), ("gpu", "cpu"));
        assert_eq!(kind_of("Apple M1"), "metal");
        // WebKit's "Apple GPU" hides the GPU: Metal on macOS, the way asked for on Linux.
        assert_eq!(seen("macos", "gpu", "Apple GPU"), ("metal", String::new()));
        assert_eq!(seen("linux", "gpu", "Apple GPU"), ("gpu", String::new()));
        assert_eq!(seen("linux", "cpu", "Apple GPU"), ("cpu", String::new()));
        assert_eq!(seen("windows", "directx", d3d), ("directx", "Intel(R) HD Graphics 530".to_string()));
        assert_eq!(gpu_name(d3d), "Intel(R) HD Graphics 530");
        assert_eq!(gpu_name(vk), "Intel(R) HD Graphics 530");
        assert_eq!(gpu_name("ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)"), "NVIDIA GeForce RTX 3060");
        assert_eq!(gpu_name("Mesa Intel(R) UHD Graphics 620 (KBL GT2)"), "Mesa Intel(R) UHD Graphics 620 (KBL GT2)");
    }

    #[test]
    fn a_new_way_waits_for_the_last_browser() {
        // The last browser ended: the new way.
        assert_eq!(settle("vulkan", Some("directx"), false), ("vulkan", false));
        // It still runs (another window): its way, so the window opens.
        assert_eq!(settle("vulkan", Some("directx"), true), ("directx", true));
        assert_eq!(settle("cpu", Some("vulkan"), true), ("vulkan", true));
        // Same way, the first start, or nothing readable: as planned.
        assert_eq!(settle("directx", Some("directx"), true), ("directx", false));
        assert_eq!(settle("directx", None, true), ("directx", false));
        assert_eq!(settle("directx", Some("junk"), true), ("directx", false));
    }

    #[test]
    fn a_left_lockfile_does_not_hold_the_start() {
        let d = std::env::temp_dir().join(format!("vd-draw-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let lock = d.join("lockfile");
        assert!(!browser_running(&lock));
        std::fs::write(&lock, "").unwrap();
        // Not held open by a running browser: removed, and the start goes on.
        assert!(!browser_running(&lock) && !lock.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_command_line_can_choose() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(chosen_on_command_line(a(&["VastDeck.exe", "--draw=CPU"]), "windows").as_deref(), Some("cpu"));
        assert_eq!(chosen_on_command_line(a(&["vastdeck", "--draw=directx"]), "windows").as_deref(), Some("directx"));
        assert_eq!(chosen_on_command_line(a(&["vastdeck", "--draw=vulkan"]), "linux"), None);
        assert_eq!(chosen_on_command_line(a(&["vastdeck", "--draw=cpu"]), "macos"), None);
        assert_eq!(chosen_on_command_line(a(&["vastdeck", "--draw=fast"]), "windows"), None);
        assert_eq!(chosen_on_command_line(a(&["vastdeck"]), "windows"), None);
    }

    #[test]
    fn a_way_came_up_only_as_asked() {
        assert!(came_up("vulkan", "vulkan") && !came_up("vulkan", "directx") && !came_up("vulkan", "cpu"));
        assert!(came_up("directx", "directx") && !came_up("directx", "cpu"));
        assert!(came_up("gpu", "gpu") && came_up("gpu", "metal") && !came_up("gpu", "cpu"));
        assert!(came_up("cpu", "cpu") && came_up("cpu", "directx"));
    }
}
