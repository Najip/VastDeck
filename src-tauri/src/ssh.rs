//! Everything that uses the system's own OpenSSH: finding or installing it, the
//! app's key pair, running scripts on the instance and holding the tunnel open.
//! VastDeck ships no SSH code of its own.

use crate::{data_dir, log, AppState};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Stops a console window from flashing up on Windows for each helper process.
pub fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Full path (or bare name when it is on PATH) of an OpenSSH tool, if present.
pub fn which(name: &str) -> Option<String> {
    #[cfg(windows)]
    {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let builtin = PathBuf::from(format!("{root}\\System32\\OpenSSH\\{name}.exe"));
        if builtin.exists() {
            return Some(builtin.to_string_lossy().to_string());
        }
        let found = quiet(Command::new("where").arg(name))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if found { Some(name.to_string()) } else { None }
    }
    #[cfg(not(windows))]
    {
        let found = Command::new("which")
            .arg(name)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if found { Some(name.to_string()) } else { None }
    }
}

fn home() -> PathBuf {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// VastDeck uses its own key pair so it never touches keys you already have.
pub fn key_path() -> PathBuf {
    home().join(".ssh").join("vastdeck_ed25519")
}

fn read_pubkey() -> String {
    std::fs::read_to_string(format!("{}.pub", key_path().display()))
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn valid_host(h: &str) -> bool {
    !h.is_empty() && h.len() <= 253 && h.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !h.starts_with('-')
}

fn known_hosts(app: &AppHandle) -> Result<String, String> {
    Ok(data_dir(app)?.join("known_hosts").to_string_lossy().to_string())
}

/// Options shared by every ssh call. The host and port are validated, so nothing
/// typed or pasted by the user can be read as an option or a command.
fn base_args(app: &AppHandle, host: &str, port: u16) -> Result<Vec<String>, String> {
    if !valid_host(host) || port == 0 {
        return Err("The SSH host or port does not look right.".into());
    }
    if !key_path().exists() {
        return Err("This PC has no VastDeck SSH key yet. Create it under Connect first.".into());
    }
    Ok(vec![
        "-i".into(),
        key_path().to_string_lossy().to_string(),
        "-p".into(),
        port.to_string(),
        "-o".into(),
        "IdentitiesOnly=yes".into(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "StrictHostKeyChecking=accept-new".into(),
        "-o".into(),
        format!("UserKnownHostsFile={}", known_hosts(app)?),
        "-o".into(),
        "ConnectTimeout=20".into(),
        "-o".into(),
        "ServerAliveInterval=30".into(),
        "-o".into(),
        "ServerAliveCountMax=4".into(),
        format!("root@{host}"),
    ])
}

fn ssh_bin() -> Result<String, String> {
    which("ssh").ok_or_else(|| "OpenSSH is not installed on this PC. Install it under Connect first.".to_string())
}

#[derive(Serialize)]
pub struct SshStatus {
    ssh: Option<String>,
    keygen: Option<String>,
    key_exists: bool,
    pubkey: String,
}

#[tauri::command(async)]
pub fn ssh_status(app: AppHandle) -> SshStatus {
    let st = SshStatus {
        ssh: which("ssh"),
        keygen: which("ssh-keygen"),
        key_exists: key_path().exists(),
        pubkey: read_pubkey(),
    };
    log(&app, true, format!("ssh check: ssh={:?} keygen={:?} key={}", st.ssh, st.keygen, st.key_exists));
    st
}

/// Creates the VastDeck key pair if it does not exist and returns the public key.
#[tauri::command(async)]
pub fn ensure_key(app: AppHandle) -> Result<String, String> {
    if !key_path().exists() {
        let keygen = which("ssh-keygen").ok_or("ssh-keygen was not found. Install OpenSSH first.")?;
        let dir = home().join(".ssh");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        let out = quiet(Command::new(keygen).args([
            "-t",
            "ed25519",
            "-C",
            "vastdeck",
            "-N",
            "",
            "-q",
            "-f",
            &key_path().to_string_lossy(),
        ]))
        .output()
        .map_err(|e| format!("Could not run ssh-keygen: {e}"))?;
        if !out.status.success() {
            return Err(format!("ssh-keygen failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        log(&app, false, "created a new SSH key pair for VastDeck");
    }
    let pk = read_pubkey();
    if pk.is_empty() { Err("The public key file is missing.".into()) } else { Ok(pk) }
}

/// Windows only: installs the OpenSSH client that ships with Windows as an
/// optional feature. Windows shows its own administrator prompt for this.
#[tauri::command(async)]
pub fn install_ssh(app: AppHandle) -> Result<String, String> {
    if which("ssh").is_some() {
        return Ok("OpenSSH is already installed.".into());
    }
    #[cfg(windows)]
    {
        log(&app, false, "installing the Windows OpenSSH client (Windows will ask for permission)");
        let inner = "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList \
                     '-NoProfile','-Command','Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0'";
        let status = quiet(Command::new("powershell").args(["-NoProfile", "-Command", inner]))
            .status()
            .map_err(|e| format!("Could not start the installer: {e}"))?;
        if which("ssh").is_some() {
            log(&app, false, "OpenSSH client installed");
            return Ok("OpenSSH installed.".into());
        }
        log(&app, false, format!("OpenSSH install did not complete (exit {:?})", status.code()));
        Err("OpenSSH was not installed. If you declined the Windows prompt, try again; otherwise add it by hand in Settings > Apps > Optional features > OpenSSH Client.".into())
    }
    #[cfg(not(windows))]
    {
        let _ = &app;
        Err("Install OpenSSH with your system's package manager (for example: sudo apt install openssh-client).".into())
    }
}

/// Forgets the remembered host key for one host and port. Vast reuses addresses
/// for new instances, and a stale entry would block the connection.
#[tauri::command(async)]
pub fn ssh_forget(app: AppHandle, host: String, port: u16) -> Result<(), String> {
    if !valid_host(&host) {
        return Err("The SSH host does not look right.".into());
    }
    let Some(keygen) = which("ssh-keygen") else { return Ok(()) };
    let kh = known_hosts(&app)?;
    if !std::path::Path::new(&kh).exists() {
        return Ok(());
    }
    let _ = quiet(Command::new(keygen).args(["-R", &format!("[{host}]:{port}"), "-f", &kh]))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    Ok(())
}

/// Quick connection check: logs in and runs one harmless command.
#[tauri::command(async)]
pub fn ssh_test(app: AppHandle, host: String, port: u16) -> Result<String, String> {
    let mut args = base_args(&app, &host, port)?;
    args.push("echo vastdeck-ok; uname -sr".into());
    log(&app, true, format!("ssh test: {host}:{port}"));
    let out = quiet(Command::new(ssh_bin()?).args(&args))
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not run ssh: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if out.status.success() && stdout.contains("vastdeck-ok") {
        log(&app, false, format!("ssh to {host}:{port} works"));
        Ok(stdout.trim().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        let last = err.lines().filter(|l| !l.trim().is_empty()).last().unwrap_or("no answer").trim().to_string();
        log(&app, true, format!("ssh test failed: {last}"));
        Err(last)
    }
}

#[derive(Serialize, Clone)]
struct OutLine {
    id: String,
    line: String,
    replace: bool,
    err: bool,
}

#[derive(Serialize, Clone)]
struct Done {
    id: String,
    code: i32,
}

/// Removes terminal colour/cursor escape sequences so progress bars read as text.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out
}

/// Forwards a process's output to the UI line by line. A line ended by a carriage
/// return is a progress update: it replaces the previous one and is rate-limited.
fn pump<R: Read + Send + 'static>(mut reader: R, app: AppHandle, id: String, err: bool) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut cur: Vec<u8> = Vec::new();
        let mut last_progress: Option<Instant> = None;
        let flush = |cur: &mut Vec<u8>, replace: bool, last_progress: &mut Option<Instant>| {
            if cur.is_empty() {
                return;
            }
            let line = strip_ansi(&String::from_utf8_lossy(cur));
            cur.clear();
            if line.trim().is_empty() {
                return;
            }
            if replace {
                if last_progress.map(|t| t.elapsed() < Duration::from_millis(400)).unwrap_or(false) {
                    return;
                }
                *last_progress = Some(Instant::now());
            } else {
                log(&app, true, format!("[{id}] {line}"));
            }
            let _ = app.emit("vd-out", OutLine { id: id.clone(), line, replace, err });
        };
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for &b in &buf[..n] {
                        match b {
                            b'\n' => flush(&mut cur, false, &mut last_progress),
                            b'\r' => flush(&mut cur, true, &mut last_progress),
                            _ => cur.push(b),
                        }
                    }
                }
            }
        }
        flush(&mut cur, false, &mut last_progress);
    })
}

