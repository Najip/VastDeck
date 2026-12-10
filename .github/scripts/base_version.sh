#!/usr/bin/env bash
# Prints the base version (vX.Y.Z) the next build belongs to.
#
# Rule (mirrors the mechanism from the OhMyKeymint-webui-addon and RKP-Mfr-Auto-Match repos):
#   next = one patch above the newest full release, OR the floor declared in VERSION,
#          whichever is higher.
# A "full release" is a tag matching vMAJOR.MINOR.PATCH with no pre-release suffix.
set -euo pipefail
cd "$(dirname "$0")/../.."

# Keep only a clean X.Y.Z (strip leading v and any -pre/-rc suffix).
triple() {
  local v="${1#v}"
  v="${v%%-*}"
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && echo "$v"
}

released="$(git tag -l 'v[0-9]*' 2>/dev/null \
  | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
  | sed 's/^v//' | sort -V | tail -n1 || true)"

wanted="$(triple "$(cat VERSION 2>/dev/null || echo)")"
wanted="${wanted:-0.1.0}"

if [[ -n "$released" ]]; then
  IFS='.' read -r a b c <<<"$released"
  next="${a}.${b}.$((c + 1))"
else
  next="$wanted"
fi

# Emit the higher of (VERSION floor, patch-above-release).
echo "v$(printf '%s\n%s\n' "$wanted" "$next" | sort -V | tail -n1)"
