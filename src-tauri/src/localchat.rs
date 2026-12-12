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
//!
//! On Windows it can run in WSL2 instead (the same uv install, inside WSL2, its data
//! in WSL2's ~/open-webui), and be moved between the two: the data folder is copied
//! while both are stopped, and the copy it came from stays. In WSL2 it reaches the
//! model through a second SSH tunnel that VastDeck opens inside WSL2 (WslTunnel
//! below), on WSL2's own 127.0.0.1; VastDeck's other tools on Windows (GitHub's
//! relay, the terminal, Ghidra) it cannot reach, and it cannot be shared with the
//! local network (WSL2's network is behind Windows').

use crate::host::AppHandle;
use crate::ssh::quiet;
use crate::terminal::{powershell, run_cmd, shell_root};
use crate::{blocking, log};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Where VastDeck's Open WebUI runs: here (Windows itself, or the PC's own system),
/// or in WSL2 (Windows only). Kept in settings.json, local_chat.place.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Place {
    Here,
    Wsl,
}

impl Place {
    fn key(self) -> &'static str {
        match self {
            Place::Here => "here",
            Place::Wsl => "wsl",
        }
    }
    fn parse(s: &str) -> Option<Place> {
        match s {
            "here" | "windows" => Some(Place::Here),
            "wsl" if cfg!(windows) => Some(Place::Wsl),
            _ => None,
        }
    }
}

fn place(app: &AppHandle) -> Place {
    Place::parse(crate::basics::settings_read(app)["local_chat"]["place"].as_str().unwrap_or("")).unwrap_or(Place::Here)
}

fn set_place(app: &AppHandle, p: Place) -> Result<(), String> {
    let mut s = crate::basics::settings_read(app);
    s["local_chat"]["place"] = json!(p.key());
    crate::basics::settings_write(app, &s)
}

/// A script in WSL2 as the person's own Linux user (uv and Open WebUI go into their
/// home there).
fn wsl_run(script: &str, env: &[(&str, &std::ffi::OsStr)], wslenv: &str, limit: Duration) -> Result<(i32, String), String> {
    let mut c = crate::terminal::shell(script);
    for (k, v) in env {
        c.env(k, v);
    }
    if !wslenv.is_empty() {
        c.env("WSLENV", wslenv);
    }
    run_cmd(c, None, limit)
}

/// What WSL2 holds: Open WebUI installed, its data there, and the data folder's path.
fn wsl_side() -> Option<(bool, bool, String)> {
    if !cfg!(windows) {
        return None;
    }
    let (_, out) = wsl_run(r#"I=0; [ -x "$HOME/.local/bin/open-webui" ] && I=1; D=0; [ -f "$HOME/open-webui/webui.db" ] && D=1; echo "VD_SIDE $I $D $HOME/open-webui""#,
                           &[], "", Duration::from_secs(60)).ok()?;
    side_line(&out)
}

pub(crate) fn side_line(out: &str) -> Option<(bool, bool, String)> {
    out.lines().find_map(|l| {
        let mut w = l.splitn(4, ' ');
        (w.next() == Some("VD_SIDE")).then_some(())?;
        let i = w.next()? == "1";
        let d = w.next()? == "1";
        let dir = w.next()?.trim().to_string();
        dir.starts_with('/').then_some((i, d, dir))
    })
}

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

/// The process VastDeck started, whether it listens for the local network, and
/// where it runs: "<pid> lan|local here|wsl" in open-webui.pid.
fn started(app: &AppHandle) -> Option<(u32, bool, Place)> {
    let t = std::fs::read_to_string(pid_file(app).ok()?).ok()?;
    let mut w = t.split_whitespace();
    let pid = w.next()?.parse().ok()?;
    let lan = w.next() == Some("lan");
    Some((pid, lan, w.next().and_then(Place::parse).unwrap_or(Place::Here)))
}

