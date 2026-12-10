//! Everything that uses the system's own OpenSSH: finding or installing it, the
//! app's key pair, running scripts on the instance and holding the tunnel open.
//! VastDeck ships no SSH code of its own.

use crate::util::{ssh_opt_path, LineSplitter};
use crate::{blocking, data_dir, log, AppState};
use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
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
        // ssh splits this value on spaces, so a profile folder with a space in its
        // name needs the quoting that ssh_opt_path adds.
        format!("UserKnownHostsFile={}", ssh_opt_path(&known_hosts(app)?)),
        "-o".into(),
        // Errors only: hides the "Permanently added ... to the list of known hosts"
        // notice and the per-connection chatter of an open tunnel.
        "LogLevel=ERROR".into(),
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

#[tauri::command]
pub async fn ssh_status(app: AppHandle) -> Result<SshStatus, String> {
    blocking(move || {
        let st = SshStatus {
            ssh: which("ssh"),
            keygen: which("ssh-keygen"),
            key_exists: key_path().exists(),
            pubkey: read_pubkey(),
        };
        log(&app, true, format!("ssh check: ssh={:?} keygen={:?} key={}", st.ssh, st.keygen, st.key_exists));
        Ok(st)
    })
    .await
}

/// Creates the VastDeck key pair if it does not exist and returns the public key.
#[tauri::command]
pub async fn ensure_key(app: AppHandle) -> Result<String, String> {
    blocking(move || {
        let keygen = which("ssh-keygen");
        if !key_path().exists() {
            let keygen = keygen.as_deref().ok_or("ssh-keygen was not found. Install OpenSSH first.")?;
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
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Could not run ssh-keygen: {e}"))?;
            if !out.status.success() {
                return Err(format!("ssh-keygen failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
            }
            log(&app, false, "created a new SSH key pair for VastDeck");
        } else if read_pubkey().is_empty() {
            // The private key is there but its .pub file was deleted: rebuild it.
            if let Some(keygen) = keygen.as_deref() {
                let out = quiet(Command::new(keygen).args(["-y", "-f", &key_path().to_string_lossy()]))
                    .stdin(Stdio::null())
                    .output()
                    .map_err(|e| format!("Could not run ssh-keygen: {e}"))?;
                let pk = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if out.status.success() && pk.starts_with("ssh-") {
                    let _ = std::fs::write(format!("{}.pub", key_path().display()), format!("{pk} vastdeck\n"));
                    log(&app, false, "rebuilt the missing public key file");
                }
            }
        }
        let pk = read_pubkey();
        if pk.is_empty() { Err("The public key file is missing.".into()) } else { Ok(pk) }
    })
    .await
}

/// Windows only: installs the OpenSSH client that ships with Windows as an
/// optional feature. Windows shows its own administrator prompt for this.
#[tauri::command]
pub async fn install_ssh(app: AppHandle) -> Result<String, String> {
    blocking(move || {
        if which("ssh").is_some() {
            return Ok("OpenSSH is already installed.".into());
        }
        #[cfg(windows)]
        {
            log(&app, false, "installing the Windows OpenSSH client (Windows will ask for permission)");
            let inner = "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList \
                         '-NoProfile','-Command','Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0'";
            let status = quiet(Command::new("powershell").args(["-NoProfile", "-Command", inner]))
                .stdin(Stdio::null())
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
    })
    .await
}

/// Forgets the remembered host key for one host and port. Vast reuses addresses
/// for new instances, and a stale entry would block the connection.
#[tauri::command]
pub async fn ssh_forget(app: AppHandle, host: String, port: u16) -> Result<(), String> {
    blocking(move || {
        if !valid_host(&host) {
            return Err("The SSH host does not look right.".into());
        }
        let Some(keygen) = which("ssh-keygen") else { return Ok(()) };
        let kh = known_hosts(&app)?;
        if !std::path::Path::new(&kh).exists() {
            return Ok(());
        }
        let _ = quiet(Command::new(keygen).args(["-R", &format!("[{host}]:{port}"), "-f", &kh]))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    })
    .await
}

/// Quick connection check: logs in and runs one harmless command.
#[tauri::command]
pub async fn ssh_test(app: AppHandle, host: String, port: u16) -> Result<String, String> {
    blocking(move || {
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
            // Only the lines from our own command: a login banner may come first.
            let tail = stdout.split("vastdeck-ok").last().unwrap_or("").trim().to_string();
            Ok(tail)
        } else {
            let err = String::from_utf8_lossy(&out.stderr);
            let last = err.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("no answer").trim().to_string();
            log(&app, true, format!("ssh test failed ({host}:{port}): {last}"));
            Err(last)
        }
    })
    .await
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

/// Forwards a process's output to the UI line by line. Progress redraws (a line
/// ended by a carriage return, or drawn with cursor escapes as `ollama pull` does)
/// replace the previous progress line and are rate-limited by LineSplitter, so a
/// long download cannot flood the window or the log.
fn pump<R: Read + Send + 'static>(mut reader: R, app: AppHandle, id: String, err: bool) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut split = LineSplitter::new(Duration::from_millis(400));
        let send = |lines: Vec<crate::util::Emit>, at_end: bool| {
            for e in lines {
                // Progress updates stay out of the log, except the final one.
                if !e.replace || at_end {
                    log(&app, true, format!("[{id}] {}", e.line));
                }
                let _ = app.emit("vd-out", OutLine { id: id.clone(), line: e.line, replace: e.replace, err });
            }
        };
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => send(split.feed(&buf[..n], Instant::now()), false),
            }
        }
        send(split.finish(Instant::now()), true);
    })
}

