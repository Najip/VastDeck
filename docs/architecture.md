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

VastDeck uses the system's own OpenSSH (`ssh`, `ssh-keygen`) — it ships no SSH code.
On Windows it can install the built-in OpenSSH client when it is missing. It creates a
dedicated key pair (`~/.ssh/vastdeck_ed25519`), registers the public half with Vast
through the API, runs the preparation script on the instance over SSH, and holds the
tunnel open (local 11434 to Ollama, local 8080 to the chat UI). The chat always opens
in the user's own browser.

An instance can have two SSH addresses: a direct one on the machine and one through
Vast's relay. VastDeck tries the direct one first and falls back to the relay. When a
local tunnel port is already in use, the next free one is taken and shown. A tunnel
that drops is reopened by itself while its instance is still running.

## Vast.ai API

`src-tauri/src/vast.rs` calls the Vast REST API directly (search offers, rent, poll
status, stop, destroy, SSH keys), so no Vast CLI or Python is needed. The API key is
kept in `settings.json` on the user's computer and is never logged. Renting by hand in
the Vast console and pasting the SSH line remains available as a fallback.

## Workflow

**Provision & launch** runs the whole chain and can be cancelled at any point:

1. Check this PC (OpenSSH, key) and the Vast account (API key, credit).
2. Look at the account first. An instance VastDeck rented earlier is picked up again
   (and started when it was stopped) instead of renting a second one.
3. Otherwise search offers (dependable hosts with fast internet first), and rent the
   one the user confirms. The rent call is sent once and never retried.
4. Wait until the instance runs, connect over SSH, download the model, load it into
   the GPU, wait for the chat UI, open the tunnel, open the browser.

Closing the window while an instance is billing asks whether to destroy it, stop it
or leave it running. The pure text and JSON handling behind this lives in
`src-tauri/src/util.rs` and has unit tests (`cargo test`).

## Logging

One log with an on/off switch and two levels: Normal (each step and its result) and
Diagnostic (also every command, API call and line of instance output). **Save log**
writes it to a text file in the Downloads folder.

## Spec check

On launch the app reads the machine's cores and RAM (`detect_specs`) and, if they fall
below Full's recommended 6 cores / 16 GB, suggests the Lite edition. Advisory only — the
user can continue with Full. Thresholds come from `catalog.json` (`specCheck`).

## Updates

Same mechanism as the author's module repos: a manifest (Tauri `latest.json`, mirroring
the module `update.json`) plus a monotonic `versionCode`, promoted by a release workflow.
The app checks the manifest and the catalog on launch.
