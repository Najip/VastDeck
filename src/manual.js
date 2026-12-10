// The Manual tab's guide: the steps, fixes and safety rules of the "Qwen on Vast"
// runbook this app grew out of, as plain data. app.js draws them.
//
// Text in {braces} is filled in from your choice and your values, and text in
// `backticks` is shown as code. A command with a value still missing cannot be
// copied: running half a command in the wrong place was the most common mistake,
// which is also why every command says where it is run.

const GUIDE_WHERE = {
  vast: "Browser · vast.ai",
  inst: "Instance · terminal",
  pc:   "This PC · terminal",
  chat: "Chat app · browser"
};

const GUIDE_PARTS = [
  {key:"a", title:"Rent and prepare the GPU", text:"Repeat for every new instance. A destroyed instance loses its model and its SSH setup."},
  {key:"b", title:"Run a session", text:"The short loop for every day you use it."},
  {key:"c", title:"Chat app on your own PC", text:"Optional. Keeps chats, settings and any tokens on your PC; the rented machine then runs only the model."}
];

// `when`: "once" (one time), "instance" (each new instance) or "session" (each session).
// `stack` on a step or an item limits it to that stack.
const GUIDE_STEPS = [
  {id:"a1", part:"a", when:"once", title:"Add your public key to Vast", body:[
    {where:"vast", rows:[
      ["Where", "Account → Keys → New"],
      ["Paste", "your whole public key line (it is under Your values)"]]},
    {note:"Instances rented after this get the key automatically. An instance that was already running needs step A6."}]},

  {id:"a2", part:"a", when:"instance", title:"Rent the instance", body:[
    {where:"vast", rows:[
      ["GPU", "{gpuName}, quantity {count}"],
      ["Disk", "{disk} GB. It cannot be enlarged later."],
      ["Type", "On-demand, not Interruptible"],
      ["Host", "reliability 99% or higher, fast download"]]},
    {stack:"ollama", where:"vast", rows:[
      ["Template", "one that includes Ollama, for example Vast's Open Webui (Ollama)"],
      ["Environment", "`OLLAMA_FLASH_ATTENTION` = `1`, `OLLAMA_KV_CACHE_TYPE` = `{kv}`, `OLLAMA_KEEP_ALIVE` = `-1`, `OLLAMA_CONTEXT_LENGTH` = `{ctx}` (optional)"],
      ["Launch mode", "an option that includes SSH, if one is offered"]]},
    {stack:"vllm", where:"vast", rows:[
      ["Template", "a vLLM template, or a plain CUDA image with Python"],
      ["Launch mode", "an option that includes SSH, if one is offered"]]},
    {note:"Destroy old instances you no longer use. A stopped instance still bills for its disk."}]},

  {id:"a3", part:"a", when:"instance", stack:"ollama", title:"Open a terminal on the instance and check it", body:[
    {p:"On the instance card press Open, then Jupyter → New → Terminal. Then run this. It only reads."},
    {where:"inst", cmd:
`echo "== Disk ==";        df -h / | tail -1
echo "== GPU ==";         nvidia-smi -L
echo "== Ollama ==";      ollama --version
echo "== Models ==";      ollama list
echo "== Ollama port =="; echo "$OLLAMA_HOST"
echo "== SSH =="
pgrep -x sshd >/dev/null && echo "OK       sshd running" || echo "MISSING  sshd  ->  step A6"
grep -qs "ssh-" /root/.ssh/authorized_keys && echo "OK       a public key is installed" \\
  || echo "MISSING  public key  ->  step A6"`},
    {rows:[
      ["Disk", "at least 20 GB free on top of the model's {need} GB"],
      ["GPU", "the card you rented"],
      ["Ollama", "the server's version. A very old one (0.11) loses the model's tool support: update it with the block below. A line saying `Warning: client version is …` is harmless."],
      ["Models", "an empty list means step A4"],
      ["Ollama port", "the number after the colon goes into Ollama port under Your values"],
      ["SSH", "any MISSING line means step A6"]]},
    {p:"If the Ollama version is old, update it and restart the server. The model file does not need a new download."},
    {where:"inst", cmd:
`apt-get update -qq && apt-get install -y -qq zstd curl
curl -fsSL https://ollama.com/install.sh | sh
if supervisorctl status ollama >/dev/null 2>&1; then supervisorctl restart ollama
else pkill -f "ollama serve"; sleep 2; nohup ollama serve > /tmp/ollama.log 2>&1 & sleep 5; fi
ollama --version`},
    {expect:"`ollama version is 0.40` or newer. A systemd warning during the install is normal in a container."}]},

  {id:"a4", part:"a", when:"instance", stack:"ollama", title:"Download the model", body:[
    {where:"inst", cmd:"ollama pull {model}\nollama list"},
    {p:"Then check that Ollama sees tool support for the model. Without it, tools in the chat app (web search, GitHub, memory) fail with `does not support tools`."},
    {where:"inst", cmd:"ollama show {model} | sed -n '/Capabilities/,/^$/p'"},
    {expect:"`tools` in the list. If it is missing and the model should have it, Ollama is too old: run the update block in step A3 and check again."},
    {note:"Remove any model you don't need with `ollama rm NAME`, so the disk doesn't fill up."}]},

  {id:"a4v", part:"a", when:"instance", stack:"vllm", title:"Start the model server", body:[
    {p:"Open a terminal on the instance (Open, then Jupyter → New → Terminal) and run:"},
    {where:"inst", cmd:"{vllmCmd}"},
    {expect:"a line saying the server listens on port 8000. The first start downloads the model, about {need} GB."},
    {note:"vLLM serves an OpenAI-style API on port 8000. Put 8000 into Ollama port under Your values so the tunnel leads to it, and add it to your chat app as an OpenAI connection."}]},

  {id:"a5", part:"a", when:"instance", stack:"ollama", title:"Find the real Ollama port", body:[
    {p:"On Vast's own template port 11434 is a login proxy. Ollama itself listens on another port."},
    {where:"inst", cmd:"echo \"OLLAMA_HOST=$OLLAMA_HOST\"\nss -tlnp | grep -i ollama"},
    {expect:"something like `OLLAMA_HOST=0.0.0.0:21434`. Put the number into Ollama port under Your values."}]},

  {id:"a6", part:"a", when:"instance", title:"Make SSH work on the instance", body:[
    {p:"First see whether SSH is already running. No output means it is not."},
    {where:"inst", cmd:"ps aux | grep [s]shd"},
    {p:"If nothing came back, add your key and start it by hand."},
    {where:"inst", cmd:
`mkdir -p /root/.ssh && chmod 700 /root/.ssh
echo '{pubKey}' >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
which sshd || (apt-get update && apt-get install -y openssh-server)
ssh-keygen -A
mkdir -p /run/sshd
/usr/sbin/sshd
touch ~/.no_auto_tmux
ss -tlnp | grep :22`},
    {expect:"a line showing sshd listening on `:22`."},
    {note:"An sshd started by hand stops when the instance restarts. Run this block again after a restart."}]},

  {id:"a7", part:"a", when:"instance", title:"Get the SSH address", body:[
    {p:"On the instance card click the `>_` button. Copy the Proxy ssh connect line and paste it into Your values. The Direct line is faster but is refused on some hosts; the proxy line works everywhere."}]},

  {id:"b1", part:"b", when:"session", title:"Start the instance", body:[
    {p:"On vast.ai press Start on the instance. If it restarted, check SSH (step A6) and read the port and host again (step A7), because both can change."}]},

  {id:"b2", part:"b", when:"session", title:"Open the tunnel", body:[
    {where:"pc", cmd:"ssh -p {sshPort} root@{sshHost} -N -L 11434:localhost:{ollamaPort}"},
    {expect:"the Vast welcome text, then nothing. A silent window means the tunnel is up. Leave it open."},
    {note:"Run it where your chat app runs. A chat app inside WSL (for example Open WebUI in Docker) only sees a tunnel opened in the WSL terminal; a Windows app sees one opened in PowerShell."},
    {note:"The terminal must use the key you registered in step A1. To use VastDeck's own key from PowerShell, write `ssh -i $env:USERPROFILE\\.ssh\\vastdeck_ed25519` in place of `ssh`."}]},

  {id:"b3", part:"b", when:"session", title:"Test the tunnel", body:[
    {where:"pc", cmd:"curl -s http://localhost:11434/api/tags"},
    {expect:"JSON text with your model name. In PowerShell type `curl.exe` in place of `curl`."}]},

  {id:"b4", part:"b", when:"session", title:"Work", body:[
    {p:"Open your chat app (Open WebUI is at `http://localhost:8080`), start a new chat and pick the model."}]},

  {id:"b5", part:"b", when:"session", title:"Shut down", body:[
    {p:"Press Ctrl+C in the tunnel window. Then on vast.ai press Stop (keeps the model, bills a little for disk) or Destroy (bills nothing, the model is downloaded again next time)."}]},

  {id:"c1", part:"c", when:"once", title:"Install Docker in WSL", body:[
    {p:"Check the prompt first: it must be your own PC, not `root@C.…:/workspace`."},
    {where:"pc", cmd:"curl -fsSL https://get.docker.com | sudo sh\nsudo usermod -aG docker $USER"},
    {p:"Load the new group in this tab, then start Docker:"},
    {where:"pc", cmd:"newgrp docker"},
    {where:"pc", cmd:"sudo service docker start\ngroups\ndocker ps"},
    {expect:"`docker` in the groups list and an empty table with a `CONTAINER ID` header."}]},

  {id:"c2", part:"c", when:"once", title:"Start Open WebUI on your PC", body:[
    {p:"This block is safe to run every time. It creates the container only when none exists. The env file holds a fixed secret key, so saved connections still decrypt after a restart."},
    {where:"pc", cmd:
`[ -f ~/openwebui.env ] || echo "WEBUI_SECRET_KEY=$(openssl rand -hex 32)" > ~/openwebui.env
if docker ps -a --format '{{.Names}}' | grep -qx open-webui; then
  docker start open-webui >/dev/null && echo "open-webui already exists. It is running."
else
  docker run -d --name open-webui --restart always --network host \\
    --env-file ~/openwebui.env \\
    -e OLLAMA_BASE_URL=http://127.0.0.1:11434 \\
    -v open-webui:/app/backend/data \\
    ghcr.io/open-webui/open-webui:main
fi`},
    {expect:"Open `http://localhost:8080`. On a new install, create the admin account; the first account becomes admin."},
    {note:"To update Open WebUI: `docker pull ghcr.io/open-webui/open-webui:main`, then `docker rm -f open-webui`, then run the block again. The volume keeps your chats and settings."}]},

  {id:"c3", part:"c", when:"once", title:"Connect the chat app to the model", body:[
    {where:"chat", rows:[
      ["Where", "Admin Panel → Settings → Connections"],
      ["Ollama API", "`http://127.0.0.1:11434`, then the verify icon"]]},
    {where:"chat", rows:[
      ["Where", "Workspace → Models → your model"],
      ["Context Length", "`{ctx}`"],
      ["Function Calling", "`Native`. Tools and memory need this."],
      ["Think / Reasoning", "Off. Turn it on only for hard problems."]]},
    {note:"The tunnel (step B2) must be running, or the model list stays empty."}]}
];