fn status(app: &AppHandle) -> Result<Value, String> {
    let data = data_dir()?;
    let version = answers(app, PORT);
    let shared = version.is_some() && started(app).map(|(_, l, _)| l).unwrap_or(false);
    let at = place(app);
    let here = json!({ "installed": exe()?.exists(), "hasData": data.join("webui.db").exists(), "data": data.to_string_lossy() });
    let wsl = wsl_side().map(|(i, d, dir)| json!({ "installed": i, "hasData": d, "data": dir + " (WSL2)" }));
    // Another Open WebUI in WSL2 (Docker, say): not VastDeck's own there.
    let own = wsl.as_ref().and_then(|w| w["data"].as_str().map(|d| d.trim_end_matches(" (WSL2)").to_string()));
    let foreign = wsl_find().filter(|(_, _, dir)| Some(dir) != own.as_ref()).map(|(_, port, dir)| json!({ "port": port, "data": dir }));
    let cur = if at == Place::Wsl { wsl.clone().unwrap_or(json!({})) } else { here.clone() };
    Ok(json!({
        "place": at.key(),
        "windows": cfg!(windows),
        "installed": cur["installed"].as_bool().unwrap_or(false),
        "hasData": cur["hasData"].as_bool().unwrap_or(false),
        "data": cur["data"],
        "here": here,
        "wslSide": wsl,
        "running": version.is_some(),
        "version": version,
        "port": PORT,
        "wsl": foreign,
        "shared": shared,
        "lanIp": if shared { crate::ssh::lan_ip() } else { None },
    }))
}