/// Runs a shell script on the instance. Returns at once; output arrives as
/// "vd-out" events and the exit code as a "vd-done" event, both tagged with `id`.
/// While it runs it can be stopped with `remote_cancel`.
#[tauri::command]
pub async fn remote_run(app: AppHandle, host: String, port: u16, script: String, id: String) -> Result<(), String> {
    blocking(move || {
        let state = app.state::<AppState>();
        if state.jobs.lock().map(|j| j.contains_key(&id)).unwrap_or(false) {
            return Err("That step is already running.".into());
        }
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
        let child = Arc::new(Mutex::new(child));
        if let Ok(mut jobs) = state.jobs.lock() {
            jobs.insert(id.clone(), child.clone());
        }
        let app2 = app.clone();
        thread::spawn(move || {
            // Poll instead of a blocking wait, so remote_cancel can reach the child.
            let code = loop {
                let step = child.lock().map(|mut c| c.try_wait());
                match step {
                    Ok(Ok(Some(status))) => break status.code().unwrap_or(-1),
                    Ok(Ok(None)) => thread::sleep(Duration::from_millis(150)),
                    _ => break -1,
                }
            };
            if let Some(t) = t_out {
                let _ = t.join();
            }
            if let Some(t) = t_err {
                let _ = t.join();
            }
            let state = app2.state::<AppState>();
            if let Ok(mut jobs) = state.jobs.lock() {
                jobs.remove(&id);
            };
            log(&app2, false, format!("[{id}] finished with exit code {code}"));
            let _ = app2.emit("vd-done", Done { id, code });
        });
        Ok(())
    })
    .await
}

/// Stops a script started with `remote_run` by ending its ssh process. Returns
/// true when there was one to stop. The "vd-done" event still follows.
#[tauri::command]
pub fn remote_cancel(app: AppHandle, id: String) -> bool {
    let state = app.state::<AppState>();
    let job = state.jobs.lock().ok().and_then(|j| j.get(&id).cloned());
    match job {
        Some(child) => {
            if let Ok(mut c) = child.lock() {
                let _ = c.kill();
            }
            log(&app, false, format!("[{id}] cancelled"));
            true
        }
        None => false,
    }
}

/// True when this PC's port is taken: something already answers on it, or it
/// cannot be bound (Windows reserves some port ranges for Hyper-V and WSL).
fn port_taken(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
        return true;
    }
    TcpListener::bind(addr).is_err()
}

/// The wanted port, or the next free one above it (never `avoid`).
fn free_port(want: u16, avoid: u16) -> Option<u16> {
    (want..=want.saturating_add(25)).find(|p| *p != avoid && *p != 0 && !port_taken(*p))
}

#[derive(Serialize)]
pub struct TunnelInfo {
    /// Port on this PC that leads to the model API (Ollama) on the instance.
    local_api: u16,
    /// Port on this PC that leads to the chat UI on the instance.
    local_chat: u16,
}

