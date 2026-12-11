// The Manual tab's guide: the steps, fixes and safety rules of the "Qwen on Vast"
// runbook this app grew out of, as plain data. app.js draws them.
//
// Text in {braces} is filled in from your choice and your values, and text in
// `backticks` is shown as code. A command with a value still missing cannot be
// copied: running half a command in the wrong place was the most common mistake,
// which is also why every command says where it is run.
//
// Each system uses its own terminal: commands for this device are written for
// PowerShell on Windows, the Terminal on Linux and macOS, and Termux on Android,
// following the system the build is made for (never guessed from the browser).
// Text that differs per system is an object keyed by system ("windows", "linux",
// "macos", "android"), with "unix" for the last three and "other" for the rest.
// A step or item with `os` shows only on those systems.

const GUIDE_WHERE = {
  vast: "Browser · vast.ai",
  inst: "Instance · terminal",
  pc:   {windows:"This PC · PowerShell", linux:"This PC · Terminal", macos:"This Mac · Terminal", android:"This phone · Termux", other:"This PC · Terminal"},
  chat: "Chat app · browser"
};

const GUIDE_PARTS = [
  {key:"a", title:"Rent and prepare the GPU", text:"Repeat for every new instance. A destroyed instance loses its model and its SSH setup."},
  {key:"b", title:"Run a session", text:"The short loop for every day you use it."},
  {key:"c", title:"Chat app on your own PC", text:"Optional. Keeps chats, settings and any tokens on your PC; the rented machine then runs only the model. Open WebUI runs on port 3000 here, so it never clashes with VastDeck's own tunnel on 8080."},
  {key:"d", title:"The chat on the web", text:"Optional. Puts the chat on the internet through Cloudflare, with cloudflared running on this device (never on the rented machine). Make your own account in the chat first: the first account made in it becomes its administrator. On the Deck tab, card 6 does all of this by itself."}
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
      ["Environment", "`OLLAMA_FLASH_ATTENTION` = `{flash}`, `OLLAMA_KV_CACHE_TYPE` = `{kv}`, `OLLAMA_KEEP_ALIVE` = `{keep}`, `OLLAMA_CONTEXT_LENGTH` = `{ctx}` (optional)"],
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
    {where:"pc", cmd:{
      android:"ssh -p {sshPort} root@{sshHost} -N -L 11434:localhost:{ollamaPort} -L 8080:localhost:8080",
      other:"ssh{keyOpt} -p {sshPort} root@{sshHost} -N -L 11434:localhost:{ollamaPort}"}},
    {expect:"the Vast welcome text, then nothing. A silent window means the tunnel is up. Leave it open."},
    {os:["windows","linux","macos"], note:"Run it on the PC where your chat app runs. The `-i` part points ssh at VastDeck's own key, the one under Your values; with a key of your own there, it goes away."},
    {os:["android"], note:"Termux needs ssh once: `pkg install openssh`. Make a key with `ssh-keygen -t ed25519`, put the line from `cat ~/.ssh/id_ed25519.pub` under Your values and add it to Vast (step A1). The second -L leads to the instance's own chat."}]},

  {id:"b3", part:"b", when:"session", title:"Test the tunnel", body:[
    {where:"pc", cmd:{windows:"curl.exe -s http://localhost:11434/api/tags", other:"curl -s http://localhost:11434/api/tags"}},
    {expect:"JSON text with your model name."}]},

  {id:"b4", part:"b", when:"session", title:"Work", body:[
    {p:{android:"Open `http://localhost:8080` in your browser (the instance's own chat), start a new chat and pick the model.",
        other:"Open your chat app (Open WebUI from part C is at `http://localhost:3000`), start a new chat and pick the model."}}]},

  {id:"b5", part:"b", when:"session", title:"Shut down", body:[
    {p:"Press Ctrl+C in the tunnel window. Then on vast.ai press Stop (keeps the model, bills a little for disk) or Destroy (bills nothing, the model is downloaded again next time)."}]},

  // Part C, Windows: Open WebUI straight from PowerShell (no WSL, no Docker).
  {id:"c1", part:"c", when:"once", os:["windows"], title:"Install Open WebUI", body:[
    {p:"Install uv, the tool that fetches the right Python and Open WebUI for you:"},
    {where:"pc", cmd:"winget install --id=astral-sh.uv -e"},
    {note:"Without winget: `powershell -ExecutionPolicy ByPass -c \"irm https://astral.sh/uv/install.ps1 | iex\"`."},
    {p:"Close PowerShell, open a new window, then install Open WebUI. The first time it downloads a lot; give it a few minutes."},
    {where:"pc", cmd:"uv tool install --python 3.11 open-webui\nuv tool update-shell"},
    {expect:"`Installed 1 executable: open-webui`. Open a new PowerShell window once more, so it finds the command."},
    {note:"To update it later: `uv tool upgrade open-webui`."}]},

  {id:"c2", part:"c", when:"session", os:["windows"], title:"Start Open WebUI on your PC", body:[
    {p:"Run this in its own PowerShell window and leave it open while you chat. Your chats and settings stay in the folder it names."},
    {where:"pc", cmd:
`$dir = "$HOME\\open-webui"
New-Item -ItemType Directory -Force $dir | Out-Null
Set-Location $dir
$env:DATA_DIR = $dir
$env:OLLAMA_BASE_URL = "http://127.0.0.1:11434"
open-webui serve --host 127.0.0.1 --port 3000`},
    {expect:"`Uvicorn running on http://127.0.0.1:3000`. Open `http://localhost:3000`. On a new install, create the admin account; the first account becomes admin."},
    {note:"Always start it from that folder: the key that protects saved connections is kept there (.webui_secret_key), so they still work after a restart."}]},

  // Part C, Linux: Docker, as in the original runbook.
  {id:"c1", part:"c", when:"once", os:["linux"], title:"Install Docker", body:[
    {p:"Check the prompt first: it must be your own PC, not `root@C.…:/workspace`."},
    {where:"pc", cmd:"curl -fsSL https://get.docker.com | sudo sh\nsudo usermod -aG docker $USER"},
    {p:"Load the new group in this terminal, then start Docker:"},
    {where:"pc", cmd:"newgrp docker"},
    {where:"pc", cmd:"sudo systemctl start docker\ngroups\ndocker ps"},
    {expect:"`docker` in the groups list and an empty table with a `CONTAINER ID` header."}]},

  {id:"c2", part:"c", when:"once", os:["linux"], title:"Start Open WebUI on your PC", body:[
    {p:"This block is safe to run every time. It creates the container only when none exists. The env file holds a fixed secret key, so saved connections still decrypt after a restart."},
    {where:"pc", cmd:
`[ -f ~/openwebui.env ] || echo "WEBUI_SECRET_KEY=$(openssl rand -hex 32)" > ~/openwebui.env
if docker ps -a --format '{{.Names}}' | grep -qx open-webui; then
  docker start open-webui >/dev/null && echo "open-webui already exists. It is running."
else
  docker run -d --name open-webui --restart always --network host \\
    --env-file ~/openwebui.env \\
    -e HOST=127.0.0.1 -e PORT=3000 \\
    -e OLLAMA_BASE_URL=http://127.0.0.1:11434 \\
    -v open-webui:/app/backend/data \\
    ghcr.io/open-webui/open-webui:main
fi`},
    {expect:"Open `http://localhost:3000`. On a new install, create the admin account; the first account becomes admin."},
    {note:"To update Open WebUI: `docker pull ghcr.io/open-webui/open-webui:main`, then `docker rm -f open-webui`, then run the block again. The volume keeps your chats and settings."}]},

  // Part C, macOS: the same tool as on Windows, in the Terminal.
  {id:"c1", part:"c", when:"once", os:["macos"], title:"Install Open WebUI", body:[
    {p:"Install uv, the tool that fetches the right Python and Open WebUI for you, then Open WebUI itself. The first time it downloads a lot; give it a few minutes."},
    {where:"pc", cmd:"curl -LsSf https://astral.sh/uv/install.sh | sh"},
    {p:"Open a new Terminal window, then:"},
    {where:"pc", cmd:"uv tool install --python 3.11 open-webui\nuv tool update-shell"},
    {expect:"`Installed 1 executable: open-webui`. Open a new Terminal window once more, so it finds the command."},
    {note:"To update it later: `uv tool upgrade open-webui`."}]},

  {id:"c2", part:"c", when:"session", os:["macos"], title:"Start Open WebUI on your Mac", body:[
    {p:"Run this in its own Terminal window and leave it open while you chat. Your chats and settings stay in ~/open-webui."},
    {where:"pc", cmd:"mkdir -p ~/open-webui && cd ~/open-webui\nDATA_DIR=~/open-webui OLLAMA_BASE_URL=http://127.0.0.1:11434 open-webui serve --host 127.0.0.1 --port 3000"},
    {expect:"`Uvicorn running on http://127.0.0.1:3000`. Open `http://localhost:3000`. On a new install, create the admin account; the first account becomes admin."},
    {note:"Always start it from that folder: the key that protects saved connections is kept there (.webui_secret_key)."}]},

  {id:"c3", part:"c", when:"once", os:["windows","linux","macos"], title:"Connect the chat app to the model", body:[
    {where:"chat", rows:[
      ["Where", "Admin Panel → Settings → Connections"],
      ["Ollama API", "`http://127.0.0.1:11434`, then the verify icon"]]},
    {where:"chat", rows:[
      ["Where", "Workspace → Models → your model"],
      ["Context Length", "`{ctx}`"],
      ["Function Calling", "`Native`. Tools and memory need this."],
      ["Think / Reasoning", "Off. Turn it on only for hard problems."]]},
    {note:"The tunnel (step B2) must be running, or the model list stays empty."}]},

  // Part D: the chat on the web through cloudflared on this device. {webPort} is
  // the chat on this device: the chat app from part C on a PC, the instance's
  // own chat (brought by the tunnel) on a phone.
  {id:"d1", part:"d", when:"once", title:"Install cloudflared", body:[
    {where:"pc", cmd:{
      windows:"winget install --id Cloudflare.cloudflared",
      macos:"brew install cloudflared",
      linux:"curl -fsSLo cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb\nsudo dpkg -i cloudflared.deb",
      android:"pkg install cloudflared"}},
    {os:["windows"], note:"Open a new PowerShell window afterwards, so it finds cloudflared."},
    {os:["macos"], note:"This uses Homebrew (brew.sh)."},
    {os:["linux"], note:"For Debian and Ubuntu on an x64 PC. Cloudflare's downloads page has the package for other systems."},
    {note:"An email list (step D3) needs cloudflared 2026.9.2 or newer; `cloudflared --version` shows yours."}]},

  {id:"d2", part:"d", when:"once", title:"Your own address: set it up", body:[
    {p:"Only for an address on your own domain, which needs the domain in a Cloudflare account. The login opens Cloudflare in the browser (in Termux, open the link it prints): pick the domain there."},
    {where:"pc", cmd:"cloudflared tunnel login\ncloudflared tunnel create vastdeck-chat\ncloudflared tunnel route dns vastdeck-chat {webHost}"},
    {note:"The tunnel's key file stays in the .cloudflared folder in your home folder: keep it private. A name that is already in use in Cloudflare is not replaced."}]},

  {id:"d3", part:"d", when:"session", title:"Put the chat on the web", body:[
    {p:"Either a quick link, which needs no account:"},
    {where:"pc", cmd:"cloudflared tunnel --url http://127.0.0.1:{webPort}"},
    {expect:"a random `https://….trycloudflare.com` address. It changes every time and is meant for trying things out."},
    {note:"To let only certain people in, add `--allowed-mail you@example.com` (several: separated by commas). Cloudflare then asks each visitor for a code sent to one of those addresses."},
    {p:"Or your own address from step D2:"},
    {where:"pc", cmd:"cloudflared tunnel run --url http://127.0.0.1:{webPort} vastdeck-chat"},
    {expect:"`Registered tunnel connection`, four times. The chat is then at https://{webHost}."},
    {note:{android:"Port 8080 is the instance's own chat, which the tunnel (step B2) brings to this phone. Ctrl+C takes it off the web.",
           other:"Port 3000 is the chat app from part C. Ctrl+C takes it off the web."}}]}
];

