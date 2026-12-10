use serde::Serialize;
use sysinfo::System;

// Edition is fixed at build time: the Full build is compiled with --features full,
// the default (no features) build is Lite. The UI reads this so it labels itself
// correctly and only the Full edition shows the "use Lite" advisory.
const EDITION: &str = if cfg!(feature = "full") { "Full" } else { "Lite" };

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: &'static str,
    edition: &'static str,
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
    AppInfo { name: "VastDeck", version: env!("CARGO_PKG_VERSION"), edition: EDITION }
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

// Real orchestration commands land next:
//   open_tunnel / close_tunnel  (SSH from the user's own shell)
//   vast_list / vast_create / vast_destroy  (Vast.ai API)
//   check_deps / install_dep    (dependency doctor: winget / apt / brew)
//   launch_chat / fetch_catalog / save_profile / list_profiles
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .invoke_handler(tauri::generate_handler![app_info, detect_specs])
        .run(tauri::generate_context!())
        .expect("error while running VastDeck");
}
