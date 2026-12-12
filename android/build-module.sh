#!/usr/bin/env bash
# Packs the VastDeck module zip (KernelSU, APatch or Magisk; Android arm64) from built parts.
#
#   BIN=dir KMI_DIR=dir VERSION=v0.1.0 VERSION_CODE=1 OUT=VastDeck.zip bash android/build-module.sh
#
# BIN holds vastdeck-cli, ssh, ssh-keygen and cloudflared built for Android arm64.
# KMI_DIR (release builds) holds <family>/vastdeck.ko for each kernel family.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HERE/.."
: "${BIN:?} ${VERSION:?} ${VERSION_CODE:?} ${OUT:?}"
OUT="$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$HERE/module/customize.sh" "$HERE/module/service.sh" "$HERE/module/hot.sh" "$HERE/module/uninstall.sh" "$STAGE/"
sed -e "s/@VERSION@/$VERSION/" -e "s/@VERSION_CODE@/$VERSION_CODE/" "$HERE/module/module.prop.in" > "$STAGE/module.prop"

mkdir -p "$STAGE/bin"
for f in vastdeck-cli ssh ssh-keygen cloudflared; do
  [ -s "$BIN/$f" ] || { echo "missing $BIN/$f"; exit 1; }
  cp "$BIN/$f" "$STAGE/bin/$f"
done
chmod 755 "$STAGE"/bin/*

if [ -n "${KMI_DIR:-}" ]; then
  n=0
  for ko in "$KMI_DIR"/*/vastdeck.ko; do
    kmi="$(basename "$(dirname "$ko")")"
    mkdir -p "$STAGE/kmi/$kmi"
    cp "$ko" "$STAGE/kmi/$kmi/vastdeck.ko"
    n=$((n + 1))
  done
  [ "$n" -gt 0 ] || { echo "no kernel modules in $KMI_DIR"; exit 1; }
fi

# The WebUI: the desktop app's page (every file of it, so a script added to the page
# is never left out), plus the bridge to the module's program and the system-bar
# insets the manager provides.
mkdir -p "$STAGE/webroot"
cp -R "$ROOT/src/." "$STAGE/webroot/"
for s in $(grep -o '<script src="[^"]*"' "$STAGE/webroot/index.html" | cut -d'"' -f2); do
  [ -f "$STAGE/webroot/$s" ] || { echo "the page's $s is missing"; exit 1; }
done
cp "$HERE/module/webui.css" "$STAGE/webroot/"
# VastDeck's own icon: the page's icon, and (module.prop's webuiIcon) the icon of a
# WebUI shortcut on the home screen.
cp "$ROOT/src-tauri/icons/icon.png" "$STAGE/webroot/icon.png"
sed -i 's#<link rel="stylesheet" href="app.css" />#<link rel="stylesheet" href="app.css" />\n<link rel="stylesheet" type="text/css" href="/internal/insets.css" />\n<link rel="stylesheet" href="webui.css" />\n<link rel="icon" type="image/png" href="icon.png" />#' "$STAGE/webroot/index.html"
grep -q 'webui.css' "$STAGE/webroot/index.html"
cp "$ROOT/CREDITS.md" "$ROOT/LICENSE" "$STAGE/" 2>/dev/null || cp "$ROOT/CREDITS.md" "$STAGE/"

rm -f "$OUT"
(cd "$STAGE" && zip -qr9 "$OUT" .)
echo "Module: $OUT"
unzip -l "$OUT" | tail -n +1
