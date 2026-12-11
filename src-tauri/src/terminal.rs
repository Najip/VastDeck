//! A terminal for the chat on this PC: Open WebUI's Open Terminal, a small server that
//! lets the chat's model run commands and work with files (docs.openwebui.com,
//! "Open Terminal"). VastDeck installs it and runs it where the person's tools are. On
//! Windows that is their choice: in WSL2 (its default distribution and user) or in
//! Windows itself, where Open Terminal runs commands through cmd.exe and the model is
//! told to reach PowerShell with `powershell -Command`. On Linux and macOS it runs in
//! the person's own account. It listens on 127.0.0.1 only and asks for a key that
//! VastDeck makes and keeps (settings.json, "terminal"); the key reaches Open Terminal
//! as a file in the home of the user it runs as, and Open WebUI on this PC when it is
//! added there as a machine (`webui_terminal`). The page never sees the key.
//!
//! Desktop only. Open WebUI's server talks to it, so it must run on the same PC as
//! that Open WebUI: never for the Open WebUI on a rented machine.

use crate::basics::{settings_read, settings_write, webui_req};
use crate::host::AppHandle;
use crate::ssh::quiet;
use crate::{blocking, log};
use base64::Engine;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Open WebUI's id for VastDeck's machine, so applying again replaces it.
const MACHINE_ID: &str = "vastdeck-terminal";
/// Ports tried on 127.0.0.1, the first free one used.
const PORTS: std::ops::RangeInclusive<u16> = 47218..=47228;
/// In WSL2 and on Linux and macOS: the key file, in the home of the user Open Terminal
/// runs as, and the file with the process id of the server VastDeck started.
const KEY_FILE: &str = "$HOME/.config/vastdeck/open-terminal.key";
const PID_FILE: &str = "$HOME/.config/vastdeck/open-terminal.pid";
/// Ends the server VastDeck started before, even one a closed VastDeck left running
/// (on Windows it keeps running in WSL2): the process in the pid file, if it is still
/// Open Terminal.
const KILL: &str = r#"f="$HOME/.config/vastdeck/open-terminal.pid"
if [ -f "$f" ]; then
  p=$(cat "$f")
  if [ -n "$p" ] && ps -p "$p" -o command= 2>/dev/null | grep -q 'open-terminal run'; then kill "$p" 2>/dev/null; fi
  rm -f "$f"
fi
"#;
/// Told to the model with each command it runs, when the terminal runs in Windows.
const WINDOWS_NOTE: &str = "Commands run in cmd.exe. For PowerShell, run them with: powershell -NoProfile -Command \"...\"";

/// Where the terminal runs: WSL2 or Windows itself on Windows (settings.json
/// "terminal.where": "wsl", the first choice, or "windows"), the person's own shell
/// elsewhere.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Place {
    Wsl,
    Windows,
    Local,
}

impl Place {
    fn of(t: &Value, windows: bool) -> Place {
        match (windows, t["where"].as_str()) {
            (false, _) => Place::Local,
            (true, Some("windows")) => Place::Windows,
            _ => Place::Wsl,
        }
    }
    fn here(t: &Value) -> Place {
        Place::of(t, cfg!(windows))
    }
    fn key(self) -> &'static str {
        match self {
            Place::Wsl => "wsl",
            Place::Windows => "windows",
            Place::Local => "local",
        }
    }
    /// Its name in Open WebUI's machine list.
    fn machine(self) -> &'static str {
        match self {
            Place::Wsl => "This PC (WSL2)",
            Place::Windows => "This PC (Windows)",
            Place::Local => "This computer",
        }
    }
}

/// The running server: the process VastDeck started (in WSL2, wsl.exe, which also keeps
/// WSL2 running), its port and where it runs.
static RUNNING: Mutex<Option<(Child, u16, Place)>> = Mutex::new(None);

/// A shell script run in WSL2's default distribution on Windows, in bash elsewhere. A
/// login shell, so the person's PATH is there.
fn shell(script: &str) -> Command {
    let mut c = if cfg!(windows) {
        let mut c = Command::new("wsl.exe");
        c.args(["-e", "bash", "-lc", script]);
        c
    } else {
        let mut c = Command::new("bash");
        c.args(["-lc", script]);
        c
    };
    quiet(&mut c);
    c
}

/// A PowerShell script for -EncodedCommand: UTF-16 text in base64, so no quoting can
/// change it on the way.
pub(crate) fn encoded(script: &str) -> String {
    let b: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(b)
}

