# VastDeck — overview

A cross-platform GUI controller for renting a GPU on Vast.ai and running your own Qwen
chat backend. VastDeck **orchestrates**; it does no inference itself.

## What it does

- **Deck (automatic)** — pick a model and a GPU; VastDeck rents the machine through
  the Vast API, downloads and loads the model, opens the SSH tunnel and opens the chat
  in your browser. It continues with an instance it rented earlier, can be cancelled
  at any step, and asks about a running instance when the window is closed.
- **Model and GPU search** — two models and five GPUs are built in with tuned settings
  (context, KV-cache quant, model build). Any other GGUF model can be found on Hugging
  Face (Abliterated / Regular switch) or named from the Ollama library, and any other
  GPU types picked from Vast's list, one, several or whole groups.
- **Options** — number of GPUs, disk, context, price limit, download speed,
  reliability, region, datacenter hosts and sort order for the offer search, each
  range a slider with a box for the exact value, and More filters for the rest of
  Vast's search filters (versions, ports, costs, speeds, CPU, RAM and more).
- **Template** — what the rented machine starts with: VastDeck's own setup, or one
  of Vast's templates from Vast's own list (recommended, yours, used here, a link),
  so Vast's Open button gives its Instance Portal, Jupyter and web apps.
- **Template editor** — Made here: templates of your own with Vast's fields and
  VastDeck's (Ollama's port, the chat app), kept here and optionally saved to the Vast
  account; Test SSH checks one on a cheap machine for a few cents.
- **Chat on this PC** — card 6: Open WebUI installed (uv) and run by VastDeck on this
  PC, an Open WebUI in WSL2 brought over, Windows or WSL2 with Move it, sharing with the
  local network, Apply presets (password saved only if ticked), Back up my chats, and a
  request to apply again after each rental.
- **Helper model** — a small second model for titles, tags and summaries, on the GPU
  when there is room, else the CPU.
- **VastDeck's own image** — Open WebUI with Ollama plus SSH (docker/Dockerfile),
  pushed weekly to ghcr.io/najip/vastdeck, so Vast's SSH setup works.
- **Fits on…** — for a model or size the chosen GPU cannot hold: the GPU setups that
  can (one card preferred), with context, speed, price and disk, and one button that
  switches to it. Auto disk counts the image, the model, models kept and your files.
- **Models and disk on the instance** — the models downloaded there, whether a
  loaded one sits fully in GPU memory, and the free disk space, read on demand;
  use one for the chat or delete one to free space. Before a download VastDeck asks
  when other models are there or there is no room; a model that is there is not
  downloaded again.
- **Context** — Auto by default: the largest that fits the chosen GPU beside the model,
  up to the model's own limit; the plan and the recommended GPU follow it.
- **Idle guard** — stops or destroys a running instance whose GPU sat idle for a time
  you choose, after a warning you can answer.
- **A new rental that cannot be reached** — asks (with the alarm) whether to keep trying,
  keep it or destroy it; unanswered, destroys it after the time set, or waits.
- **Alarm** — rings when an instance starts running (sound, volume, how long it rings and on/off in card 5),
  with careful status checks so on-demand waiting needs no watching.
- **Reserved rentals** — rent on demand, interruptible or reserved (prepaid for a
  discount); a calculator works out price, deposit and how long it lasts; fix a stuck
  instance without renting again.
- **Several instances** — rent more than one; VastDeck follows one and lists the
  others, to switch between them, stop, start or destroy them.
- **This PC** — uses the system's own OpenSSH (installs the Windows client when it is
  missing) and a key pair of its own, and shows how the window is drawn: by the GPU
  (Vulkan or DirectX on Windows) or by the CPU, with a choice and an automatic
  fallback, so VastDeck works without a GPU driver too.
- **Presets** — the chat model, system prompts, chat settings, GitHub tools, memories,
  GPU tuning and rental templates as presets you can edit, copy and reset; the built-in ones come
  with VastDeck and your changes are kept apart from them. The chat presets are applied
  to Open WebUI on this PC, so your work stays on your device.
