//! Everything that uses the system's own OpenSSH: finding or installing it, the
//! app's key pair, running scripts on the instance and holding the tunnel open.
//! VastDeck ships no SSH code of its own.

use crate::util::{ssh_opt_path, LineSplitter};
use crate::{blocking, data_dir, log, AppState};
use serde::Serialize;
use std::io::{Read, Write};
use std::net::{Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use crate::host::{AppHandle, Emitter, Manager};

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
/// Tools that came with VastDeck (the Android module brings its own ssh) win.
pub fn which(name: &str) -> Option<String> {
    if let Some(dir) = std::env::var_os("VASTDECK_BIN_DIR") {
        let own = PathBuf::from(dir).join(name);
        if own.is_file() {
            return Some(own.to_string_lossy().to_string());
        }
    }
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
        if found {
            return Some(name.to_string());
        }
        // An app opened from the Finder does not get the shell's PATH, so tools from
        // Homebrew are looked for where Homebrew puts them.
        #[cfg(target_os = "macos")]
        for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
            let p = PathBuf::from(dir).join(name);
            if p.is_file() {
                return Some(p.to_string_lossy().to_string());
            }
        }
        None
    }
}

fn home() -> PathBuf {
    // The Android program keeps everything, its key included, in its own folder.
    std::env::var("VASTDECK_HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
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

pub(crate) fn valid_host(h: &str) -> bool {
    !h.is_empty() && h.len() <= 253 && h.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !h.starts_with('-')
}

fn known_hosts(app: &AppHandle) -> Result<String, String> {
    Ok(data_dir(app)?.join("known_hosts").to_string_lossy().to_string())
}

/// Options shared by every ssh call. The host and port are validated, so nothing
/// typed or pasted by the user can be read as an option or a command.
pub(crate) fn base_args(app: &AppHandle, host: &str, port: u16) -> Result<Vec<String>, String> {
    if !valid_host(host) || port == 0 {
        return Err("The SSH host or port does not look right.".into());
    }
    if !key_path().exists() {
        return Err("This PC has no VastDeck SSH key yet. Create it under Connect first.".into());
    }
    let mut args: Vec<String> = Vec::new();
    if cfg!(feature = "cli") {
        // No config file at all: on Android, ssh would otherwise look for (and try
        // to create) a .ssh folder in root's home, which is the read-only "/".
        args.extend(["-F".to_string(), "/dev/null".to_string()]);
    }
    args.extend([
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
    ]);
    Ok(args)
}

pub(crate) fn ssh_bin() -> Result<String, String> {
    which("ssh").ok_or_else(|| format!("OpenSSH is not installed on {}. Install it under Connect first.", crate::THIS_DEVICE))
}

#[derive(Serialize)]
pub struct SshStatus {
    ssh: Option<String>,
    keygen: Option<String>,
    key_exists: bool,
    pubkey: String,
}

#[cfg_attr(feature = "desktop", tauri::command)]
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
#[cfg_attr(feature = "desktop", tauri::command)]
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
#[cfg_attr(feature = "desktop", tauri::command)]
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
        #[cfg(target_os = "macos")]
        {
            let _ = &app;
            Err("macOS comes with OpenSSH, but VastDeck could not find ssh in /usr/bin. Check that /usr/bin/ssh is there (Terminal: ls -l /usr/bin/ssh).".into())
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = &app;
            Err("Install OpenSSH with your system's package manager (for example: sudo apt install openssh-client).".into())
        }
    })
    .await
}

/// Forgets the remembered host key for one host and port. Vast reuses addresses
/// for new instances, and a stale entry would block the connection.
#[cfg_attr(feature = "desktop", tauri::command)]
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
#[cfg_attr(feature = "desktop", tauri::command)]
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
#[cfg_attr(feature = "desktop", tauri::command)]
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
        // The Android program runs once per step, so a later run must be able to
        // find this one's ssh to cancel it.
        #[cfg(feature = "cli")]
        crate::cli::job_started(&app, &id, child.id());
        if let Some(mut stdin) = child.stdin.take() {
            // Dropping stdin afterwards tells the remote shell the script is complete.
            // A gated model's download (app.js, prepScript) gets the Hugging Face token
            // here, so the page never holds it; it is only in this one script, never
            // written to the instance's disk or the log. Its form is checked (letters,
            // digits and _ only), so it cannot break the quoting it goes into.
            let script = if script.contains("@@VASTDECK_HF_TOKEN@@") {
                script.replace("@@VASTDECK_HF_TOKEN@@", &crate::basics::hf_token(&app).unwrap_or_default())
            } else {
                script
            };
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
            #[cfg(feature = "cli")]
            crate::cli::job_ended(&app2, &id);
            log(&app2, false, format!("[{id}] finished with exit code {code}"));
            let _ = app2.emit("vd-done", Done { id, code });
        });
        Ok(())
    })
    .await
}