/// A script run by Windows PowerShell (Windows only). With an encoded command and its
/// output on a pipe, PowerShell would write its messages as CLIXML records; Text keeps
/// them as the lines a person would see.
fn powershell(script: &str) -> Command {
    let mut c = Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", &encoded(script)]);
    quiet(&mut c);
    c
}

/// A line of PowerShell's CLIXML (its records written as XML), which no one should read.
pub(crate) fn clixml(line: &str) -> bool {
    let l = line.trim_start();
    l.starts_with("#< CLIXML") || l.starts_with("<Objs ") || l.contains("</Obj>") || l.contains(" RefId=\"")
}

/// Text from a process: wsl.exe writes its own messages in UTF-16, the rest UTF-8.
pub(crate) fn decode(b: &[u8]) -> String {
    let zeros = b.iter().skip(1).step_by(2).filter(|&&x| x == 0).count();
    if b.len() >= 4 && zeros * 2 >= b.len() / 2 {
        let u: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        return String::from_utf16_lossy(&u).replace('\u{feff}', "");
    }
    String::from_utf8_lossy(b).into_owned()
}

/// Runs a command (with `input` on its stdin) and waits up to `limit`. Answers the exit
/// code and what it printed, both streams together.
fn run_cmd(mut c: Command, input: Option<&str>, limit: Duration) -> Result<(i32, String), String> {
    let what = c.get_program().to_string_lossy().into_owned();
    c.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| match what.as_str() {
        "wsl.exe" => format!("Could not start WSL (wsl.exe): {e}. Install WSL2 with a Linux distribution, or run the terminal in Windows."),
        _ => format!("Could not start {what}: {e}"),
    })?;
    if let (Some(t), Some(mut w)) = (input, child.stdin.take()) {
        let _ = w.write_all(t.as_bytes());
    }
    let (mut o, mut e) = (child.stdout.take(), child.stderr.take());
    let out = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(s) = o.as_mut() {
            let _ = s.read_to_end(&mut b);
        }
        b
    });
    let err = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(s) = e.as_mut() {
            let _ = s.read_to_end(&mut b);
        }
        b
    });
    let t0 = Instant::now();
    let code = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break st.code().unwrap_or(-1);
        }
        if t0.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("It took longer than {} minutes and was stopped.", limit.as_secs().div_ceil(60)));
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let mut text = decode(&out.join().unwrap_or_default());
    text.push_str(&decode(&err.join().unwrap_or_default()));
    Ok((code, text))
}

fn run(script: &str, input: Option<&str>, limit: Duration) -> Result<(i32, String), String> {
    run_cmd(shell(script), input, limit)
}

fn run_ps(script: &str, limit: Duration) -> Result<(i32, String), String> {
    run_cmd(powershell(script), None, limit)
}

/// The value of a `NAME=value` line a script printed.
fn field(out: &str, name: &str) -> String {
    out.lines().find_map(|l| l.trim().strip_prefix(name)?.strip_prefix('=').map(|v| v.trim().to_string())).unwrap_or_default()
}

/// The version in `open-terminal --version` ("open-terminal, version 0.19.1").
pub(crate) fn version_of(s: &str) -> String {
    s.split_whitespace().next_back().filter(|v| v.chars().next().is_some_and(|c| c.is_ascii_digit())).unwrap_or("").to_string()
}

/// A folder to start in: empty (home), "~", or "~/" and a path of plain names. Open
/// Terminal ignores folders outside the home.
pub(crate) fn start_dir_ok(d: &str) -> bool {
    d.is_empty()
        || d == "~"
        || d.strip_prefix("~/").is_some_and(|p| {
            !p.is_empty() && p.len() <= 200 && p.split('/').all(|x| !x.is_empty() && x != "." && x != "..") && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
        })
}

/// The script that runs the server in WSL2 or here: the key from its file, no desktop or
/// browser (they need more packages and are not what the chat is for), on 127.0.0.1
/// only. Web pages are not let in: Open WebUI's server makes every request (it relays
/// the chat's terminal too). It starts in the home, which Open Terminal takes as its
/// home (wsl.exe would start in VastDeck's own folder, under /mnt/c), notes its process
/// id, then becomes Open Terminal.
pub(crate) fn server_script(port: u16, start_dir: &str) -> String {
    let start = if start_dir.is_empty() { String::new() } else { format!("export OPEN_TERMINAL_START_DIR='{start_dir}'\n") };
    format!(
        "export PATH=\"$HOME/.local/bin:$PATH\"\n\
         cd \"$HOME\" || exit 1\n\
         unset OPEN_TERMINAL_API_KEY\n\
         export OPEN_TERMINAL_API_KEY_FILE=\"{KEY_FILE}\"\n\
         export OPEN_TERMINAL_ENABLE_DESKTOP=false OPEN_TERMINAL_ENABLE_BROWSER=false\n\
         {start}\
         echo $$ > \"{PID_FILE}\"\n\
         exec open-terminal run --host 127.0.0.1 --port {port} --cors-allowed-origins http://127.0.0.1:{port}\n"
    )
}

