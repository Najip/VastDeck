//! Tools for the chat's terminal, so its model can program and take programs apart:
//! packs of packages (compilers, Python, Node, Android and firmware tools, Ghidra and
//! more) that VastDeck installs where the terminal runs, with the system's own package
//! manager: apt in WSL2, on Linux and in Termux's distribution, Homebrew on a Mac,
//! winget in Windows. This file only makes the scripts and reads their answers (tested
//! here); terminal.rs and termux.rs run them.
//!
//! A script says what happened in lines of its own: `VD_OK=<pack>` (installed),
//! `VD_MISSING=<package>` (this one could not be installed, the rest went on),
//! `VD_HAVE=<pack>` (the pack's programs are there), `VD_NEED=<what>` (the script
//! cannot start without it) and `VD_SUDO=1` (apt needs a password it cannot type).

#![cfg_attr(not(feature = "desktop"), allow(dead_code))]

use serde_json::{json, Value};

/// The system's package manager.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind {
    Apt,
    Brew,
    Winget,
}

impl Kind {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Kind::Apt => "apt",
            Kind::Brew => "Homebrew",
            Kind::Winget => "winget",
        }
    }
}

pub(crate) struct Pack {
    pub id: &'static str,
    pub name: &'static str,
    pub about: &'static str,
    /// "build" (programming) or "re" (reverse engineering).
    pub group: &'static str,
    /// Ticked at first.
    pub rec: bool,
    /// A big download.
    pub big: bool,
    pub apt: &'static [&'static str],
    pub brew: &'static [&'static str],
    /// Homebrew casks.
    pub cask: &'static [&'static str],
    pub winget: &'static [&'static str],
    /// Python packages for the reversing environment (~/.vastdeck/re-venv).
    pub pip: &'static [&'static str],
    /// Programs that tell the pack is there (all of them), on Linux and a Mac, and in
    /// Windows where they differ (`wcheck`; empty: the same).
    pub check: &'static [&'static str],
    pub wcheck: &'static [&'static str],
}

const NONE: &[&str] = &[];