/// Runs a shell script on the instance. Returns at once; output arrives as
/// "vd-out" events and the exit code as a "vd-done" event, both tagged with `id`.
#[tauri::command(async)]
pub fn remote_run(app: AppHandle, host: String, port: u16, script: String, id: String) -> Result<(), String> {
    let mut args = base_args(&app, &host, port)?;
    args.push("bash -s".into());
    let mut child = quiet(Command::new(ssh_bin()?).args(&args))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run ssh: {e}"))?;
    log(&app, false, format!("[{id}] started on {host}:{port}"));
    if let Some(mut stdin) = child.stdin.take() {
        // Dropping stdin afterwards tells the remote shell the script is complete.
        let _ = stdin.write_all(script.replace("\r\n", "\n").as_bytes());
    }
    let t_out = child.stdout.take().map(|s| pump(s, app.clone(), id.clone(), false));
    let t_err = child.stderr.take().map(|s| pump(s, app.clone(), id.clone(), true));
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
        if let Some(t) = t_out {
            let _ = t.join();
        }
        if let Some(t) = t_err {
            let _ = t.join();
        }
        log(&app, false, format!("[{id}] finished with exit code {code}"));
        let _ = app.emit("vd-done", Done { id, code });
    });
    Ok(())
}

/// Opens the SSH tunnel: local 11434 -> Ollama on the instance, and a local port
/// -> the chat UI on the instance. Replaces any tunnel already open.
#[tauri::command(async)]
pub fn tunnel_start(
    app: AppHandle,
    host: String,
    port: u16,
    ollama_port: u16,
    chat_port: u16,
    local_chat_port: u16,
) -> Result<(), String> {
    tunnel_stop(app.clone());
    if ollama_port == 0 || chat_port == 0 || local_chat_port == 0 {
        return Err("A port number is missing.".into());
    }
    let mut args: Vec<String> = vec![
        "-N".into(),
        "-o".into(),
        "ExitOnForwardFailure=yes".into(),
        "-L".into(),
        format!("11434:localhost:{ollama_port}"),
        "-L".into(),
        format!("{local_chat_port}:localhost:{chat_port}"),
    ];
    args.extend(base_args(&app, &host, port)?);
    let mut child = quiet(Command::new(ssh_bin()?).args(&args))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run ssh: {e}"))?;
    if let Some(stderr) = child.stderr.take() {
        pump(stderr, app.clone(), "tunnel".into(), true);
    }
    // A tunnel that cannot bind its ports or log in exits within a moment.
    thread::sleep(Duration::from_millis(3500));
    if let Ok(Some(status)) = child.try_wait() {
        log(&app, false, format!("tunnel closed right away (exit {:?})", status.code()));
        return Err("The tunnel closed right away. Usual causes: another program already uses the local port, or the instance is not ready. The Log tab has the exact message.".into());
    }
    log(&app, false, format!("tunnel open: localhost:11434 -> Ollama {ollama_port}, localhost:{local_chat_port} -> chat {chat_port}"));
    let state = app.state::<AppState>();
    if let Ok(mut t) = state.tunnel.lock() {
        *t = Some(child);
    };
    Ok(())
}

#[tauri::command]
pub fn tunnel_stop(app: AppHandle) {
    let state = app.state::<AppState>();
    let child = state.tunnel.lock().ok().and_then(|mut t| t.take());
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
        log(&app, false, "tunnel closed");
    }
}

/// True while the tunnel process is still running.
#[tauri::command]
pub fn tunnel_status(app: AppHandle) -> bool {
    let state = app.state::<AppState>();
    let Ok(mut t) = state.tunnel.lock() else { return false };
    let alive = match t.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    };
    if !alive {
        *t = None;
    }
    alive
}
