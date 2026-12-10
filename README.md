# VastDeck

Rent a GPU on [Vast.ai](https://vast.ai) and run your own Qwen chat backend —
point, click, connect. No terminal required.

![VastDeck chooser](docs/img/screenshot.png)

VastDeck **orchestrates**; it ships no inference engine. It picks the instance,
provisions the stack, opens the tunnel, and launches a chat frontend. The tools it
drives are credited in [CREDITS.md](CREDITS.md).

## Quick start

1. Download VastDeck for your OS (Lite or Full) from **Releases**.
2. Open it — the dependency doctor installs anything missing (SSH client, Vast CLI).
3. Add your Vast.ai API key in **Settings**.
4. Pick **model + GPU + stack**. VastDeck fills in `num_ctx`, recommended disk, and the
   per-GPU tuning.
5. Click **Provision & launch**, then open the chat.

## Docs

- [Overview & features](docs/overview.md)
- [Editions & specs](docs/overview.md#editions)
- [Architecture](docs/architecture.md)
- [Credits](CREDITS.md)

## Status

Early scaffold. Platforms: Windows, Linux, macOS, Android. Built on [Tauri v2](https://v2.tauri.app).

## License

MIT (VastDeck's own code). Bundled and third-party tools keep their own licenses — see
[CREDITS.md](CREDITS.md).
