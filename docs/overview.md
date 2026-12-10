# VastDeck — overview

A cross-platform GUI controller for renting a GPU on Vast.ai and running your own Qwen
chat backend. VastDeck **orchestrates**; it does no inference itself.

## What it does

- **Chooser** — pick model + GPU + stack; VastDeck fills in the model name, `num_ctx`,
  recommended disk, and the per-GPU tuning (KV-cache quant, precision/FP4,
  memory-utilization, max context).
- **Dependency doctor** — uses each OS's own package manager (winget / apt / brew) and
  offers to install what's missing (SSH client, Vast CLI).
- **Instance access** — drive the instance from your own shell by default (WSL on
  Windows); the Jupyter web terminal is an optional fallback toggle, not the primary path.
- **Local database + living catalog** — profiles, instances and values are saved locally;
  the model/GPU/optimization catalog ([catalog.json](../catalog.json)) is pulled to stay
  current without an app update.
- **Chat** — launches a separate frontend (Open WebUI by default; LibreChat for a more
  robust option), with context compaction wired up.

## Editions

Two editions per platform; exact min/recommended specs live in [catalog.json](../catalog.json).

| Edition | For | Highlights |
|---|---|---|
| **Lite** | low-spec PC (e.g. i3-6100 / 8 GB / SATA SSD) and small-screen Android | chooser, SSH tunnel, health checks, launch chat |
| **Full** | 8 GB+ desktop, modern Android | Lite + Vast instance manager, cost meter, one-click provision, dependency doctor, catalog auto-update, config export/import |
| **Android (rooted)** | Magisk / KernelSU / APatch phones | Full + always-on tunnel (survives Doze), boot autostart, system-wide endpoint — shipped as a root module with WebUI |

**Packaging:** Full ships as an **installer with an uninstaller** (NSIS/MSI on Windows,
`.dmg` on macOS, `.deb`/AppImage on Linux). Lite ships **portable only** — a
run-from-folder binary that writes nothing to the system; a portable build of Full is
available too.

Platforms: **Windows, Linux, macOS, Android**.

## Why Tauri v2

Small binary and low RAM (uses the system WebView already present on Windows 10), native
per-OS integration, and one codebase builds desktop and Android — so the Lite edition
runs well on an old dual/quad-core PC.
