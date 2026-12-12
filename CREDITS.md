# Credits

VastDeck is a controller. It ships **no inference engine** and no chat frontend of its
own. It launches and talks to the projects below, each owned and licensed by its authors.
VastDeck claims no affiliation with or endorsement by any of them.

## Infrastructure
- **Vast.ai** — GPU marketplace and CLI. https://vast.ai

## Model catalogs
- **Hugging Face** — model search and file sizes come from its public catalog. https://huggingface.co
- **Ollama library** — typed model names are checked against it. https://ollama.com/library
- **UGI Leaderboard** (DontPlanToEnd) — the community scores shown in the model search. https://huggingface.co/spaces/DontPlanToEnd/UGI-Leaderboard

## Inference engines
- **Ollama** — MIT. https://github.com/ollama/ollama
- **vLLM** — Apache-2.0. https://github.com/vllm-project/vllm

## Models
- **Qwen** (Alibaba / Qwen team) — base weights, Apache-2.0. https://github.com/QwenLM/Qwen
- Uncensored / abliterated community builds are redistributed by their respective
  authors on Hugging Face under the base model's license; see each model's `source`
  link in [catalog.json](catalog.json). VastDeck only references them.

## Backups
- **BIP39 English word list** (BIP 39 by Marek Palatinus, Pavol Rusnak, Aaron Voisine and
  Sean Bowe), taken from python-mnemonic — MIT. The recovery words of a backup come from
  it (`src-tauri/words/bip39-english.txt`). https://github.com/trezor/python-mnemonic

## Chat frontends
- **Open WebUI** — BSD-3-Clause. https://github.com/open-webui/open-webui
- **LibreChat** — MIT. https://github.com/danny-avila/LibreChat
- **Msty** — proprietary (optional, paid). https://msty.app

## Chat terminal
- **Open Terminal** (Open WebUI) — MIT. https://github.com/open-webui/open-terminal (installed on
  your device when you press Set up; nothing of it is bundled)
- **uv** (Astral) — MIT / Apache-2.0. https://github.com/astral-sh/uv (installs Open Terminal; fetched
  from Astral when missing)
- **Termux** and **proot-distro** — GPL-3.0. https://termux.dev · https://github.com/termux/proot-distro
  (on a rooted phone the terminal runs there; VastDeck only asks Termux to run it, nothing of theirs
  is bundled)

- **OpenCode** — MIT. https://opencode.ai (installed on your device when you ask for its pack;
  its add-ons **Dynamic Context Pruning** (`@tarquinen/opencode-dcp`), **opencode-pty** and
  **oh-my-opencode** come from npm when OpenCode starts; nothing of theirs is bundled)
- **Ghidra** (NSA) — Apache-2.0. https://github.com/NationalSecurityAgency/ghidra (downloaded from its
  releases when you ask for its pack)
- **ReVa**, the Reverse Engineering Assistant (cyberkaida) — Apache-2.0.
  https://github.com/cyberkaida/reverse-engineering-assistant (the Ghidra extension behind "Give
  Ghidra to the chat"; downloaded from its releases when you ask for its pack)
- The **tool packs** for the terminal (git, cmake, radare2, gdb, binwalk, apktool, jadx, Ghidra,
  capstone, pwntools, frida-tools and others) are installed by your system's package manager or pip
  when you ask for them, each under its own licence; nothing of theirs is bundled.

## System tools
- **OpenSSH** — BSD-style licence. https://www.openssh.com (the desktop app uses the copy on your
  system; the Android module carries its own build of the client)
- **cloudflared** (Cloudflare) — Apache-2.0. https://github.com/cloudflare/cloudflared (the desktop app
  downloads it from Cloudflare's releases on first use; the Android module carries a build of the same
  release made from Cloudflare's source)

## Android
- **KernelSU** and **APatch** — the root managers whose module WebUI runs VastDeck on Android.
  https://kernelsu.org · https://github.com/bmax121/APatch (nothing of theirs is bundled)
- **DDK** (Ylarod) — the kernel build images used to build the module's kernel part. Apache-2.0.
  https://github.com/Ylarod/ddk

## Framework
- **Tauri** — MIT / Apache-2.0. https://tauri.app
- **Rust crates** (reqwest, rustls, ring, serde and others) — each under its own licence, listed in
  `src-tauri/Cargo.lock`.
- **RustCrypto** (aes-gcm, pbkdf2, sha2) — the encryption of a backup's keys. MIT / Apache-2.0.
  https://github.com/RustCrypto
- **QR Code Generator** (Kazuhiko Arase) — the sync code's QR code; bundled unchanged as
  `src/vendor/qrcode.js`. MIT. https://github.com/kazuhikoarase/qrcode-generator

If your project is listed here and you'd like the wording, link, or attribution changed,
please open an issue.