/// Installs (or updates) Open Terminal with uv, which also brings a Python new enough
/// for it (3.11+). uv comes from Astral's installer when it is missing.
const INSTALL: &str = r#"set -e
export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  echo "== Installing uv (Astral's Python tool installer) =="
  if command -v curl >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh | sh
  elif command -v wget >/dev/null 2>&1; then wget -qO- https://astral.sh/uv/install.sh | sh
  else echo "VD_NEED=curl or wget"; exit 3; fi
fi
echo "== Installing Open Terminal =="
uv tool install --upgrade --python 3.12 open-terminal
echo "VD_DISTRO=${WSL_DISTRO_NAME:-}"
echo "VD_VERSION=$(open-terminal --version 2>/dev/null | head -1)"
"#;

/// The same in Windows, with PowerShell, and where open-terminal.exe is (also asked
/// alone before each start). uv's own folders first: VastDeck may have started before
/// uv was put on the PATH. Windows
/// PowerShell wraps what a program writes to stderr as errors when its own output goes
/// to a pipe, so uv's messages come through cmd, which joins them to stdout.
const PS_HEAD: &str = r#"$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$env:Path = (Join-Path $HOME '.local\bin') + ';' + (Join-Path $HOME '.cargo\bin') + ';' + $env:Path
function Show-OpenTerminal {
  $exe = $null
  $uv = Get-Command uv -ErrorAction SilentlyContinue
  if ($uv) { $d = & $uv.Source tool dir --bin 2>$null | Select-Object -First 1; if ($d) { $exe = Join-Path $d.Trim() 'open-terminal.exe' } }
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { $c = Get-Command open-terminal -ErrorAction SilentlyContinue; if ($c) { $exe = $c.Source } }
  if ($exe -and (Test-Path -LiteralPath $exe)) {
    Write-Output "VD_EXE=$exe"
    Write-Output ('VD_VERSION=' + (& $exe --version 2>$null | Select-Object -First 1))
  } else { Write-Output 'VD_VERSION=' }
}
"#;
const PROBE_PS: &str = "Show-OpenTerminal\n";
const INSTALL_PS: &str = r#"if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  Write-Output "== Installing uv (Astral's Python tool installer) =="
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try { & { Invoke-RestMethod 'https://astral.sh/uv/install.ps1' | Invoke-Expression } } catch { Write-Output ('VD_FAIL=uv could not be installed: ' + $_.Exception.Message); exit 3 }
  if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { Write-Output 'VD_FAIL=uv was installed but is not found'; exit 3 }
}
Write-Output '== Installing Open Terminal =='
cmd /c "uv tool install --upgrade --python 3.12 open-terminal 2>&1"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Show-OpenTerminal
"#;

