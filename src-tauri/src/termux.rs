//! The terminal for the chat on a phone (the Android module): Open WebUI's Open
//! Terminal in a Linux distribution inside Termux (proot-distro), the way the desktop
//! app runs it in WSL2. The module runs as root, but Open Terminal must not: it runs
//! as Termux's own user. So the module never runs it itself. It writes small scripts
//! and the key into a folder of its own in Termux's home (`~/.vastdeck`, owned by
//! Termux's user), and asks Termux to run them with Termux's RUN_COMMAND, which needs
//! `allow-external-apps = true` in Termux's settings (Set up turns it on). Termux's own
//! service keeps Open Terminal running. What the scripts print and how they ended is
//! read back from that folder.
//!
//! Each call of the module's program is one short run, so nothing is kept in memory:
//! whether Open Terminal runs is asked of its /health on the port in settings.json.

use crate::host::AppHandle;
use crate::log;
use crate::terminal_core::*;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Termux's files folder (VASTDECK_TERMUX stands in for it in tests).
fn files() -> PathBuf {
    std::env::var_os("VASTDECK_TERMUX").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/data/data/com.termux/files"))
}
fn prefix() -> PathBuf {
    files().join("usr")
}
fn home() -> PathBuf {
    files().join("home")
}
/// VastDeck's folder in Termux's home.
fn work() -> PathBuf {
    home().join(".vastdeck")
}
fn rootfs(distro: &str) -> PathBuf {
    prefix().join("var/lib/proot-distro/installed-rootfs").join(distro)
}
fn props_file() -> PathBuf {
    home().join(".termux/termux.properties")
}

/// The distributions proot-distro has installed.
fn distros() -> Vec<String> {
    let mut d: Vec<String> = std::fs::read_dir(prefix().join("var/lib/proot-distro/installed-rootfs")).into_iter().flatten().flatten()
        .filter(|e| e.path().is_dir()).filter_map(|e| e.file_name().into_string().ok()).filter(|n| distro_ok(n)).collect();
    d.sort();
    d
}

/// The distribution to use: the one chosen while it is installed, else Ubuntu or
/// Debian when there, else the first, else Ubuntu (which Set up then installs).
fn distro_of(t: &Value, have: &[String]) -> String {
    let has = |n: &str| have.iter().any(|d| d == n);
    if let Some(d) = t["distro"].as_str().filter(|d| distro_ok(d) && (has(d) || have.is_empty())) {
        return d.to_string();
    }
    ["ubuntu", "debian"].iter().find(|d| has(d)).map(|d| d.to_string()).or_else(|| have.first().cloned()).unwrap_or_else(|| "ubuntu".into())
}

fn shown(distro: &str) -> String {
    let mut c = distro.chars();
    let name = c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
    format!("This phone ({name} in Termux)")
}

fn client(ms: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_millis(ms)).build().map_err(|e| e.to_string())
}

/// Whether Open Terminal answers on the port VastDeck started it on.
fn running(t: &Value) -> Option<u16> {
    if !t["wanted"].as_bool().unwrap_or(false) {
        return None;
    }
    let port = t["port"].as_u64().and_then(|p| u16::try_from(p).ok())?;
    client(500).ok()?.get(format!("http://127.0.0.1:{port}/health")).send().ok().filter(|r| r.status().is_success()).map(|_| port)
}

fn status(app: &AppHandle) -> Value {
    let t = saved(app);
    let have = distros();
    let distro = distro_of(&t, &have);
    let run = running(&t);
    let termux = prefix().join("bin/bash").exists();
    json!({
        "place": "termux", "places": [], "distros": have, "distro": distro,
        "termux": termux, "allowed": props_allow(&std::fs::read_to_string(props_file()).unwrap_or_default()),
        "running": run.is_some(), "port": run, "runningIn": run.map(|_| "termux"),
        "version": t["versions"]["termux"][&distro].as_str().unwrap_or(""),
        "startDir": t["startDir"].as_str().unwrap_or(""), "autostart": t["autostart"].as_bool().unwrap_or(false),
        "chat": t["chat"].as_bool().unwrap_or(false), "added": t["added"].as_bool().unwrap_or(false), "addedPort": t["addedPort"].as_u64(),
        "addedIn": t["addedIn"].as_str(),
    })
}

