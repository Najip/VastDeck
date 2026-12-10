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

## Instance access

Default path is your own shell (WSL on Windows) over SSH. The Jupyter web terminal is an
optional fallback toggle — the goal is to not depend on Jupyter at all.

## Updates

Same mechanism as the author's module repos: a manifest (Tauri `latest.json`, mirroring
the module `update.json`) plus a monotonic `versionCode`, promoted by a release workflow.
The app checks the manifest and the catalog on launch.
