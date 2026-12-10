use serde::Serialize;

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: &'static str,
}

// Minimal command so the frontend can confirm it is running inside VastDeck
// (and read the version). The real orchestration commands land next:
//   - open_tunnel / close_tunnel  (SSH from the user's own shell)
//   - vast_list / vast_create / vast_destroy  (Vast.ai API)
//   - check_deps / install_dep    (dependency doctor: winget / apt / brew)
//   - launch_chat                 (open the chosen frontend)
//   - fetch_catalog               (pull the living catalog.json)
#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo { name: "VastDeck", version: env!("CARGO_PKG_VERSION") }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .expect("error while running VastDeck");
}
