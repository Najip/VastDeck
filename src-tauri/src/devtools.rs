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
    /// "build" (programming), "agent" (a coding agent) or "re" (reverse engineering).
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
    Pack { id: "opencode", name: "OpenCode", group: "agent", rec: true, big: false,
        about: "the open-source coding agent for the terminal, set to use your model on the rented GPU",
        apt: &["curl", "unzip", "ca-certificates"], brew: NONE, cask: NONE, winget: NONE, pip: NONE, check: &["@opencode"], wcheck: &["opencode"] },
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
        about: "the NSA's reverse engineering suite, with its headless mode and a JDK (a large download, from Ghidra's GitHub releases)",
        apt: &["unzip", "curl", "ca-certificates"], brew: NONE, cask: &["ghidra"], winget: NONE, pip: NONE, check: &["@ghidra"], wcheck: &["@ghidra"] },
    Pack { id: "ghidra-mcp", name: "Ghidra bridge (ReVa)", group: "re", rec: false, big: false,
        about: "the ReVa extension for Ghidra: lets the chat's model work in your open Ghidra window (needs the Ghidra pack)",
        apt: &["unzip", "curl", "ca-certificates"], brew: NONE, cask: NONE, winget: NONE, pip: NONE, check: &["@reva"], wcheck: &["@reva"] },
];

/// Shell: `ghidra_home` prints the folder of the Ghidra in use: the one VastDeck
/// downloaded (~/.vastdeck/ghidra/current), else the one behind a ghidra or ghidraRun
/// command, else the usual places of a package.
const GH_FN: &str = r#"GH="$HOME/.vastdeck/ghidra"
ghidra_home() {
  if [ -x "$GH/current/ghidraRun" ]; then echo "$GH/current"; return 0; fi
  for c in ghidraRun ghidra; do
    p=$(command -v "$c" 2>/dev/null) || continue
    d=$(dirname "$(readlink -f "$p" 2>/dev/null || echo "$p")")
    if [ -f "$d/Ghidra/application.properties" ]; then echo "$d"; return 0; fi
  done
  for d in /usr/share/ghidra /opt/ghidra /usr/lib/ghidra; do
    if [ -f "$d/Ghidra/application.properties" ]; then echo "$d"; return 0; fi
  done
  return 1
}
"#;

/// Shell, as root (apt): a JDK for Ghidra. The newest Ghidra needs Java 25, the ones
/// before it Java 21, so 25 is tried first.
const GH_JDK: &str = r#"if ! command -v java >/dev/null 2>&1; then
  $S apt-get $O install -y openjdk-25-jdk </dev/null >/dev/null 2>&1 || $S apt-get $O install -y openjdk-21-jdk </dev/null >/dev/null 2>&1 || echo 'VD_MISSING=openjdk-21-jdk'
fi
"#;