/// Stops a script started with `remote_run` by ending its ssh process. Returns
/// true when there was one to stop. The "vd-done" event still follows.
#[cfg_attr(feature = "desktop", tauri::command)]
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
        // On Android the step runs in another run of the program: stop it by the
        // ssh process it noted down.
        #[cfg(feature = "cli")]
        None if crate::cli::job_kill(&app, &id) => {
            log(&app, false, format!("[{id}] cancelled"));
            true
        }
        None => false,
    }
}

/// True when this PC's port is taken: something already answers on it, or it
/// cannot be bound (Windows reserves some port ranges for Hyper-V and WSL).
/// `lan`: the port must also be free on the network-facing addresses.
///
/// Both forms of "localhost" are tried. A program inside WSL can be reachable from
/// Windows on the IPv6 form only; a browser sent to http://localhost:<port> would
/// then land on that program instead of on the tunnel.
pub(crate) fn port_taken(port: u16, lan: bool) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let addr6 = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    let wait = Duration::from_millis(250);
    if TcpStream::connect_timeout(&addr, wait).is_ok() || TcpStream::connect_timeout(&addr6, wait).is_ok() {
        return true;
    }
    if TcpListener::bind(addr).is_err() {
        return true;
    }
    lan && TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).is_err()
}

/// The wanted port, or the next free one above it (never `avoid`).
pub(crate) fn free_port(want: u16, avoid: u16, lan: bool) -> Option<u16> {
    (want..=want.saturating_add(25)).find(|p| *p != avoid && *p != 0 && !port_taken(*p, lan))
}

/// This PC's address on the local network (the one other devices would use), found
/// by asking the system which address it would send from. Nothing is sent.
pub fn lan_ip() -> Option<String> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    let ip = s.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() { None } else { Some(ip.to_string()) }
}

#[derive(Serialize)]
pub struct TunnelInfo {
    /// Port on this device that leads to the model API (Ollama) on the instance.
    pub(crate) local_api: u16,
    /// Port on this device that leads to the chat UI on the instance.
    pub(crate) local_chat: u16,
    /// True when other devices on the local network can reach the chat port.
    pub(crate) shared: bool,
    /// This device's address on the local network, when the chat is shared with it.
    pub(crate) lan_ip: Option<String>,
    /// Why sharing was asked for but did not happen (the tunnel itself is open).
    pub(crate) share_note: Option<String>,
}

/// Opens the SSH tunnel: a local port -> Ollama on the instance, and a local port
/// -> the chat UI on the instance. Replaces any tunnel already open. When a wanted
/// local port is busy the next free one is used, and the ports actually in use are
/// returned. Returns only once the tunnel really accepts connections.
///
/// `lan`: also let other devices on the local network reach the chat port. Only
/// the chat is shared that way (it has its own login). The model API has no login
/// at all, so it always stays reachable from this PC only.
#[cfg_attr(feature = "desktop", tauri::command)]
#[allow(clippy::too_many_arguments)]
#[cfg(feature = "desktop")]
pub async fn tunnel_start(
    app: AppHandle,
    host: String,
    port: u16,
    ollama_port: u16,
    chat_port: u16,
    local_chat_port: u16,
    local_api_port: u16,
    lan: bool,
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
        let local_api = free_port(local_api_port, 0, false)
            .ok_or_else(|| format!("No free port near {local_api_port} on {} for the model API.", crate::THIS_DEVICE))?;
        let local_chat = free_port(local_chat_port, local_api, lan)
            .ok_or_else(|| format!("No free port near {local_chat_port} on {} for the chat.", crate::THIS_DEVICE))?;
        // The firewall has to allow the port before ssh starts listening on the
        // network (see allow_lan_port). When that cannot be confirmed, the tunnel
        // opens for this PC only and says why.
        let share_note = if lan { allow_lan_port(&app, local_chat).err() } else { None };
        let shared = lan && share_note.is_none();
        // An explicit 0.0.0.0 makes ssh listen on every network address of this PC;
        // with no address it listens for this PC only.
        let chat_bind = if shared { format!("0.0.0.0:{local_chat}") } else { local_chat.to_string() };
        let mut args: Vec<String> = vec![
            "-N".into(),
            "-o".into(),
            "ExitOnForwardFailure=yes".into(),
            "-L".into(),
            // 127.0.0.1 on the instance side: "localhost" there can mean IPv6 first,
            // where neither Ollama nor the chat UI listens.
            format!("{local_api}:127.0.0.1:{ollama_port}"),
            "-L".into(),
            format!("{chat_bind}:127.0.0.1:{chat_port}"),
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
        let lan_ip = if shared { lan_ip() } else { None };
        log(
            &app,
            false,
            format!(
                "tunnel open: localhost:{local_api} -> Ollama {ollama_port}, localhost:{local_chat} -> chat {chat_port}{}",
                if shared { " (chat shared with the local network)" } else { "" }
            ),
        );
        Ok(TunnelInfo { local_api, local_chat, shared, lan_ip, share_note })
    })
    .await
}