// `match` marks fixes VastDeck can recognise in what the instance or ssh prints;
// their `hint` is then shown in Activity right away.
const GUIDE_FIXES = [
  {err:"no space left on device", when:"during the model download",
   fix:"The disk is full. Remove models you don't need with `ollama rm NAME`, delete half-finished downloads with `rm -f ~/.ollama/models/blobs/*-partial*` (on Vast's template the folder is `/workspace/ollama/models/blobs`), then check `df -h /`. Under 20 GB free after that means the disk is too small: destroy the instance and rent again with a bigger disk.",
   match:/no space left on device/i,
   hint:"The instance's disk is full. Remove models you don't need (type `ollama rm NAME` in the command box), or destroy the instance and rent again with a bigger Disk value: a disk cannot be enlarged later."},
  {err:"ssh: connect to host … Connection refused", when:"connecting or opening the tunnel",
   fix:"The Direct port is closed on that host, or sshd is not running. Use the Proxy line (step A7) and run step A6. On the Deck tab VastDeck tries the direct address first and falls back to Vast's relay by itself."},
  {err:"Permission denied (publickey)", when:"connecting or opening the tunnel",
   fix:"Your key is not on this instance. Run step A6. On the Deck tab VastDeck adds its key to an instance it follows by itself."},
  {err:"-bash: tmux: command not found, then the connection closes", when:"ssh login",
   fix:"Vast tries to start tmux. The tunnel command uses `-N`, which skips it. `touch ~/.no_auto_tmux` on the instance stops it for good.",
   match:/tmux: command not found/i,
   hint:"Vast tried to start tmux on login. Type `touch ~/.no_auto_tmux` in the command box to stop that for good."},
  {err:"curl to localhost:11434 returns nothing", when:"testing the tunnel",
   fix:"The tunnel points at the login proxy. Read the real port with step A5 and put it into Ollama port. On the Deck tab, Prepare finds the port by itself."},
  {err:"… does not support tools", when:"chat, with Function Calling on Native",
   fix:"Ollama on the instance is too old to read the model's tool settings. Check with the second block in step A4, then update Ollama with the block in step A3 (on the Deck tab: Update Ollama). Setting Function Calling to Default gets you working in the meantime."},
  {err:"no user query found in messages", when:"chat, after several tool calls",
   fix:"The chat outgrew the context window, so Ollama dropped your question from the start of it. Check the loaded size with `ollama ps` on the instance (CONTEXT column). Raise the context, start a new chat, and ask for less at a time."},
  {err:"Ollama: Network Problem, or Model … was not found", when:"chat app",
   fix:"The tunnel is down, so the chat app times out reaching Ollama. Open the tunnel again (step B2) and confirm with step B3. If the instance stopped or restarted, start it and read the port and host again. On the Deck tab VastDeck reopens a dropped tunnel by itself."},
  {err:"Model list is empty", when:"chat app",
   fix:"The tunnel is down. Run steps B2 and B3, then check the connection (step C3)."},
  {err:"Missing bearer authentication in header (/openai)", when:"chat app logs",
   fix:"A red herring, not your model. An unused OpenAI connection is switched on with no key. In Open WebUI: Admin → Settings → Connections → switch OpenAI API off, and set the Ollama connection's Auth to None."},
  {err:"Decrypt error on a saved connection after a restart", when:"Open WebUI on your PC",
   fix:"The secret key changed. The env file from step C2 prevents this. Delete the connection and add it again."},
  {err:"Model talks about a tool but never calls it", when:"chat",
   fix:"Set Function Calling to Native, enable the tool under the chat box, and name exactly what it should work on."},
  {err:"Answers start slowly", when:"chat",
   fix:"Turn Think off on the model, and keep the context at 65536 or lower."},
  {err:"failed to connect to the docker API … no such file or directory", when:"prompt shows root@C.…:/workspace",
   fix:"You are on the rented machine. Docker belongs on your PC. Type `exit` or open a new terminal tab on your PC."},
  {err:"permission denied while trying to connect to the docker API", when:"on your PC",
   fix:"Your user is not in the docker group yet: `sudo usermod -aG docker $USER`, then `newgrp docker`."},
  {err:"Conflict. The container name \"/open-webui\" is already in use", when:"docker run",
   fix:"The container already exists. The block in step C2 checks first and starts the existing one."}
];

const GUIDE_RULES = [
  "A token or password never goes into a chat, a screenshot or the text of a command. If one is exposed, delete it where it was made and create a new one.",
  "Nothing with a token goes on the rented machine. Keep tokens in apps on your own PC.",
  "The owner of the rented machine can read the prompts and code you send to the model. Send only what the model needs.",
  "A chat app that runs tools does so without asking. Give its tokens the smallest rights that still work.",
  "Before a long break, destroy the instance (a stopped one still bills for its disk) and delete tokens you no longer need."
];
