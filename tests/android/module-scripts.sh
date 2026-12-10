#!/usr/bin/env bash
# Runs the module's installer the way the root manager sources it (with stand-ins
# for its helpers and nothing written outside a temp folder): KernelSU with and
# without hot install, and Magisk. Then checks the packed zip: hot.sh, and the icon
# a WebUI shortcut gets.
#
#   bash tests/android/module-scripts.sh
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fail=0
ok() { if [ "$1" = 0 ]; then echo "   ok  $2"; else echo "   FAIL $2"; fail=$((fail + 1)); fi; }

install() {  # $1: KSU_HAS_HOT_INSTALL ("" when the manager has none); $2: KSU ("" on Magisk)
  T=$(mktemp -d)
  mkdir -p "$T/mod/bin"
  sh -c '
    KSU="$4" ARCH=arm64 API=34 MODPATH="$1" KSU_HAS_HOT_INSTALL="$2"
    ui_print() { echo "$1"; }
    abort() { echo "$1"; exit 1; }
    set_perm_recursive() { :; }
    mkdir() { :; }   # DATA is /data/adb/vastdeck on the phone
    chmod() { :; }
    . "$3"
    echo "request=${MODULE_HOT_INSTALL_REQUEST:-} script=${MODULE_HOT_RUN_SCRIPT:-}"
  ' sh "$T/mod" "$1" "$ROOT/android/module/customize.sh" "${2-true}"
  rm -rf "$T"
}

echo "1. KernelSU with hot install"
out=$(install true)
echo "$out" | grep -qx "request=true script=hot.sh"; ok $? "asks KernelSU for a hot install, running hot.sh"
echo "$out" | grep -q "No reboot needed"; ok $? "says no reboot is needed"
echo "$out" | grep -qi "reboot, then"; [ $? != 0 ]; ok $? "and does not ask for one"

echo "2. a manager without hot install"
out=$(install "")
echo "$out" | grep -qx "request= script="; ok $? "asks for nothing"
echo "$out" | grep -q "Reboot, then open it"; ok $? "says to reboot"

echo "3. Magisk (a WebUI app opens the controls)"
out=$(install "" "")
echo "$out" | grep -q "^!"; [ $? != 0 ]; ok $? "installs without refusing"
echo "$out" | grep -q "KsuWebUI or WebUI X"; ok $? "says which app opens the WebUI"
echo "$out" | grep -qx "request= script="; ok $? "asks for no hot install"

echo "4. hot.sh"
sh -n "$ROOT/android/module/hot.sh"; ok $? "is valid shell"
grep -q 'pkill -f /data/adb/modules/vastdeck/bin/' "$ROOT/android/module/hot.sh"; ok $? "stops an older VastDeck that still runs"
grep -q 'vastdeck-cli" boot >/dev/null 2>&1 &' "$ROOT/android/module/hot.sh"; ok $? "starts again in the background, holding no output open"

echo "5. the packed module"
T=$(mktemp -d)
mkdir -p "$T/bin"
for f in vastdeck-cli ssh ssh-keygen cloudflared; do echo x > "$T/bin/$f"; done
BIN="$T/bin" VERSION=v0.0.0-test VERSION_CODE=1 OUT="$T/m.zip" bash "$ROOT/android/build-module.sh" >/dev/null 2>&1
unzip -l "$T/m.zip" 2>/dev/null | grep -q " hot.sh$"; ok $? "the zip carries hot.sh"
unzip -p "$T/m.zip" module.prop | grep -qx "webuiIcon=webroot/icon.png"; ok $? "module.prop names the WebUI shortcut icon"
unzip -p "$T/m.zip" webroot/icon.png | head -c 8 | od -An -c | grep -q "P   N   G"; ok $? "and the icon is in the zip, as a PNG"
unzip -p "$T/m.zip" webroot/index.html | grep -q 'rel="icon" type="image/png" href="icon.png"'; ok $? "the page uses it too"
rm -rf "$T"

echo
if [ "$fail" = 0 ]; then echo "ALL CHECKS PASSED"; else echo "$fail CHECK(S) FAILED"; exit 1; fi