pub(crate) const PACKS: &[Pack] = &[
    Pack { id: "build", name: "Compilers and build tools", group: "build", rec: true, big: false,
        about: "git, make, cmake, pkg-config and a C/C++ compiler",
        apt: &["build-essential", "cmake", "pkg-config", "git", "make"], brew: &["cmake", "pkg-config", "git"], cask: NONE,
        winget: &["Git.Git", "Kitware.CMake"], pip: NONE, check: &["git", "cmake"], wcheck: NONE },
    Pack { id: "python", name: "Python", group: "build", rec: true, big: false,
        about: "python3, pip, venv and pipx",
        apt: &["python3", "python3-pip", "python3-venv", "pipx"], brew: &["python", "pipx"], cask: NONE,
        winget: &["Python.Python.3.12"], pip: NONE, check: &["python3"], wcheck: &["python"] },
    Pack { id: "node", name: "Node.js", group: "build", rec: true, big: false,
        about: "node and npm",
        apt: &["nodejs", "npm"], brew: &["node"], cask: NONE, winget: &["OpenJS.NodeJS.LTS"], pip: NONE, check: &["node", "npm"], wcheck: NONE },
    Pack { id: "cli", name: "Everyday tools", group: "build", rec: true, big: false,
        about: "curl, wget, unzip, jq, ripgrep, tree",
        apt: &["curl", "wget", "unzip", "zip", "jq", "ripgrep", "tree", "file", "xxd"], brew: &["wget", "jq", "ripgrep", "tree"], cask: NONE,
        winget: &["jqlang.jq", "BurntSushi.ripgrep.MSVC", "7zip.7zip"], pip: NONE, check: &["jq", "rg"], wcheck: NONE },
    Pack { id: "java", name: "Java (JDK)", group: "build", rec: false, big: false,
        about: "a JDK, which Ghidra, jadx and Gradle projects need",
        apt: &["default-jdk-headless"], brew: NONE, cask: NONE, winget: &["Microsoft.OpenJDK.21"], pip: NONE, check: &["javac"], wcheck: NONE },
    Pack { id: "rust", name: "Rust", group: "build", rec: false, big: false,
        about: "rustc and cargo (Windows: rustup)",
        apt: &["rustc", "cargo"], brew: &["rust"], cask: NONE, winget: &["Rustlang.Rustup"], pip: NONE, check: &["rustc", "cargo"], wcheck: &["rustup"] },
    Pack { id: "go", name: "Go", group: "build", rec: false, big: false,
        about: "the Go compiler and tools",
        apt: &["golang-go"], brew: &["go"], cask: NONE, winget: &["GoLang.Go"], pip: NONE, check: &["go"], wcheck: NONE },
    Pack { id: "re-core", name: "Disassemble and debug", group: "re", rec: true, big: false,
        about: "radare2, binutils (objdump, readelf, strings), gdb, strace, ltrace, nasm, patchelf",
        apt: &["binutils", "radare2", "gdb", "ltrace", "strace", "file", "xxd", "nasm", "patchelf"], brew: &["radare2", "binutils", "nasm"], cask: NONE,
        winget: NONE, pip: NONE, check: &["radare2"], wcheck: NONE },
    Pack { id: "re-firmware", name: "Firmware and packers", group: "re", rec: true, big: false,
        about: "binwalk and UPX",
        apt: &["binwalk", "upx-ucl"], brew: &["binwalk", "upx"], cask: NONE, winget: NONE, pip: NONE, check: &["binwalk", "upx"], wcheck: NONE },
    Pack { id: "re-android", name: "Android apps", group: "re", rec: true, big: false,
        about: "apktool, jadx and adb (they need a JDK, which comes with them)",
        apt: &["apktool", "jadx", "adb"], brew: &["apktool", "jadx"], cask: NONE, winget: NONE, pip: NONE, check: &["apktool", "jadx"], wcheck: NONE },
    Pack { id: "re-python", name: "Python reversing libraries", group: "re", rec: true, big: false,
        about: "capstone, keystone, unicorn, pwntools, lief, pefile and frida-tools in their own environment (~/.vastdeck/re-venv)",
        apt: &["python3", "python3-venv"], brew: &["python"], cask: NONE, winget: NONE,
        pip: &["capstone", "keystone-engine", "unicorn", "pwntools", "lief", "pefile", "frida-tools"], check: &["@venv"], wcheck: &["@venv"] },
    Pack { id: "ghidra", name: "Ghidra", group: "re", rec: false, big: true,
        about: "the NSA's reverse engineering suite, with its headless mode (a large download)",
        apt: &["ghidra"], brew: NONE, cask: &["ghidra"], winget: NONE, pip: NONE, check: &["ghidra"], wcheck: NONE },
];

/// The Python environment of the reversing libraries, under the home of the user.
pub(crate) const VENV: &str = "$HOME/.vastdeck/re-venv";

fn packages(p: &Pack, k: Kind) -> &'static [&'static str] {
    match k {
        Kind::Apt => p.apt,
        Kind::Brew => p.brew,
        Kind::Winget => p.winget,
    }
}

/// Whether the pack has anything to install with this package manager.
fn offered(p: &Pack, k: Kind) -> bool {
    !packages(p, k).is_empty() || (k == Kind::Brew && !p.cask.is_empty()) || !p.pip.is_empty() && k != Kind::Winget
}

/// What the page lists for a package manager: each pack, and whether it was there at the
/// last check (`have`).
pub(crate) fn list(k: Kind, have: &Value) -> Value {
    json!(PACKS.iter().filter(|p| offered(p, k) || (k == Kind::Winget && !p.pip.is_empty())).map(|p| json!({
        "id": p.id, "name": p.name, "about": p.about, "group": p.group, "rec": p.rec, "big": p.big,
        "have": have[p.id].as_bool().unwrap_or(false),
    })).collect::<Vec<_>>())
}

/// The packs asked for, in the order of the list, once each. An id that is not in it is an error.
pub(crate) fn select(ids: &[String]) -> Result<Vec<&'static Pack>, String> {
    for i in ids {
        if !PACKS.iter().any(|p| p.id == i) {
            return Err(format!("There is no tool pack called {i}."));
        }
    }
    Ok(PACKS.iter().filter(|p| ids.iter().any(|i| i == p.id)).collect())
}

/// The packages of the packs, one list.
pub(crate) fn package_line(k: Kind, ids: &[String]) -> Result<String, String> {
    let mut v: Vec<&str> = Vec::new();
    for p in select(ids)? {
        for x in packages(p, k) {
            if !v.contains(x) {
                v.push(x);
            }
        }
    }
    Ok(v.join(" "))
}

