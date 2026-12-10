// VastDeck front end. The Deck tab works anywhere; the Connect and Log tabs talk
// to the app's backend (Vast API, system ssh, log) and only work inside the app.

// Mirrors catalog.json so the UI runs standalone. Keep the two in step.
// `vast` lists the card names Vast.ai uses in offer searches.
const CAT = {
  models:[
    {key:"q38",name:"Qwen3.8-27B",defaultCtx:65536,ollama:"huihui_ai/qwen3.8-abliterated",vllm:"huihui-ai/Huihui-Qwen3.8-27B-abliterated",sizeGB:{fp4:17,fp8:30,bf16:54}},
    {key:"q4",name:"Qwen4-35B-A3B",defaultCtx:131072,ollama:"orcarouter/qwen4-35b-a3b-abliterated",vllm:"OBLITERATUS/Qwen4-35B-A3B-OBLITERATED",sizeGB:{fp4:33,fp8:40,bf16:70}}
  ],
  gpus:[
    {key:"5090",name:"RTX 5090",vast:["RTX 5090"],cost:"0.60–0.90",fp4:true,opt:{kv:"q4_0",mem:0.92,maxCtx:32768,prec:"fp8"}},
    {key:"pro6000",name:"RTX PRO 6000",vast:["RTX PRO 6000","RTX PRO 6000 WS","RTX 6000 PRO"],cost:"1.34–1.60",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:131072,prec:"fp4"}},
    {key:"h100",name:"H100",vast:["H100 SXM","H100 NVL","H100 PCIE","H100"],cost:"1.60–1.90",fp4:false,opt:{kv:"q8_0",mem:0.92,maxCtx:131072,prec:"fp8"}},
    {key:"h200",name:"H200",vast:["H200","H200 NVL"],cost:"3.30–4.80",fp4:false,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp8"}},
    {key:"b200",name:"B200",vast:["B200"],cost:"7.50–10.00",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp4"}}
  ],
  stacks:[{key:"ollama",name:"Ollama"},{key:"vllm",name:"vLLM"}],
  // Image used for automatic rentals: Ollama and the Open WebUI chat in one container.
  image:"ghcr.io/open-webui/open-webui:ollama"
};

const T = window.__TAURI__;
const inApp = !!T;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inv = (cmd, args) => inApp ? T.core.invoke(cmd, args) : Promise.reject("This works inside the VastDeck app.");
const store = {
  get(k, d){ try{ const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
};

// ---------------------------------------------------------------- Deck
const pick = Object.assign({model:"q4",gpu:"pro6000",stack:"ollama"}, store.get("vd.pick", {}));
let plan = null, lastCmd = "";

function seg(elId, items, sel, on){
  const el = $(elId); el.innerHTML = "";
  items.forEach(it => { const b = document.createElement("button");
    b.textContent = it.name; b.setAttribute("aria-pressed", it.key === sel);
    b.onclick = () => on(it.key); el.appendChild(b); });
}
const roundUp10 = n => Math.ceil(n / 10) * 10;

function render(){
  const m = CAT.models.find(x => x.key === pick.model) || CAT.models[0],
        g = CAT.gpus.find(x => x.key === pick.gpu) || CAT.gpus[0],
        s = pick.stack;
  const prec = g.opt.prec, size = m.sizeGB[prec] || m.sizeGB.fp8;
  const ctx = Math.min(m.defaultCtx, g.opt.maxCtx);
  const disk = Math.max(40, roundUp10(size + 15));
  const id = s === "vllm" ? m.vllm : m.ollama;
  plan = {m, g, s, prec, ctx, disk, id};
  $("plan").innerHTML = `
    <div class="row"><span class="k">Model</span><span class="v">${m.name}<span class="pill">${s === "vllm" ? "safetensors" : "GGUF"}</span></span></div>
    <div class="row"><span class="k">Context (num_ctx)</span><span class="v">${ctx.toLocaleString()} <span class="pill">${ctx / 1024}K</span></span></div>
    <div class="row"><span class="k">Recommended disk</span><span class="v">${disk} GB</span></div>
    <div class="row"><span class="k">Precision</span><span class="v">${prec.toUpperCase()}${g.fp4 && prec === "fp4" ? ' <span class="pill">Blackwell</span>' : ""}</span></div>
    <div class="row"><span class="k">KV-cache quant</span><span class="v">${g.opt.kv}</span></div>
    <div class="row"><span class="k">GPU memory util</span><span class="v">${Math.round(g.opt.mem * 100)}%</span></div>
    <div class="row"><span class="k">Est. cost</span><span class="v">$${g.cost}/hr</span></div>`;
  const c = $("cmd");
  if(s === "vllm"){
    const parts = ["vllm serve " + id, "  --max-model-len " + ctx];
    if(prec === "fp4") parts.push("  --quantization modelopt_fp4");
    parts.push("  --gpu-memory-utilization " + g.opt.mem, "  --kv-cache-dtype fp8");
    lastCmd = parts.join("\n");
    c.innerHTML = `<span class="flag">vllm</span> serve <span class="str">${id}</span>` +
      `\n  <span class="flag">--max-model-len</span> ${ctx}` +
      (prec === "fp4" ? `\n  <span class="flag">--quantization</span> modelopt_fp4` : "") +
      `\n  <span class="flag">--gpu-memory-utilization</span> ${g.opt.mem}` +
      `\n  <span class="flag">--kv-cache-dtype</span> fp8`;
  }else{
    lastCmd = "OLLAMA_KV_CACHE_TYPE=" + g.opt.kv + " ollama serve\nollama run " + id + "\n  -- /set parameter num_ctx " + ctx;
    c.innerHTML = `<span class="flag">OLLAMA_KV_CACHE_TYPE</span>=<span class="str">${g.opt.kv}</span> ollama serve` +
      `\n<span class="flag">ollama</span> run <span class="str">${id}</span>` +
      `\n  <span class="flag">--</span> /set parameter num_ctx ${ctx}`;
  }
  seg("seg-model", CAT.models, pick.model, k => { pick.model = k; render(); });
  seg("seg-gpu", CAT.gpus, pick.gpu, k => { pick.gpu = k; render(); });
  seg("seg-stack", CAT.stacks, pick.stack, k => { pick.stack = k; render(); });
  $("txt-want").textContent = `Looking for: 1× ${g.name}, ${disk} GB disk, for ${m.name} (${s === "vllm" ? "vLLM" : "Ollama"}).`;
}

// ---------------------------------------------------------------- small helpers
let toastTimer;
function toast(msg){
  const t = $("toast"); t.textContent = String(msg); t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 3800);
}
function copy(text){
  try{ if(navigator.clipboard){ navigator.clipboard.writeText(text); return; } }catch(e){}
  const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta);
  ta.select(); try{ document.execCommand("copy"); }catch(e){} ta.remove();
}
function dot(id, state){ $(id).className = "dot" + (state ? " " + state : ""); }
function showTab(name){
  ["deck","connect","log"].forEach(t => { $("tab-" + t).hidden = t !== name; });
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === name));
  if(name === "connect") refreshPc();
}
function appendLine(box, text, cls){
  const d = document.createElement("div"); if(cls) d.className = cls; d.textContent = text;
  box.appendChild(d);
  while(box.childNodes.length > 600) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
  return d;
}
const act = (text, cls) => appendLine($("activity"), text, cls);
function actProgress(text){
  const box = $("activity"), last = box.lastChild;
  if(last && last.dataset && last.dataset.prog){ last.textContent = text; box.scrollTop = box.scrollHeight; }
  else { act(text, "dim").dataset.prog = "1"; }
}
// Two-click confirmation for actions that cost money or cannot be undone.
function confirmClick(btn, armedText, fn){
  const label = btn.textContent; let armed = false, timer;
  btn.addEventListener("click", () => {
    if(!armed){ armed = true; btn.textContent = armedText;
      timer = setTimeout(() => { armed = false; btn.textContent = label; }, 4500); return; }
    clearTimeout(timer); armed = false; btn.textContent = label; fn();
  });
}
let busy = false;
async function guarded(name, fn){
  if(busy){ toast("Still working on the previous step."); return; }
  busy = true;
  try{ await fn(); }
  catch(e){ act(name + " failed: " + e, "err"); toast(String(e)); }
  finally{ busy = false; }
}

