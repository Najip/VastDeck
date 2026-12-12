//! The chat on this PC: Open WebUI installed and run by VastDeck here, so chats,
//! accounts and settings stay on this PC and the rented machine only runs the model.
//!
//! It is Open WebUI as its own guide installs it without Docker: with uv
//! (`uv tool install open-webui`), its data in a folder of its own (~/open-webui,
//! DATA_DIR), served on 127.0.0.1 only, port 3000. Running natively, it reaches
//! everything VastDeck runs on this PC: the model through the tunnel, GitHub's tools
//! through the relay, the terminal and Ghidra. An Open WebUI inside WSL2 cannot (on
//! WSL2's usual network its 127.0.0.1 is not Windows'), so one found there can be
//! brought over: its data folder is copied, the database through SQLite's own
//! backup so a running chat does not leave it half written. The copy in WSL2 stays
//! as it is.
//!
//! Started by VastDeck, it keeps running when VastDeck closes (a chat in use is not
//! cut off); `stop` ends the one VastDeck started.

use crate::host::AppHandle;
use crate::ssh::quiet;
use crate::terminal::{powershell, run_cmd, shell_root};
use crate::{blocking, log};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The port VastDeck's Open WebUI listens on, as in its own install guide.
pub const PORT: u16 = 3000;

fn home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Could not find your home folder.".to_string())
}

/// Where Open WebUI keeps chats, accounts and settings: ~/open-webui.
fn data_dir() -> Result<PathBuf, String> {
    Ok(home()?.join("open-webui"))
}

/// The program uv installs: ~/.local/bin/open-webui(.exe).
fn exe() -> Result<PathBuf, String> {
    Ok(home()?.join(".local").join("bin").join(if cfg!(windows) { "open-webui.exe" } else { "open-webui" }))
}

fn pid_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::data_dir(app)?.join("open-webui.pid"))
}

/// Whether Open WebUI answers on `port` of this PC.
fn answers(app: &AppHandle, port: u16) -> Option<String> {
    let (code, v) = crate::basics::webui_req(app, port, "GET", "/api/config", None, None).ok()?;
    (code == 200 && v["name"] == "Open WebUI").then(|| v["version"].as_str().unwrap_or("").to_string())
}

/// An Open WebUI running inside WSL2 (Windows): its process (`ss -ltnp` as root, a
/// listener whose command line runs open_webui), the port and its data folder.
/// "pid port data" lines from the script below.
const WSL_FIND: &str = r#"for p in $(ss -ltnp 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do
  c=$(tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null)
  case "$c" in *open_webui*|*open-webui*)
    port=$(ss -ltnp 2>/dev/null | grep "pid=$p," | head -1 | awk '{print $4}' | sed 's/.*://')
    d=$(tr '\0' '\n' < /proc/$p/environ 2>/dev/null | sed -n 's/^DATA_DIR=//p'); [ -z "$d" ] && d=/app/backend/data
    echo "VDWSL $p $port $d"; exit 0;;
  esac
done"#;

pub(crate) fn wsl_found(out: &str) -> Option<(u32, u16, String)> {
    out.lines().find_map(|l| {
        let mut w = l.split_whitespace();
        (w.next() == Some("VDWSL")).then_some(())?;
        let pid = w.next()?.parse().ok()?;
        let port = w.next()?.parse().ok()?;
        let dir = w.next()?.to_string();
        (dir.starts_with('/') && !dir.contains("..")).then_some((pid, port, dir))
    })
}

fn wsl_find() -> Option<(u32, u16, String)> {
    if !cfg!(windows) {
        return None;
    }
    let (_, out) = run_cmd(shell_root(WSL_FIND), None, Duration::from_secs(60)).ok()?;
    wsl_found(&out)
}

/// The process VastDeck started, and whether it listens for the local network:
/// "<pid> lan" or "<pid> local" in open-webui.pid.
fn started(app: &AppHandle) -> Option<(u32, bool)> {
    let t = std::fs::read_to_string(pid_file(app).ok()?).ok()?;
    let mut w = t.split_whitespace();
    Some((w.next()?.parse().ok()?, w.next() == Some("lan")))
}

fn status(app: &AppHandle) -> Result<Value, String> {
    let data = data_dir()?;
    let version = answers(app, PORT);
    let shared = version.is_some() && started(app).map(|(_, l)| l).unwrap_or(false);
    let wsl = wsl_find().map(|(_, port, dir)| json!({ "port": port, "data": dir }));
    Ok(json!({
        "installed": exe()?.exists(),
        "running": version.is_some(),
        "version": version,
        "port": PORT,
        "data": data.to_string_lossy(),
        "hasData": data.join("webui.db").exists(),
        "wsl": wsl,
        "shared": shared,
        "lanIp": if shared { crate::ssh::lan_ip() } else { None },
    }))
}

