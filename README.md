# VastDeck

A cross-platform GUI controller for renting a GPU on [Vast.ai](https://vast.ai) and
running your own Qwen chat backend — point, click, connect. No terminal required.

VastDeck **orchestrates**; it does not do inference itself. It picks the instance,
provisions the stack, opens the tunnel, and launches a chat frontend. The engines
and frontends are other people's projects and are credited in [CREDITS.md](CREDITS.md).

## What it does

- **Chooser** — pick model + GPU + stack; VastDeck fills in the model name, `num_ctx`,
  recommended disk size, and the per-GPU tuning (KV-cache quant, precision/FP4,
  memory-utilization, max context).
- **Dependency doctor** — uses each OS's own package manager; offers to install what's
  missing (SSH client, Vast CLI, etc.) instead of assuming it's there.
- **Instance access** — drive your instance from your own shell by default (WSL on
  Windows); Jupyter web terminal only as a fallback toggle.
- **Local database + living catalog** — profiles, instances and values are saved
  locally; the model/GPU/optimization catalog ([catalog.json](catalog.json)) is pulled
  to stay current without an app update.
- **Chat** — launches a separate frontend (Open WebUI by default; LibreChat for a more
  robust option), with context compaction wired up.

## Editions

Two editions per platform; see [catalog.json](catalog.json) for exact min/recommended specs.

| Edition | For | Highlights |
|---|---|---|
| **Lite** | low-spec PC (e.g. i3-6100 / 8 GB / SATA SSD) and small-screen Android | chooser, SSH tunnel, health checks, launch chat |
| **Full** | 8 GB+ desktop, modern Android | Lite + Vast instance manager, cost meter, one-click provision, dependency doctor, catalog auto-update, config export/import |
| **Android (rooted)** | Magisk / KernelSU / APatch phones | Full + always-on tunnel (survives Doze), boot autostart, system-wide endpoint — delivered as a root module with WebUI |

Platforms: **Windows, Linux, macOS, Android**.

## Stack

[Tauri v2](https://v2.tauri.app) — small binary and low RAM (uses the system WebView
already present on Windows 10), native per-OS integration, and the same codebase builds
desktop and Android. Chosen so the Lite edition runs well on an old dual/quad-core PC.

## Status

Early scaffold. Versioning and release promotion reuse the mechanism from the author's
`OhMyKeymint-webui-addon` and `RKP-Mfr-Auto-Match` repos (see `.github/`).

## License

See [LICENSE](LICENSE). VastDeck's own code is MIT; bundled/third-party tools keep their
own licenses (CREDITS.md).