/// Shell, as the person's own user: Ghidra from its GitHub releases into
/// ~/.vastdeck/ghidra, when no Ghidra is there: the newest release the Java on this
/// system can run (12.2 and later need Java 25, earlier ones 21), with `ghidra` and
/// `analyzeHeadless` commands in ~/.local/bin.
const GH_GET: &str = r#"echo '== ghidra =='
G0=$(ghidra_home) || G0=
if [ -n "$G0" ] && { [ "${UPD:-0}" != 1 ] || [ "$G0" != "$GH/current" ]; }; then echo 'VD_OK=ghidra'; else
  J=$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -1); J=${J:-0}
  U=$(curl -fsSL -m 60 'https://api.github.com/repos/NationalSecurityAgency/ghidra/releases?per_page=20' 2>/dev/null | grep -o 'https://[^"]*/ghidra_[0-9.]*_PUBLIC_[0-9]*\.zip' | while read -r u; do
    v=${u##*/ghidra_}; v=${v%%_PUBLIC*}; maj=${v%%.*}; r=${v#*.}; min=${r%%.*}
    need=21; if [ "$maj" -gt 12 ] || { [ "$maj" -eq 12 ] && [ "$min" -ge 2 ]; }; then need=25; fi
    if [ "$J" -ge "$need" ]; then echo "$u"; break; fi
  done)
  # Updating: the release that would be fetched is the one in use already, or none was found.
  W=${U##*/}; W=${W%_*}
  if [ -n "$G0" ] && { [ -z "$U" ] || [ "$(basename "$(readlink -f "$GH/current")")" = "$W" ]; }; then echo 'VD_OK=ghidra'
  elif [ "$J" -lt 21 ]; then echo 'VD_MISSING=ghidra (it needs a JDK 21 or newer, which could not be installed)'
  elif [ -z "$U" ]; then echo 'VD_MISSING=ghidra (no release was found: GitHub did not answer)'
  else
    mkdir -p "$GH" && curl -fL --retry 2 -o "$GH/dl.zip" "$U" </dev/null >/dev/null 2>&1 && unzip -q -o "$GH/dl.zip" -d "$GH" >/dev/null 2>&1
    rm -f "$GH/dl.zip"
    D="$GH/$W"
    if [ -f "$D/ghidraRun" ]; then
      chmod +x "$D/ghidraRun" "$D/support/analyzeHeadless" 2>/dev/null
      ln -sfn "$D" "$GH/current"; mkdir -p "$HOME/.local/bin"
      printf '#!/bin/sh\nexec "%s/current/ghidraRun" "$@"\n' "$GH" > "$HOME/.local/bin/ghidra"
      printf '#!/bin/sh\nexec "%s/current/support/analyzeHeadless" "$@"\n' "$GH" > "$HOME/.local/bin/analyzeHeadless"
      chmod +x "$HOME/.local/bin/ghidra" "$HOME/.local/bin/analyzeHeadless"
      echo 'VD_OK=ghidra'
    else echo 'VD_MISSING=ghidra (the download did not finish)'; fi
  fi
fi
"#;

/// Shell, as the person's own user: the ReVa extension, built for exactly the Ghidra
/// found, from ReVa's GitHub releases into that Ghidra's Extensions folder.
const REVA_GET: &str = r#"echo '== ghidra-mcp =='
G=$(ghidra_home) || G=
if [ -z "$G" ]; then echo 'VD_MISSING=ghidra-mcp (install the Ghidra pack first)'
elif [ -d "$G/Ghidra/Extensions/ReVa" ] && [ "${UPD:-0}" != 1 ]; then echo 'VD_OK=ghidra-mcp'
elif [ ! -w "$G/Ghidra/Extensions" ]; then echo "VD_MISSING=ghidra-mcp (you cannot write in $G: install ReVa from Ghidra itself, File > Install Extensions)"
else
  V=$(sed -n 's/^application.version=//p' "$G/Ghidra/application.properties" | tr -d '\r' | head -1)
  U=$(curl -fsSL -m 60 'https://api.github.com/repos/cyberkaida/reverse-engineering-assistant/releases?per_page=10' 2>/dev/null | grep -o 'https://[^"]*/ghidra_'"$V"'_PUBLIC_[^"/]*\.zip' | head -1)
  if [ -z "$U" ]; then echo "VD_MISSING=ghidra-mcp (ReVa has no build for Ghidra $V, or GitHub did not answer)"
  else
    Z="$G/Ghidra/Extensions/vastdeck-reva.zip"
    if curl -fL --retry 2 -o "$Z" "$U" </dev/null >/dev/null 2>&1 && unzip -q -o "$Z" -d "$G/Ghidra/Extensions" >/dev/null 2>&1 && [ -d "$G/Ghidra/Extensions/ReVa" ]; then echo 'VD_OK=ghidra-mcp'
    else echo 'VD_MISSING=ghidra-mcp (the download did not finish)'; fi
    rm -f "$Z"
  fi
fi
"#;

/// PowerShell: the same for Windows. Ghidra goes into the user's .vastdeck\ghidra, with
/// a JDK from winget (Temurin 25, else 21).
const GH_WIN: &str = r#"function GhidraHome { Get-ChildItem (Join-Path $HOME '.vastdeck\ghidra') -Directory -Filter 'ghidra_*_PUBLIC' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1 | ForEach-Object { $_.FullName } }
function JavaMajor { try { $l = (cmd /c "java -version 2>&1" | Select-Object -First 1); if ("$l" -match '"(\d+)') { return [int]$Matches[1] } } catch {}; return 0 }
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
"#;
const GH_WIN_GET: &str = r#"Write-Output '== ghidra =='
if ((GhidraHome) -and -not $upd) { Write-Output 'VD_OK=ghidra' } else {
  if ((JavaMajor) -lt 21) {
    foreach ($i in @('EclipseAdoptium.Temurin.25.JDK', 'EclipseAdoptium.Temurin.21.JDK')) {
      cmd /c "winget install -e --id $i --accept-package-agreements --accept-source-agreements --silent 2>&1" | Out-Null
      Refresh
      if ((JavaMajor) -ge 21) { break }
    }
  }
  $j = JavaMajor; $u = $null
  try { $rels = Invoke-RestMethod -UseBasicParsing 'https://api.github.com/repos/NationalSecurityAgency/ghidra/releases?per_page=20' -Headers @{ 'User-Agent' = 'VastDeck' } } catch { $rels = @() }
  foreach ($r in $rels) { foreach ($a in $r.assets) {
    if (-not $u -and $a.name -match '^ghidra_(\d+)\.(\d+)[0-9.]*_PUBLIC_\d+\.zip$') {
      $need = 21; if ([int]$Matches[1] -gt 12 -or ([int]$Matches[1] -eq 12 -and [int]$Matches[2] -ge 2)) { $need = 25 }
      if ($j -ge $need) { $u = $a.browser_download_url }
    } } }
  $have = GhidraHome; $want = if ($u) { ($u.Split('/')[-1]) -replace '_\d+\.zip$', '' } else { '' }
  if ($have -and (-not $u -or (Split-Path $have -Leaf) -eq $want)) { Write-Output 'VD_OK=ghidra' }
  elseif ($j -lt 21) { Write-Output 'VD_MISSING=ghidra (it needs a JDK 21 or newer, which could not be installed)' }
  elseif (-not $u) { Write-Output 'VD_MISSING=ghidra (no release was found: GitHub did not answer)' }
  else {
    $d = Join-Path $HOME '.vastdeck\ghidra'; New-Item -ItemType Directory -Force $d | Out-Null; $z = Join-Path $d 'dl.zip'
    try { Invoke-WebRequest -UseBasicParsing $u -OutFile $z; cmd /c "tar -xf `"$z`" -C `"$d`" 2>&1" | Out-Null } catch {}
    Remove-Item $z -ErrorAction SilentlyContinue
    if (GhidraHome) { Write-Output 'VD_OK=ghidra' } else { Write-Output 'VD_MISSING=ghidra (the download did not finish)' }
  }
}
"#;
const REVA_WIN_GET: &str = r#"Write-Output '== ghidra-mcp =='
$g = GhidraHome
if (-not $g) { Write-Output 'VD_MISSING=ghidra-mcp (install the Ghidra pack first)' }
elseif ((Test-Path (Join-Path $g 'Ghidra\Extensions\ReVa')) -and -not $upd) { Write-Output 'VD_OK=ghidra-mcp' } else {
  $v = ''; foreach ($l in Get-Content (Join-Path $g 'Ghidra\application.properties')) { if ($l -match '^application\.version=(.+)$') { $v = $Matches[1].Trim() } }
  $u = $null
  try { $rels = Invoke-RestMethod -UseBasicParsing 'https://api.github.com/repos/cyberkaida/reverse-engineering-assistant/releases?per_page=10' -Headers @{ 'User-Agent' = 'VastDeck' } } catch { $rels = @() }
  foreach ($r in $rels) { foreach ($a in $r.assets) { if (-not $u -and $a.name.StartsWith("ghidra_${v}_PUBLIC_") -and $a.name.EndsWith('.zip')) { $u = $a.browser_download_url } } }
  if (-not $u) { Write-Output "VD_MISSING=ghidra-mcp (ReVa has no build for Ghidra $v, or GitHub did not answer)" }
  else {
    $e = Join-Path $g 'Ghidra\Extensions'; $z = Join-Path $e 'vastdeck-reva.zip'
    try { Invoke-WebRequest -UseBasicParsing $u -OutFile $z; cmd /c "tar -xf `"$z`" -C `"$e`" 2>&1" | Out-Null } catch {}
    Remove-Item $z -ErrorAction SilentlyContinue
    if (Test-Path (Join-Path $e 'ReVa')) { Write-Output 'VD_OK=ghidra-mcp' } else { Write-Output 'VD_MISSING=ghidra-mcp (the download did not finish)' }
  }
}
"#;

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
    !packages(p, k).is_empty() || (k == Kind::Brew && !p.cask.is_empty()) || !p.pip.is_empty() && k != Kind::Winget || matches!(p.id, "opencode" | "ghidra" | "ghidra-mcp")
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
                if p.id == "ghidra" {
                    s.push_str(GH_JDK);
                }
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
pub(crate) fn user_script(k: Kind, ids: &[String]) -> Result<String, String> {
    let packs = select(ids)?;
    let mut s = String::new();
    let (ghidra, reva) = (packs.iter().any(|p| p.id == "ghidra"), packs.iter().any(|p| p.id == "ghidra-mcp"));
    // UPD=1 (see `updating`) makes this an update: pip upgrades, Ghidra and ReVa are fetched anew.
    if packs.iter().any(|p| p.id == "re-python") {
        s.push_str("PU=''; if [ \"${UPD:-0}\" = 1 ]; then PU=-U; fi\n");
    }
    if ghidra || reva {
        s.push_str(GH_FN);
    }
    // On a Mac, Homebrew's cask brings Ghidra and its JDK.
    if ghidra && k == Kind::Apt {
        s.push_str(GH_GET);
    }
    if reva {
        s.push_str(REVA_GET);
    }
    if let Some(p) = packs.iter().find(|p| p.id == "re-python") {
        let all = p.pip.join(" ");
        s.push_str(&format!(
            "echo '== re-python =='\n\
             if command -v python3 >/dev/null 2>&1 && python3 -m venv \"{VENV}\" >/dev/null 2>&1; then\n  \
               \"{VENV}/bin/pip\" install -q --upgrade pip >/dev/null 2>&1\n  \
               if \"{VENV}/bin/pip\" install -q $PU {all} >/dev/null 2>&1; then echo 'VD_OK=re-python'; else\n    \
                 for p in {all}; do \"{VENV}/bin/pip\" install -q $PU \"$p\" >/dev/null 2>&1 || echo \"VD_MISSING=$p\"; done\n    \
                 echo 'VD_PARTIAL=re-python'\n  \
               fi\n\
             else echo 'VD_MISSING=python3-venv'; fi\n"
        ));
    }
    // OpenCode: its own installer (into ~/.opencode/bin), or npm into ~/.local when that
    // does not work and npm is there. Neither needs root.
    if packs.iter().any(|p| p.id == "opencode") {
        s.push_str(
            "echo '== opencode =='\n\
             export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"\n\
             if command -v opencode >/dev/null 2>&1; then opencode upgrade </dev/null >/dev/null 2>&1; echo 'VD_OK=opencode'\n\
             elif command -v curl >/dev/null 2>&1 && curl -fsSL https://opencode.ai/install 2>/dev/null | bash </dev/null >/dev/null 2>&1 && command -v opencode >/dev/null 2>&1; then echo 'VD_OK=opencode'\n\
             elif command -v npm >/dev/null 2>&1 && npm install -g --prefix \"$HOME/.local\" opencode-ai </dev/null >/dev/null 2>&1 && command -v opencode >/dev/null 2>&1; then echo 'VD_OK=opencode'\n\
             else echo 'VD_MISSING=opencode (its installer did not work; with the Node.js pack installed, try again)'; fi\n",
        );
    }
    Ok(s)
}

/// Says which packs are there: a `VD_HAVE=<pack>` line for each one whose programs are all found.
pub(crate) fn check_script() -> String {
    let mut s = String::from("export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"\n") + GH_FN;
    for p in PACKS {
        let t: Vec<String> = p.check.iter().map(|c| match *c {
            "@venv" => format!("[ -x \"{VENV}/bin/python\" ]"),
            "@ghidra" => "ghidra_home >/dev/null".to_string(),
            "@reva" => "G=$(ghidra_home) && [ -d \"$G/Ghidra/Extensions/ReVa\" ]".to_string(),
            c => format!("command -v {} >/dev/null 2>&1", c.trim_start_matches('@')),
        }).collect();
        s.push_str(&format!("if {}; then echo VD_HAVE={}; fi\n", t.join(" && "), p.id));
    }
    s
}

/// Everything in one script, for where the whole run is the same user: the packages,
/// the Python environment, then the check. In WSL2 the first part runs as root, so
/// these are asked for one by one.
pub(crate) fn unix_script(k: Kind, ids: &[String]) -> Result<String, String> {
    Ok(system_script(k, ids)? + &user_script(k, ids)? + &check_script())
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
    s.push_str("$pu = ''; if ($upd) { $pu = '-U' }\n");
    s.push_str(GH_WIN);
    if packs.iter().any(|p| p.id == "ghidra") {
        s.push_str(GH_WIN_GET);
    }
    if packs.iter().any(|p| p.id == "ghidra-mcp") {
        s.push_str(REVA_WIN_GET);
    }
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
                 foreach ($x in '{}'.Split(' ')) {{ cmd /c \"`\"$vp`\" -m pip install -q $pu $x 2>&1\" | Out-Null; if ($LASTEXITCODE -ne 0) {{ Write-Output \"VD_MISSING=$x\" }} }}\n    \
                 Write-Output 'VD_OK=re-python'\n  \
               }} else {{ Write-Output 'VD_MISSING=python-venv' }}\n\
             }} else {{ Write-Output 'VD_MISSING=python (install the Python pack first, then this one)' }}\n",
            all
        ));
    }
    if packs.iter().any(|p| p.id == "opencode") {
        s.push_str(
            "Write-Output '== opencode =='\n\
             if (Get-Command npm -ErrorAction SilentlyContinue) {\n  \
               cmd /c \"npm install -g opencode-ai 2>&1\" | Out-Null\n  \
               if ($LASTEXITCODE -eq 0) { Write-Output 'VD_OK=opencode' } else { Write-Output 'VD_MISSING=opencode' }\n\
             } else { Write-Output 'VD_MISSING=opencode (install the Node.js pack first, then this one)' }\n\
             $env:Path = $env:Path + ';' + (Join-Path $env:APPDATA 'npm')\n",
        );
    }
    for p in PACKS {
        let c: Vec<String> = if p.wcheck.is_empty() { p.check.to_vec() } else { p.wcheck.to_vec() }
            .iter()
            .map(|c| match *c {
                "@venv" => "(Test-Path (Join-Path $HOME '.vastdeck\\re-venv\\Scripts\\python.exe'))".to_string(),
                "@ghidra" => "[bool](GhidraHome)".to_string(),
                "@reva" => "((GhidraHome) -and (Test-Path (Join-Path (GhidraHome) 'Ghidra\\Extensions\\ReVa')))".to_string(),
                c => format!("[bool](Get-Command {c} -ErrorAction SilentlyContinue)"),
            })
            .collect();
        if offered(p, Kind::Winget) || !p.wcheck.is_empty() || !p.pip.is_empty() {
            s.push_str(&format!("if ({}) {{ Write-Output 'VD_HAVE={}' }}\n", c.join(" -and "), p.id));
        }
    }
    Ok(s)
}

/// A check without installing, for Windows.
pub(crate) fn windows_check() -> String {
    windows_script(&[]).unwrap_or_default().replace("if (-not (Get-Command winget", "if ($false -and (Get-Command winget")
}

/// Add-ons for OpenCode that VastDeck offers (npm name, shown name, what it does, ticked at
/// first). All are on npm; OpenCode fetches the ones in its config when it starts.
pub(crate) const OC_PLUGINS: &[(&str, &str, &str, bool)] = &[
    ("@tarquinen/opencode-dcp", "Dynamic context pruning", "drops old tool output from the conversation, so a long task fits the model's context", true),
    ("opencode-pty", "Background terminals", "lets the agent start long-running programs (servers, watchers) and read their output later", false),
    ("oh-my-opencode", "oh-my-opencode", "a large set of extra agents and tools; it changes how OpenCode works, and suits big contexts", false),
];

/// A model name as Ollama and Hugging Face write them.
pub(crate) fn model_ok(m: &str) -> bool {
    !m.is_empty() && m.len() <= 200 && m.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-@".contains(c))
}

/// OpenCode's config for the model behind VastDeck's tunnel: a provider of its own
/// ("vastdeck", OpenAI-compatible, Ollama's /v1 on this device), the model with its
/// context, and the add-ons chosen.
pub(crate) fn opencode_config(port: u16, model: &str, context: u64, plugins: &[String]) -> Result<Value, String> {
    opencode_config_at("127.0.0.1", port, model, context, plugins)
}

/// The same with the model at another address of this PC (from WSL2: Windows' address there).
pub(crate) fn opencode_config_at(host: &str, port: u16, model: &str, context: u64, plugins: &[String]) -> Result<Value, String> {
    if host.parse::<std::net::Ipv4Addr>().is_err() {
        return Err("That is not an address.".into());
    }
    if !model_ok(model) {
        return Err("Choose a model on the Deck first.".into());
    }
    for p in plugins {
        if !OC_PLUGINS.iter().any(|o| o.0 == p) {
            return Err(format!("There is no OpenCode add-on called {p}."));
        }
    }
    let mut m = json!({ "name": model });
    if context > 0 {
        m["limit"] = json!({ "context": context, "output": (context / 4).clamp(2048, 16384) });
    }
    let mut models = serde_json::Map::new();
    models.insert(model.to_string(), m);
    Ok(json!({
        "$schema": "https://opencode.ai/config.json",
        "model": format!("vastdeck/{model}"),
        "provider": { "vastdeck": { "npm": "@ai-sdk/openai-compatible", "name": "VastDeck (your rented GPU)",
            "options": { "baseURL": format!("http://{host}:{port}/v1") }, "models": models } },
        "plugin": plugins,
    }))
}

fn oc_names() -> String {
    OC_PLUGINS.iter().map(|o| format!("'{}'", o.0)).collect::<Vec<_>>().join(", ")
}

/// Writes that config where the terminal runs (~/.config/opencode/opencode.json). A
/// config that is there is kept: only VastDeck's provider, the model in use and
/// VastDeck's add-ons change (with python3; a file it cannot read, for example one with
/// comments, is left alone). Then says whether the model answers from there.
/// `VD_CONFIG=new|merged|kept|unreadable`, `VD_REACH=1|0`.
#[allow(dead_code)]
pub(crate) fn opencode_unix(port: u16, model: &str, context: u64, plugins: &[String]) -> Result<String, String> {
    opencode_unix_at("127.0.0.1", port, model, context, plugins)
}

pub(crate) fn opencode_unix_at(host: &str, port: u16, model: &str, context: u64, plugins: &[String]) -> Result<String, String> {
    let cfg = serde_json::to_string_pretty(&opencode_config_at(host, port, model, context, plugins)?).map_err(|e| e.to_string())?;
    Ok(format!(
        "D=\"$HOME/.config/opencode\"; F=\"$D/opencode.json\"; N=\"$D/.vastdeck-new.json\"\n\
         mkdir -p \"$D\" || exit 1\n\
         cat > \"$N\" <<'VDJSON'\n{cfg}\nVDJSON\n\
         if [ ! -s \"$F\" ]; then mv \"$N\" \"$F\" && echo VD_CONFIG=new\n\
         elif command -v python3 >/dev/null 2>&1; then python3 - \"$F\" \"$N\" <<'VDPY'\n\
         import json, sys\n\
         ours = [{names}]\n\
         new = json.load(open(sys.argv[2]))\n\
         try:\n    old = json.load(open(sys.argv[1]))\n    assert isinstance(old, dict)\n\
         except Exception:\n    print('VD_CONFIG=unreadable'); sys.exit(0)\n\
         old.setdefault('$schema', new['$schema'])\n\
         if not isinstance(old.get('provider'), dict): old['provider'] = {{}}\n\
         old['provider']['vastdeck'] = new['provider']['vastdeck']\n\
         old['model'] = new['model']\n\
         had = old.get('plugin') if isinstance(old.get('plugin'), list) else []\n\
         old['plugin'] = [p for p in had if p not in ours] + new['plugin']\n\
         json.dump(old, open(sys.argv[1], 'w'), indent=2)\n\
         print('VD_CONFIG=merged')\n\
         VDPY\n\
         rm -f \"$N\"\n\
         else rm -f \"$N\"; echo VD_CONFIG=kept; fi\n\
         if command -v curl >/dev/null 2>&1; then curl -fsS -m 5 --noproxy '*' http://{host}:{port}/v1/models >/dev/null 2>&1 && echo VD_REACH=1 || echo VD_REACH=0; fi\n",
        names = oc_names()
    ))
}

/// The same in Windows (PowerShell; the config is in the user's .config\\opencode).
pub(crate) fn opencode_windows(port: u16, model: &str, context: u64, plugins: &[String]) -> Result<String, String> {
    let cfg = serde_json::to_string_pretty(&opencode_config(port, model, context, plugins)?).map_err(|e| e.to_string())?;
    Ok(format!(
        "$d = Join-Path $HOME '.config\\opencode'; $f = Join-Path $d 'opencode.json'\n\
         New-Item -ItemType Directory -Force $d | Out-Null\n\
         $ours = @({names})\n\
         $new = @'\n{cfg}\n'@\n\
         if (-not (Test-Path $f) -or (Get-Item $f).Length -eq 0) {{ [IO.File]::WriteAllText($f, $new); Write-Output 'VD_CONFIG=new' }}\n\
         else {{\n  \
           try {{\n    \
             $o = Get-Content -Raw $f | ConvertFrom-Json; $n = $new | ConvertFrom-Json\n    \
             if (-not $o.provider) {{ $o | Add-Member -NotePropertyName provider -NotePropertyValue ([pscustomobject]@{{}}) -Force }}\n    \
             $o.provider | Add-Member -NotePropertyName vastdeck -NotePropertyValue $n.provider.vastdeck -Force\n    \
             $o | Add-Member -NotePropertyName model -NotePropertyValue $n.model -Force\n    \
             $pl = @(@($o.plugin) | Where-Object {{ $_ -and ($ours -notcontains $_) }}) + @($n.plugin)\n    \
             $o | Add-Member -NotePropertyName plugin -NotePropertyValue @($pl) -Force\n    \
             [IO.File]::WriteAllText($f, ($o | ConvertTo-Json -Depth 30)); Write-Output 'VD_CONFIG=merged'\n  \
           }} catch {{ Write-Output 'VD_CONFIG=unreadable' }}\n\
         }}\n\
         try {{ Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'http://127.0.0.1:{port}/v1/models' | Out-Null; Write-Output 'VD_REACH=1' }} catch {{ Write-Output 'VD_REACH=0' }}\n",
        names = oc_names()
    ))
}

/// What the page shows about OpenCode: the add-ons, ticked as last saved (`chosen`:
/// null means never saved, so the recommended ones).
pub(crate) fn opencode_list(chosen: &Value) -> Value {
    json!(OC_PLUGINS.iter().map(|o| json!({
        "id": o.0, "name": o.1, "about": o.2,
        "on": chosen.as_array().map(|a| a.iter().any(|x| x.as_str() == Some(o.0))).unwrap_or(o.3),
    })).collect::<Vec<_>>())
}

/// Makes an install script an update: packages are upgraded by the package managers'
/// own install (apt, Homebrew and winget upgrade what is there), the Python libraries
/// with pip -U, OpenCode by its own upgrade, and Ghidra and ReVa are fetched anew when
/// a newer release is there.
pub(crate) fn updating(script: String, windows: bool) -> String {
    (if windows { "$upd = $true\n" } else { "UPD=1\n" }).to_string() + &script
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
    // The bridge is for the chat's Ghidra tools, not for the terminal.
    let v: Vec<String> = PACKS.iter().filter(|p| p.id != "ghidra-mcp" && have[p.id].as_bool().unwrap_or(false)).map(|p| {
        if p.id == "re-python" {
            let py = if windows { "%USERPROFILE%\\.vastdeck\\re-venv\\Scripts\\python.exe" } else { "~/.vastdeck/re-venv/bin/python" };
            format!("Python reversing libraries (capstone, keystone, unicorn, pwntools, lief, pefile, frida-tools): run scripts with {py}")
        } else if p.id == "opencode" {
            "OpenCode: a coding agent that uses the same model; opencode run followed by a task in quotes works on it by itself in the current folder".to_string()
        } else if p.id == "ghidra" {
            // Ghidra is used without its window: the headless script reads a program and runs scripts that print.
            if windows {
                "Ghidra: use it without its window, through support\\analyzeHeadless.bat in the newest folder under %USERPROFILE%\\.vastdeck\\ghidra, which imports a binary, analyzes it and runs Ghidra scripts that print results such as decompiled code".to_string()
            } else {
                "Ghidra: use it without its window, through the analyzeHeadless command (in ~/.local/bin; else locate it with: find / -name analyzeHeadless), which imports a binary, analyzes it and runs Ghidra scripts that print results such as decompiled code".to_string()
            }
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
        assert!(names(Kind::Apt).contains(&"ghidra".to_string()) && names(Kind::Winget).contains(&"ghidra-mcp".to_string()));
        assert!(!names(Kind::Winget).contains(&"re-core".to_string()));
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
        assert!(!s.contains("openjdk"));
        assert!(system_script(Kind::Apt, &ids(&["ghidra"])).unwrap().contains("openjdk-25-jdk </dev/null >/dev/null 2>&1 || $S apt-get $O install -y openjdk-21-jdk"));
    }

    #[test]
    fn brew_installs_casks_apart() {
        let s = system_script(Kind::Brew, &ids(&["ghidra", "re-android"])).unwrap();
        assert!(s.contains("inst ghidra --cask ghidra") && s.contains("inst re-android '' apktool jadx"));
    }

    #[test]
    fn the_python_environment_is_the_users_and_only_when_asked() {
        assert_eq!(user_script(Kind::Apt, &ids(&["build"])).unwrap(), "");
        let s = user_script(Kind::Apt, &ids(&["re-python"])).unwrap();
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
        assert!(s.contains("Write-Output 'VD_HAVE=build'") && s.contains("if ([bool](GhidraHome)) { Write-Output 'VD_HAVE=ghidra' }") && !s.contains("VD_HAVE=re-core"));
        let g = windows_script(&ids(&["ghidra", "ghidra-mcp"])).unwrap();
        assert!(g.contains("EclipseAdoptium.Temurin.25.JDK") && g.contains("NationalSecurityAgency/ghidra/releases") && g.contains("cyberkaida/reverse-engineering-assistant/releases"));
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
    fn ghidra_comes_from_its_releases_and_reva_matches_it() {
        let u = user_script(Kind::Apt, &ids(&["ghidra", "ghidra-mcp"])).unwrap();
        assert!(u.contains("api.github.com/repos/NationalSecurityAgency/ghidra/releases") && u.contains("ln -sfn \"$D\" \"$GH/current\"") && u.contains("analyzeHeadless"));
        assert!(u.contains("ghidra_'\"$V\"'_PUBLIC_") && u.contains("install the Ghidra pack first") && !u.contains("sudo"));
        // On a Mac the cask brings Ghidra; ReVa is still fetched.
        let m = user_script(Kind::Brew, &ids(&["ghidra", "ghidra-mcp"])).unwrap();
        assert!(!m.contains("== ghidra ==") && m.contains("== ghidra-mcp =="));
        let c = check_script();
        assert!(c.contains("if ghidra_home >/dev/null; then echo VD_HAVE=ghidra; fi") && c.contains("[ -d \"$G/Ghidra/Extensions/ReVa\" ]; then echo VD_HAVE=ghidra-mcp"));
        assert!(!note(&json!({"ghidra-mcp": true}), false).contains("bridge"));
    }

    #[test]
    fn an_update_upgrades_and_fetches_anew() {
        let u = updating(user_script(Kind::Apt, &ids(&["re-python", "ghidra", "ghidra-mcp"])).unwrap(), false);
        assert!(u.starts_with("UPD=1\n") && u.contains("PU=''; if [ \"${UPD:-0}\" = 1 ]; then PU=-U; fi") && u.contains("pip\" install -q $PU capstone"));
        assert!(u.contains("[ \"${UPD:-0}\" != 1 ] || [ \"$G0\" != \"$GH/current\" ]") && u.contains("[ -d \"$G/Ghidra/Extensions/ReVa\" ] && [ \"${UPD:-0}\" != 1 ]"));
        let w = updating(windows_script(&ids(&["re-python", "ghidra"])).unwrap(), true);
        assert!(w.starts_with("$upd = $true\n") && w.contains("if ($upd) { $pu = '-U' }") && w.contains("(GhidraHome) -and -not $upd"));
    }

    #[test]
    fn the_model_is_told_what_is_installed() {
        assert_eq!(note(&json!({}), false), "");
        let n = note(&json!({"build": true, "re-python": true, "go": false}), false);
        assert!(n.starts_with("Installed here") && n.contains("Compilers and build tools: git, make") && n.contains("~/.vastdeck/re-venv/bin/python") && !n.contains("Go"));
        assert!(!n.contains('\'') && !n.contains('$'));
        assert!(note(&json!({"re-python": true}), true).contains("Scripts\\python.exe"));
        assert!(note(&json!({"ghidra": true}), false).contains("analyzeHeadless command") && note(&json!({"ghidra": true}), true).contains("analyzeHeadless.bat"));
    }

    #[test]
    fn opencode_is_installed_without_root_and_pointed_at_the_tunnel() {
        let u = user_script(Kind::Apt, &ids(&["opencode"])).unwrap();
        assert!(u.contains("https://opencode.ai/install") && u.contains("npm install -g --prefix \"$HOME/.local\" opencode-ai") && !u.contains("sudo"));
        assert!(check_script().contains("if command -v opencode >/dev/null 2>&1; then echo VD_HAVE=opencode; fi"));
        let c = opencode_config(11434, "hf.co/u/Qwen-GGUF:Q4_K_M", 131072, &ids(&["@tarquinen/opencode-dcp"])).unwrap();
        assert_eq!(c["model"], json!("vastdeck/hf.co/u/Qwen-GGUF:Q4_K_M"));
        assert_eq!(c["provider"]["vastdeck"]["options"]["baseURL"], json!("http://127.0.0.1:11434/v1"));
        assert_eq!(c["provider"]["vastdeck"]["models"]["hf.co/u/Qwen-GGUF:Q4_K_M"]["limit"], json!({"context": 131072, "output": 16384}));
        assert_eq!(c["plugin"], json!(["@tarquinen/opencode-dcp"]));
        assert!(opencode_config(11434, "x'; rm -rf ~", 0, &[]).is_err() && opencode_config(11434, "m", 0, &ids(&["evil"])).is_err());
        let w = opencode_unix_at("172.25.208.1", 11434, "m:1", 0, &[]).unwrap();
        assert!(w.contains("\"baseURL\": \"http://172.25.208.1:11434/v1\"") && w.contains("http://172.25.208.1:11434/v1/models"));
        assert!(opencode_unix_at("evil.example", 11434, "m:1", 0, &[]).is_err());
        let s = opencode_unix(11434, "m:1", 0, &[]).unwrap();
        assert!(s.contains("<<'VDJSON'") && s.contains("VD_CONFIG=merged") && s.contains("old['provider']['vastdeck']") && s.contains("http://127.0.0.1:11434/v1/models"));
        assert!(opencode_windows(11434, "m:1", 0, &[]).unwrap().contains("ConvertFrom-Json"));
        assert_eq!(opencode_list(&Value::Null)[0]["on"], json!(true));
        assert_eq!(opencode_list(&json!([]))[0]["on"], json!(false));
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
