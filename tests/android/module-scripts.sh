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
missing=""
for s in $(unzip -p "$T/m.zip" webroot/index.html | grep -o '<script src="[^"]*"' | cut -d'"' -f2); do
  unzip -l "$T/m.zip" "webroot/$s" >/dev/null 2>&1 || missing="$missing $s"
done
[ -z "$missing" ]; ok $? "every script the page loads is in the zip${missing:+ (missing:$missing)}"
rm -rf "$T"

echo "6. the kernel check at install"
# The kernel part's own family check, built as a program, stands in for the kernel.
M=$(mktemp -d)
cc -O2 -o "$M/kmi-match" "$ROOT/tests/android/kmi-match-test.c"; ok $? "the kernel part's family check builds as a program"
"$M/kmi-match"; ok $? "and passes its table"
gate() {  # $1: real kernel release; $2: "no" when the kernel refuses every part; rest: families in the zip
  T=$(mktemp -d)
  mkdir -p "$T/mod/bin" "$T/proc/sys/kernel"
  echo "$1" > "$T/proc/sys/kernel/osrelease"
  for f in "${@:3}"; do mkdir -p "$T/mod/kmi/$f"; echo ko > "$T/mod/kmi/$f/vastdeck.ko"; done
  sh -c '
    PROC="$2" MATCH="$3" LOADS="$4"
    KSU=true ARCH=arm64 API=34 MODPATH="$1" KSU_HAS_HOT_INSTALL=true VD_TEST_PROC="$2"
    ui_print() { echo "$1"; }
    abort() { echo "$1"; exit 1; }
    set_perm_recursive() { :; }
    mkdir() { :; }
    chmod() { :; }
    insmod() {  # the part stays loaded only when its family fits the real release
      fam=${1%/vastdeck.ko}; fam=${fam##*/}
      echo "tried $fam"
      [ "$LOADS" != no ] && [ ! -e "$PROC/vastdeck" ] && "$MATCH" "$(cat "$PROC/sys/kernel/osrelease")" "$fam" \
        && echo "vastdeck $fam" > "$PROC/vastdeck" && echo "loaded $fam"
    }
    . "$5"
  ' sh "$T/mod" "$T/proc" "$M/kmi-match" "$2" "$ROOT/android/module/customize.sh"
  rm -rf "$T"
}
out=$(gate "6.1.176-Najip" yes android14-6.1 android15-6.6)
echo "$out" | grep -qx "loaded android14-6.1"; ok $? "a kernel built under its own name (6.1.176-Najip) gets the 6.1 part"
echo "$out" | grep -q "^!"; [ $? != 0 ]; ok $? "and installs"
echo "$out" | grep -q "tried android15-6.6"; [ $? != 0 ]; ok $? "parts for other versions are not tried"
out=$(gate "5.10.209-android13-4-gabc" yes android12-5.10 android13-5.10)
echo "$out" | grep -qx "loaded android13-5.10" && ! echo "$out" | grep -q "^!"; ok $? "of two parts for 5.10, the one for the branch the kernel names stays loaded"
out=$(gate "4.19.191-perf+" yes android12-5.10 android14-6.1)
echo "$out" | grep -qx "! VastDeck does not support this device. (code 1)" && ! echo "$out" | grep -q "^tried"; ok $? "an older kernel is refused with code 1, nothing tried"
out=$(gate "6.1.176-Najip" no android14-6.1)
echo "$out" | grep -qx "! VastDeck does not support this device. (code 2)"; ok $? "a part the kernel refuses means code 2"
rm -rf "$M"

echo
if [ "$fail" = 0 ]; then echo "ALL CHECKS PASSED"; else echo "$fail CHECK(S) FAILED"; exit 1; fi