#[cfg(feature = "desktop")]
fn stop_tunnel(app: &AppHandle, announce: bool) {
    // The one inside WSL2 for Open WebUI there goes with it (localchat.rs).
    crate::localchat::wsl_tunnel_stop();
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

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(feature = "desktop")]
pub fn tunnel_stop(app: AppHandle) {
    stop_tunnel(&app, true);
}

/// True while the tunnel process is still running.
#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(feature = "desktop")]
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

// ---------- sharing the chat with the local network: the firewall side ----------
//
// Windows blocks incoming connections unless a rule allows them. The order matters:
// when a program starts listening on the network and no rule allows it yet, Windows
// asks the user, and answering "Cancel" (or not being an administrator) makes
// Windows add *block* rules for that program. Block rules win over allow rules, so
// sharing would then stay broken until someone deletes them by hand. VastDeck
// therefore adds its own allow rule first and lets ssh listen on the network only
// once that rule is confirmed to be there.
//
// It is one rule, named VastDeck-chat-LAN: TCP, the one chat port, reachable from
// the local subnet only (so not from the internet, whatever kind of network Windows
// thinks it is on). Switching the sharing off removes it again.

/// Shows a line in the Activity box (and the log) from the backend.
#[cfg(windows)]
#[cfg(feature = "desktop")]
fn say(app: &AppHandle, line: String) {
    log(app, false, line.clone());
    let _ = app.emit("vd-out", OutLine { id: "tunnel".into(), line, replace: false, err: false });
}

#[cfg(windows)]
#[cfg(feature = "desktop")]
const FW_RULE: &str = "VastDeck-chat-LAN";

/// Windows: true when the VastDeck firewall rule exists and, with `port`, is for
/// that port. Reading the rules needs no administrator rights.
#[cfg(windows)]
#[cfg(feature = "desktop")]
fn fw_rule_present(port: Option<u16>) -> bool {
    fw_named_present(FW_RULE, port)
}

/// The same, for the rule called `name`.
#[cfg(windows)]
#[cfg(feature = "desktop")]
fn fw_named_present(name: &str, port: Option<u16>) -> bool {
    let out = quiet(Command::new("netsh").args(["advfirewall", "firewall", "show", "rule", &format!("name={name}")]))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match out {
        // netsh ends with an error code when no rule has that name.
        Ok(o) if o.status.success() => match port {
            // The listing's labels are translated on a non-English Windows; the
            // port is a number, so it is found whatever the language.
            Some(p) => crate::util::has_number(&String::from_utf8_lossy(&o.stdout), p),
            None => true,
        },
        _ => false,
    }
}

/// Windows: replaces the VastDeck firewall rule with one for `port`, or just
/// removes it (None). Changing the firewall needs administrator rights, so Windows
/// shows its own permission prompt. The result is judged by looking at the rule
/// afterwards, not only by the exit code.
#[cfg(windows)]
#[cfg(feature = "desktop")]
fn fw_rule_set(app: &AppHandle, port: Option<u16>) -> Result<(), String> {
    fw_named_set(app, FW_RULE, port)
}