/// What is set (settings.json, "terminal"): the key (never answered), the port last
/// used, where it runs, the folder to start in, whether to start with VastDeck and give
/// it to the chat when applying, the version Set up found in each place (and WSL2's
/// distribution), and whether it is in Open WebUI's machines, with which port.
fn saved(app: &AppHandle) -> Value {
    Some(settings_read(app)["terminal"].clone()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

fn save(app: &AppHandle, t: Value) -> Result<(), String> {
    let mut s = settings_read(app);
    s["terminal"] = t;
    settings_write(app, &s)
}

/// The port and place of the server VastDeck runs, while it runs.
fn running() -> Option<(u16, Place)> {
    let mut g = RUNNING.lock().ok()?;
    let alive = g.as_mut().is_some_and(|(c, _, _)| matches!(c.try_wait(), Ok(None)));
    if !alive {
        *g = None;
    }
    g.as_ref().map(|(_, p, w)| (*p, *w))
}

/// Where open-terminal.exe is in Windows (empty: not installed).
fn find_windows() -> Result<String, String> {
    let (_, out) = run_ps(&format!("{PS_HEAD}{PROBE_PS}"), Duration::from_secs(60))?;
    if !out.contains("VD_VERSION=") {
        let first = out.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("PowerShell did not answer.");
        return Err(first.chars().take(200).collect());
    }
    Ok(field(&out, "VD_EXE"))
}

/// What the page shows. It asks nothing of WSL2 or PowerShell: that would start WSL2's
/// machine for someone who never uses the terminal.
fn status(app: &AppHandle) -> Value {
    let t = saved(app);
    let place = Place::here(&t);
    let run = running();
    json!({
        "place": place.key(), "places": if cfg!(windows) { json!(["wsl", "windows"]) } else { json!([]) },
        "running": run.is_some(), "port": run.map(|r| r.0), "runningIn": run.map(|r| r.1.key()),
        "version": t["versions"][place.key()].as_str().unwrap_or(""), "distro": if place == Place::Wsl { t["distro"].as_str().unwrap_or("") } else { "" },
        "startDir": t["startDir"].as_str().unwrap_or(""), "autostart": t["autostart"].as_bool().unwrap_or(false),
        "chat": t["chat"].as_bool().unwrap_or(false), "added": t["added"].as_bool().unwrap_or(false), "addedPort": t["addedPort"].as_u64(),
        "addedIn": t["addedIn"].as_str(),
    })
}

#[tauri::command]
pub async fn terminal_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status(&app))).await
}

/// Keeps the choices made on the page: where it runs (on Windows), the folder to start
/// in, starting with VastDeck, and giving it to the chat when applying. A server running
/// elsewhere than the new place is stopped; the page starts it again.
#[tauri::command]
pub async fn terminal_settings(app: AppHandle, place: Option<String>, start_dir: String, autostart: bool, chat: bool) -> Result<Value, String> {
    blocking(move || {
        let d = start_dir.trim().to_string();
        if !start_dir_ok(&d) {
            return Err("The folder to start in is ~ or a folder in it, like ~/projects.".into());
        }
        let mut t = saved(&app);
        if let Some(p) = place.filter(|_| cfg!(windows)) {
            if p != "wsl" && p != "windows" {
                return Err("The terminal runs in WSL2 or in Windows.".into());
            }
            t["where"] = json!(p);
        }
        t["startDir"] = json!(d);
        t["autostart"] = json!(autostart);
        t["chat"] = json!(chat);
        let place = Place::here(&t);
        save(&app, t)?;
        if running().is_some_and(|r| r.1 != place) {
            stop(&app);
        }
        Ok(status(&app))
    })
    .await
}

/// Installs or updates Open Terminal where it runs. Answers the version and the last
/// lines it printed.
#[tauri::command]
pub async fn terminal_install(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let place = Place::here(&saved(&app));
        log(&app, false, format!("terminal: installing Open Terminal ({})", place.key()));
        let (code, out) = match place {
            Place::Windows => run_ps(&format!("{PS_HEAD}{INSTALL_PS}"), Duration::from_secs(15 * 60))?,
            _ => run(INSTALL, None, Duration::from_secs(15 * 60))?,
        };
        let tail: Vec<&str> = out.lines().filter(|l| !l.trim().is_empty() && !l.contains("VD_EXE=") && !clixml(l)).collect();
        let tail = tail[tail.len().saturating_sub(12)..].join("\n");
        if code != 0 {
            let (need, fail) = (field(&out, "VD_NEED"), field(&out, "VD_FAIL"));
            return Err(if !need.is_empty() {
                format!("The install needs {need} in {}.", if place == Place::Wsl { "WSL2" } else { "this computer's shell" })
            } else if !fail.is_empty() {
                format!("The install stopped: {fail}")
            } else {
                format!("The install stopped (exit {code}):\n{tail}")
            });
        }
        let version = version_of(&field(&out, "VD_VERSION"));
        let mut t = saved(&app);
        t["versions"][place.key()] = json!(version);
        if place == Place::Wsl {
            t["distro"] = json!(field(&out, "VD_DISTRO"));
        }
        save(&app, t)?;
        log(&app, false, format!("terminal: Open Terminal {version} installed"));
        Ok(json!({ "version": version, "out": tail, "status": status(&app) }))
    })
    .await
}

fn home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Could not find your home folder.".to_string())
}

/// In Windows: ends a process and the ones it started (Open Terminal's launcher, its
/// Python and the shells it opened).
fn kill_tree(pid: u32) {
    let mut c = Command::new("taskkill");
    c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
    quiet(&mut c);
    let _ = c.status();
}