/// Installs uv when missing (its own installer, into ~/.local/bin) and Open WebUI
/// with it. A few minutes the first time; an Open WebUI already there is updated.
fn install(app: &AppHandle) -> Result<Value, String> {
    let limit = Duration::from_secs(45 * 60);
    let (code, out) = if cfg!(windows) {
        run_cmd(powershell(r#"$ProgressPreference = 'SilentlyContinue'
$uv = Join-Path $HOME '.local\bin\uv.exe'
if (-not (Test-Path $uv)) { $c = Get-Command uv -ErrorAction SilentlyContinue; if ($c) { $uv = $c.Source } }
if (-not (Test-Path $uv)) { powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex" 2>&1 | ForEach-Object { "$_" }; $uv = Join-Path $HOME '.local\bin\uv.exe' }
if (-not (Test-Path $uv)) { 'uv could not be installed.'; exit 3 }
& $uv tool install --python 3.11 --upgrade open-webui 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE"#), None, limit)?
    } else {
        run_cmd(crate::terminal::shell(r#"UV="$HOME/.local/bin/uv"; [ -x "$UV" ] || UV=$(command -v uv)
[ -n "$UV" ] || { curl -LsSf https://astral.sh/uv/install.sh | sh; UV="$HOME/.local/bin/uv"; }
[ -x "$UV" ] || { echo "uv could not be installed."; exit 3; }
"$UV" tool install --python 3.11 --upgrade open-webui 2>&1"#), None, limit)?
    };
    let last: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty() && !crate::terminal::clixml(l)).collect();
    if code != 0 || !exe()?.exists() {
        let tail = last.iter().rev().take(4).rev().cloned().collect::<Vec<_>>().join(" / ");
        return Err(format!("Open WebUI could not be installed ({tail})."));
    }
    log(app, false, "local chat: Open WebUI installed with uv");
    status(app)
}

/// Copies the data of the Open WebUI found in WSL2 into ~/open-webui: its folder as a
/// tar file (the database left out), and the database through SQLite's backup, run
/// by that Open WebUI's own Python inside its container. Never over data already
/// here; the WSL2 copy is not changed.
fn import_wsl(app: &AppHandle) -> Result<Value, String> {
    if !exe()?.exists() {
        return Err("Open WebUI is not installed on this PC yet: set it up first, then bring the chats over.".into());
    }
    let data = data_dir()?;
    if data.join("webui.db").exists() {
        return Err(format!("{} already holds an Open WebUI with its chats, so nothing was copied over it.", data.display()));
    }
    let (pid, _, dir) = wsl_find().ok_or("No Open WebUI is running in WSL2 right now. Start it there, then try again.")?;
    std::fs::create_dir_all(&data).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
    let tar = data.join("vastdeck-import.tar");
    let db = data.join("webui.db");
    // The Windows paths reach WSL2 in its own form (WSLENV's /p), through the
    // environment, so nothing needs quoting.
    let script = r#"set -e
T="$VD_TAR"; D="$VD_DB"
nsenter -t "$VD_PID" -a sh -c 'cd "$1" && tar -cf - --exclude=./webui.db --exclude=./cache .' sh "$VD_DIR" > "$T"
nsenter -t "$VD_PID" -a python3 -c 'import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect("/tmp/vastdeck-webui.db"); s.backup(d); d.close()' "$VD_DIR/webui.db"
nsenter -t "$VD_PID" -a cat /tmp/vastdeck-webui.db > "$D"
nsenter -t "$VD_PID" -a rm -f /tmp/vastdeck-webui.db
echo VD_COPIED"#;
    let mut c = shell_root(script);
    c.env("VD_TAR", &tar).env("VD_DB", &db).env("VD_PID", pid.to_string()).env("VD_DIR", &dir).env("WSLENV", "VD_TAR/p:VD_DB/p:VD_PID/u:VD_DIR/u");
    let (code, out) = run_cmd(c, None, Duration::from_secs(30 * 60))?;
    if code != 0 || !out.contains("VD_COPIED") || !db.exists() {
        let _ = std::fs::remove_file(&tar);
        let _ = std::fs::remove_file(&db);
        let tail: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        return Err(format!("The copy from WSL2 failed: {}", tail.last().unwrap_or(&"no answer")));
    }
    // Windows 10 and newer bring tar (bsdtar) with them.
    let mut t = Command::new("tar");
    t.arg("-xf").arg(&tar).arg("-C").arg(&data);
    let ok = quiet(&mut t).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
    let _ = std::fs::remove_file(&tar);
    if !ok {
        return Err("The chats came over, but the uploaded files could not be unpacked.".into());
    }
    log(app, false, format!("local chat: Open WebUI's data copied from WSL2 ({dir}) to {}", data.display()));
    status(app)
}

/// Starts VastDeck's Open WebUI when it is not answering, and waits until it does
/// (its first start sets itself up, which takes a minute or two). `lan`: it listens
/// for the local network too (other devices at home, with Open WebUI's own login),
/// after the firewall allows that port from the local network only; never the
/// internet. One VastDeck started that listens the other way is started again.
fn start(app: &AppHandle, lan: bool) -> Result<Value, String> {
    if answers(app, PORT).is_some() {
        match started(app) {
            Some((_, was)) if was != lan => {
                stop(app)?;
                let t0 = Instant::now();
                while answers(app, PORT).is_some() && t0.elapsed() < Duration::from_secs(20) {
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
            Some(_) => return status(app),
            None if lan => return Err(format!("An Open WebUI VastDeck did not start already answers on port {PORT}: stop it there, then share again.")),
            None => return status(app),
        }
    }
    if lan {
        crate::ssh::local_chat_rule(app, Some(PORT))?;
    } else {
        let _ = crate::ssh::local_chat_rule(app, None);
    }
    let exe = exe()?;
    if !exe.exists() {
        return Err("Open WebUI is not installed on this PC yet. Press Set it up first.".into());
    }
    if crate::ssh::port_taken(PORT, false) {
        return Err(format!("Port {PORT} of this PC is taken by another program, so Open WebUI cannot start there."));
    }
    let data = data_dir()?;
    std::fs::create_dir_all(&data).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
    let logf = std::fs::File::create(crate::data_dir(app)?.join("open-webui.log")).map_err(|e| e.to_string())?;
    let mut c = Command::new(&exe);
    c.args(["serve", "--host", if lan { "0.0.0.0" } else { "127.0.0.1" }, "--port", &PORT.to_string()])
        .current_dir(&data)
        // Run from the data folder: Open WebUI keeps its sign-in secret
        // (.webui_secret_key) in the folder it starts in, so logins outlive a restart.
        .env("DATA_DIR", &data)
        .stdin(Stdio::null())
        .stdout(Stdio::from(logf.try_clone().map_err(|e| e.to_string())?))
        .stderr(Stdio::from(logf));
    quiet(&mut c);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let child = c.spawn().map_err(|e| format!("Could not start Open WebUI: {e}"))?;
    let _ = std::fs::write(pid_file(app)?, format!("{} {}", child.id(), if lan { "lan" } else { "local" }));
    log(app, false, format!("local chat: Open WebUI started on port {PORT} (pid {})", child.id()));
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(300) {
        if answers(app, PORT).is_some() {
            return status(app);
        }
        std::thread::sleep(Duration::from_secs(2));
    }
    Err("Open WebUI started but did not answer within 5 minutes. Its log is open-webui.log in VastDeck's folder.".into())
}

/// Ends the Open WebUI VastDeck started (by the process number it noted).
fn stop(app: &AppHandle) -> Result<Value, String> {
    if let Some((pid, _)) = started(app) {
        if cfg!(windows) {
            let mut k = Command::new("taskkill");
            k.args(["/PID", &pid.to_string(), "/T", "/F"]);
            let _ = quiet(&mut k).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        } else {
            let _ = Command::new("kill").arg(pid.to_string()).status();
        }
        let _ = std::fs::remove_file(pid_file(app)?);
        log(app, false, format!("local chat: Open WebUI stopped (pid {pid})"));
    }
    status(app)
}

/// The chat on this PC: "status", "install", "import_wsl", "start" or "stop".
#[tauri::command]
pub async fn local_webui(app: AppHandle, action: String, lan: Option<bool>) -> Result<Value, String> {
    blocking(move || match action.as_str() {
        "status" => status(&app),
        "install" => install(&app),
        "import_wsl" => import_wsl(&app),
        "start" => start(&app, lan.unwrap_or(false)),
        "stop" => stop(&app),
        _ => Err("Unknown action.".into()),
    })
    .await
}

/// Saves every chat of the Open WebUI on `port` as Open WebUI's own export (a JSON
/// list that its Settings > Chats > Import takes back) into the Downloads folder.
/// An admin gets everyone's chats, others their own. The chats go from Open WebUI to
/// the file here; the page never holds them.
#[tauri::command]
pub async fn webui_chats_backup(app: AppHandle, port: u16, token: String) -> Result<Value, String> {
    blocking(move || {
        let (mut code, mut v) = crate::basics::webui_req(&app, port, "GET", "/api/v1/chats/all/db", Some(&token), None)?;
        if code == 401 || code == 403 || code == 404 || code == 405 {
            (code, v) = crate::basics::webui_req(&app, port, "GET", "/api/v1/chats/all", Some(&token), None)?;
        }
        let list = v.as_array().filter(|_| code == 200).ok_or_else(|| format!("Open WebUI did not give the chats ({code})."))?;
        let dir = crate::downloads_dir(&app)?;
        let (y, m, d, h, mi, s) = crate::utc_parts(crate::epoch_secs());
        let path = dir.join(format!("OpenWebUI-chats-{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}.json"));
        std::fs::write(&path, serde_json::to_string(&v).map_err(|e| e.to_string())?).map_err(|e| format!("Could not write the backup: {e}"))?;
        log(&app, false, format!("local chat: {} chats saved to {}", list.len(), path.display()));
        Ok(json!({ "path": path.to_string_lossy(), "count": list.len() }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_open_webui_in_wsl_is_read_from_the_script() {
        assert_eq!(wsl_found("noise\nVDWSL 658 8080 /app/backend/data\n"), Some((658, 8080, "/app/backend/data".to_string())));
        assert_eq!(wsl_found("VDWSL 1 8080 relative/dir"), None);
        assert_eq!(wsl_found("VDWSL 1 8080 /a/../etc"), None);
        assert_eq!(wsl_found(""), None);
    }
}
