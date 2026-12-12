//! What the terminal for the chat shares between the desktop app (terminal.rs) and the
//! Android module (termux.rs): its settings, the script that runs Open Terminal, and
//! putting it into Open WebUI's machines.

use crate::basics::{settings_read, settings_write, webui_req};
use crate::host::AppHandle;
use crate::log;
use serde_json::{json, Value};

/// Open WebUI's id for VastDeck's machine, so applying again replaces it.
pub(crate) const MACHINE_ID: &str = "vastdeck-terminal";

/// Ports tried on 127.0.0.1, the first free one used.
pub(crate) const PORTS: std::ops::RangeInclusive<u16> = 47218..=47228;

/// In WSL2 and on Linux and macOS: the key file, in the home of the user Open Terminal
/// runs as, and the file with the process id of the server VastDeck started.
pub(crate) const KEY_FILE: &str = "$HOME/.config/vastdeck/open-terminal.key";

pub(crate) const PID_FILE: &str = "$HOME/.config/vastdeck/open-terminal.pid";

/// The value of a `NAME=value` line a script printed.
pub(crate) fn field(out: &str, name: &str) -> String {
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
pub(crate) fn server_script(port: u16, start_dir: &str, note: &str) -> String {
    let mut start = if start_dir.is_empty() { String::new() } else { format!("export OPEN_TERMINAL_START_DIR='{start_dir}'\n") };
    // What the model is told with each command: the tools VastDeck found installed.
    if !note.is_empty() {
        start.push_str(&format!("export OPEN_TERMINAL_EXECUTE_DESCRIPTION='{}'\n", note.replace('\'', "")));
    }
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
pub(crate) const INSTALL: &str = r#"set -e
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

/// What is set (settings.json, "terminal"): the key (never answered), the port last
/// used, where it runs, the folder to start in, whether to start with VastDeck and give
/// it to the chat when applying, the version Set up found in each place (and WSL2's
/// distribution), and whether it is in Open WebUI's machines, with which port.
pub(crate) fn saved(app: &AppHandle) -> Value {
    Some(settings_read(app)["terminal"].clone()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

pub(crate) fn save(app: &AppHandle, t: Value) -> Result<(), String> {
    let mut s = settings_read(app);
    s["terminal"] = t;
    settings_write(app, &s)
}

/// A port free on this PC's 127.0.0.1 (on Windows, WSL2 answers there too): the one
/// used before first, so the chat's machine keeps its address.
pub(crate) fn free_port(before: Option<u16>) -> Result<u16, String> {
    before.filter(|p| PORTS.contains(p)).into_iter().chain(PORTS)
        .find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
        .ok_or_else(|| "No free port for Open Terminal (47218 to 47228 are all taken).".to_string())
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
pub(crate) fn noted(app: &AppHandle, port: Option<u16>, place: &str) -> Result<(), String> {
    let mut t = saved(app);
    t["added"] = json!(port.is_some());
    t["addedPort"] = json!(port);
    t["addedIn"] = json!(port.map(|_| place));
    save(app, t)
}

/// The terminal's key, made once (`vdt_` and 48 hex digits) and kept in `t`.
pub(crate) fn key_of(t: &mut Value) -> Result<String, String> {
    if let Some(k) = t["key"].as_str().filter(|k| k.len() >= 32) {
        return Ok(k.to_string());
    }
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).map_err(|e| format!("Could not make a random value: {e}"))?;
    let k = format!("vdt_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
    t["key"] = json!(k);
    Ok(k)
}

/// Open WebUI's machines as read: where they are kept, under which name, and the list.
pub(crate) struct Machines {
    path: &'static str,
    name: &'static str,
    list: Vec<Value>,
}

/// Reads Open WebUI's machines (admins only). None: this Open WebUI has none, and
/// nothing was to be added (`on` false).
pub(crate) fn machines_read(app: &AppHandle, port: u16, token: &str, on: bool) -> Result<Option<Machines>, String> {
    // Open WebUI 0.13 and later call them machines; 0.12 called them terminal servers.
    let (mut path, mut name) = ("/api/v1/configs/machines", "MACHINE_CONNECTIONS");
    let (mut code, mut cur) = webui_req(app, port, "GET", path, Some(token), None)?;
    if code == 404 || code == 405 {
        (path, name) = ("/api/v1/configs/terminal_servers", "TERMINAL_SERVER_CONNECTIONS");
        (code, cur) = webui_req(app, port, "GET", path, Some(token), None)?;
    }
    match code {
        200 => Ok(Some(Machines { path, name, list: cur[name].as_array().cloned().unwrap_or_default() })),
        401 | 403 => Err("Adding the terminal needs an admin account in Open WebUI.".into()),
        404 | 405 if on => Err("This Open WebUI has no Open Terminal support. Update Open WebUI.".into()),
        404 | 405 => Ok(None),
        _ => Err(format!("Could not read Open WebUI's machines ({code}).")),
    }
}

/// Puts the terminal on `tport` into the machines under `shown`, or takes VastDeck's out
/// (None), and writes the list back when it changed. Answers whether it did. The entry
/// has no access grants, so only Open WebUI's admins can use it.
pub(crate) fn machines_write(app: &AppHandle, port: u16, token: &str, m: Machines, tport: Option<u16>, shown: &str) -> Result<bool, String> {
    let key = saved(app)["key"].as_str().unwrap_or("").to_string();
    let conn = tport.map(|p| json!({ "id": MACHINE_ID, "name": shown, "enabled": true, "url": format!("http://127.0.0.1:{p}"),
                                     "path": "/openapi.json", "key": key, "auth_type": "bearer" }));
    let (list, changed) = machines_with(&m.list, conn);
    if changed {
        let (code, _) = webui_req(app, port, "POST", m.path, Some(token), Some(json!({ m.name: list })))?;
        if code != 200 {
            return Err(format!("Open WebUI refused the machines ({code})."));
        }
        log(app, false, if tport.is_some() { "terminal: given to the chat on this device" } else { "terminal: taken out of the chat on this device" });
    }
    Ok(changed)
}

// ---------- Termux (the Android module) ----------

#[cfg(any(feature = "cli", test))]
pub(crate) use termux_parts::*;
#[cfg(any(feature = "cli", test))]
mod termux_parts {
    use super::INSTALL;

    /// A proot-distro distribution's name, as its folder is called.
    pub(crate) fn distro_ok(d: &str) -> bool {
        !d.is_empty() && d.len() <= 40 && d.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(c)) && !d.starts_with(['.', '-'])
    }

    /// Whether Termux's settings (termux.properties) let other apps run commands in it.
    pub(crate) fn props_allow(text: &str) -> bool {
        text.lines().rev().filter_map(|l| l.trim().strip_prefix("allow-external-apps")).filter_map(|r| r.trim_start().strip_prefix(['=', ':']))
            .next().is_some_and(|v| v.trim() == "true")
    }

    /// Termux's settings with allow-external-apps turned on: a line that sets it otherwise
    /// is replaced, else one is added. None: it is on already.
    pub(crate) fn props_allowing(text: &str) -> Option<String> {
        if props_allow(text) {
            return None;
        }
        let sets = |l: &str| l.trim().strip_prefix("allow-external-apps").is_some_and(|r| r.trim_start().starts_with(['=', ':']));
        let mut lines: Vec<&str> = text.lines().filter(|l| !sets(l)).collect();
        lines.push("allow-external-apps = true");
        Some(lines.join("\n") + "\n")
    }

    /// The head of every script Termux runs for VastDeck: Termux's own folders, VastDeck's
    /// folder in Termux's home (`W`), and a note that it ran (`ack`).
    pub(crate) fn termux_head(prefix: &str, home: &str, distro: &str) -> String {
        format!("#!{prefix}/bin/bash\nexport PREFIX='{prefix}' HOME='{home}' PATH=\"{prefix}/bin:$PATH\"\nW=\"$HOME/.vastdeck\"; D='{distro}'\n: > \"$W/ack\"\n")
    }

    /// Run by Termux: installs proot-distro and the distribution when they are missing,
    /// then Open Terminal in it (install.sh). Its output goes to setup.log, its exit code
    /// to setup.exit.
    pub(crate) fn termux_setup(prefix: &str, home: &str, distro: &str) -> String {
        termux_head(prefix, home, distro) + r#"exec > "$W/setup.log" 2>&1
trap 'echo $? > "$W/setup.exit"' EXIT
set -e
if ! command -v proot-distro >/dev/null 2>&1; then echo "== Installing proot-distro in Termux =="; pkg install -y proot-distro; fi
if [ ! -d "$PREFIX/var/lib/proot-distro/installed-rootfs/$D" ]; then echo "== Installing $D (a few hundred MB) =="; proot-distro install "$D"; fi
proot-distro login "$D" -- bash -l -s < "$W/install.sh"
"#
    }

    /// Run inside the distribution (as its root, which is Termux's user): curl first when
    /// neither it nor wget is there, then the same install as on a PC.
    pub(crate) fn termux_install() -> String {
        format!("export UV_LINK_MODE=copy\nif ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then\n  \
                 echo \"== Installing curl ==\"; apt-get update && apt-get install -y curl ca-certificates\nfi\n{INSTALL}")
    }

    /// Run by Termux: hands the key to the distribution (a file only its user reads), then
    /// runs Open Terminal there (server.sh). Output to server.log, exit code to server.exit.
    pub(crate) fn termux_start(prefix: &str, home: &str, distro: &str) -> String {
        termux_head(prefix, home, distro) + r#"exec >> "$W/server.log" 2>&1
proot-distro login "$D" -- sh -c 'umask 077; mkdir -p "$HOME/.config/vastdeck" && cat > "$HOME/.config/vastdeck/open-terminal.key"' < "$W/key" &&
  proot-distro login "$D" -- bash -l -s < "$W/server.sh"
echo $? > "$W/server.exit"
"#
    }

    /// Run by Termux: runs tools-in.sh (devtools.rs) in the distribution. Output to
    /// tools.log, exit code to tools.exit.
    pub(crate) fn termux_tools(prefix: &str, home: &str, distro: &str) -> String {
        termux_head(prefix, home, distro) + r#"exec > "$W/tools.log" 2>&1
proot-distro login "$D" -- bash -l -s < "$W/tools-in.sh"
echo $? > "$W/tools.exit"
"#
    }

    /// What `am` gets to have Termux run a script in the background (its RUN_COMMAND).
    pub(crate) fn termux_am(script: &str) -> Vec<String> {
        ["start-foreground-service", "--user", "0", "-n", "com.termux/com.termux.app.RunCommandService", "-a", "com.termux.RUN_COMMAND",
         "--es", "com.termux.RUN_COMMAND_PATH", script, "--ez", "com.termux.RUN_COMMAND_BACKGROUND", "true"].iter().map(|s| s.to_string()).collect()
    }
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
        let s = server_script(47218, "~/projects", "");
        assert!(s.contains("exec open-terminal run --host 127.0.0.1 --port 47218"));
        assert!(s.contains("OPEN_TERMINAL_API_KEY_FILE=\"$HOME/.config/vastdeck/open-terminal.key\""));
        assert!(s.contains("export OPEN_TERMINAL_START_DIR='~/projects'"));
        assert!(s.contains("OPEN_TERMINAL_ENABLE_DESKTOP=false OPEN_TERMINAL_ENABLE_BROWSER=false"));
        assert!(s.contains("--cors-allowed-origins http://127.0.0.1:47218") && s.contains("unset OPEN_TERMINAL_API_KEY\n"));
        assert!(s.find("cd \"$HOME\" || exit 1\n").unwrap() < s.find("exec open-terminal").unwrap());
        assert!(s.find("echo $$ > \"$HOME/.config/vastdeck/open-terminal.pid\"").unwrap() < s.find("exec open-terminal").unwrap());
        assert!(!server_script(47218, "", "").contains("START_DIR") && !s.contains("EXECUTE_DESCRIPTION"));
        assert!(server_script(47218, "", "git is here").contains("export OPEN_TERMINAL_EXECUTE_DESCRIPTION='git is here'\n"));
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

    #[test]
    fn termux_settings_are_read_and_changed_with_care() {
        assert!(props_allow("allow-external-apps = true\n") && props_allow("  allow-external-apps=true") && props_allow("allow-external-apps: true"));
        assert!(!props_allow("") && !props_allow("# allow-external-apps = true") && !props_allow("allow-external-apps = false"));
        assert!(!props_allow("allow-external-apps = true\nallow-external-apps = false"), "the last one counts");
        assert_eq!(props_allowing("allow-external-apps = true\n"), None);
        assert_eq!(props_allowing("").unwrap(), "allow-external-apps = true\n");
        assert_eq!(props_allowing("# allow-external-apps = true\nextra-keys = []\nallow-external-apps = false\n").unwrap(),
                   "# allow-external-apps = true\nextra-keys = []\nallow-external-apps = true\n");
        for ok in ["ubuntu", "debian", "ubuntu-24.04", "arch_2"] {
            assert!(distro_ok(ok), "{ok}");
        }
        for bad in ["", "..", "a/b", "Ubuntu", "a b", "-x", "$(id)", "a'b"] {
            assert!(!distro_ok(bad), "{bad}");
        }
    }

    #[test]
    fn termux_runs_it_as_its_own_user_in_the_distribution() {
        let t = termux_tools("/p", "/h", "ubuntu");
        assert!(t.contains("proot-distro login \"$D\" -- bash -l -s < \"$W/tools-in.sh\"") && t.contains("echo $? > \"$W/tools.exit\""));
        let (p, h) = ("/data/data/com.termux/files/usr", "/data/data/com.termux/files/home");
        let s = termux_start(p, h, "ubuntu");
        assert!(s.starts_with("#!/data/data/com.termux/files/usr/bin/bash\n") && s.contains("D='ubuntu'") && s.contains(": > \"$W/ack\""));
        assert!(s.contains("< \"$W/key\"") && s.contains("proot-distro login \"$D\" -- bash -l -s < \"$W/server.sh\"") && s.trim_end().ends_with("echo $? > \"$W/server.exit\""));
        let s = termux_setup(p, h, "debian");
        assert!(s.contains("pkg install -y proot-distro") && s.contains("proot-distro install \"$D\"") && s.contains("trap 'echo $? > \"$W/setup.exit\"' EXIT"));
        assert!(termux_install().contains("apt-get install -y curl ca-certificates") && termux_install().contains("uv tool install --upgrade --python 3.12 open-terminal"));
        let a = termux_am("/data/data/com.termux/files/home/.vastdeck/start.sh");
        assert_eq!(a[0], "start-foreground-service");
        assert!(a.contains(&"com.termux/com.termux.app.RunCommandService".to_string()) && a.windows(2).any(|w| w[0] == "com.termux.RUN_COMMAND_BACKGROUND" && w[1] == "true"));
        // Nothing in what `am` gets holds a comma: am would split it there.
        assert!(a.iter().all(|x| !x.contains(',')));
    }
}