// ---------------------------------------------------------------- Connect: state
const conn = Object.assign({id:null, host:"", port:0, status:"", dph:null, ollamaPort:11434, chatPort:8080, localChat:8080},
                           store.get("vd.conn", {}));
function saveConn(){ store.set("vd.conn", conn); renderConn(); }
function renderConn(){
  $("i-id").textContent = conn.id ? "#" + conn.id : (conn.host ? "pasted by hand" : "none yet");
  $("i-status").textContent = conn.status || "—";
  $("i-addr").textContent = conn.host ? conn.host + ":" + conn.port : "—";
  $("i-cost").textContent = conn.dph ? "$" + Number(conn.dph).toFixed(3) + "/hr" : "—";
  $("p-ollama").value = conn.ollamaPort; $("p-chat").value = conn.chatPort; $("p-local").value = conn.localChat;
  const has = !!conn.host;
  ["btn-i-prep","btn-i-tunnel","btn-i-chat","btn-cmd"].forEach(b => $(b).disabled = !has);
  ["btn-i-refresh","btn-i-stop","btn-i-destroy"].forEach(b => $(b).disabled = !conn.id);
}
function readPorts(){
  const n = id => { const v = parseInt($(id).value, 10); return v > 0 && v < 65536 ? v : 0; };
  conn.ollamaPort = n("p-ollama") || 11434; conn.chatPort = n("p-chat") || 8080; conn.localChat = n("p-local") || 8080;
  store.set("vd.conn", conn);
}