pub async fn terminal_status(app: AppHandle) -> Result<Value, String> {
    Ok(status(&app))
}

/// Keeps the choices made on the page. Another distribution stops the one that runs.
pub async fn terminal_settings(app: AppHandle, distro: Option<String>, start_dir: String, autostart: bool, chat: bool) -> Result<Value, String> {
    let d = start_dir.trim().to_string();
    if !start_dir_ok(&d) {
        return Err("The folder to start in is ~ or a folder in it, like ~/projects.".into());
    }
    let mut t = saved(&app);
    let before = distro_of(&t, &distros());
    if let Some(n) = distro {
        if !distro_ok(&n) {
            return Err("That is not the name of a distribution.".into());
        }
        t["distro"] = json!(n);
    }
    t["startDir"] = json!(d);
    t["autostart"] = json!(autostart);
    t["chat"] = json!(chat);
    let moved = distro_of(&t, &distros()) != before;
    save(&app, t)?;
    if moved {
        stop(&app);
    }
    Ok(status(&app))
}

/// Gives a file or folder VastDeck made in Termux's home to Termux's user, with the
/// label Termux's own files have (so Termux can read and write it).
fn hand_over(p: &Path) {
    use std::os::unix::fs::MetadataExt;
    let Ok(m) = std::fs::metadata(home()) else { return };
    let _ = std::os::unix::fs::chown(p, Some(m.uid()), Some(m.gid()));
    // Android only; elsewhere (tests) these fail quietly.
    let ctx = Command::new("stat").args(["-c", "%C"]).arg(home()).stderr(Stdio::null()).output().ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|c| c.contains(':'));
    if let Some(c) = ctx {
        let _ = Command::new("chcon").arg(&c).arg(p).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// Writes a file into Termux's home for Termux's user (`mode`: 0o700 a script, 0o600 the key).
fn put(p: &Path, text: &str, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(dir) = p.parent() {
        if !dir.exists() {
            std::fs::create_dir_all(dir).map_err(|e| format!("Could not make {}: {e}", dir.display()))?;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            hand_over(dir);
        }
    }
    std::fs::write(p, text).map_err(|e| format!("Could not write {}: {e}", p.display()))?;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
    hand_over(p);
    Ok(())
}

fn need_termux() -> Result<(), String> {
    if prefix().join("bin/bash").exists() {
        Ok(())
    } else {
        Err("Termux is not installed. Install it from F-Droid or GitHub, open it once, then press Set up.".into())
    }
}

/// Turns on Termux's allow-external-apps, keeping the rest of its settings. Answers
/// whether it had to be changed.
fn allow(app: &AppHandle) -> Result<bool, String> {
    let p = props_file();
    let Some(text) = props_allowing(&std::fs::read_to_string(&p).unwrap_or_default()) else { return Ok(false) };
    put(&p, &text, 0o600)?;
    log(app, false, "terminal: turned on allow-external-apps in Termux's settings");
    Ok(true)
}

/// Asks Termux to run a script of VastDeck's folder, and waits until Termux has begun.
fn ask_termux(app: &AppHandle, script: &str) -> Result<(), String> {
    let ack = work().join("ack");
    let _ = std::fs::remove_file(&ack);
    let path = work().join(script);
    let out = Command::new("am").args(termux_am(&path.to_string_lossy())).stdin(Stdio::null()).output()
        .map_err(|e| format!("Could not ask Termux (am): {e}"))?;
    let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if !out.status.success() || said.contains("Error") {
        log(app, true, format!("terminal: am said: {}", said.trim().chars().take(300).collect::<String>()));
        return Err("Android did not pass the request to Termux. See the Log tab (Diagnostic).".into());
    }
    let t0 = Instant::now();
    while !ack.exists() {
        if t0.elapsed() > Duration::from_secs(20) {
            return Err("Termux did not run it. Termux reads its allow-external-apps setting when it starts: close Termux (Exit in its notification), \
                        open it again, and try once more. Closing Termux stops what runs in it, an Open WebUI there too.".into());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

fn tail(p: &Path, n: usize) -> String {
    let text = std::fs::read_to_string(p).unwrap_or_default();
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty() && !l.starts_with("VD_")).collect();
    lines[lines.len().saturating_sub(n)..].iter().map(|l| crate::util::strip_ansi(l)).collect::<Vec<_>>().join("\n")
}

/// The number a script left in a file when it ended.
fn exit_of(p: &Path) -> Option<i32> {
    std::fs::read_to_string(p).ok().and_then(|s| s.trim().parse().ok())
}

/// Installs or updates Open Terminal in the distribution (and proot-distro and the
/// distribution when they are missing). Termux does the work; this waits for it.
pub async fn terminal_install(app: AppHandle) -> Result<Value, String> {
    need_termux()?;
    let mut t = saved(&app);
    let distro = distro_of(&t, &distros());
    allow(&app)?;
    let (p, h, w) = (prefix(), home(), work());
    let (p, h) = (p.to_string_lossy(), h.to_string_lossy());
    put(&w.join("install.sh"), &termux_install(), 0o700)?;
    put(&w.join("setup.sh"), &termux_setup(&p, &h, &distro), 0o700)?;
    let done = w.join("setup.exit");
    let _ = std::fs::remove_file(&done);
    log(&app, false, format!("terminal: installing Open Terminal in {distro} (Termux)"));
    ask_termux(&app, "setup.sh")?;
    let t0 = Instant::now();
    let code = loop {
        if let Some(c) = exit_of(&done) {
            break c;
        }
        if t0.elapsed() > Duration::from_secs(40 * 60) {
            return Err("The install took longer than 40 minutes. It may still run in Termux: see ~/.vastdeck/setup.log there.".into());
        }
        std::thread::sleep(Duration::from_secs(1));
    };
    let out = std::fs::read_to_string(w.join("setup.log")).unwrap_or_default();
    let last = tail(&w.join("setup.log"), 12);
    if code != 0 {
        let need = field(&out, "VD_NEED");
        return Err(if need.is_empty() { format!("The install stopped (exit {code}):\n{last}") } else { format!("The install needs {need} in {distro}.") });
    }
    let version = version_of(&field(&out, "VD_VERSION"));
    t["versions"]["termux"][&distro] = json!(version);
    t["distro"] = json!(distro);
    save(&app, t)?;
    log(&app, false, format!("terminal: Open Terminal {version} installed"));
    Ok(json!({ "version": version, "out": last, "status": status(&app) }))
}

/// Has Termux run a script in the distribution and waits for it. Answers what it printed.
fn in_distro(app: &AppHandle, script: &str, limit: Duration) -> Result<String, String> {
    need_termux()?;
    let distro = distro_of(&saved(app), &distros());
    if !rootfs(&distro).exists() {
        return Err("Press Set up first: the Linux distribution is not installed in Termux yet.".into());
    }
    allow(app)?;
    let (p, h, w) = (prefix(), home(), work());
    put(&w.join("tools-in.sh"), script, 0o700)?;
    put(&w.join("tools.sh"), &termux_tools(&p.to_string_lossy(), &h.to_string_lossy(), &distro), 0o700)?;
    let done = w.join("tools.exit");
    let _ = std::fs::remove_file(&done);
    ask_termux(app, "tools.sh")?;
    let t0 = Instant::now();
    while exit_of(&done).is_none() {
        if t0.elapsed() > limit {
            return Err(format!("It took longer than {} minutes. It may still run in Termux: see ~/.vastdeck/tools.log there.", limit.as_secs() / 60));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(std::fs::read_to_string(w.join("tools.log")).unwrap_or_default())
}

/// Tools for programming and reverse engineering in the distribution (devtools.rs), with
/// its apt: "list" (from the last check), "check" or "install". Termux does the work.
pub async fn terminal_tools(app: AppHandle, action: String, ids: Vec<String>) -> Result<Value, String> {
    use crate::devtools::{self, Kind};
    let listed = |app: &AppHandle| {
        let t = saved(app);
        json!({ "packs": devtools::list(Kind::Apt, &t["tools"]["termux"]), "manager": "apt", "place": "termux",
                "opencode": { "plugins": devtools::opencode_list(&t["opencode"]["plugins"]), "model": t["opencode"]["model"]["termux"] } })
    };
    if action == "list" {
        return Ok(listed(&app));
    }
    let update = action == "update";
    let install = action == "install" || update;
    if install && ids.is_empty() {
        return Err("Tick at least one pack.".into());
    }
    devtools::select(&ids)?;
    if install {
        log(&app, false, format!("terminal: installing tools in Termux's distribution: {}", ids.join(", ")));
    }
    let out = in_distro(&app, &if update { devtools::updating(devtools::unix_script(Kind::Apt, &ids)?, false) } else if install { devtools::unix_script(Kind::Apt, &ids)? } else { devtools::check_script() }, Duration::from_secs(60 * 60))?;
    let a = devtools::answer(&out);
    if !a.need.is_empty() {
        return Err(format!("The tools are installed with apt, which is not there: it needs {}. Choose Ubuntu or Debian.", a.need));
    }
    let mut t = saved(&app);
    let before = t["tools"]["termux"].clone();
    t["tools"]["termux"] = devtools::have_json(&a);
    let changed = before != t["tools"]["termux"];
    let runs = running(&t).is_some();
    save(&app, t)?;
    let restarted = changed && runs && start(&app).is_ok();
    let mut v = listed(&app);
    v["ok"] = json!(a.ok);
    v["missing"] = json!(a.missing);
    v["notes"] = json!(a.notes);
    v["restarted"] = json!(restarted);
    v["status"] = status(&app);
    Ok(v)
}

/// Points OpenCode in the distribution at the model behind VastDeck's tunnel on the phone.
pub async fn terminal_opencode(app: AppHandle, port: u16, model: String, context: u64, plugins: Vec<String>) -> Result<Value, String> {
    let out = in_distro(&app, &crate::devtools::opencode_unix(port, &model, context, &plugins)?, Duration::from_secs(120))?;
    let how = field(&out, "VD_CONFIG");
    if how.is_empty() {
        return Err(format!("OpenCode's config could not be written: {}", tail(&work().join("tools.log"), 1)));
    }
    let mut t = saved(&app);
    t["opencode"]["plugins"] = json!(plugins);
    if how == "new" || how == "merged" {
        t["opencode"]["model"]["termux"] = json!(model);
    }
    save(&app, t)?;
    Ok(json!({ "config": how, "reach": field(&out, "VD_REACH") == "1", "place": "termux", "model": model, "port": port }))
}

/// Starts Open Terminal (again, if it runs) and waits until it answers.
fn start(app: &AppHandle) -> Result<u16, String> {
    need_termux()?;
    stop(app);
    let mut t = saved(app);
    let distro = distro_of(&t, &distros());
    if !rootfs(&distro).is_dir() {
        return Err(format!("{distro} is not installed in Termux: press Set up."));
    }
    let key = key_of(&mut t)?;
    let start_dir = t["startDir"].as_str().unwrap_or("").to_string();
    if !start_dir_ok(&start_dir) {
        return Err("The folder to start in is ~ or a folder in it, like ~/projects.".into());
    }
    allow(app)?;
    let port = free_port(t["port"].as_u64().and_then(|p| u16::try_from(p).ok()))?;
    let (p, h, w) = (prefix(), home(), work());
    put(&w.join("key"), &key, 0o600)?;
    put(&w.join("server.sh"), &server_script(port, &start_dir, &crate::devtools::note(&t["tools"]["termux"], false)), 0o700)?;
    put(&w.join("start.sh"), &termux_start(&p.to_string_lossy(), &h.to_string_lossy(), &distro), 0o700)?;
    let (ended, logf) = (w.join("server.exit"), w.join("server.log"));
    let _ = std::fs::remove_file(&ended);
    let _ = std::fs::remove_file(&logf);
    t["port"] = json!(port);
    t["wanted"] = json!(true);
    t["ranIn"] = json!(distro);
    save(app, t)?;
    if let Err(e) = ask_termux(app, "start.sh") {
        unwant(app);
        return Err(e);
    }
    let http = client(3000)?;
    let t0 = Instant::now();
    loop {
        if let Some(code) = exit_of(&ended) {
            unwant(app);
            log(app, true, format!("terminal: {}", tail(&logf, 8)));
            if code == 127 {
                let mut t = saved(app);
                t["versions"]["termux"][&distro] = json!("");
                save(app, t)?;
                return Err(format!("Open Terminal is not installed in {distro}: press Set up."));
            }
            return Err(format!("Open Terminal stopped at once (exit {code}). See the Log tab (Diagnostic)."));
        }
        if http.get(format!("http://127.0.0.1:{port}/health")).send().is_ok_and(|r| r.status().is_success()) {
            break;
        }
        // proot is slow, and a phone more so.
        if t0.elapsed() > Duration::from_secs(180) {
            stop(app);
            return Err("Open Terminal did not answer within 3 minutes. See ~/.vastdeck/server.log in Termux.".into());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    log(app, false, format!("terminal: Open Terminal runs on 127.0.0.1:{port} ({distro} in Termux)"));
    Ok(port)
}

fn unwant(app: &AppHandle) {
    let mut t = saved(app);
    t["wanted"] = json!(false);
    let _ = save(app, t);
}

/// Stops Open Terminal: the process it noted in the distribution, if that still is
/// Open Terminal. (Its process ids are the phone's own: proot makes no others.)
pub fn stop(app: &AppHandle) {
    let t = saved(app);
    let was = t["wanted"].as_bool().unwrap_or(false);
    let distro = t["ranIn"].as_str().filter(|d| distro_ok(d)).map(str::to_string).unwrap_or_else(|| distro_of(&t, &distros()));
    let pid_file = rootfs(&distro).join("root/.config/vastdeck/open-terminal.pid");
    if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|p| p.trim().parse::<i32>().ok()).filter(|p| *p > 1) {
        let cmd = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        if String::from_utf8_lossy(&cmd).contains("open-terminal") {
            // SAFETY: kill only sends a signal.
            unsafe { libc::kill(pid, libc::SIGTERM) };
            let t0 = Instant::now();
            while Path::new(&format!("/proc/{pid}")).exists() && t0.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        let _ = std::fs::remove_file(&pid_file);
    }
    if was {
        unwant(app);
        log(app, false, "terminal: Open Terminal stopped");
    }
}

pub async fn terminal_start(app: AppHandle) -> Result<Value, String> {
    start(&app)?;
    Ok(status(&app))
}

pub async fn terminal_stop(app: AppHandle) -> Result<Value, String> {
    stop(&app);
    Ok(status(&app))
}

/// When the phone has started: starts the terminal when that is chosen.
pub fn autostart(app: &AppHandle) {
    if saved(app)["autostart"].as_bool().unwrap_or(false) {
        if let Err(e) = start(app) {
            log(app, false, format!("terminal: not started with the phone: {e}"));
        }
    }
}

/// Puts the terminal into the Open WebUI on this phone as a machine (`on`), or takes
/// VastDeck's out.
pub async fn webui_terminal(app: AppHandle, port: u16, token: String, on: bool) -> Result<Value, String> {
    let Some(m) = machines_read(&app, port, &token, on)? else {
        noted(&app, None, "termux")?;
        return Ok(json!({ "on": false, "changed": false }));
    };
    // Started only once Open WebUI can take it.
    let tport = if on {
        Some(match running(&saved(&app)) {
            Some(p) => p,
            None => start(&app)?,
        })
    } else {
        None
    };
    let name = shown(&distro_of(&saved(&app), &distros()));
    let changed = machines_write(&app, port, &token, m, tport, &name)?;
    noted(&app, tport, "termux")?;
    Ok(json!({ "on": on, "changed": changed, "name": name, "port": tport }))
}
