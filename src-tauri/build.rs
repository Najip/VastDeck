fn main() {
    // Only the desktop app is a Tauri app; the Android command-line program is not.
    #[cfg(feature = "desktop")]
    tauri_build::build()
}