/// The part that needs the system's package manager: as root (WSL2 starts it with
/// `wsl -u root`; Termux's distribution is root), or with `sudo -n` when it works
/// without a password. A pack whose packages do not all install goes on package by
/// package, and the ones that fail are told.
pub(crate) fn system_script(k: Kind, ids: &[String]) -> Result<String, String> {
    let packs = select(ids)?;
    let mut s = String::new();
    match k {
        Kind::Apt => {
            s.push_str(
                "export DEBIAN_FRONTEND=noninteractive\n\
                 command -v apt-get >/dev/null 2>&1 || { echo 'VD_NEED=apt (Debian or Ubuntu)'; exit 3; }\n\
                 S=''\n\
                 if [ \"$(id -u)\" != 0 ]; then\n  \
                   if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S='sudo -n'; else echo 'VD_SUDO=1'; exit 4; fi\n\
                 fi\n\
                 O='-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold'\n\
                 echo '== Updating the package list =='\n\
                 $S apt-get update -qq </dev/null >/dev/null 2>&1 || true\n\
                 inst() {\n  \
                   n=$1; shift\n  \
                   echo \"== $n ==\"\n  \
                   if $S apt-get $O install -y --no-install-recommends \"$@\" </dev/null >/dev/null 2>&1; then echo \"VD_OK=$n\"; else\n    \
                     for p in \"$@\"; do $S apt-get $O install -y --no-install-recommends \"$p\" </dev/null >/dev/null 2>&1 || echo \"VD_MISSING=$p\"; done\n    \
                     echo \"VD_PARTIAL=$n\"\n  \
                   fi\n\
                 }\n",
            );
            for p in packs.iter().filter(|p| !p.apt.is_empty()) {
                s.push_str(&format!("inst {} {}\n", p.id, p.apt.join(" ")));
            }
        }
        Kind::Brew => {
            s.push_str(
                "command -v brew >/dev/null 2>&1 || { echo 'VD_NEED=Homebrew (brew.sh)'; exit 3; }\n\
                 export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1\n\
                 xcode-select -p >/dev/null 2>&1 || echo 'VD_NOTE=Apple'\"'\"'s command line tools are missing: run xcode-select --install in Terminal.'\n\
                 inst() {\n  \
                   n=$1; k=$2; shift; shift\n  \
                   echo \"== $n ==\"\n  \
                   if brew install $k \"$@\" </dev/null >/dev/null 2>&1; then echo \"VD_OK=$n\"; else\n    \
                     for p in \"$@\"; do brew install $k \"$p\" </dev/null >/dev/null 2>&1 || echo \"VD_MISSING=$p\"; done\n    \
                     echo \"VD_PARTIAL=$n\"\n  \
                   fi\n\
                 }\n",
            );
            for p in &packs {
                if !p.brew.is_empty() {
                    s.push_str(&format!("inst {} '' {}\n", p.id, p.brew.join(" ")));
                }
                if !p.cask.is_empty() {
                    s.push_str(&format!("inst {} --cask {}\n", p.id, p.cask.join(" ")));
                }
            }
        }
        Kind::Winget => return Err("Windows has its own script.".into()),
    }
    Ok(s)
}

/// The part that stays with the person's own user: the reversing libraries in a Python
/// environment of their own (not the system's Python, which refuses packages).
pub(crate) fn user_script(ids: &[String]) -> Result<String, String> {
    let Some(p) = select(ids)?.into_iter().find(|p| p.id == "re-python") else { return Ok(String::new()) };
    let all = p.pip.join(" ");
    Ok(format!(
        "echo '== re-python =='\n\
         if command -v python3 >/dev/null 2>&1 && python3 -m venv \"{VENV}\" >/dev/null 2>&1; then\n  \
           \"{VENV}/bin/pip\" install -q --upgrade pip >/dev/null 2>&1\n  \
           if \"{VENV}/bin/pip\" install -q {all} >/dev/null 2>&1; then echo 'VD_OK=re-python'; else\n    \
             for p in {all}; do \"{VENV}/bin/pip\" install -q \"$p\" >/dev/null 2>&1 || echo \"VD_MISSING=$p\"; done\n    \
             echo 'VD_PARTIAL=re-python'\n  \
           fi\n\
         else echo 'VD_MISSING=python3-venv'; fi\n"
    ))
}

