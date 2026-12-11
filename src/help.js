// VastDeck troubleshooting: fixes for errors people meet, and a few rules that keep
// keys and money safe. Shown on the Log tab. A fix with `match` is also shown in
// Activity by itself when its error turns up in what ssh or the instance prints
// (app.js, hintFor), with its shorter `hint`. `os` limits a fix to those systems;
// a `fix` given per system takes the system's own text, else `other`.
//
// Loaded before app.js.

const FIXES = [
  {err:"no space left on device", when:"during the model download",
   fix:"The instance's disk is full. Delete models you don't need from the instance's model list on the Deck (or type `ollama rm NAME` in its command box), or destroy the instance and rent again with a bigger Disk value: a disk cannot be enlarged later.",
   match:/no space left on device/i,
   hint:"The instance's disk is full. Remove models you don't need (type `ollama rm NAME` in the command box), or destroy the instance and rent again with a bigger Disk value: a disk cannot be enlarged later."},
  {err:"ssh: connect to host … Connection refused", when:"connecting or opening the tunnel",
   fix:"The instance's direct port is closed on that host, or its SSH server is not running yet. VastDeck tries the direct address first and falls back to Vast's relay by itself. If both are refused, stop and start the instance from the Deck."},
  {err:"Permission denied (publickey)", when:"connecting or opening the tunnel",
   fix:"The instance does not have this device's key. VastDeck adds its key by itself to an instance it follows, so save your Vast API key (Deck step 3) and follow the instance there instead of pasting its SSH line. For instances you rent on vast.ai yourself: Copy public key (step 2) and add it under Keys in the Vast console before renting."},
  {err:"-bash: tmux: command not found, then the connection closes", when:"ssh login",
   fix:"Vast tries to start tmux on login. VastDeck's own connections skip it. Type `touch ~/.no_auto_tmux` in the instance's command box to stop it for good.",
   match:/tmux: command not found/i,
   hint:"Vast tried to start tmux on login. Type `touch ~/.no_auto_tmux` in the command box to stop that for good."},
  {os:["windows"], err:"ssh : The term 'ssh' is not recognized", when:"opening the tunnel",
   fix:"The OpenSSH client is not installed. Press Install OpenSSH on the Deck (step 2)."},
  {err:"… does not support tools", when:"chat, with tool calling on Native",
   fix:"Ollama on the instance is too old to read the model's tool settings. Press Update Ollama on the Deck. Until then, Tool calling: Legacy in the Chat model preset (Presets tab) gets you working."},
  {err:"no user query found in messages", when:"chat, after several tool calls",
   fix:"The chat outgrew the context window, so Ollama dropped your question from the start of it. Keep Compact long chats on in the Chat model preset, raise the context, start a new chat, and ask for less at a time."},
  {err:"Ollama: Network Problem, or Model … was not found", when:"the chat",
   fix:"The tunnel is down, so the chat cannot reach the model. VastDeck reopens a dropped tunnel by itself while it runs; if the instance stopped or restarted, start it from the Deck."},
  {err:"Model list is empty", when:"the chat on this PC",
   fix:"The tunnel is down, or the chat is not connected to it yet. Open the tunnel on the Deck, then press Apply presets with Reach the model through VastDeck's tunnel on (Chat settings preset)."},
  {err:"Missing bearer authentication in header (/openai)", when:"the chat's own log",
   fix:"Not about your model: an unused OpenAI connection is switched on with no key. Apply presets with Keep the OpenAI connection on turned off (Chat settings preset) switches it off."},
  {os:["windows","linux","macos"], err:"Decrypt error on a saved connection after a restart", when:"Open WebUI on this PC",
   fix:"Open WebUI was started from another folder, so it has another secret key. Always start it from its own folder (see No Open WebUI on this PC yet? on the Presets tab), then Apply presets again."},
  {os:["windows"], err:"uv (or open-webui) : The term is not recognized", when:"installing Open WebUI",
   fix:"PowerShell has not read the new PATH yet. Close the window and open a new one. If open-webui is still not found, run `uv tool update-shell` and open a new window again."},
  {os:["windows","linux","macos"], err:"address already in use, or [Errno 10048], on port 3000", when:"starting Open WebUI",
   fix:"Another program already uses port 3000, often an Open WebUI still running in another window. Close that one, or start this one with `--port 3001` and enter 3001 as the port in Apply to the chat on this PC."},
  {err:"Model talks about a tool but never calls it", when:"the chat",
   fix:"Set Tool calling to Native in the Chat model preset, turn the tool on under the chat box, and name exactly what it should work on."},
  {err:"Answers start slowly", when:"the chat",
   fix:"Turn Think off in the Chat model preset, and keep the context at 64K or lower."},
  {err:"An A, AAAA, or CNAME record with that host already exists", when:"setting up your own address (card 6)",
   fix:"That name is already used in your domain's DNS at Cloudflare. Pick another name in card 6, or delete that record in Cloudflare first."},
  {err:"Error 1033 on the web address", when:"the browser, chat on the web",
   fix:"cloudflared is not running for that address. Put the chat on the web again in card 6, and keep VastDeck open while it should be reachable."},
  {err:"Bad gateway (502) on the web address", when:"the browser, chat on the web",
   fix:"cloudflared runs, but nothing answers on the chat's port on this device. Open the tunnel (or start the chat on this PC) first."}
];

const RULES = [
  "A token or password never goes into a chat, a screenshot or the text of a command. If one is exposed, delete it where it was made and create a new one.",
  "Nothing with a token goes on the rented machine. VastDeck keeps your keys on this device.",
  "The owner of the rented machine can read the prompts and code you send to the model. Send only what the model needs.",
  "A chat that runs tools does so without asking. Give its tokens the smallest rights that still work: GitHub's tools are read only unless you change that.",
  "Before a long break, destroy the instance (a stopped one still bills for its disk) and delete tokens you no longer need."
];
