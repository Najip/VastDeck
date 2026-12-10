#!/usr/bin/env bash
# Builds cloudflared for Android arm64 from Cloudflare's own source, for the
# VastDeck module, which runs it to put the chat on the web.
#
#   NDK=/path/to/android-ndk OUT=dir bash android/build-cloudflared.sh
#
# Cloudflare publishes no Android build, and its Linux build cannot look up web
# addresses on Android (it reads /etc/resolv.conf, which Android does not have).
# Built for Android with the NDK, it uses Android's own resolver. The version and
# the exact source commit come from src-tauri/cloudflared.json, the same pin the
# desktop download uses; the checkout must match that commit.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PIN="$HERE/../src-tauri/cloudflared.json"
VER=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['version'])" "$PIN")
COMMIT=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['android']['commit'])" "$PIN")
API=31
: "${NDK:?set NDK to the Android NDK folder}"
OUT="${OUT:-$PWD/out}"
WORK="${WORK:-$(mktemp -d)}"

SRC="$WORK/cloudflared-$VER"
if [ ! -d "$SRC/.git" ]; then
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$VER" https://github.com/cloudflare/cloudflared "$SRC"
fi
GOT=$(git -C "$SRC" rev-parse HEAD)
[ "$GOT" = "$COMMIT" ] || { echo "cloudflared $VER is commit $GOT, not the pinned $COMMIT"; exit 1; }

cd "$SRC"
# The Go version cloudflared asks for (go.mod) is fetched by Go itself.
export GOTOOLCHAIN="go$(sed -n 's/^go //p' go.mod)" GOFIPS140=off GOFLAGS=-mod=readonly
export CGO_ENABLED=1 GOOS=android GOARCH=arm64
export CC="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android${API}-clang"
BUILT=$(date -u -r RELEASE_NOTES '+%Y-%m-%d-%H:%M UTC')
go build -trimpath -ldflags="-s -w -X \"main.Version=$VER\" -X \"main.BuildTime=$BUILT\"" -o "$OUT/cloudflared" ./cmd/cloudflared
echo "cloudflared $VER for Android arm64:"
ls -la "$OUT/cloudflared"