/// Says which packs are there: a `VD_HAVE=<pack>` line for each one whose programs are all found.
pub(crate) fn check_script() -> String {
    let mut s = String::from("export PATH=\"$HOME/.local/bin:$PATH\"\n");
    for p in PACKS {
        let t: Vec<String> = p.check.iter().map(|c| if *c == "@venv" { format!("[ -x \"{VENV}/bin/python\" ]") } else { format!("command -v {c} >/dev/null 2>&1") }).collect();
        s.push_str(&format!("if {}; then echo VD_HAVE={}; fi\n", t.join(" && "), p.id));
    }
    s
}

/// Everything in one script, for where the whole run is the same user: the packages,
/// the Python environment, then the check. In WSL2 the first part runs as root, so
/// these are asked for one by one.
pub(crate) fn unix_script(k: Kind, ids: &[String]) -> Result<String, String> {
    Ok(system_script(k, ids)? + &user_script(ids)? + &check_script())
}

/// For Windows: winget for each package (already installed counts as done), then the
/// Python environment when asked, then the check. PowerShell.
pub(crate) fn windows_script(ids: &[String]) -> Result<String, String> {
    let packs = select(ids)?;
    let mut s = String::from(
        "function Refresh { $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + (Join-Path $HOME '.local\\bin') }\n\
         Refresh\n\
         function Inst($name, $ids) {\n  \
           Write-Output \"== $name ==\"\n  \
           $ok = $true\n  \
           foreach ($i in $ids) {\n    \
             cmd /c \"winget install -e --id $i --accept-package-agreements --accept-source-agreements --silent 2>&1\" | Out-Null\n    \
             $c = $LASTEXITCODE\n    \
             if ($c -ne 0 -and $c -ne -1978335189 -and $c -ne -1978335135) { $ok = $false; Write-Output \"VD_MISSING=$i\" }\n  \
           }\n  \
           if ($ok) { Write-Output \"VD_OK=$name\" } else { Write-Output \"VD_PARTIAL=$name\" }\n\
         }\n\
         if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Write-Output 'VD_NEED=winget (App Installer, from the Microsoft Store)'; exit 3 }\n",
    );
    for p in &packs {
        if !p.winget.is_empty() {
            let l: Vec<String> = p.winget.iter().map(|x| format!("'{x}'")).collect();
            s.push_str(&format!("Inst '{}' @({})\n", p.id, l.join(",")));
        }
    }
    s.push_str("Refresh\n");
    if let Some(p) = packs.iter().find(|p| p.id == "re-python") {
        let all = p.pip.join(" ");
        s.push_str(&format!(
            "Write-Output '== re-python =='\n\
             $v = Join-Path $HOME '.vastdeck\\re-venv'\n\
             $py = Get-Command python -ErrorAction SilentlyContinue\n\
             if ($py) {{\n  \
               cmd /c \"`\"$($py.Source)`\" -m venv `\"$v`\" 2>&1\" | Out-Null\n  \
               $vp = Join-Path $v 'Scripts\\python.exe'\n  \
               if (Test-Path $vp) {{\n    \
                 cmd /c \"`\"$vp`\" -m pip install -q --upgrade pip 2>&1\" | Out-Null\n    \
                 foreach ($x in '{}'.Split(' ')) {{ cmd /c \"`\"$vp`\" -m pip install -q $x 2>&1\" | Out-Null; if ($LASTEXITCODE -ne 0) {{ Write-Output \"VD_MISSING=$x\" }} }}\n    \
                 Write-Output 'VD_OK=re-python'\n  \
               }} else {{ Write-Output 'VD_MISSING=python-venv' }}\n\
             }} else {{ Write-Output 'VD_MISSING=python (install the Python pack first, then this one)' }}\n",
            all
        ));
    }
    for p in PACKS {
        let c: Vec<String> = if p.wcheck.is_empty() { p.check.to_vec() } else { p.wcheck.to_vec() }
            .iter()
            .map(|c| if *c == "@venv" { "(Test-Path (Join-Path $HOME '.vastdeck\\re-venv\\Scripts\\python.exe'))".to_string() } else { format!("[bool](Get-Command {c} -ErrorAction SilentlyContinue)") })
            .collect();
        if offered(p, Kind::Winget) || !p.wcheck.is_empty() {
            s.push_str(&format!("if ({}) {{ Write-Output 'VD_HAVE={}' }}\n", c.join(" -and "), p.id));
        }
    }
    Ok(s)
}