- **Terminal for the chat** — Open WebUI's Open Terminal on this PC, in WSL2 or in
  Windows itself (on Linux and macOS, in your own account; on a phone, in a Linux
  distribution inside Termux). VastDeck installs it, runs
  it for this PC only with a key of its own, and gives it to the chat when presets are
  applied. The chat's model can then run commands and work with your files.
- **Tools for the terminal** — packs for programming (compilers, Python, Node.js, Java,
  Rust, Go) and reverse engineering (radare2, gdb, binwalk, apktool, jadx, Python
  reversing libraries, Ghidra), installed from VastDeck with apt, Homebrew or winget;
  the model is told what is there.
- **Add-ons for the chat** — a filter that trims old tool output, a lower limit for one
  tool result, and Ghidra's bridge (ReVa), so the model works in your open Ghidra.
- **Reverse engineering prompt** — a system prompt with a how-to section for each tool
  pack that is installed.
- **Max context** — beside Auto, all the context the chosen GPU's memory holds.
- **OpenCode** — the open-source coding agent, installed as one of those packs and set
  to use the Deck's model through the tunnel, with add-ons to tick (context pruning,
  background terminals, oh-my-opencode).
- **Keys for the chat** — sign in to GitHub with a code (the chat reaches GitHub's tools
  through VastDeck, which keeps the token) and keep a web search engine's key; both
  stay on your device and go into Open WebUI only as it needs them.
- **Cloud sync** — the same settings on every device through Google Drive (VastDeck's
  own hidden folder there; OneDrive, Dropbox and WebDAV are coming). Keys go too only if
  you turn it on, locked with a sync code that you type or scan on the other device.
- **Backup and restore** — one file that moves VastDeck to another device, whatever
  its system or processor; the keys and tokens go along only locked, with 12
  recovery words VastDeck makes (typed back into word boxes, 4 letters each) or a
  passphrase of your own.
- **On the web** — the chat on an address of your own domain, or on a quick link
  for listed email addresses, through a Cloudflare Tunnel run on this device.
- **Sharing** — an optional switch lets other devices on the local network open the
  chat; the model API always stays on this PC.
- **Fixes and log** — fixes for common errors and the safety rules, on the Log tab; known
  errors get their fix in Activity by themselves. The log can be saved to a file to share.
- **Chat** — Open WebUI, started on the rented machine and opened in your own browser.

## Editions

Two editions per platform; exact min/recommended specs live in [catalog.json](../catalog.json).

| Edition | For | Highlights |
|---|---|---|
| **Lite** | low-spec PC (e.g. i3-6100 / 8 GB / SATA SSD) and small-screen Android | chooser, SSH tunnel, health checks, launch chat, backup and restore |
| **Full** | 8 GB+ desktop, modern Android | Lite + Vast instance manager, cost meter, one-click provision, dependency doctor, catalog auto-update |
| **Android (rooted)** | KernelSU / APatch / Magisk phones with a GKI kernel (5.10–6.18) | Full + always-on tunnel (survives Doze), boot autostart, system-wide endpoint — shipped as a root module with WebUI |

**Packaging:** Full ships as an **installer with an uninstaller** (NSIS/MSI on Windows,
`.dmg` on macOS, `.deb`/AppImage on Linux). Lite ships **portable only** — a
run-from-folder binary that writes nothing to the system; a portable build of Full is
available too. On macOS both editions are one universal app (Apple silicon and Intel;
test builds are for Apple silicon only):
Full in a disk image, Lite as the app in a zip; both keep their settings in the
user's Library, since an app opened from Downloads may run from a read-only copy.

Platforms: **Windows, Linux, macOS, Android**.

## Why Tauri v2

Small binary and low RAM (uses the system WebView already present on Windows 10), native
per-OS integration, and one codebase builds desktop and Android — so the Lite edition
runs well on an old dual/quad-core PC.
