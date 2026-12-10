#!/usr/bin/env bash
# Prints a monotonic, 32-bit-safe versionCode derived from the commit time.
# Same formula as the OhMyKeymint-webui-addon / RKP-Mfr-Auto-Match repos:
# minutes since a fixed 2026 epoch anchor, so it always increases and never overflows int32.
set -euo pipefail
epoch="$(git show -s --format=%ct HEAD 2>/dev/null || date +%s)"
echo $((1770000000 + epoch / 60))