// ---------------------------------------------------------------- Connect: this PC
let pubkey = "", os = "";
async function refreshPc(){
  if(!inApp){ $("txt-ssh").textContent = "OpenSSH: checked inside the app"; $("txt-key").textContent = "SSH key: checked inside the app"; return; }
  try{
    const st = await inv("ssh_status");
    pubkey = st.pubkey || "";
    dot("dot-ssh", st.ssh ? "ok" : "bad");
    $("txt-ssh").textContent = st.ssh ? "OpenSSH is installed" : "OpenSSH is not installed on this PC";
    $("btn-ssh-install").hidden = !!st.ssh;
    dot("dot-key", pubkey ? "ok" : (st.ssh ? "wait" : ""));
    $("txt-key").textContent = pubkey ? "SSH key ready (made for VastDeck)" : "No VastDeck SSH key yet";
    $("btn-key-make").hidden = !!pubkey || !st.ssh;
    $("btn-key-copy").hidden = !pubkey;
  }catch(e){ $("txt-ssh").textContent = "Check failed: " + e; }
  refreshApi();
}
async function refreshApi(){
  if(!inApp) return;
  try{
    const s = await inv("settings_status");
    dot("dot-api", s.has_key ? "ok" : "");
    $("txt-api").textContent = s.has_key ? "API key saved (ends in " + s.key_hint + ")" : "API key: not saved";
    $("btn-api-forget").hidden = !s.has_key;
    return s.has_key;
  }catch(e){ return false; }
}
async function ensurePc(){
  let st = await inv("ssh_status");
  if(!st.ssh){
    act("OpenSSH is missing — installing it (Windows will ask for permission)…", "step");
    await inv("install_ssh");
    st = await inv("ssh_status");
  }
  pubkey = await inv("ensure_key");
  await refreshPc();
  return pubkey;
}