/// Installs uv when missing (its own installer, into ~/.local/bin) and Open WebUI
/// with it. A few minutes the first time; an Open WebUI already there is updated.
/// `at`: where (the place in use when not given: moving installs on the other side).
fn install(app: &AppHandle, at: Option<Place>) -> Result<Value, String> {
    let limit = Duration::from_secs(45 * 60);
    let at = at.unwrap_or_else(|| place(app));
    let (code, out) = if cfg!(windows) && at == Place::Here {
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
    let there = if at == Place::Wsl { wsl_side().map(|(i, _, _)| i).unwrap_or(false) } else { exe()?.exists() };
    if code != 0 || !there {
        let tail = last.iter().rev().take(4).rev().cloned().collect::<Vec<_>>().join(" / ");
        return Err(format!("Open WebUI could not be installed ({tail})."));
    }
    log(app, false, format!("local chat: Open WebUI installed with uv ({})", at.key()));
    status(app)
}

/// Copies the data of the Open WebUI found in WSL2 into ~/open-webui: its folder as a
/// tar file (the database left out), and the database through SQLite's backup, run
/// by that Open WebUI's own Python inside its container. Never over data already
/// here; the WSL2 copy is not changed.
fn import_wsl(app: &AppHandle) -> Result<Value, String> {
    if place(app) != Place::Here {
        return Err("VastDeck's Open WebUI runs in WSL2 now: bringing another one's chats over is for the one on Windows.".into());
    }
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
    let at = place(app);
    if lan && at == Place::Wsl {
        return Err("Sharing with the local network needs Open WebUI on Windows: WSL2's network is behind Windows'. Move it to Windows first.".into());
    }
    if answers(app, PORT).is_some() {
        match started(app) {
            Some((_, was, p)) if was != lan || p != at => {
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
    } else if at == Place::Here {
        let _ = crate::ssh::local_chat_rule(app, None);
    }
    if crate::ssh::port_taken(PORT, false) {
        return Err(format!("Port {PORT} of this PC is taken by another program, so Open WebUI cannot start there."));
    }
    let logf = std::fs::File::create(crate::data_dir(app)?.join("open-webui.log")).map_err(|e| e.to_string())?;
    let mut c = if at == Place::Wsl {
        if !wsl_side().map(|(i, _, _)| i).unwrap_or(false) {
            return Err("Open WebUI is not installed in WSL2 yet. Press Set it up first.".into());
        }
        // wsl.exe stays running as long as Open WebUI does (WSL2 would stop a
        // distribution with nothing of Windows' attached to it). WSL2 passes
        // Windows' localhost:3000 on to it.
        let mut c = Command::new("wsl.exe");
        c.args(["-e", "bash", "-lc", &format!(
            "mkdir -p \"$HOME/open-webui\" && cd \"$HOME/open-webui\" && DATA_DIR=\"$HOME/open-webui\" exec \"$HOME/.local/bin/open-webui\" serve --host 127.0.0.1 --port {PORT}")]);
        c
    } else {
        let exe = exe()?;
        if !exe.exists() {
            return Err("Open WebUI is not installed on this PC yet. Press Set it up first.".into());
        }
        let data = data_dir()?;
        std::fs::create_dir_all(&data).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
        let mut c = Command::new(&exe);
        c.args(["serve", "--host", if lan { "0.0.0.0" } else { "127.0.0.1" }, "--port", &PORT.to_string()])
            // Run from the data folder: Open WebUI keeps its sign-in secret
            // (.webui_secret_key) in the folder it starts in, so logins outlive a restart.
            .current_dir(&data)
            .env("DATA_DIR", &data);
        c
    };
    c.stdin(Stdio::null()).stdout(Stdio::from(logf.try_clone().map_err(|e| e.to_string())?)).stderr(Stdio::from(logf));
    quiet(&mut c);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let child = c.spawn().map_err(|e| format!("Could not start Open WebUI: {e}"))?;
    let _ = std::fs::write(pid_file(app)?, format!("{} {} {}", child.id(), if lan { "lan" } else { "local" }, at.key()));
    log(app, false, format!("local chat: Open WebUI started on port {PORT} (pid {}, {})", child.id(), at.key()));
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
    if let Some((pid, _, p)) = started(app) {
        if p == Place::Wsl {
            // Open WebUI itself, inside WSL2 (ending wsl.exe alone may leave it running).
            let _ = wsl_run("pkill -f 'open-webui serve --host 127.0.0.1 --port [3]000' || true", &[], "", Duration::from_secs(30));
        }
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

/// Moves VastDeck's Open WebUI to `to` (Windows' own, or WSL2): it is stopped, its
/// data folder copied to the other side (which needs Open WebUI installed and no
/// data of its own), and from then on that side is the one started. The copy it
/// came from stays as it was. With no data yet, only the place changes.
fn move_to(app: &AppHandle, to: Place) -> Result<Value, String> {
    if !cfg!(windows) {
        return Err("Moving between Windows and WSL2 is for Windows.".into());
    }
    let from = place(app);
    if from == to {
        return status(app);
    }
    let data = data_dir()?;
    let (wi, wd, _) = wsl_side().ok_or("WSL2 did not answer. Is WSL2 installed, with a Linux distribution?")?;
    let (to_installed, to_data, from_data) = match to {
        Place::Wsl => (wi, wd, data.join("webui.db").exists()),
        Place::Here => (exe()?.exists(), data.join("webui.db").exists(), wd),
    };
    if !to_installed {
        return Err(format!("Open WebUI is not installed in {} yet: set it up there first.", if to == Place::Wsl { "WSL2" } else { "Windows" }));
    }
    if !from_data {
        set_place(app, to)?;
        log(app, false, format!("local chat: now in {}", to.key()));
        return status(app);
    }
    if to_data {
        return Err(format!("{} already holds an Open WebUI with its chats, so nothing was copied over it.", if to == Place::Wsl { "WSL2's open-webui folder" } else { "This PC's open-webui folder" }));
    }
    if started(app).is_some() {
        stop(app)?;
        std::thread::sleep(Duration::from_secs(2));
    }
    std::fs::create_dir_all(&data).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
    let limit = Duration::from_secs(30 * 60);
    match to {
        Place::Wsl => {
            let (code, out) = wsl_run(r#"set -e; mkdir -p "$HOME/open-webui"; tar -C "$VD_SRC" -cf - --exclude=./cache . | tar -C "$HOME/open-webui" -xf -; echo VD_COPIED"#,
                                      &[("VD_SRC", data.as_os_str())], "VD_SRC/p", limit)?;
            if code != 0 || !out.contains("VD_COPIED") {
                return Err(format!("The copy to WSL2 failed: {}", out.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("no answer")));
            }
        }
        Place::Here => {
            let tar = data.join("vastdeck-move.tar");
            let (code, out) = wsl_run(r#"set -e; tar -C "$HOME/open-webui" -cf - --exclude=./cache . > "$VD_TAR"; echo VD_COPIED"#,
                                      &[("VD_TAR", tar.as_os_str())], "VD_TAR/p", limit)?;
            let mut t = Command::new("tar");
            t.arg("-xf").arg(&tar).arg("-C").arg(&data);
            let ok = code == 0 && out.contains("VD_COPIED") &&
                quiet(&mut t).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
            let _ = std::fs::remove_file(&tar);
            if !ok {
                return Err("The copy from WSL2 to Windows failed.".into());
            }
        }
    }
    set_place(app, to)?;
    log(app, false, format!("local chat: moved from {} to {}", from.key(), to.key()));
    status(app)
}

// ---------------------------------------------------------------- the model, for WSL2
// Open WebUI in WSL2 reaches the model on WSL2's own 127.0.0.1: a second SSH tunnel
// that runs inside WSL2 as root (VastDeck's key copied to root's ~/.ssh there), to
// the same instance, while the tunnel on Windows is open (ssh.rs stops it with that
// one). Its port in WSL2 is 11434, or the next free one when something there uses it.

static WSL_TUNNEL: Mutex<Option<(Child, u16)>> = Mutex::new(None);

/// Ends the tunnel inside WSL2, if one runs.
pub(crate) fn wsl_tunnel_stop() {
    let had = WSL_TUNNEL.lock().ok().and_then(|mut t| t.take());
    if let Some((mut c, _)) = had {
        let _ = c.kill();
        let _ = c.wait();
        if cfg!(windows) {
            let _ = run_cmd(shell_root("pkill -f 'ssh -N .*vastdeck_ed2551[9]' || true"), None, Duration::from_secs(20));
        }
    }
}

fn wsl_tunnel_start(app: &AppHandle, host: &str, port: u16, ollama: u16) -> Result<u16, String> {
    if !cfg!(windows) {
        return Err("The model tunnel in WSL2 is for Windows.".into());
    }
    if !crate::ssh::valid_host(host) || port == 0 || ollama == 0 {
        return Err("The SSH host or port does not look right.".into());
    }
    wsl_tunnel_stop();
    let key = std::fs::read_to_string(crate::ssh::key_path()).map_err(|_| "This PC has no VastDeck SSH key yet.".to_string())?;
    // The key goes in through stdin. Any old tunnel of VastDeck's there is ended (the
    // [9] keeps pkill from matching this script itself), then the ports in use are listed.
    let (_, out) = run_cmd(shell_root(r#"mkdir -p /root/.ssh && chmod 700 /root/.ssh && umask 077 && cat > /root/.ssh/vastdeck_ed25519 && chmod 600 /root/.ssh/vastdeck_ed25519
pkill -f 'ssh -N .*vastdeck_ed2551[9]' 2>/dev/null; sleep 0.5
command -v ssh >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-client >/dev/null; }
command -v ssh >/dev/null 2>&1 && echo VD_SSH_OK
ss -ltn 2>/dev/null"#), Some(&key), Duration::from_secs(10 * 60))?;
    if !out.contains("VD_SSH_OK") {
        return Err("SSH could not be set up in WSL2.".into());
    }
    let local = free_in(&out, 11434).ok_or("No free port near 11434 in WSL2 for the model.")?;
    let mut c = Command::new("wsl.exe");
    c.args(["-u", "root", "-e", "ssh", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
            "-o", "UserKnownHostsFile=/root/.ssh/vastdeck_known_hosts", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=20",
            "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4", "-i", "/root/.ssh/vastdeck_ed25519", "-p", &port.to_string(),
            "-L", &format!("127.0.0.1:{local}:127.0.0.1:{ollama}"), &format!("root@{host}")]);
    quiet(&mut c).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = c.spawn().map_err(|e| format!("Could not start WSL2: {e}"))?;
    let t0 = Instant::now();
    loop {
        if let Ok(Some(_)) = child.try_wait() {
            return Err("The tunnel in WSL2 could not be opened (the instance refused it or is not ready).".into());
        }
        let (_, ls) = run_cmd(shell_root("ss -ltn 2>/dev/null"), None, Duration::from_secs(30)).unwrap_or((1, String::new()));
        if listening(&ls).contains(&local) {
            break;
        }
        if t0.elapsed() > Duration::from_secs(45) {
            let _ = child.kill();
            return Err("The tunnel in WSL2 did not come up within 45 seconds.".into());
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    if let Ok(mut t) = WSL_TUNNEL.lock() {
        *t = Some((child, local));
    }
    log(app, false, format!("tunnel in WSL2 open: 127.0.0.1:{local} there -> Ollama {ollama}"));
    Ok(local)
}

/// The ports listening, from `ss -ltn`.
pub(crate) fn listening(out: &str) -> Vec<u16> {
    out.lines()
        .filter(|l| l.starts_with("LISTEN"))
        .filter_map(|l| l.split_whitespace().nth(3).and_then(|a| a.rsplit_once(':')).and_then(|(_, p)| p.parse().ok()))
        .collect()
}

/// `want`, or the next port up that nothing listens on.
pub(crate) fn free_in(out: &str, want: u16) -> Option<u16> {
    let used = listening(out);
    (want..want.saturating_add(20)).find(|p| !used.contains(p))
}

/// The tunnel for Open WebUI in WSL2: "start" (to the instance at host:port, its
/// Ollama on `ollama_port`; answers {port}, the model's port inside WSL2), "stop", or
/// "status" ({port} while it runs, else null).
#[tauri::command]
pub async fn wsl_model_tunnel(app: AppHandle, action: String, host: Option<String>, port: Option<u16>, ollama_port: Option<u16>) -> Result<Value, String> {
    blocking(move || match action.as_str() {
        "start" => Ok(json!({ "port": wsl_tunnel_start(&app, host.as_deref().unwrap_or(""), port.unwrap_or(0), ollama_port.unwrap_or(0))? })),
        "stop" => {
            wsl_tunnel_stop();
            Ok(Value::Null)
        }
        "status" => {
            let mut t = WSL_TUNNEL.lock().map_err(|_| "busy".to_string())?;
            let alive = matches!(t.as_mut().map(|(c, _)| c.try_wait()), Some(Ok(None)));
            Ok(if alive { json!({ "port": t.as_ref().map(|(_, p)| *p) }) } else { Value::Null })
        }
        _ => Err("Unknown action.".into()),
    })
    .await
}

/// The chat on this PC: "status", "install", "import_wsl", "start", "stop", "to_wsl"
/// or "to_windows" (move it, with its data), "place_wsl" or "place_windows" (choose
/// where, before anything is there).
#[tauri::command]
pub async fn local_webui(app: AppHandle, action: String, lan: Option<bool>, target: Option<String>) -> Result<Value, String> {
    blocking(move || match action.as_str() {
        "status" => status(&app),
        "install" => install(&app, target.as_deref().and_then(Place::parse)),
        "import_wsl" => import_wsl(&app),
        "start" => start(&app, lan.unwrap_or(false)),
        "stop" => stop(&app),
        "to_wsl" => move_to(&app, Place::Wsl),
        "to_windows" => move_to(&app, Place::Here),
        // Where Set it up installs and Start starts, with nothing to move yet.
        "place_wsl" | "place_windows" => {
            set_place(&app, if action == "place_wsl" { Place::Wsl } else { Place::Here })?;
            status(&app)
        }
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

    #[test]
    fn wsl_side_and_ports_are_read() {
        assert_eq!(side_line("x\nVD_SIDE 1 0 /home/me/open-webui\n"), Some((true, false, "/home/me/open-webui".into())));
        assert_eq!(side_line("VD_SIDE 0 0 relative"), None);
        let ss = "State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 4096 127.0.0.1:11434 0.0.0.0:*\nLISTEN 0 128 [::]:22 [::]:*\n";
        assert_eq!(listening(ss), vec![11434, 22]);
        assert_eq!(free_in(ss, 11434), Some(11435));
        assert_eq!(free_in("", 11434), Some(11434));
    }
}