/// Opens the SSH tunnel: a local port -> Ollama on the instance, and a local port
/// -> the chat UI on the instance. Replaces any tunnel already open. When a wanted
/// local port is busy the next free one is used, and the ports actually in use are
/// returned. Returns only once the tunnel really accepts connections.
#[tauri::command]
pub async fn tunnel_start(
    app: AppHandle,
    host: String,
    port: u16,
    ollama_port: u16,
    chat_port: u16,
    local_chat_port: u16,
    local_api_port: u16,
) -> Result<TunnelInfo, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let _gate = state.tunnel_gate.lock().map_err(|_| "The tunnel is busy.".to_string())?;
        stop_tunnel(&app, false);
        if ollama_port == 0 || chat_port == 0 || local_chat_port == 0 || local_api_port == 0 {
            return Err("A port number is missing.".into());
        }
        let tail = base_args(&app, &host, port)?;
        let bin = ssh_bin()?;
        let local_api = free_port(local_api_port, 0)
            .ok_or_else(|| format!("No free port near {local_api_port} on this PC for the model API."))?;
        let local_chat = free_port(local_chat_port, local_api)
            .ok_or_else(|| format!("No free port near {local_chat_port} on this PC for the chat."))?;
        let mut args: Vec<String> = vec![
            "-N".into(),
            "-o".into(),
            "ExitOnForwardFailure=yes".into(),
            "-L".into(),
            // 127.0.0.1 on the instance side: "localhost" there can mean IPv6 first,
            // where neither Ollama nor the chat UI listens.
            format!("{local_api}:127.0.0.1:{ollama_port}"),
            "-L".into(),
            format!("{local_chat}:127.0.0.1:{chat_port}"),
        ];
        args.extend(tail);
        let mut child = quiet(Command::new(bin).args(&args))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not run ssh: {e}"))?;
        if let Some(stderr) = child.stderr.take() {
            pump(stderr, app.clone(), "tunnel".into(), true);
        }
        // Keep the process where tunnel_stop can find it while it is still connecting.
        if let Ok(mut t) = state.tunnel.lock() {
            *t = Some(child);
        }
        // ssh starts listening on the local ports only after it has logged in, so a
        // successful local connection means the tunnel is really up.
        let chat_addr = SocketAddr::from(([127, 0, 0, 1], local_chat));
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            {
                let mut t = state.tunnel.lock().map_err(|_| "The tunnel is busy.".to_string())?;
                match t.as_mut().map(|c| c.try_wait()) {
                    None => return Err("The tunnel was closed while it was connecting.".into()),
                    Some(Ok(None)) => {}
                    Some(status) => {
                        *t = None;
                        let code = status.ok().flatten().and_then(|s| s.code());
                        log(&app, false, format!("tunnel did not open (ssh exit {code:?})"));
                        return Err("The tunnel could not be opened: the instance refused the connection or is not ready. The lines above (and the Log tab) have the exact message.".into());
                    }
                }
            }
            if TcpStream::connect_timeout(&chat_addr, Duration::from_millis(300)).is_ok() {
                break;
            }
            if Instant::now() > deadline {
                stop_tunnel(&app, false);
                return Err("The tunnel did not come up within 45 seconds. Check your internet connection and that the instance is running.".into());
            }
            thread::sleep(Duration::from_millis(300));
        }
        log(&app, false, format!("tunnel open: localhost:{local_api} -> Ollama {ollama_port}, localhost:{local_chat} -> chat {chat_port}"));
        Ok(TunnelInfo { local_api, local_chat })
    })
    .await
}

fn stop_tunnel(app: &AppHandle, announce: bool) {
    let state = app.state::<AppState>();
    let child = state.tunnel.lock().ok().and_then(|mut t| t.take());
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
        if announce {
            log(app, false, "tunnel closed");
        }
    }
}

#[tauri::command]
pub fn tunnel_stop(app: AppHandle) {
    stop_tunnel(&app, true);
}

/// True while the tunnel process is still running.
#[tauri::command]
pub fn tunnel_status(app: AppHandle) -> bool {
    let state = app.state::<AppState>();
    let mut ended = None;
    let alive = {
        let Ok(mut t) = state.tunnel.lock() else { return false };
        let alive = match t.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(None) => true,
                other => {
                    ended = Some(other.ok().flatten().and_then(|s| s.code()));
                    false
                }
            },
            None => false,
        };
        if !alive {
            *t = None;
        }
        alive
    };
    if let Some(code) = ended {
        log(&app, false, format!("tunnel closed by itself (ssh exit {code:?})"));
    }
    alive
}

/// Ends the tunnel and every running remote script. Called when the app exits.
pub fn kill_all(app: &AppHandle) {
    stop_tunnel(app, false);
    let state = app.state::<AppState>();
    let jobs: Vec<Arc<Mutex<std::process::Child>>> =
        state.jobs.lock().map(|j| j.values().cloned().collect()).unwrap_or_default();
    for child in jobs {
        if let Ok(mut c) = child.lock() {
            let _ = c.kill();
        };
    }
}
