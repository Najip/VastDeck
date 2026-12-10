# Architecture

## Pieces

- **Frontend** (`src/`) — the GUI: chooser, instance manager, settings. Vanilla for now;
  reads the catalog to drive the chooser.
- **Backend** (`src-tauri/`) — Rust / Tauri commands: SSH tunnel, Vast API calls, local
  config/DB, dependency checks, and launching the chat frontend.
- **catalog.json** — the living data model (models, GPUs with per-GPU tuning, stacks,
  frontends, editions). Pulled remotely to stay current without shipping an app update.
- **Versioning** (`.github/scripts/`, `VERSION`) — `base_version.sh` / `version_code.sh`,
  mirrored from the author's module repos; drives releases and the in-app update check.

## Config & profiles

Settings, profiles and saved instances live in a single JSON store
(`tauri-plugin-store`) — light and atomic, chosen over a database for the low-spec
target. Installed builds write to the OS app-config dir; **portable** builds write
beside the executable, so nothing touches the system.

## Instance access

Default path is your own shell (WSL on Windows) over SSH. The Jupyter web terminal is an
optional fallback toggle — the goal is to not depend on Jupyter at all.

## Spec check

On launch the app reads the machine's cores and RAM (`detect_specs`) and, if they fall
below Full's recommended 6 cores / 16 GB, suggests the Lite edition. Advisory only — the
user can continue with Full. Thresholds come from `catalog.json` (`specCheck`).

## Updates

Same mechanism as the author's module repos: a manifest (Tauri `latest.json`, mirroring
the module `update.json`) plus a monotonic `versionCode`, promoted by a release workflow.
The app checks the manifest and the catalog on launch.