// `match` marks fixes VastDeck can recognise in what the instance or ssh prints;
// their `hint` is then shown in Activity right away. `os` limits a fix to those
// systems (the error only happens there).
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
  {os:["windows"], err:"ssh : The term 'ssh' is not recognized", when:"PowerShell, opening the tunnel",
   fix:"The OpenSSH client is not installed. On the Deck tab press Install OpenSSH (step 2), or run `Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0` in a PowerShell window opened as administrator."},
  {os:["android"], err:"ssh: command not found", when:"Termux, opening the tunnel",
   fix:"Install it once with `pkg install openssh`."},
  {err:"curl to localhost:11434 returns nothing", when:"testing the tunnel",
   fix:"The tunnel is closed, or it points at the login proxy. Check that the tunnel window is still open, then read the real port with step A5 and put it into Ollama port. On the Deck tab, Prepare finds the port by itself."},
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
  {os:["windows","linux","macos"], err:"Decrypt error on a saved connection after a restart", when:"Open WebUI on your PC",
   fix:{linux:"The secret key changed. The env file from step C2 prevents this. Delete the connection and add it again.",
        other:"The secret key changed, which happens when Open WebUI is started from another folder. Always start it with the block in step C2, which moves into its own folder first. Delete the connection and add it again."}},
  {os:["windows"], err:"uv (or open-webui) : The term is not recognized", when:"PowerShell, part C",
   fix:"PowerShell has not read the new PATH yet. Close the window and open a new one. If open-webui is still not found, run `uv tool update-shell` and open a new window again."},
  {os:["windows","macos"], err:"address already in use, or [Errno 10048], on port 3000", when:"starting Open WebUI",
   fix:"Another program already uses port 3000 (often an Open WebUI that is still running in another window). Close that one, or start this one with `--port 3001` and open `http://localhost:3001`."},
  {err:"Model talks about a tool but never calls it", when:"chat",
   fix:"Set Function Calling to Native, enable the tool under the chat box, and name exactly what it should work on."},
  {err:"Answers start slowly", when:"chat",
   fix:"Turn Think off on the model, and keep the context at 65536 or lower."},
  {os:["linux"], err:"failed to connect to the docker API … no such file or directory", when:"prompt shows root@C.…:/workspace",
   fix:"You are on the rented machine. Docker belongs on your PC. Type `exit` or open a new terminal on your PC."},
  {os:["linux"], err:"permission denied while trying to connect to the docker API", when:"on your PC",
   fix:"Your user is not in the docker group yet: `sudo usermod -aG docker $USER`, then `newgrp docker`."},
  {os:["linux"], err:"Conflict. The container name \"/open-webui\" is already in use", when:"docker run",
   fix:"The container already exists. The block in step C2 checks first and starts the existing one."},
  {os:["windows"], err:"cloudflared : The term 'cloudflared' is not recognized", when:"PowerShell, part D",
   fix:"PowerShell has not read the new PATH yet. Close the window and open a new one."},
  {err:"An A, AAAA, or CNAME record with that host already exists", when:"step D2, route dns",
   fix:"That name is already used in your domain's DNS at Cloudflare. Pick another name under Your values, or delete that record in Cloudflare first."},
  {err:"Error 1033 on the web address", when:"browser, part D",
   fix:"cloudflared is not running for that address. Run the own-address command in step D3 again and leave its window open."},
  {err:"Bad gateway (502) on the web address", when:"browser, part D",
   fix:{android:"cloudflared runs, but nothing answers on port 8080 here. Open the tunnel first (step B2).",
        other:"cloudflared runs, but nothing answers on port 3000 here. Start the chat app first (part C)."}}
];

const GUIDE_RULES = [
  "A token or password never goes into a chat, a screenshot or the text of a command. If one is exposed, delete it where it was made and create a new one.",
  "Nothing with a token goes on the rented machine. Keep tokens in apps on your own PC.",
  "The owner of the rented machine can read the prompts and code you send to the model. Send only what the model needs.",
  "A chat app that runs tools does so without asking. Give its tokens the smallest rights that still work.",
  "Before a long break, destroy the instance (a stopped one still bills for its disk) and delete tokens you no longer need."
];