/// In Windows: ends the server a closed VastDeck left running, from its pid file, if
/// that process is still Open Terminal.
fn kill_left_windows(pid_file: &std::path::Path) {
    if let Some(pid) = std::fs::read_to_string(pid_file).ok().and_then(|p| p.trim().parse::<u32>().ok()) {
        let mut c = Command::new("tasklist");
        c.args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]);
        quiet(&mut c);
        if c.output().is_ok_and(|o| decode(&o.stdout).to_lowercase().contains("open-terminal")) {
            kill_tree(pid);
        }
    }
    let _ = std::fs::remove_file(pid_file);
}

/// Starts it in Windows itself: open-terminal.exe with the key file in the home, which
/// only this Windows user can read.
fn spawn_windows(key: &str, port: u16, start_dir: &str) -> Result<Child, String> {
    let home = home()?;
    // Where uv put it, else uv's usual folder (a path PowerShell could not print whole).
    let exe = Some(find_windows()?)
        .filter(|e| !e.is_empty() && std::path::Path::new(e).is_file())
        .or_else(|| Some(home.join(".local").join("bin").join("open-terminal.exe")).filter(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned()))
        .ok_or("Open Terminal is not installed in Windows: press Set up.")?;
    let dir = home.join(".config").join("vastdeck");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not make {}: {e}", dir.display()))?;
    let key_file = dir.join("open-terminal.key");
    std::fs::write(&key_file, key).map_err(|e| format!("Could not write Open Terminal's key: {e}"))?;
    let pid_file = dir.join("open-terminal-win.pid");
    kill_left_windows(&pid_file);
    let mut c = Command::new(&exe);
    c.args(["run", "--host", "127.0.0.1", "--port", &port.to_string(), "--cors-allowed-origins", &format!("http://127.0.0.1:{port}")])
        .current_dir(&home)
        .env_remove("OPEN_TERMINAL_API_KEY")
        .env("OPEN_TERMINAL_API_KEY_FILE", &key_file)
        .env("OPEN_TERMINAL_ENABLE_DESKTOP", "false")
        .env("OPEN_TERMINAL_ENABLE_BROWSER", "false")
        .env("OPEN_TERMINAL_EXECUTE_DESCRIPTION", WINDOWS_NOTE)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if start_dir.is_empty() {
        c.env_remove("OPEN_TERMINAL_START_DIR");
    } else {
        c.env("OPEN_TERMINAL_START_DIR", start_dir);
    }
    // Open Terminal names its user from USER, which Windows does not set.
    if std::env::var_os("USER").is_none() {
        if let Some(u) = std::env::var_os("USERNAME") {
            c.env("USER", u);
        }
    }
    quiet(&mut c);
    let child = c.spawn().map_err(|e| format!("Could not start Open Terminal ({exe}): {e}"))?;
    let _ = std::fs::write(&pid_file, child.id().to_string());
    Ok(child)
}

/// Starts it in WSL2 or here: the key file first (readable by its user only; the key
/// travels on stdin, not in a command line), and a server left running by an earlier
/// VastDeck ends before a port is chosen.
fn spawn_shell(key: &str, start_dir: &str, before: Option<u16>) -> Result<(Child, u16), String> {
    let (code, out) = run(&format!("umask 077; mkdir -p \"$HOME/.config/vastdeck\" && cat > \"{KEY_FILE}\" || exit 1\n{KILL}"), Some(key), Duration::from_secs(60))?;
    if code != 0 {
        return Err(format!("Could not write Open Terminal's key: {}", out.trim()));
    }
    let port = free_port(before)?;
    let child = shell(&server_script(port, start_dir)).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()
        .map_err(|e| format!("Could not start Open Terminal: {e}"))?;
    Ok((child, port))
}

/// A port free on this PC's 127.0.0.1 (on Windows, WSL2 answers there too): the one
/// used before first, so the chat's machine keeps its address.
fn free_port(before: Option<u16>) -> Result<u16, String> {
    before.filter(|p| PORTS.contains(p)).into_iter().chain(PORTS)
        .find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
        .ok_or_else(|| "No free port for Open Terminal (47218 to 47228 are all taken).".to_string())
}

