//! What the shared code needs from the program around it: an app handle that
//! carries the shared state (`Manager::state`) and can send events to the window
//! (`Emitter::emit`). The desktop app uses Tauri's; the Android command-line
//! program (cli.rs) provides the same calls for its own runs.

#[cfg(feature = "desktop")]
pub use tauri::{AppHandle, Emitter, Manager};

#[cfg(not(feature = "desktop"))]
pub use crate::cli::host::{AppHandle, Emitter, Manager};