// ---------------------------------------------------------------- Connect: offers and renting
function renderOffers(list){
  const box = $("offers"); box.innerHTML = "";
  list.forEach(o => {
    const row = document.createElement("div"); row.className = "offer";
    const info = document.createElement("div"); info.className = "grow";
    const b = document.createElement("b");
    b.textContent = (o.gpu_name || "GPU") + " · $" + Number(o.dph_total || 0).toFixed(3) + "/hr";
    const sm = document.createElement("small");
    sm.textContent = [o.geolocation, o.inet_down ? Math.round(o.inet_down) + " Mbps down" : "",
      o.reliability2 ? "reliability " + (o.reliability2 * 100).toFixed(1) + "%" : ""].filter(Boolean).join(" · ");
    info.appendChild(b); info.appendChild(sm);
    const btn = document.createElement("button"); btn.className = "btn sm"; btn.textContent = "Rent";
    confirmClick(btn, "Click again: billing starts", () => guarded("Renting", () => rentAndLaunch(o)));
    row.appendChild(info); row.appendChild(btn); box.appendChild(row);
  });
}
async function findOffers(){
  $("txt-offers").hidden = true; $("offers").innerHTML = "";
  if(!(await refreshApi())) throw "Save your Vast API key first (step 2).";
  act("Searching Vast for " + plan.g.name + " offers…", "step");
  const offers = await inv("vast_search", {gpuNames: plan.g.vast, disk: plan.disk});
  if(!offers || !offers.length){
    $("txt-offers").hidden = false;
    $("txt-offers").textContent = "No matching offers right now. Try another GPU on the Deck tab, or rent in the Vast console and paste the SSH line below.";
    act("No offers found.", "err"); return;
  }
  renderOffers(offers);
  act(offers.length + " offer(s) found, cheapest first. Pick one to rent.", "good");
}
function onstartScript(){
  // Runs once when the container starts: make the settings visible to ssh
  // sessions, then start Ollama and the chat UI that ship in the image.
  return "env | grep -E '^(OLLAMA_|WEBUI_|USE_|PORT=)' >> /etc/environment; touch /root/.no_auto_tmux; " +
         "cd /app/backend && nohup bash start.sh > /var/log/openwebui.log 2>&1 &";
}
async function rentAndLaunch(offer){
  if(plan.s !== "ollama") throw "Automatic launch supports the Ollama stack for now. Switch Stack to Ollama on the Deck tab.";
  const pk = await ensurePc();
  act("Adding this PC's public key to your Vast account…", "step");
  await inv("vast_add_key", {pubkey: pk});
  act("Renting " + (offer.gpu_name || "the GPU") + " at $" + Number(offer.dph_total || 0).toFixed(3) + "/hr…", "step");
  const id = await inv("vast_create", {
    offerId: offer.id, disk: plan.disk, image: CAT.image, onstart: onstartScript(), label: "vastdeck",
    env: {OLLAMA_FLASH_ATTENTION:"1", OLLAMA_KV_CACHE_TYPE: plan.g.opt.kv, OLLAMA_KEEP_ALIVE:"-1", OLLAMA_CONTEXT_LENGTH: String(plan.ctx)}
  });
  Object.assign(conn, {id, host:"", port:0, status:"created", dph: offer.dph_total, ollamaPort:11434, chatPort:8080});
  saveConn(); $("offers").innerHTML = "";
  act("Instance #" + id + " created. Waiting for it to start (this usually takes a few minutes)…", "good");
  await waitRunning();
  try{ await inv("vast_attach_key", {id: conn.id, pubkey: pk}); }catch(e){}
  await launchChain();
}
async function waitRunning(){
  const t0 = Date.now(); let last = "";
  while(Date.now() - t0 < 25 * 60 * 1000){
    const i = await inv("vast_instance", {id: conn.id});
    const st = (i && i.actual_status) || "starting";
    conn.status = st + (i && i.status_msg ? " — " + String(i.status_msg).trim().slice(0, 80) : "");
    if(i && i.ssh_host){ conn.host = i.ssh_host; conn.port = i.ssh_port; }
    if(i && i.dph_total) conn.dph = i.dph_total;
    saveConn();
    if(conn.status !== last){ act("Status: " + conn.status); last = conn.status; }
    if(st === "running" && conn.host && conn.port) return;
    if(["exited","offline","unknown"].includes(st)) throw "The instance stopped with status '" + st + "'. Destroy it and try another offer.";
    await sleep(10000);
  }
  throw "The instance did not start within 25 minutes. Check it in the Vast console.";
}
async function waitSsh(){
  act("Connecting over SSH to " + conn.host + ":" + conn.port + "…", "step");
  try{ await inv("ssh_forget", {host: conn.host, port: conn.port}); }catch(e){}
  let err = "";
  for(let n = 0; n < 24; n++){
    try{ const out = await inv("ssh_test", {host: conn.host, port: conn.port}); act("SSH works (" + out.split("\n").pop() + ").", "good"); return; }
    catch(e){ err = String(e); actProgress("Not reachable yet (" + err.slice(0, 90) + "), retrying…"); await sleep(8000); }
  }
  throw "SSH did not come up: " + err;
}