/// Starts Open Terminal (again, if it runs) where it is set to run, and waits until it
/// answers.
fn start(app: &AppHandle) -> Result<u16, String> {
    stop(app);
    let mut t = saved(app);
    let place = Place::here(&t);
    let key = match t["key"].as_str().filter(|k| k.len() >= 32) {
        Some(k) => k.to_string(),
        None => {
            let mut b = [0u8; 24];
            getrandom::fill(&mut b).map_err(|e| format!("Could not make a random value: {e}"))?;
            format!("vdt_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
        }
    };
    let start_dir = t["startDir"].as_str().unwrap_or("").to_string();
    if !start_dir_ok(&start_dir) {
        return Err("The folder to start in is ~ or a folder in it, like ~/projects.".into());
    }
    let before = t["port"].as_u64().and_then(|p| u16::try_from(p).ok());
    let (mut child, port) = match place {
        Place::Windows => {
            let port = free_port(before)?;
            match spawn_windows(&key, port, &start_dir) {
                Ok(c) => (c, port),
                Err(e) => {
                    if e.starts_with("Open Terminal is not installed") {
                        t["versions"]["windows"] = json!("");
                        save(app, t)?;
                    }
                    return Err(e);
                }
            }
        }
        _ => spawn_shell(&key, &start_dir, before)?,
    };
    // What it prints goes to the diagnostic log (never the key: it is not printed, and is taken out if it were).
    for s in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)].into_iter().flatten() {
        let (app, key) = (app.clone(), key.clone());
        std::thread::spawn(move || {
            let mut r = std::io::BufReader::new(s);
            let mut line = Vec::new();
            while std::io::BufRead::read_until(&mut r, b'\n', &mut line).map(|n| n > 0).unwrap_or(false) {
                let l = crate::util::strip_ansi(decode(&line).trim()).replace(&key, "[key]");
                if !l.trim().is_empty() {
                    log(&app, true, format!("terminal: {l}"));
                }
                line.clear();
            }
        });
    }
    t["key"] = json!(key);
    t["port"] = json!(port);
    save(app, t)?;
    // It answers on /health (no key needed) once it is up; the first start can be slow.
    let client = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build().map_err(|e| e.to_string())?;
    let t0 = Instant::now();
    loop {
        if let Ok(Some(st)) = child.try_wait() {
            let code = st.code().unwrap_or(-1);
            // 127: the shell found no open-terminal to run.
            if code == 127 {
                let mut t = saved(app);
                t["versions"][place.key()] = json!("");
                save(app, t)?;
                return Err(format!("Open Terminal is not installed in {}: press Set up.", if place == Place::Wsl { "WSL2" } else { "your account" }));
            }
            return Err(format!("Open Terminal stopped at once (exit {code}). See the Log tab (Diagnostic)."));
        }
        if client.get(format!("http://127.0.0.1:{port}/health")).send().is_ok_and(|r| r.status().is_success()) {
            break;
        }
        if t0.elapsed() > Duration::from_secs(90) {
            if let Ok(mut g) = RUNNING.lock() {
                *g = Some((child, port, place));
            }
            stop(app);
            return Err("Open Terminal did not answer within 90 seconds. See the Log tab (Diagnostic).".into());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if let Ok(mut g) = RUNNING.lock() {
        *g = Some((child, port, place));
    }
    log(app, false, format!("terminal: Open Terminal runs on 127.0.0.1:{port} ({})", place.key()));
    Ok(port)
}

/// Stops the server VastDeck runs, and the shells the chat opened in it. In WSL2 it is
/// asked to end (ending wsl.exe alone would leave it running), then made to; in Windows
/// its process tree ends.
pub fn stop(app: &AppHandle) {
    let taken = RUNNING.lock().ok().and_then(|mut g| g.take());
    if let Some((mut child, _, place)) = taken {
        if place == Place::Windows {
            kill_tree(child.id());
            if let Ok(h) = home() {
                let _ = std::fs::remove_file(h.join(".config").join("vastdeck").join("open-terminal-win.pid"));
            }
        } else {
            let _ = run(KILL, None, Duration::from_secs(20));
            let t0 = Instant::now();
            while matches!(child.try_wait(), Ok(None)) && t0.elapsed() < Duration::from_secs(3) {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        log(app, false, "terminal: Open Terminal stopped");
    }
}

#[tauri::command]
pub async fn terminal_start(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        start(&app)?;
        Ok(status(&app))
    })
    .await
}

#[tauri::command]
pub async fn terminal_stop(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        stop(&app);
        Ok(status(&app))
    })
    .await
}

/// At VastDeck's start: starts the terminal when that is chosen (in the background).
pub fn autostart(app: AppHandle) {
    if !saved(&app)["autostart"].as_bool().unwrap_or(false) {
        return;
    }
    std::thread::spawn(move || {
        if let Err(e) = start(&app) {
            log(&app, false, format!("terminal: not started with VastDeck: {e}"));
        }
    });
}

