# VastDeck

Rent a GPU on [Vast.ai](https://vast.ai) and run your own Qwen chat backend —
point, click, connect. No terminal required.

![VastDeck Deck tab](docs/img/screenshot.png)

VastDeck **orchestrates**; it ships no inference engine. It picks the instance,
provisions the stack, opens the tunnel, and launches a chat frontend. The tools it
drives are credited in [CREDITS.md](CREDITS.md).

## Quick start

1. Download VastDeck for your OS (Lite or Full) from **Releases**.
2. On the **Deck** tab pick a **model** and a **GPU**. Two models and five GPUs are
   built in; **Find another model** searches Hugging Face (with an Abliterated /
   Regular switch, ordered by downloads, likes, trending or community score) and
   **Other GPU** lists every card Vast offers.
3. VastDeck checks for OpenSSH (on Windows it can install it for you) and creates its
   own SSH key. Paste your Vast.ai API key and save it. It stays on your computer.
4. Click **Provision & launch** and choose one of the offers. VastDeck rents it,
   downloads and loads the model, opens the tunnel and opens the chat in your browser.
   Press the button again later and it continues with the instance you already have.
5. When you finish, click **Destroy instance** so billing stops. VastDeck also asks
   about it when you close the window while an instance is still running.

**Options** under the chooser set the number of GPUs, disk size, context length,
price limit, region and more; left alone, they use recommended values.

Prefer to do it by hand? The **Manual** tab is a step-by-step guide with every command
filled in from your choice, each marked with where to run it.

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