// ---------------------------------------------------------------- Connect: remote scripts and tunnel
const waiters = {};
function waitDone(id){ return new Promise(res => { waiters[id] = res; }); }
function prepScript(){
  const model = plan.id;
  if(!/^[A-Za-z0-9_.\/:\-]+$/.test(model)) throw "The model name has unexpected characters.";
  return [
    'echo "== Disk =="; df -h / | tail -1',
    'echo "== GPU =="; nvidia-smi -L 2>&1 | head -4',
    'P=""',
    '[ -n "$OLLAMA_HOST" ] && P="${OLLAMA_HOST##*:}"',
    '[ -z "$P" ] && [ -r /etc/environment ] && P=$(grep -m1 "^OLLAMA_HOST=" /etc/environment | sed "s/.*://; s/[^0-9]//g")',
    'case "$P" in ""|*[!0-9]*) P=$(ss -tlnp 2>/dev/null | grep -i ollama | grep -o ":[0-9]* " | head -1 | tr -d ": ");; esac',
    'P=${P:-11434}',
    'echo "== Waiting for Ollama on port $P =="',
    'for i in $(seq 1 90); do curl -s -m 2 "http://127.0.0.1:$P/api/version" >/dev/null 2>&1 && break; sleep 2; done',
    'curl -s -m 3 "http://127.0.0.1:$P/api/version" >/dev/null 2>&1 || { echo "Ollama is not answering on port $P"; exit 3; }',
    'echo "VASTDECK_OLLAMA_PORT=$P"',
    'export OLLAMA_HOST="127.0.0.1:$P"',
    'echo "== Downloading the model (large; progress below) =="',
    'ollama pull ' + model + ' || exit 4',
    'echo "== Models on the instance =="; ollama list',
    'for C in 8080 18080 3000; do curl -s -m 2 -o /dev/null "http://127.0.0.1:$C/" 2>/dev/null && { echo "VASTDECK_CHAT_PORT=$C"; break; }; done',
    'echo "VASTDECK_READY"'
  ].join("\n");
}
async function prepare(){
  if(!conn.host) throw "No instance address yet.";
  act("Preparing the instance: checking it and downloading " + plan.m.name + "…", "step");
  const done = waitDone("prep");
  await inv("remote_run", {host: conn.host, port: conn.port, script: prepScript(), id: "prep"});
  const code = await done;
  if(code !== 0) throw "The preparation script stopped with code " + code + " (details above and in the Log tab).";
  act("Instance is prepared.", "good");
}
async function openTunnel(){
  readPorts();
  act("Opening the tunnel…", "step");
  await inv("tunnel_start", {host: conn.host, port: conn.port, ollamaPort: conn.ollamaPort, chatPort: conn.chatPort, localChatPort: conn.localChat});
  act("Tunnel open: chat at http://localhost:" + conn.localChat + ", model API at http://localhost:11434.", "good");
  pollTunnel();
}
async function openChat(){ await inv("open_url", {url: "http://localhost:" + conn.localChat}); }
async function launchChain(){
  await waitSsh();
  await prepare();
  await openTunnel();
  await openChat();
  act("Done. The chat is open in your browser. Destroy the instance here when you finish, or it keeps billing.", "good");
}
async function pollTunnel(){
  if(!inApp) return;
  let up = false; try{ up = await inv("tunnel_status"); }catch(e){}
  $("i-tunnel").textContent = up ? "open" : "closed";
  $("btn-i-tunnel").textContent = up ? "Close tunnel" : "Open tunnel";
}