/// The same, for the rule called `name` (the chat on this PC has its own,
/// VastDeck-localchat-LAN, so the two can be shared at once).
#[cfg(windows)]
#[cfg(feature = "desktop")]
pub(crate) fn fw_named_set(app: &AppHandle, name: &str, port: Option<u16>) -> Result<(), String> {
    // Always remove the old rule first, so there is never more than one.
    let mut line = format!("/c netsh advfirewall firewall delete rule name={name}");
    if let Some(p) = port {
        line.push_str(&format!(
            " & netsh advfirewall firewall add rule name={name} dir=in action=allow protocol=TCP localport={p} remoteip=localsubnet profile=any"
        ));
    }
    // Exit code: 2 = the permission prompt was declined (Start-Process then fails),
    // 3 = no result could be read, anything else = what netsh itself reported.
    let ps = format!(
        "try {{ $p = Start-Process cmd -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop -ArgumentList '{line}'; \
         if ($null -eq $p.ExitCode) {{ exit 3 }}; exit $p.ExitCode }} catch {{ exit 2 }}"
    );
    let code = quiet(Command::new("powershell").args(["-NoProfile", "-Command", &ps]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("Could not start the Windows Firewall command: {e}"))?
        .code();
    let declined = if code == Some(2) { " (the permission prompt was declined)" } else { "" };
    match port {
        Some(p) => {
            if fw_named_present(name, Some(p)) || code == Some(0) {
                log(app, false, format!("firewall rule {name} is in place for port {p}"));
                Ok(())
            } else {
                log(app, false, format!("firewall rule was not added (exit {code:?})"));
                Err(format!("Windows did not add the firewall rule for port {p}{declined}."))
            }
        }
        None => {
            if fw_named_present(name, None) {
                log(app, false, format!("firewall rule was not removed (exit {code:?})"));
                Err(format!(
                    "The Windows Firewall rule \"{name}\" is still there{declined}. Switch the sharing on and off again to retry, or delete it under Windows Defender Firewall > Advanced settings > Inbound Rules."
                ))
            } else {
                log(app, false, format!("firewall rule {name} removed"));
                Ok(())
            }
        }
    }
}

/// Makes sure this PC's firewall lets the local network reach `port`, asking for
/// permission only when the rule is not there yet. Called before ssh listens on the
/// network. On systems other than Windows VastDeck manages no firewall.
#[cfg(windows)]
#[cfg(feature = "desktop")]
fn allow_lan_port(app: &AppHandle, port: u16) -> Result<(), String> {
    if fw_rule_present(Some(port)) {
        return Ok(());
    }
    say(app, format!("Asking Windows to let your local network reach port {port}. A permission prompt will appear…"));
    fw_rule_set(app, Some(port))
}

#[cfg(not(windows))]
#[cfg(feature = "desktop")]
fn allow_lan_port(_app: &AppHandle, _port: u16) -> Result<(), String> {
    Ok(())
}

/// The chat on this PC shared with the local network: its own rule (localchat.rs),
/// added before Open WebUI listens there, or removed (None). No-ops elsewhere.
#[cfg(feature = "desktop")]
pub(crate) fn local_chat_rule(app: &AppHandle, port: Option<u16>) -> Result<(), String> {
    #[cfg(windows)]
    {
        const NAME: &str = "VastDeck-localchat-LAN";
        match port {
            Some(p) if fw_named_present(NAME, Some(p)) => Ok(()),
            None if !fw_named_present(NAME, None) => Ok(()),
            _ => {
                say(app, if port.is_some() { "Asking Windows to let your local network reach the chat on this PC. A permission prompt will appear…".to_string() }
                         else { "Removing the Windows Firewall rule for the chat on this PC. A permission prompt will appear…".to_string() });
                fw_named_set(app, NAME, port)
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, port);
        Ok(())
    }
}

/// Removes the firewall rule that sharing the chat added (Windows only). Returns
/// true when there was a rule and it is gone now, false when there was none.
#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(feature = "desktop")]
pub async fn lan_rule_remove(app: AppHandle) -> Result<bool, String> {
    blocking(move || {
        #[cfg(windows)]
        {
            if !fw_rule_present(None) {
                return Ok(false);
            }
            say(&app, "Removing the Windows Firewall rule for the shared chat port. A permission prompt will appear…".to_string());
            fw_rule_set(&app, None)?;
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            let _ = &app;
            Ok(false)
        }
    })
    .await
}

/// Ends the tunnel and every running remote script. Called when the app exits.
#[cfg(feature = "desktop")]
pub fn kill_all(app: &AppHandle) {
    stop_tunnel(app, false);
    crate::cloudflare::stop_for_exit(app);
    let state = app.state::<AppState>();
    let jobs: Vec<Arc<Mutex<std::process::Child>>> =
        state.jobs.lock().map(|j| j.values().cloned().collect()).unwrap_or_default();
    for child in jobs {
        if let Ok(mut c) = child.lock() {
            let _ = c.kill();
        };
    }
}