/// Open WebUI's machines with VastDeck's terminal put in (`conn`) or taken out (None).
/// Answers the list and whether it changed.
pub(crate) fn machines_with(list: &[Value], conn: Option<Value>) -> (Vec<Value>, bool) {
    let mut out: Vec<Value> = list.iter().filter(|c| c["id"] != json!(MACHINE_ID)).cloned().collect();
    let had = list.iter().find(|c| c["id"] == json!(MACHINE_ID)).cloned();
    let changed = match (&had, &conn) {
        (None, None) => false,
        (Some(h), Some(c)) => h != c,
        _ => true,
    };
    if let Some(c) = conn {
        out.push(c);
    }
    (out, changed)
}

/// Notes whether the terminal is in Open WebUI's machines, with which port and from
/// where, so Apply takes it out again when it is turned off, and the page can tell when
/// it moved.
fn noted(app: &AppHandle, port: Option<u16>) -> Result<(), String> {
    let mut t = saved(app);
    let place = Place::here(&t);
    t["added"] = json!(port.is_some());
    t["addedPort"] = json!(port);
    t["addedIn"] = json!(port.map(|_| place.key()));
    save(app, t)
}

/// Puts the terminal into Open WebUI on this PC as a machine (`on`), or takes
/// VastDeck's out. `on` starts it first when it is not running. Only Open WebUI's
/// admins can use a machine without access grants, which this one has none of.
#[tauri::command]
pub async fn webui_terminal(app: AppHandle, port: u16, token: String, on: bool) -> Result<Value, String> {
    blocking(move || {
        let place = Place::here(&saved(&app));
        // Open WebUI 0.13 and later call them machines; 0.12 called them terminal servers.
        let (mut path, mut name) = ("/api/v1/configs/machines", "MACHINE_CONNECTIONS");
        let (mut code, mut cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        if code == 404 || code == 405 {
            (path, name) = ("/api/v1/configs/terminal_servers", "TERMINAL_SERVER_CONNECTIONS");
            (code, cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        }
        if code == 401 || code == 403 {
            return Err("Adding the terminal needs an admin account in Open WebUI.".into());
        }
        if code == 404 || code == 405 {
            if on {
                return Err("This Open WebUI has no Open Terminal support. Update Open WebUI.".into());
            }
            // Nothing of VastDeck's can be there to take out.
            noted(&app, None)?;
            return Ok(json!({ "on": false, "changed": false }));
        }
        if code != 200 {
            return Err(format!("Could not read Open WebUI's machines ({code})."));
        }
        let list: Vec<Value> = cur[name].as_array().cloned().unwrap_or_default();
        // Started only once Open WebUI can take it.
        let tport = if on {
            Some(match running().filter(|r| r.1 == place) {
                Some(r) => r.0,
                None => start(&app)?,
            })
        } else {
            None
        };
        let key = saved(&app)["key"].as_str().unwrap_or("").to_string();
        let conn = tport.map(|p| json!({ "id": MACHINE_ID, "name": place.machine(), "enabled": true, "url": format!("http://127.0.0.1:{p}"),
                                         "path": "/openapi.json", "key": key, "auth_type": "bearer" }));
        let (list, changed) = machines_with(&list, conn);
        if changed {
            let (code, _) = webui_req(&app, port, "POST", path, Some(&token), Some(json!({ name: list })))?;
            if code != 200 {
                return Err(format!("Open WebUI refused the machines ({code})."));
            }
            log(&app, false, if on { "terminal: given to the chat on this PC" } else { "terminal: taken out of the chat on this PC" });
        }
        noted(&app, tport)?;
        Ok(json!({ "on": on, "changed": changed, "name": place.machine(), "port": tport }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_folder_stays_in_the_home() {
        for ok in ["", "~", "~/projects", "~/src/vast-deck_2"] {
            assert!(start_dir_ok(ok), "{ok}");
        }
        for bad in ["/etc", "~/../root", "~/a//b", "~/", "projects", "~/a b", "~/$(rm -rf ~)", "~/'x'", "~\\x", "C:\\Users"] {
            assert!(!start_dir_ok(bad), "{bad}");
        }
    }

    #[test]
    fn the_server_runs_on_localhost_with_its_key_file() {
        let s = server_script(47218, "~/projects");
        assert!(s.contains("exec open-terminal run --host 127.0.0.1 --port 47218"));
        assert!(s.contains("OPEN_TERMINAL_API_KEY_FILE=\"$HOME/.config/vastdeck/open-terminal.key\""));
        assert!(s.contains("export OPEN_TERMINAL_START_DIR='~/projects'"));
        assert!(s.contains("OPEN_TERMINAL_ENABLE_DESKTOP=false OPEN_TERMINAL_ENABLE_BROWSER=false"));
        assert!(s.contains("--cors-allowed-origins http://127.0.0.1:47218") && s.contains("unset OPEN_TERMINAL_API_KEY\n"));
        assert!(s.find("cd \"$HOME\" || exit 1\n").unwrap() < s.find("exec open-terminal").unwrap());
        assert!(s.find("echo $$ > \"$HOME/.config/vastdeck/open-terminal.pid\"").unwrap() < s.find("exec open-terminal").unwrap());
        assert!(!server_script(47218, "").contains("START_DIR"));
    }

    #[test]
    fn it_runs_where_it_is_set_to() {
        assert_eq!(Place::of(&json!({}), true), Place::Wsl);
        assert_eq!(Place::of(&json!({ "where": "windows" }), true), Place::Windows);
        assert_eq!(Place::of(&json!({ "where": "wsl" }), true), Place::Wsl);
        assert_eq!(Place::of(&json!({ "where": "windows" }), false), Place::Local);
        assert_eq!(Place::Windows.machine(), "This PC (Windows)");
        assert_eq!(Place::Wsl.machine(), "This PC (WSL2)");
    }

    #[test]
    fn powershell_gets_the_script_whole() {
        // What PowerShell decodes is exactly the script, quotes and new lines included.
        let s = "Write-Output 'a \"b\"'\n$x = 1";
        let b = base64::engine::general_purpose::STANDARD.decode(encoded(s)).unwrap();
        let u: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(String::from_utf16(&u).unwrap(), s);
        assert_eq!(encoded("a"), "YQA=");
        // The install ends by saying where open-terminal.exe is.
        assert!(format!("{PS_HEAD}{INSTALL_PS}").trim_end().ends_with("Show-OpenTerminal"));
        assert!(WINDOWS_NOTE.contains("powershell -NoProfile -Command"));
        // PowerShell's records as XML never reach the page.
        for l in ["#< CLIXML", "<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\">", "N=\"Tags\" RefId=\"21\"><TNRef RefId=\"1\" /><LST /></Obj><S",
                  "<U32 N=\"ManagedThreadId\">13</U32></Props></Obj></Objs>"] {
            assert!(clixml(l), "{l}");
        }
        for l in ["== Installing Open Terminal ==", "Installed 2 executables: open-terminal, owui", "Resolved 41 packages in 1.2s"] {
            assert!(!clixml(l), "{l}");
        }
    }

    #[test]
    fn versions_and_wsl_text_are_read() {
        assert_eq!(version_of("open-terminal, version 0.19.1"), "0.19.1");
        assert_eq!(version_of(""), "");
        assert_eq!(version_of("command not found"), "");
        let utf16: Vec<u8> = "There is no distribution\r\n".encode_utf16().flat_map(|c| c.to_le_bytes()).collect();
        assert_eq!(decode(&utf16), "There is no distribution\r\n");
        assert_eq!(decode("VD_DISTRO=Ubuntu\n".as_bytes()), "VD_DISTRO=Ubuntu\n");
        assert_eq!(field("x\nVD_DISTRO=Ubuntu-24.04\nVD_VERSION=open-terminal, version 0.19.1\n", "VD_DISTRO"), "Ubuntu-24.04");
        assert_eq!(field("VD_EXE=C:\\Users\\N\\.local\\bin\\open-terminal.exe\r\n", "VD_EXE"), "C:\\Users\\N\\.local\\bin\\open-terminal.exe");
    }

    #[test]
    fn the_machine_is_put_in_once_and_taken_out() {
        let other = json!({ "id": "lab", "url": "http://10.0.0.5:8000" });
        let mine = json!({ "id": MACHINE_ID, "url": "http://127.0.0.1:47218", "key": "k" });
        let (l, ch) = machines_with(&[other.clone()], Some(mine.clone()));
        assert!(ch && l == vec![other.clone(), mine.clone()]);
        let (l, ch) = machines_with(&[other.clone(), mine.clone()], Some(mine.clone()));
        assert!(!ch && l.len() == 2);
        let (l, ch) = machines_with(&[mine.clone(), other.clone()], None);
        assert!(ch && l == vec![other.clone()]);
        let (_, ch) = machines_with(&[other], None);
        assert!(!ch);
    }
}