// ---------------------------------------------------------------- wiring
function wire(){
  document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));
  document.querySelectorAll("[data-url]").forEach(b => b.onclick = () =>
    inv("open_url", {url: b.dataset.url}).catch(() => window.open(b.dataset.url, "_blank")));

  $("btn-save").onclick = () => { store.set("vd.pick", pick); toast("Saved. VastDeck will start with this choice."); };
  $("btn-launch").onclick = () => {
    showTab("connect");
    if(!inApp){ toast("Provisioning runs inside the VastDeck app."); return; }
    guarded("Provision", async () => {
      if(plan.s !== "ollama") throw "Automatic launch supports the Ollama stack for now. Switch Stack to Ollama on the Deck tab (the vLLM command above is ready to copy).";
      await ensurePc();
      if(conn.host && conn.status && conn.status.startsWith("running")){ act("You already have an instance. Continuing with it.", "step"); await launchChain(); return; }
      await findOffers();
    });
  };

  $("btn-pc-check").onclick = refreshPc;
  $("btn-ssh-install").onclick = () => guarded("Install", async () => { act("Installing OpenSSH (Windows will ask for permission)…", "step"); const m = await inv("install_ssh"); act(m, "good"); await refreshPc(); });
  $("btn-key-make").onclick = () => guarded("Create key", async () => { await inv("ensure_key"); act("SSH key created.", "good"); await refreshPc(); });
  $("btn-key-copy").onclick = () => { copy(pubkey); toast("Public key copied. It is safe to share; paste it under Keys in the Vast console if you rent by hand."); };

  $("btn-api-save").onclick = () => guarded("Save key", async () => {
    const key = $("in-api").value.trim(); if(!key) throw "Paste the API key first.";
    await inv("settings_set_key", {key}); $("in-api").value = "";
    try{ const list = await inv("vast_instances"); act("API key works. " + (list ? list.length : 0) + " instance(s) on the account.", "good"); }
    catch(e){ await inv("settings_set_key", {key: ""}); await refreshApi(); throw "Vast did not accept that key, so it was not kept. " + e; }
    await refreshApi();
  });
  confirmClick($("btn-api-forget"), "Click again to remove", () => guarded("Remove key", async () => { await inv("settings_set_key", {key: ""}); await refreshApi(); }));

  $("btn-offers").onclick = () => guarded("Offer search", findOffers);
  $("in-line").addEventListener("input", e => {
    const t = e.target.value, msg = $("txt-line");
    const m = /-p\s*(\d{2,5})\s+\S*?@([A-Za-z0-9.\-]+)/.exec(t);
    if(m){
      Object.assign(conn, {id:null, host:m[2], port:parseInt(m[1], 10), status:"pasted by hand", dph:null});
      saveConn(); msg.textContent = "Read port " + m[1] + " and host " + m[2] + ". Now use Prepare, then Open tunnel.";
    }else if(t.trim()){ msg.textContent = "No port and host found. It should look like: ssh -p 12345 root@ssh4.vast.ai"; }
    else{ msg.textContent = ""; }
  });

  ["p-ollama","p-chat","p-local"].forEach(id => $(id).addEventListener("change", readPorts));
  $("btn-i-refresh").onclick = () => guarded("Refresh", async () => {
    const i = await inv("vast_instance", {id: conn.id});
    if(!i || !i.id){ conn.status = "not found (destroyed?)"; saveConn(); return; }
    conn.status = i.actual_status || "unknown"; if(i.ssh_host){ conn.host = i.ssh_host; conn.port = i.ssh_port; }
    if(i.dph_total) conn.dph = i.dph_total; saveConn(); pollTunnel();
  });
  $("btn-i-prep").onclick = () => guarded("Prepare", async () => { await ensurePc(); await waitSsh(); await prepare(); });
  $("btn-i-tunnel").onclick = () => guarded("Tunnel", async () => {
    if(await inv("tunnel_status")){ await inv("tunnel_stop"); act("Tunnel closed."); pollTunnel(); } else { await openTunnel(); }
  });
  $("btn-i-chat").onclick = () => guarded("Open chat", async () => { if(!(await inv("tunnel_status"))) await openTunnel(); await openChat(); });
  confirmClick($("btn-i-stop"), "Click again to stop", () => guarded("Stop", async () => {
    await inv("tunnel_stop"); await inv("vast_set_state", {id: conn.id, state: "stopped"}); conn.status = "stopping"; saveConn(); pollTunnel();
    act("Instance asked to stop. Its disk still bills a little until you destroy it.", "good");
  }));
  confirmClick($("btn-i-destroy"), "Click again: deletes it", () => guarded("Destroy", async () => {
    await inv("tunnel_stop"); await inv("vast_destroy", {id: conn.id});
    act("Instance #" + conn.id + " destroyed. Billing has stopped.", "good");
    Object.assign(conn, {id:null, host:"", port:0, status:"", dph:null}); saveConn(); pollTunnel();
  }));
  const runCmd = () => guarded("Command", async () => {
    const c = $("in-cmd").value.trim(); if(!c) return;
    act("$ " + c, "step"); const done = waitDone("cmd");
    await inv("remote_run", {host: conn.host, port: conn.port, script: c + "\n", id: "cmd"});
    const code = await done; if(code !== 0) act("(exit code " + code + ")", "dim"); $("in-cmd").value = "";
  });
  $("btn-cmd").onclick = runCmd;
  $("in-cmd").addEventListener("keydown", e => { if(e.key === "Enter") runCmd(); });

  // Log tab
  const logPrefs = Object.assign({on:true, diag:false}, store.get("vd.log", {}));
  $("log-on").checked = logPrefs.on; $("log-diag").checked = logPrefs.diag;
  const pushLog = () => { const p = {on: $("log-on").checked, diag: $("log-diag").checked}; store.set("vd.log", p);
    inv("log_config", {enabled: p.on, diagnostic: p.diag}).catch(() => {}); };
  $("log-on").onchange = pushLog; $("log-diag").onchange = pushLog;
  $("btn-log-save").onclick = () => inv("log_save").then(p => toast("Log saved: " + p)).catch(e => toast(e));
  $("btn-log-copy").onclick = () => { copy($("log-out").innerText); toast("Log copied."); };
  $("btn-log-clear").onclick = () => { inv("log_clear").catch(() => {}); $("log-out").innerHTML = ""; };
  if(inApp) pushLog();
}

