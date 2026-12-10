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

## Chat frontends
- **Open WebUI** — BSD-3-Clause. https://github.com/open-webui/open-webui
- **LibreChat** — MIT. https://github.com/danny-avila/LibreChat
- **Msty** — proprietary (optional, paid). https://msty.app

## System tools
- **OpenSSH** — BSD-style licence. https://www.openssh.com (VastDeck uses the copy on your system)
- **cloudflared** (Cloudflare) — Apache-2.0. https://github.com/cloudflare/cloudflared (desktop only; downloaded
  from Cloudflare's releases on first use, not shipped with VastDeck)

## Framework
- **Tauri** — MIT / Apache-2.0. https://tauri.app

If your project is listed here and you'd like the wording, link, or attribution changed,
please open an issue.