/// A check without installing, for Windows.
pub(crate) fn windows_check() -> String {
    windows_script(&[]).unwrap_or_default().replace("if (-not (Get-Command winget", "if ($false -and (Get-Command winget")
}

/// What a script answered: the packs that are there, the ones installed, the packages
/// that could not be, and what it said it needs.
#[derive(Default, Debug, PartialEq)]
pub(crate) struct Answer {
    pub have: Vec<String>,
    pub ok: Vec<String>,
    pub missing: Vec<String>,
    pub need: String,
    pub notes: Vec<String>,
}

pub(crate) fn answer(out: &str) -> Answer {
    let mut a = Answer::default();
    for l in out.lines().map(str::trim) {
        let take = |k: &str| l.strip_prefix(k).map(|v| v.trim().to_string());
        if let Some(v) = take("VD_HAVE=") {
            a.have.push(v);
        } else if let Some(v) = take("VD_OK=").or_else(|| take("VD_PARTIAL=")) {
            if !a.ok.contains(&v) {
                a.ok.push(v);
            }
        } else if let Some(v) = take("VD_MISSING=") {
            a.missing.push(v);
        } else if let Some(v) = take("VD_NEED=") {
            a.need = v;
        } else if let Some(v) = take("VD_NOTE=") {
            a.notes.push(v);
        }
    }
    a
}

/// The saved state for a place, from the packs found: `{ "<pack>": true }`.
pub(crate) fn have_json(a: &Answer) -> Value {
    let mut m = serde_json::Map::new();
    for p in PACKS {
        m.insert(p.id.to_string(), json!(a.have.iter().any(|h| h == p.id)));
    }
    Value::Object(m)
}