function showAdvisory(s){
  const bar = document.createElement("div"); bar.className = "banner";
  const txt = document.createElement("span"); txt.style.flex = "1";
  txt.innerHTML = "This PC (" + Number(s.ram_gb) + " GB RAM) runs <b>VastDeck Lite</b> more smoothly.";
  const get = document.createElement("a"); get.textContent = "Get Lite";
  get.onclick = () => inv("open_url", {url: "https://github.com/Najip/VastDeck/releases"}).catch(() => {});
  const x = document.createElement("span"); x.className = "x"; x.textContent = "Continue"; x.onclick = () => bar.remove();
  bar.appendChild(txt); bar.appendChild(get); bar.appendChild(x);
  $("advisory-slot").appendChild(bar);
}

async function init(){
  render(); wire(); renderConn();
  if(!inApp) return;
  T.event.listen("vd-log", e => appendLine($("log-out"), e.payload));
  T.event.listen("vd-out", e => {
    const p = e.payload, line = p.line || "";
    const mo = /^VASTDECK_OLLAMA_PORT=(\d+)/.exec(line), mc = /^VASTDECK_CHAT_PORT=(\d+)/.exec(line);
    if(mo){ conn.ollamaPort = parseInt(mo[1], 10); saveConn(); return; }
    if(mc){ conn.chatPort = parseInt(mc[1], 10); saveConn(); return; }
    if(line === "VASTDECK_READY") return;
    if(p.replace) actProgress(line); else act(line, p.err && p.id === "tunnel" ? "err" : "");
  });
  T.event.listen("vd-done", e => { const w = waiters[e.payload.id]; if(w){ delete waiters[e.payload.id]; w(e.payload.code); } });
  try{
    (await inv("log_get")).forEach(l => appendLine($("log-out"), l));
    const info = await inv("app_info"); os = info.os || "";
    $("edtag").textContent = info.edition + " edition \u00b7 v" + info.version;
    if (info.edition === "Full") {
      const specs = await inv("detect_specs");
      if (specs && specs.recommend_lite) showAdvisory(specs);
    }
  } catch (e) { /* not in app context */ }
  pollTunnel();
  setInterval(pollTunnel, 15000);
}
init();