/// What the chat's model is told with each command, so it knows what is installed and
/// does not spend turns finding out: the packs found at the last check. Plain text
/// without quotes (it travels in a shell variable). Empty when nothing was found.
pub(crate) fn note(have: &Value, windows: bool) -> String {
    let v: Vec<String> = PACKS.iter().filter(|p| have[p.id].as_bool().unwrap_or(false)).map(|p| {
        if p.id == "re-python" {
            let py = if windows { "%USERPROFILE%\\.vastdeck\\re-venv\\Scripts\\python.exe" } else { "~/.vastdeck/re-venv/bin/python" };
            format!("Python reversing libraries (capstone, keystone, unicorn, pwntools, lief, pefile, frida-tools): run scripts with {py}")
        } else if p.id == "ghidra" {
            // Ghidra is used without its window: the headless script reads a program and runs scripts that print.
            "Ghidra: use it without its window, through its support/analyzeHeadless script (locate it with: find / -name analyzeHeadless), which imports a binary, analyzes it and runs Ghidra scripts that print results such as decompiled code".to_string()
        } else {
            format!("{}: {}", p.name, p.about.split(" (").next().unwrap_or(p.about))
        }
    }).collect();
    if v.is_empty() {
        return String::new();
    }
    format!("Installed here and ready to use, no need to check: {}.", v.join("; ")).replace(['\'', '"', '`', '$'], "")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn only_known_packs_are_taken_once_in_list_order() {
        let s = select(&ids(&["python", "build", "python"])).unwrap();
        assert_eq!(s.iter().map(|p| p.id).collect::<Vec<_>>(), ["build", "python"]);
        assert!(select(&ids(&["build; rm -rf ~"])).is_err());
    }

    #[test]
    fn a_pack_without_packages_for_the_system_is_not_listed() {
        let names = |k| list(k, &json!({})).as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(names(Kind::Apt).contains(&"ghidra".to_string()));
        assert!(!names(Kind::Winget).contains(&"ghidra".to_string()));
        assert!(!names(Kind::Brew).contains(&"java".to_string()));
        assert!(names(Kind::Winget).contains(&"re-python".to_string()));
        let l = list(Kind::Apt, &json!({"build": true}));
        assert_eq!(l[0]["have"], json!(true));
        assert_eq!(l[1]["have"], json!(false));
    }

    #[test]
    fn apt_installs_without_asking_and_goes_on_package_by_package() {
        let s = system_script(Kind::Apt, &ids(&["build", "re-core"])).unwrap();
        assert!(s.contains("DEBIAN_FRONTEND=noninteractive") && s.contains("inst build build-essential cmake"));
        // dpkg asks about changed config files on stdin, whatever the frontend: answer for it.
        assert!(s.contains("--force-confold") && s.contains("\"$@\" </dev/null"));
        assert!(s.contains("VD_MISSING=$p") && s.contains("VD_SUDO=1") && s.contains("sudo -n true"));
        assert!(!s.contains("ghidra"));
    }

    #[test]
    fn brew_installs_casks_apart() {
        let s = system_script(Kind::Brew, &ids(&["ghidra", "re-android"])).unwrap();
        assert!(s.contains("inst ghidra --cask ghidra") && s.contains("inst re-android '' apktool jadx"));
    }

    #[test]
    fn the_python_environment_is_the_users_and_only_when_asked() {
        assert_eq!(user_script(&ids(&["build"])).unwrap(), "");
        let s = user_script(&ids(&["re-python"])).unwrap();
        assert!(s.contains("python3 -m venv \"$HOME/.vastdeck/re-venv\"") && s.contains("pwntools"));
    }

    #[test]
    fn the_check_names_each_pack_it_finds() {
        let c = check_script();
        assert!(c.contains("if command -v git >/dev/null 2>&1 && command -v cmake >/dev/null 2>&1; then echo VD_HAVE=build; fi"));
        assert!(c.contains("[ -x \"$HOME/.vastdeck/re-venv/bin/python\" ]; then echo VD_HAVE=re-python"));
        assert_eq!(unix_script(Kind::Apt, &[]).unwrap().matches("\ninst ").count(), 0); // the function only, no pack
    }

    #[test]
    fn windows_uses_winget_and_counts_installed_as_done() {
        let s = windows_script(&ids(&["build", "re-python"])).unwrap();
        assert!(s.contains("Inst 'build' @('Git.Git','Kitware.CMake')") && s.contains("-1978335189") && s.contains("re-venv"));
        assert!(s.contains("Write-Output 'VD_HAVE=build'") && !s.contains("VD_HAVE=ghidra"));
        assert!(windows_check().contains("$false -and"));
    }

    #[test]
    fn what_a_script_said_is_read_back() {
        let a = answer("== build ==\nVD_OK=build\nVD_MISSING=jadx\nVD_PARTIAL=re-android\nVD_HAVE=build\nVD_HAVE=python\nVD_NOTE=hi\n");
        assert_eq!(a.have, ["build", "python"]);
        assert_eq!(a.ok, ["build", "re-android"]);
        assert_eq!(a.missing, ["jadx"]);
        assert_eq!(have_json(&a)["python"], json!(true));
        assert_eq!(have_json(&a)["go"], json!(false));
        assert_eq!(answer("VD_NEED=apt (Debian or Ubuntu)").need, "apt (Debian or Ubuntu)");
    }

    #[test]
    fn the_model_is_told_what_is_installed() {
        assert_eq!(note(&json!({}), false), "");
        let n = note(&json!({"build": true, "re-python": true, "go": false}), false);
        assert!(n.starts_with("Installed here") && n.contains("Compilers and build tools: git, make") && n.contains("~/.vastdeck/re-venv/bin/python") && !n.contains("Go"));
        assert!(!n.contains('\'') && !n.contains('$'));
        assert!(note(&json!({"re-python": true}), true).contains("Scripts\\python.exe"));
        assert!(note(&json!({"ghidra": true}), false).contains("support/analyzeHeadless"));
    }

    #[test]
    fn package_names_are_plain() {
        for p in PACKS {
            for x in p.apt.iter().chain(p.brew).chain(p.cask).chain(p.winget).chain(p.pip) {
                assert!(x.chars().all(|c| c.is_ascii_alphanumeric() || "+-._".contains(c)), "{x}");
            }
        }
        assert_eq!(package_line(Kind::Apt, &ids(&["re-core", "re-firmware"])).unwrap().contains("binwalk"), true);
    }
}
