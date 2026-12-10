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
    {key:"pro6000",name:"RTX PRO 6000",vast:["RTX PRO 6000 S","RTX PRO 6000 WS","RTX PRO 6000","RTX 6000 PRO"],cost:"1.34–1.60",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:131072,prec:"fp4"}},
    {key:"h100",name:"H100",vast:["H100 SXM","H100 NVL","H100 PCIE","H100"],cost:"1.60–1.90",fp4:false,opt:{kv:"q8_0",mem:0.92,maxCtx:131072,prec:"fp8"}},
    {key:"h200",name:"H200",vast:["H200","H200 NVL"],cost:"3.30–4.80",fp4:false,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp8"}},
    {key:"b200",name:"B200",vast:["B200"],cost:"7.50–10.00",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp4"}}
  ],
  stacks:[{key:"ollama",name:"Ollama"},{key:"vllm",name:"vLLM"}],
  // Image used for automatic rentals: Ollama and the Open WebUI chat in one container.
  image:"ghcr.io/open-webui/open-webui:ollama",
  // Label put on instances VastDeck rents, so it can find them again later.
  label:"vastdeck"
};

const T = window.__TAURI__;
const inApp = !!T;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inv = (cmd, args) => inApp ? T.core.invoke(cmd, args) : Promise.reject("This works inside the VastDeck app.");
const msg = e => (e && e.message) ? e.message : String(e);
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
  // `need`: what the download itself takes. Ollama pulls its default (4-bit) file
  // whatever the GPU; vLLM pulls the precision chosen for the GPU.
  const need = s === "vllm" ? size : m.sizeGB.fp4;
  plan = {m, g, s, prec, ctx, disk, id, need};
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
  // A new choice makes any offer list on the Connect tab out of date.
  const change = fn => k => { fn(k); clearOffers(); render(); };
  seg("seg-model", CAT.models, pick.model, change(k => { pick.model = k; }));
  seg("seg-gpu", CAT.gpus, pick.gpu, change(k => { pick.gpu = k; }));
  seg("seg-stack", CAT.stacks, pick.stack, change(k => { pick.stack = k; }));
  $("txt-want").textContent = `Looking for: 1× ${g.name}, ${disk} GB disk, for ${m.name} (${s === "vllm" ? "vLLM" : "Ollama"}).`;
}

// ---------------------------------------------------------------- small helpers
let toastTimer;
function toast(text){
  const t = $("toast"); t.textContent = String(text); t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 3800);
}
function copy(text){
  const old = () => { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta);
    ta.select(); try{ document.execCommand("copy"); }catch(e){} ta.remove(); };
  // writeText fails by rejecting its promise, not by throwing, so catch both ways.
  try{ if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(text).catch(old); return; } }catch(e){}
  old();
}
function dot(id, state){ $(id).className = "dot" + (state ? " " + state : ""); }
function showTab(name){
  ["deck","connect","log"].forEach(t => { $("tab-" + t).hidden = t !== name; });
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === name));
  if(name === "connect"){ refreshPc(); autoSync(); }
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
// `armedText` may be a function, for a button whose meaning changes.
function confirmClick(btn, armedText, fn){
  let label = "", armed = false, timer;
  btn.addEventListener("click", () => {
    if(!armed){ armed = true; label = btn.textContent;
      btn.textContent = typeof armedText === "function" ? armedText() : armedText;
      timer = setTimeout(() => { armed = false; btn.textContent = label; renderConn(); }, 4500); return; }
    clearTimeout(timer); armed = false; btn.textContent = label; fn();
  });
}

// ---------------------------------------------------------------- one job at a time, with Cancel
const CANCEL = {cancelled:true};
let busy = false, cancelFlag = false, jobName = "";
function checkCancel(){ if(cancelFlag) throw CANCEL; }
// A pause that ends at once when the running job is cancelled.
async function nap(ms){
  const end = Date.now() + ms;
  while(Date.now() < end){ checkCancel(); await sleep(Math.min(200, Math.max(0, end - Date.now()))); }
  checkCancel();
}
function setBusyUi(){ $("btn-cancel").hidden = !busy; $("txt-job").textContent = busy ? jobName + "…" : ""; }
async function guarded(name, fn){
  if(busy){ toast("Still working on: " + jobName + ". Wait for it, or press Cancel."); return false; }
  busy = true; cancelFlag = false; jobName = name; setBusyUi();
  try{ await fn(); return true; }
  catch(e){
    if(e === CANCEL) act(name + " cancelled.", "dim");
    else { act(name + " failed: " + msg(e), "err"); toast(msg(e)); }
    return false;
  }
  finally{ busy = false; cancelFlag = false; jobName = ""; setBusyUi(); }
}
const waiters = {};
function waitDone(id){ return new Promise(res => { waiters[id] = res; }); }
async function cancelJob(){
  if(!busy) return;
  cancelFlag = true;
  for(const id of Object.keys(waiters)){ try{ await inv("remote_cancel", {id}); }catch(e){} }
  for(let n = 0; n < 80 && busy; n++) await sleep(100);   // let the job unwind
}
// Stop and Destroy must work even while another step is running: that step is
// cancelled first. If it is stuck in a call that cannot be interrupted, go ahead anyway.
async function preempt(name, fn){
  if(busy){ act("Cancelling “" + jobName + "” first…", "dim"); await cancelJob(); }
  if(!busy){ await guarded(name, fn); return; }
  try{ await fn(); }catch(e){ act(name + " failed: " + msg(e), "err"); toast(msg(e)); }
}

// ---------------------------------------------------------------- Connect: state
const CONN0 = {id:null, host:"", port:0, addrs:[], status:"", intended:"", msg:"", dph:null, start:null, gpu:"",
               sshOk:"", chatFound:true, liveChat:0, liveApi:0, wantTunnel:false};
const conn = Object.assign({}, CONN0, {ollamaPort:11434, chatPort:8080, localChat:8080}, store.get("vd.conn", {}));
conn.addrs = Array.isArray(conn.addrs) ? conn.addrs.slice() : [];
let credit = null, hasKey = false, account = [];

function saveConn(){ store.set("vd.conn", conn); renderConn(); }
function clearConn(){ Object.assign(conn, CONN0, {addrs:[], ollamaPort:11434, chatPort:8080}); saveConn(); }
// Copies what Vast reports about an instance into `conn`. The SSH address in use
// is kept while Vast still lists it; otherwise the first (fastest) one is taken.
function applyInstance(i){
  conn.id = i.id; conn.status = i.status || "starting"; conn.intended = i.intended || ""; conn.msg = i.msg || "";
  if(i.dph != null) conn.dph = i.dph;
  if(i.start != null) conn.start = i.start;
  if(i.gpu) conn.gpu = i.gpu;
  conn.addrs = Array.isArray(i.addrs) ? i.addrs : [];
  if(conn.addrs.length && !conn.addrs.some(a => a.host === conn.host && a.port === conn.port)){
    conn.host = conn.addrs[0].host; conn.port = conn.addrs[0].port; conn.sshOk = "";
  }
}
const stoppedLike = () => ["exited","stopped","stopping"].includes(conn.status) || (conn.intended === "stopped" && conn.status !== "running");
// True while the tracked instance costs the hourly rate.
const billing = () => !!conn.id && !stoppedLike();
const statusText = () => conn.status + (conn.msg && conn.status !== "running" ? " — " + conn.msg.slice(0, 80) : "");
function fmtAge(start){
  const s = Date.now() / 1000 - start; if(!(s > 0)) return "";
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  return (h ? h + "h " : "") + m + "m";
}
let guardOn = null;
function renderConn(){
  $("i-id").textContent = conn.id ? "#" + conn.id + (conn.gpu ? " · " + conn.gpu : "") : (conn.host ? "pasted by hand" : "none yet");
  $("i-status").textContent = statusText() || "—";
  const a = conn.addrs.find(x => x.host === conn.host && x.port === conn.port);
  $("i-addr").textContent = conn.host ? conn.host + ":" + conn.port + (a ? (a.kind === "direct" ? " (direct)" : " (Vast relay)") : "") : "—";
  let cost = conn.dph ? "$" + Number(conn.dph).toFixed(3) + "/hr" : "—";
  if(conn.dph && conn.start && conn.status === "running"){ const age = fmtAge(conn.start); if(age) cost += " · created " + age + " ago"; }
  $("i-cost").textContent = cost;
  let cr = credit == null ? "—" : "$" + credit.toFixed(2);
  if(credit != null && conn.dph > 0 && billing()) cr += " · about " + Math.max(0, credit / conn.dph).toFixed(1) + " h at this rate";
  $("i-credit").textContent = cr;
  $("p-ollama").value = conn.ollamaPort; $("p-chat").value = conn.chatPort; $("p-local").value = conn.localChat;
  const has = !!conn.host;
  ["btn-i-prep","btn-i-tunnel","btn-i-chat","btn-i-health","btn-cmd"].forEach(b => $(b).disabled = !has);
  ["btn-i-stop","btn-i-destroy"].forEach(b => $(b).disabled = !conn.id);
  $("btn-i-refresh").disabled = !hasKey;
  $("btn-i-stop").textContent = conn.id && stoppedLike() ? "Start instance" : "Stop instance";
  // While an instance bills, closing the window asks first (see lib.rs).
  const g = billing();
  if(inApp && g !== guardOn){ guardOn = g; inv("close_guard", {active: g}).catch(() => {}); }
}
function readPorts(){
  const n = id => { const v = parseInt($(id).value, 10); return v > 0 && v < 65536 ? v : 0; };
  conn.ollamaPort = n("p-ollama") || 11434; conn.chatPort = n("p-chat") || 8080; conn.localChat = n("p-local") || 8080;
  store.set("vd.conn", conn);
}

// ---------------------------------------------------------------- Connect: this PC and the account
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
  }catch(e){ $("txt-ssh").textContent = "Check failed: " + msg(e); }
  refreshApi();
}
let keyHint = "";
function renderApi(){
  dot("dot-api", hasKey ? "ok" : "");
  $("txt-api").textContent = hasKey
    ? "API key saved (ends in " + keyHint + ")" + (credit != null ? " · credit $" + credit.toFixed(2) : "")
    : "API key: not saved";
  $("btn-api-forget").hidden = !hasKey;
}
async function refreshApi(){
  if(!inApp) return false;
  try{ const s = await inv("settings_status"); hasKey = !!s.has_key; keyHint = s.key_hint || ""; }
  catch(e){ hasKey = false; }
  if(!hasKey) credit = null;
  renderApi(); renderConn();
  return hasKey;
}
async function refreshCredit(){
  try{ const u = await inv("vast_user"); credit = (u && typeof u.credit === "number") ? u.credit : null; }catch(e){}
  renderApi(); renderConn();
  return credit;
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

// Other instances on the account (not the one being followed), each with a Use button.
function renderAccount(){
  const others = account.filter(i => i.id && i.id !== conn.id);
  const box = $("acct"); box.innerHTML = ""; $("acct-wrap").hidden = !others.length;
  others.forEach(i => {
    const row = document.createElement("div"); row.className = "offer";
    const info = document.createElement("div"); info.className = "grow";
    const b = document.createElement("b"); b.textContent = "#" + i.id + (i.gpu ? " · " + i.gpu : "");
    const sm = document.createElement("small");
    sm.textContent = [i.status || "starting", i.dph ? "$" + Number(i.dph).toFixed(3) + "/hr" : "", i.label ? "label: " + i.label : ""].filter(Boolean).join(" · ");
    info.appendChild(b); info.appendChild(sm);
    const btn = document.createElement("button"); btn.className = "btn sm"; btn.textContent = "Use";
    btn.onclick = () => guarded("Switch instance", async () => { await adopt(i); act("Now following instance #" + i.id + ".", "good"); });
    row.appendChild(info); row.appendChild(btn); box.appendChild(row);
  });
}
async function forgetHostKeys(){
  const list = conn.addrs.length ? conn.addrs : (conn.host ? [{host: conn.host, port: conn.port}] : []);
  for(const a of list){ try{ await inv("ssh_forget", {host: a.host, port: a.port}); }catch(e){} }
}
// Starts following an instance that is already on the account.
async function adopt(i){
  conn.wantTunnel = false; try{ await inv("tunnel_stop"); }catch(e){}
  Object.assign(conn, CONN0, {addrs:[], ollamaPort:11434, chatPort:8080});
  applyInstance(i); await forgetHostKeys(); saveConn(); renderAccount(); pollTunnel();
}
// Brings `conn` in line with the Vast account: refreshes the followed instance,
// notices when it is gone, links a pasted address to its instance, and (with
// `adopt`) picks up an instance VastDeck rented earlier.
let lastSync = 0, syncing = false, ticks = 0, goneSeen = 0;
async function syncAccount(opts){
  opts = opts || {};
  account = (await inv("vast_instances")) || [];
  lastSync = Date.now();
  if(conn.id){
    const mine = account.find(i => i.id === conn.id);
    if(mine) applyInstance(mine);
    else {
      // Not in the list: ask about it directly before concluding it is gone.
      const one = await inv("vast_instance", {id: conn.id});
      if(one) applyInstance(one);
      else { act("Instance #" + conn.id + " is no longer on your Vast account (it was destroyed).", "dim"); try{ await inv("tunnel_stop"); }catch(e){} clearConn(); }
    }
  }else if(conn.host){
    const m = account.find(i => (i.addrs || []).some(a => a.host === conn.host && a.port === conn.port));
    if(m){ const keep = {host: conn.host, port: conn.port, sshOk: conn.sshOk}; applyInstance(m); Object.assign(conn, keep);
      act("The pasted address belongs to instance #" + m.id + " on your account. Following it.", "dim"); }
  }
  if(!conn.id && !conn.host && opts.adopt){
    const own = account.filter(i => i.label === CAT.label);
    if(own.length){
      const pickOne = own[own.length - 1];   // the newest (the list is ordered by id)
      await adopt(pickOne);
      act("Found instance #" + pickOne.id + " that VastDeck rented earlier (" + (pickOne.status || "starting") + "). Following it.", "step");
    }
  }
  saveConn(); renderAccount();
  return account;
}
// Quiet background sync when the Connect tab opens (at most twice a minute).
let syncAgain = false;
async function autoSync(force){
  if(!inApp || busy) return;
  // A forced sync that arrives while one is running is not dropped: it runs right after.
  if(syncing){ if(force) syncAgain = true; return; }
  if(!force && Date.now() - lastSync < 30000) return;
  syncing = true;
  try{ if(await refreshApi()){ await syncAccount({adopt:true}); await refreshCredit(); } }
  catch(e){}
  finally{ syncing = false; if(syncAgain){ syncAgain = false; autoSync(true); } }
}
// Once a minute: keep the followed instance's status fresh, so the cost line and
// the close-window question stay right even when it is changed in the Vast console.
async function tick(){
  if(!inApp || busy || syncing || !conn.id || !hasKey) return;
  try{
    const i = await inv("vast_instance", {id: conn.id});
    if(busy) return;
    if(i){ goneSeen = 0; applyInstance(i); }
    else {
      // One odd answer must not make VastDeck forget an instance that still bills.
      if(++goneSeen < 2) return;
      goneSeen = 0;
      act("Instance #" + conn.id + " is no longer on your Vast account (it was destroyed).", "dim"); try{ await inv("tunnel_stop"); }catch(e){} clearConn(); renderAccount(); return;
    }
    saveConn();
    if(++ticks % 5 === 0) await refreshCredit();
  }catch(e){}
}

// ---------------------------------------------------------------- Connect: offers and renting
let offerPlan = null;
function clearOffers(){ $("offers").innerHTML = ""; $("txt-offers").hidden = true; offerPlan = null; }
function renderOffers(list, relaxed, p){
  const box = $("offers"); box.innerHTML = "";
  list.forEach((o, n) => {
    const row = document.createElement("div"); row.className = "offer";
    const info = document.createElement("div"); info.className = "grow";
    const b = document.createElement("b");
    b.textContent = (o.gpu_name || "GPU") + " · $" + Number(o.dph_total || 0).toFixed(3) + "/hr";
    if(n === 0 && !relaxed){ const tag = document.createElement("span"); tag.className = "pill"; tag.textContent = "Best match"; b.appendChild(tag); }
    const sm = document.createElement("small");
    // Rough time to download the model at the host's speed (with a third added for overhead).
    const mins = o.inet_down > 0 ? Math.max(1, Math.round(p.need * 8000 / o.inet_down / 60 * 1.3)) : 0;
    sm.textContent = [o.geolocation,
      o.inet_down ? Math.round(o.inet_down) + " Mbps down" + (mins ? " (model in about " + mins + " min)" : "") : "",
      o.reliability ? "reliability " + (o.reliability * 100).toFixed(1) + "%" : ""].filter(Boolean).join(" · ");
    info.appendChild(b); info.appendChild(sm);
    const btn = document.createElement("button"); btn.className = "btn sm"; btn.textContent = "Rent";
    confirmClick(btn, "Click again: billing starts", () => guarded("Renting", () => rentAndLaunch(o)));
    row.appendChild(info); row.appendChild(btn); box.appendChild(row);
  });
}
async function findOffers(){
  clearOffers();
  if(conn.id) throw "You already have instance #" + conn.id + ". Destroy it first, or press Provision & launch to continue with it.";
  if(!(await refreshApi())) throw "Save your Vast API key first (step 2).";
  const p = Object.assign({}, plan);
  const c = await refreshCredit();
  if(c != null && c <= 0) throw "Your Vast credit is $" + c.toFixed(2) + ". Add credit in the Vast console (Billing), then try again.";
  act("Searching Vast for " + p.g.name + " offers…", "step");
  // First ask for dependable hosts with fast internet; only if there are none, any verified host.
  // (If Vast rejects the stricter question itself, fall through to the plain one.)
  let relaxed = false, offers = [];
  try{ offers = await inv("vast_search", {gpuNames: p.g.vast, disk: p.disk, strict: true}); }catch(e){ offers = []; }
  checkCancel();
  if(!offers || !offers.length){ relaxed = true; offers = await inv("vast_search", {gpuNames: p.g.vast, disk: p.disk, strict: false}); }
  checkCancel();
  const note = $("txt-offers");
  if(!offers || !offers.length){
    note.hidden = false;
    note.textContent = "No matching offers right now. Try another GPU on the Deck tab, or rent in the Vast console and paste the SSH line below.";
    act("No offers found.", "err"); return;
  }
  offerPlan = p; renderOffers(offers, relaxed, p);
  if(relaxed){ note.hidden = false; note.textContent = "Only hosts with slower internet or a lower reliability score are free right now. They work, but the model download can take longer."; }
  act(offers.length + " offer(s) found, cheapest first. Pick one to rent.", "good");
}
function onstartScript(){
  // Runs every time the container starts: make the settings visible to ssh
  // sessions (once), then start Ollama and the chat UI that ship in the image.
  return "grep -q '^OLLAMA_KEEP_ALIVE=' /etc/environment 2>/dev/null || env | grep -E '^(OLLAMA_|WEBUI_|USE_|PORT=)' >> /etc/environment; " +
         "touch /root/.no_auto_tmux; " +
         "cd /app/backend && nohup bash start.sh > /var/log/openwebui.log 2>&1 &";
}
async function attachKey(){
  if(!conn.id || !pubkey) return;
  try{ await inv("vast_attach_key", {id: conn.id, pubkey}); }catch(e){}   // "already attached" is fine
}
async function rentAndLaunch(offer){
  const p = offerPlan;
  if(!p) throw "The choice on the Deck tab changed. Press Find offers again.";
  if(p.s !== "ollama") throw "Automatic launch supports the Ollama stack for now. Switch Stack to Ollama on the Deck tab.";
  if(conn.id) throw "You already have instance #" + conn.id + ". Destroy it first, or press Provision & launch to continue with it.";
  const pk = await ensurePc();
  act("Adding this PC's public key to your Vast account…", "step");
  await inv("vast_add_key", {pubkey: pk});
  checkCancel();
  act("Renting " + (offer.gpu_name || "the GPU") + " at $" + Number(offer.dph_total || 0).toFixed(3) + "/hr…", "step");
  let id = null;
  try{
    id = await inv("vast_create", {
      offerId: offer.id, disk: p.disk, image: CAT.image, onstart: onstartScript(), label: CAT.label,
      env: {OLLAMA_FLASH_ATTENTION:"1", OLLAMA_KV_CACHE_TYPE: p.g.opt.kv, OLLAMA_KEEP_ALIVE:"-1", OLLAMA_CONTEXT_LENGTH: String(p.ctx)}
    });
  }catch(e){
    // The answer can get lost on a bad connection even though Vast did rent the
    // machine. Look on the account before giving up, so nothing bills unseen.
    if(/^Could not reach/.test(msg(e))){
      try{ const seen = account.map(i => i.id), list = await inv("vast_instances");
        const fresh = (list || []).filter(i => i.label === CAT.label && !seen.includes(i.id));
        if(fresh.length){ id = fresh[fresh.length - 1].id; act("Vast's answer was lost (" + msg(e) + "), but the new instance #" + id + " is on your account. Continuing with it.", "dim"); }
      }catch(e2){}
    }
    if(!id) throw e;
  }
  try{ await inv("tunnel_stop"); }catch(e){}
  Object.assign(conn, CONN0, {id, addrs:[], status:"created", intended:"running", dph: offer.dph_total, gpu: offer.gpu_name || "", ollamaPort:11434, chatPort:8080});
  saveConn(); clearOffers();
  act("Instance #" + id + " created. Waiting for it to start (this usually takes a few minutes)…", "good");
  await waitRunning({});
  await attachKey();
  await launchChain(p);
}
// Waits until Vast reports the instance as running with an SSH address.
// `resume`: the instance was stopped and is being started again.
async function waitRunning(opts){
  const t0 = Date.now(); let last = "", fails = 0, errSeen = 0, hinted = false, missing = 0;
  while(Date.now() - t0 < 25 * 60 * 1000){
    checkCancel();
    let i;
    try{ i = await inv("vast_instance", {id: conn.id}); fails = 0; }
    catch(e){
      // One failed status check must not abandon an instance that is billing.
      if(++fails >= 8) throw "Lost contact with Vast.ai while waiting (" + msg(e) + "). The instance may still be starting: press Provision & launch to continue.";
      actProgress("Vast.ai did not answer (" + msg(e).slice(0, 80) + "). Trying again…"); await nap(10000); continue;
    }
    checkCancel();
    if(!i){
      // Right after renting, Vast can take a moment to list the new instance. Only
      // a minute of "not found" in a row means it is really gone.
      if(++missing >= 7){ clearConn(); throw "The instance is no longer on your account (Vast may have cancelled it). Try another offer."; }
      actProgress("Waiting for Vast to list the instance…"); await nap(8000); continue;
    }
    missing = 0;
    applyInstance(i); saveConn();
    const st = conn.status, line = statusText();
    if(line !== last){ act("Status: " + line); last = line; }
    if(st === "running" && conn.host && conn.port) return;
    if(st !== "running" && /Error/.test(conn.msg)){
      if(++errSeen >= 3) throw "The instance reported an error while starting: " + conn.msg.slice(0, 160) + " — Destroy it and try another offer.";
    }else errSeen = 0;
    if(st === "offline") throw "The machine went offline. Destroy the instance and try another offer.";
    const waited = Date.now() - t0;
    if(st === "exited" || st === "scheduling"){
      if(!opts.resume && st === "exited" && waited > 180000) throw "The instance has shown 'exited' for 3 minutes instead of starting. Destroy it and try another offer (or press Provision & launch to keep waiting).";
      if(opts.resume && waited > 180000 && !hinted){ hinted = true;
        act("Still not running. A stopped instance can only start again when its GPU is free; someone else may be using it now. You can keep waiting, or Cancel, destroy it and rent a new one.", "dim"); }
    }
    await nap(8000);
  }
  throw "The instance did not start within 25 minutes. Check it in the Vast console.";
}
// Finds an SSH address that works: the direct one first, Vast's relay as a fallback.
async function waitSsh(){
  if(!conn.host) throw "No instance address yet.";
  const cands = conn.addrs.length ? conn.addrs.slice() : [{host: conn.host, port: conn.port, kind: "pasted"}];
  // Start with the address that worked last time.
  cands.sort((a, b) => (b.host === conn.host && b.port === conn.port) - (a.host === conn.host && a.port === conn.port));
  act("Connecting over SSH to " + cands.map(a => a.host + ":" + a.port).join(" or ") + "…", "step");
  await forgetHostKeys();
  let err = "", attached = false;
  for(let n = 0; n < 30; n++){
    checkCancel();
    const a = cands[n % cands.length];
    try{
      const out = await inv("ssh_test", {host: a.host, port: a.port});
      conn.host = a.host; conn.port = a.port; conn.sshOk = a.host + ":" + a.port; saveConn();
      act("SSH works" + (a.kind === "direct" ? " (direct connection)" : a.kind === "relay" ? " (through Vast's relay)" : "") + (out ? ": " + String(out).split("\n").pop() : "") + ".", "good");
      return;
    }catch(e){
      err = msg(e); checkCancel();
      if(/permission denied/i.test(err) && conn.id && pubkey && !attached){
        attached = true; await attachKey();
        actProgress("This PC's key was not on the instance yet. Added it; trying again…");
      }else{
        if(/host key verification|identification has changed/i.test(err)){ try{ await inv("ssh_forget", {host: a.host, port: a.port}); }catch(e2){} }
        actProgress("Not reachable yet (" + err.slice(0, 90) + "), trying again…");
      }
      if(n % cands.length === cands.length - 1) await nap(6000);
    }
  }
  let hint = "";
  if(/permission denied/i.test(err)) hint = conn.id
    ? " The instance does not accept this PC's key."
    : " For an instance rented by hand, add this PC's key first: Copy public key (step 1), then paste it under Keys in the Vast console and on the instance's SSH key button.";
  throw "SSH did not come up: " + err + "." + hint;
}

// ---------------------------------------------------------------- Connect: remote scripts and tunnel
let gpuFit = "";
// Runs a script on the instance and waits for its exit code.
async function runRemote(id, script){
  const done = waitDone(id);
  try{ await inv("remote_run", {host: conn.host, port: conn.port, script, id}); }
  catch(e){ delete waiters[id]; throw e; }
  const code = await done; checkCancel();
  return code;
}
// The script that gets the instance ready. Each "== ... ==" line is a stage shown
// in Activity; the VASTDECK_* lines are read by the app and not shown.
function prepScript(p){
  const model = p.id;
  if(!/^[A-Za-z0-9_.\/:\-]+$/.test(model)) throw "The model name has unexpected characters.";
  const need = Math.max(0, Math.round(p.need || 0)), chat = parseInt(conn.chatPort, 10) || 8080;
  return [
    'MODEL="' + model + '"; NEED=' + need + '; CHAT_FIRST=' + chat,
    'echo "== Disk =="; df -h / | tail -1',
    'echo "== GPU =="; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1 | head -4',
    // Where is Ollama listening?
    'P=""',
    '[ -n "$OLLAMA_HOST" ] && P="${OLLAMA_HOST##*:}"',
    '[ -z "$P" ] && [ -r /etc/environment ] && P=$(grep -m1 "^OLLAMA_HOST=" /etc/environment | sed "s/.*://; s/[^0-9]//g")',
    'case "$P" in ""|*[!0-9]*) P=$(ss -tlnp 2>/dev/null | grep -i ollama | grep -o ":[0-9]* " | head -1 | tr -d ": ");; esac',
    'P=${P:-11434}',
    'echo "== Waiting for Ollama on port $P =="',
    'ok=""; for i in $(seq 1 90); do curl -s -m 2 "http://127.0.0.1:$P/api/version" >/dev/null 2>&1 && { ok=1; break; }; sleep 2; done',
    'if [ -z "$ok" ]; then echo "Ollama is not answering on port $P."; if [ -r /var/log/openwebui.log ]; then echo "Last lines of the start-up log:"; tail -n 15 /var/log/openwebui.log; fi; exit 3; fi',
    'echo "VASTDECK_OLLAMA_PORT=$P"',
    'export OLLAMA_HOST="127.0.0.1:$P"',
    // Warn early when the disk is too small for the download.
    'if ! ollama list 2>/dev/null | grep -q -F "$MODEL"; then',
    '  FREE=$(df -BG --output=avail "${OLLAMA_MODELS:-$HOME/.ollama}" 2>/dev/null | tail -1 | tr -dc 0-9)',
    '  [ -z "$FREE" ] && FREE=$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc 0-9)',
    '  if [ -n "$FREE" ] && [ "$NEED" -gt 0 ] && [ "$FREE" -lt "$NEED" ]; then echo "Warning: only ${FREE} GB free on the instance and the model needs about ${NEED} GB. The download may not fit."; fi',
    'fi',
    'echo "== Downloading the model (large; progress below) =="',
    'n=0; until ollama pull "$MODEL"; do n=$((n+1)); if [ "$n" -ge 3 ]; then echo "The download failed 3 times."; exit 4; fi; echo "Download interrupted. Trying again ($n of 2)..."; sleep 5; done',
    'echo "== Models on the instance =="; ollama list',
    // Load it now, so the first chat message does not wait for it and a model
    // that does not fit this GPU shows up here instead of in the chat.
    'echo "== Loading the model into the GPU (can take a minute or two) =="',
    'R=$(curl -sS -m 900 "http://127.0.0.1:$P/api/generate" -d "{\\"model\\":\\"$MODEL\\",\\"keep_alive\\":-1}" 2>&1)',
    'case "$R" in *\\"done\\":true*) ;; *) echo "The model did not load: $(printf %s "$R" | head -c 300)"; exit 6;; esac',
    'PS=$(ollama ps 2>/dev/null | sed -n 2p); [ -n "$PS" ] && echo "$PS"',
    'case "$PS" in *"100% GPU"*) echo "VASTDECK_GPU=full";; *CPU*) echo "VASTDECK_GPU=partial";; esac',
    // The chat UI starts by itself with the container; it can need a few minutes the first time.
    'echo "== Looking for the chat UI =="',
    'C=""; for i in $(seq 1 90); do',
    '  for c in $CHAT_FIRST 8080 3000 7500 18080; do curl -s -m 3 "http://127.0.0.1:$c/" 2>/dev/null | grep -qi "open webui" && { C=$c; break 2; }; done',
    '  [ $((i % 15)) -eq 0 ] && echo "Still waiting for the chat UI ($((i * 2)) s)..."',
    '  sleep 2',
    'done',
    'if [ -z "$C" ]; then for c in $CHAT_FIRST 8080 3000; do curl -s -m 3 -o /dev/null "http://127.0.0.1:$c/" 2>/dev/null && { C=$c; break; }; done; fi',
    'if [ -n "$C" ]; then echo "VASTDECK_CHAT_PORT=$C"; else echo "VASTDECK_CHAT_PORT=none"; if [ -r /var/log/openwebui.log ]; then echo "The chat UI did not start. Last lines of its log:"; tail -n 15 /var/log/openwebui.log; fi; fi',
    'echo "VASTDECK_READY"'
  ].join("\n");
}
const PREP_FAIL = {
  3: "Ollama is not running on the instance. An instance rented by hand needs an image that includes Ollama.",
  4: "The model download failed.",
  6: "The model could not be loaded on this GPU (it may be too large for its memory).",
  255: "The SSH connection to the instance was lost."
};
async function prepare(p){
  p = p || plan;
  if(!conn.host) throw "No instance address yet.";
  if(p.s !== "ollama") throw "Prepare supports the Ollama stack for now. Switch Stack to Ollama on the Deck tab.";
  act("Preparing the instance: downloading and loading " + p.m.name + "…", "step");
  conn.chatFound = true; gpuFit = "";
  const code = await runRemote("prep", prepScript(p));
  if(code !== 0) throw (PREP_FAIL[code] || "The preparation stopped with code " + code + ".") + " Details are above and in the Log tab.";
  if(gpuFit === "partial") act("Note: the model does not fit completely in this GPU's memory, so part of it runs on the CPU and replies will be slow. A bigger GPU (or a smaller model) fixes this.", "err");
  act("Instance is prepared: the model is downloaded and loaded.", "good");
}
function healthScript(){
  return [
    'echo "== GPU =="; nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader 2>&1 | head -4',
    'echo "== Disk =="; df -h / | tail -1',
    'P=' + (parseInt(conn.ollamaPort, 10) || 11434) + '; C=' + (parseInt(conn.chatPort, 10) || 8080),
    'echo "== Ollama (port $P) =="; curl -s -m 4 "http://127.0.0.1:$P/api/version" || echo "not answering"; echo',
    'echo "== Loaded models =="; OLLAMA_HOST="127.0.0.1:$P" ollama ps 2>&1',
    'echo "== Chat UI (port $C) =="; curl -s -m 4 -o /dev/null -w "HTTP %{http_code}\\n" "http://127.0.0.1:$C/" || echo "not answering"'
  ].join("\n");
}
let keeperBusy = false, keeperFails = 0;
async function openTunnel(){
  readPorts();
  while(keeperBusy) await sleep(200);
  if(conn.sshOk !== conn.host + ":" + conn.port) await waitSsh();
  act("Opening the tunnel…", "step");
  const info = await inv("tunnel_start", {host: conn.host, port: conn.port, ollamaPort: conn.ollamaPort, chatPort: conn.chatPort,
                                          localChatPort: conn.localChat, localApiPort: 11434});
  conn.liveChat = info.local_chat; conn.liveApi = info.local_api; conn.wantTunnel = true; keeperFails = 0; saveConn();
  let note = "";
  if(info.local_chat !== conn.localChat) note += " Port " + conn.localChat + " is in use on this PC, so the chat uses " + info.local_chat + ".";
  if(info.local_api !== 11434) note += " Port 11434 is in use on this PC (another Ollama?), so the model API uses " + info.local_api + ".";
  act("Tunnel open: chat at http://localhost:" + info.local_chat + ", model API at http://localhost:" + info.local_api + "." + note, "good");
  pollTunnel();
}
const chatUrl = () => "http://localhost:" + (conn.liveChat || conn.localChat);
// Waits until the chat UI answers through the tunnel (so the browser does not open on an error page).
async function waitChat(){
  const port = conn.liveChat || conn.localChat;
  for(let n = 0; n < 40; n++){
    if(await inv("local_http_ready", {port})) return true;
    actProgress("Waiting for the chat UI to answer…"); await nap(2000);
  }
  return false;
}
async function openChat(){ await inv("open_url", {url: chatUrl()}); }
async function launchChain(p){
  await waitSsh();
  await prepare(p);
  await openTunnel();
  const end = " When you finish, click Destroy instance here, or it keeps billing.";
  if(!conn.chatFound){
    act("The model is ready and its API is at http://localhost:" + conn.liveApi + ", but no chat UI was found on the instance, so no browser was opened." + end, "err");
    return;
  }
  if(!(await waitChat())) act("The chat UI is slow to answer. Reload the page if it shows an error.", "dim");
  if($("opt-autochat").checked){ await openChat(); act("Done. The chat is open in your browser (" + chatUrl() + ")." + end, "good"); }
  else act("Done. The chat is ready at " + chatUrl() + " — press Open chat." + end, "good");
}
// Continues with the instance that is being followed: starts it when stopped,
// waits when it is still starting, then runs the launch steps.
async function resumeInstance(p){
  if(stoppedLike()){
    act("Instance #" + conn.id + " is stopped. Starting it…", "step");
    await inv("vast_set_state", {id: conn.id, state: "running"});
    conn.intended = "running"; conn.status = "starting"; saveConn();
    await waitRunning({resume:true});
  }else if(conn.status !== "running" || !conn.host){
    act("Instance #" + conn.id + " is still starting. Waiting for it…", "step");
    await waitRunning({});
  }else act("Instance #" + conn.id + " is running. Continuing with it.", "step");
  await attachKey();
  if(p.s !== "ollama"){ act("The instance is running. Automatic preparation supports the Ollama stack only; switch Stack to Ollama on the Deck tab to use it.", "dim"); return; }
  await launchChain(p);
}
// The whole workflow behind "Provision & launch".
async function provision(){
  if(plan.s !== "ollama") throw "Automatic launch supports the Ollama stack for now. Switch Stack to Ollama on the Deck tab (the vLLM command above is ready to copy).";
  const p = Object.assign({}, plan);
  await ensurePc();
  const key = await refreshApi();
  if(!conn.id && conn.host && !key){ act("Using the instance you pasted.", "step"); await launchChain(p); return; }
  if(!key) throw "Save your Vast API key first (step 2 on this tab), or paste an SSH line in step 3 if you rented by hand.";
  await syncAccount({adopt:true});
  checkCancel();
  if(conn.id){ await resumeInstance(p); return; }
  if(conn.host){ act("Using the instance you pasted.", "step"); await launchChain(p); return; }
  await findOffers();
}
// Shows the tunnel state and, when the tunnel was meant to be open but dropped
// (a network hiccup, the PC waking from sleep), opens it again.
async function pollTunnel(){
  if(!inApp) return;
  let up = false; try{ up = await inv("tunnel_status"); }catch(e){}
  $("i-tunnel").textContent = up ? "open · chat on localhost:" + (conn.liveChat || conn.localChat) : (conn.wantTunnel && conn.host ? "reconnecting…" : "closed");
  $("btn-i-tunnel").textContent = up ? "Close tunnel" : "Open tunnel";
  if(up){ keeperFails = 0; return; }
  if(!conn.wantTunnel || !conn.host || busy || keeperBusy) return;
  keeperBusy = true;
  try{
    if(conn.id && hasKey){
      // Do not fight an instance that was stopped or destroyed.
      const i = await inv("vast_instance", {id: conn.id});
      if(!i) return;   // looks gone: the minute check decides that, not this one
      applyInstance(i); saveConn();
      if(conn.status !== "running"){ conn.wantTunnel = false; saveConn(); act("The tunnel closed because the instance is no longer running (" + statusText() + ").", "dim"); return; }
    }
    if(busy) return;
    act("The tunnel dropped. Reconnecting…", "step");
    const info = await inv("tunnel_start", {host: conn.host, port: conn.port, ollamaPort: conn.ollamaPort, chatPort: conn.chatPort,
                                            localChatPort: conn.liveChat || conn.localChat, localApiPort: conn.liveApi || 11434});
    conn.liveChat = info.local_chat; conn.liveApi = info.local_api; keeperFails = 0; saveConn();
    act("Tunnel is back: chat at http://localhost:" + info.local_chat + ".", "good");
  }catch(e){
    if(++keeperFails >= 5){ conn.wantTunnel = false; saveConn(); act("Could not reopen the tunnel after 5 tries (" + msg(e) + "). Press Open tunnel to try again.", "err"); }
  }finally{
    keeperBusy = false;
    let now = false; try{ now = await inv("tunnel_status"); }catch(e){}
    $("i-tunnel").textContent = now ? "open · chat on localhost:" + (conn.liveChat || conn.localChat) : (conn.wantTunnel && conn.host ? "reconnecting…" : "closed");
    $("btn-i-tunnel").textContent = now ? "Close tunnel" : "Open tunnel";
  }
}
async function stopInstance(){
  conn.wantTunnel = false; await inv("tunnel_stop");
  await inv("vast_set_state", {id: conn.id, state: "stopped"});
  conn.status = "stopping"; conn.intended = "stopped"; saveConn(); pollTunnel();
  act("Instance asked to stop. Its disk still bills a little until you destroy it.", "good");
}
async function destroyInstance(){
  const id = conn.id;
  conn.wantTunnel = false; await inv("tunnel_stop");
  await inv("vast_destroy", {id});
  act("Instance #" + id + " destroyed. Billing has stopped.", "good");
  account = account.filter(i => i.id !== id);
  clearConn(); renderAccount(); pollTunnel();
}
// Reads the host and port out of a pasted SSH command (or a plain host:port).
function parseSshLine(t){
  const p = /(?:^|\s)-p\s*(\d{1,5})(?=\s|$)/.exec(t), h = /(?:^|\s)[A-Za-z0-9_.\-]+@([A-Za-z0-9.\-]+)(?=\s|$)/.exec(t);
  let host = "", port = 0;
  if(p && h){ host = h[1]; port = parseInt(p[1], 10); }
  else { const hp = /(?:^|\s)(?:[A-Za-z0-9_.\-]+@)?([A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+):(\d{1,5})(?=\s|$)/.exec(t);
    if(hp){ host = hp[1]; port = parseInt(hp[2], 10); } }
  return host && port > 0 && port < 65536 ? {host, port} : null;
}

// ---------------------------------------------------------------- closing the window
function showQuit(){
  if(!billing()){ inv("app_quit").catch(() => {}); return; }
  $("quit-txt").textContent = "Instance #" + conn.id + " is still running" + (conn.dph ? " and costs $" + Number(conn.dph).toFixed(3) + " an hour" : "") +
    ". It keeps billing after VastDeck closes. What should happen to it?";
  $("quit-err").textContent = ""; $("quit").hidden = false;
}
function wireQuit(){
  const run = async (fn) => {
    $("quit-err").textContent = "Working…";
    try{ if(fn){ await cancelJob(); await fn(); } await inv("app_quit"); }
    catch(e){ $("quit-err").textContent = "That did not work: " + msg(e) + " — try again, or close the window once more to quit anyway."; }
  };
  $("quit-destroy").onclick = () => run(destroyInstance);
  $("quit-stop").onclick = () => run(stopInstance);
  $("quit-leave").onclick = () => run(null);
  $("quit-stay").onclick = () => { $("quit").hidden = true; inv("close_guard", {active: billing()}).catch(() => {}); };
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
    guarded("Provision & launch", provision);
  };
  $("btn-cancel").onclick = () => { if(busy){ act("Cancelling…", "dim"); cancelJob(); } };

  $("btn-pc-check").onclick = refreshPc;
  $("btn-ssh-install").onclick = () => guarded("Install", async () => { act("Installing OpenSSH (Windows will ask for permission)…", "step"); const m = await inv("install_ssh"); act(m, "good"); await refreshPc(); });
  $("btn-key-make").onclick = () => guarded("Create key", async () => { await inv("ensure_key"); act("SSH key created.", "good"); await refreshPc(); });
  $("btn-key-copy").onclick = () => { copy(pubkey); toast("Public key copied. It is safe to share; paste it under Keys in the Vast console if you rent by hand."); };

  $("btn-api-save").onclick = () => guarded("Save key", async () => {
    const key = $("in-api").value.trim(); if(!key) throw "Paste the API key first.";
    await inv("settings_set_key", {key}); $("in-api").value = "";
    await refreshApi();
    try{ await syncAccount({adopt:true}); }
    catch(e){
      const m = msg(e);
      // Only a refusal by Vast means the key is wrong. A network problem does not.
      if(/answered 40[13]/.test(m)){ await inv("settings_set_key", {key: ""}); await refreshApi(); throw "Vast did not accept that key, so it was not kept. " + m; }
      throw "The key was saved, but it could not be checked right now: " + m;
    }
    act("API key works. " + account.length + " instance(s) on the account.", "good");
    await refreshCredit();
  });
  confirmClick($("btn-api-forget"), "Click again to remove", () => guarded("Remove key", async () => { await inv("settings_set_key", {key: ""}); account = []; renderAccount(); await refreshApi(); }));

  $("btn-offers").onclick = () => guarded("Offer search", findOffers);
  $("in-line").addEventListener("input", e => {
    const t = e.target.value, note = $("txt-line");
    const r = parseSshLine(t);
    if(r){
      note.textContent = "Read port " + r.port + " and host " + r.host + ". Now press Provision & launch, or use Prepare and Open tunnel.";
      if(r.host === conn.host && r.port === conn.port) return;
      if(busy){ note.textContent = "Wait for the current step to finish (or press Cancel), then paste the line again."; return; }
      conn.wantTunnel = false; inv("tunnel_stop").catch(() => {});
      Object.assign(conn, CONN0, {addrs:[], host: r.host, port: r.port, status:"pasted by hand", ollamaPort:11434, chatPort:8080});
      saveConn(); renderAccount(); forgetHostKeys(); pollTunnel(); autoSync(true);
    }else if(t.trim()){ note.textContent = "No port and host found. It should look like: ssh -p 12345 root@ssh4.vast.ai"; }
    else{ note.textContent = ""; }
  });

  ["p-ollama","p-chat","p-local"].forEach(id => $(id).addEventListener("change", readPorts));
  $("opt-autochat").checked = store.get("vd.autochat", true);
  $("opt-autochat").onchange = () => store.set("vd.autochat", $("opt-autochat").checked);
  $("btn-i-refresh").onclick = () => guarded("Refresh", async () => { await syncAccount({adopt:true}); await refreshCredit(); pollTunnel(); });
  $("btn-i-prep").onclick = () => guarded("Prepare", async () => { await ensurePc(); await waitSsh(); await prepare(); });
  $("btn-i-health").onclick = () => guarded("Health check", async () => {
    if(conn.sshOk !== conn.host + ":" + conn.port) await waitSsh();
    act("Checking the instance…", "step"); const code = await runRemote("health", healthScript());
    if(code !== 0) act("(exit code " + code + ")", "dim");
  });
  $("btn-i-tunnel").onclick = () => guarded("Tunnel", async () => {
    if(await inv("tunnel_status")){ conn.wantTunnel = false; saveConn(); await inv("tunnel_stop"); act("Tunnel closed."); pollTunnel(); }
    else { await openTunnel(); }
  });
  $("btn-i-chat").onclick = () => guarded("Open chat", async () => { if(!(await inv("tunnel_status"))) await openTunnel(); await openChat(); });
  confirmClick($("btn-i-stop"), () => stoppedLike() ? "Click again: billing resumes" : "Click again to stop", () => {
    if(stoppedLike()) guarded("Start", () => resumeInstance(Object.assign({}, plan)));
    else preempt("Stop", stopInstance);
  });
  confirmClick($("btn-i-destroy"), "Click again: deletes it", () => preempt("Destroy", destroyInstance));
  const runCmd = () => guarded("Command", async () => {
    const c = $("in-cmd").value.trim(); if(!c) return;
    act("$ " + c, "step");
    const code = await runRemote("cmd", c + "\n");
    if(code !== 0) act("(exit code " + code + ")", "dim"); $("in-cmd").value = "";
  });
  $("btn-cmd").onclick = runCmd;
  $("in-cmd").addEventListener("keydown", e => { if(e.key === "Enter") runCmd(); });
  wireQuit();

  // Log tab
  const logPrefs = Object.assign({on:true, diag:false}, store.get("vd.log", {}));
  $("log-on").checked = logPrefs.on; $("log-diag").checked = logPrefs.diag;
  const pushLog = () => { const p = {on: $("log-on").checked, diag: $("log-diag").checked}; store.set("vd.log", p);
    inv("log_config", {enabled: p.on, diagnostic: p.diag}).catch(() => {}); };
  $("log-on").onchange = pushLog; $("log-diag").onchange = pushLog;
  $("btn-log-save").onclick = () => inv("log_save").then(p => toast("Log saved: " + p)).catch(e => toast(msg(e)));
  // Copy the whole log from the backend: the box on screen only keeps the last 600 lines.
  $("btn-log-copy").onclick = () => inv("log_get").then(l => copy(l.join("\n")), () => copy($("log-out").innerText)).then(() => toast("Log copied."));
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
  render(); wire(); renderConn(); setBusyUi();
  if(!inApp) return;
  T.event.listen("vd-log", e => appendLine($("log-out"), e.payload));
  T.event.listen("vd-out", e => {
    const p = e.payload, line = p.line || "";
    const mo = /^VASTDECK_OLLAMA_PORT=(\d+)/.exec(line), mc = /^VASTDECK_CHAT_PORT=(\w+)/.exec(line), mg = /^VASTDECK_GPU=(\w+)/.exec(line);
    if(mo){ conn.ollamaPort = parseInt(mo[1], 10); saveConn(); return; }
    if(mc){ if(mc[1] === "none") conn.chatFound = false; else { conn.chatFound = true; conn.chatPort = parseInt(mc[1], 10) || conn.chatPort; } saveConn(); return; }
    if(mg){ gpuFit = mg[1]; return; }
    if(line === "VASTDECK_READY") return;
    if(p.replace) actProgress(line); else act(line, p.err && p.id === "tunnel" ? "err" : "");
  });
  T.event.listen("vd-done", e => { const w = waiters[e.payload.id]; if(w){ delete waiters[e.payload.id]; w(e.payload.code); } });
  T.event.listen("vd-close-asked", showQuit);
  try{
    (await inv("log_get")).forEach(l => appendLine($("log-out"), l));
    const info = await inv("app_info"); os = info.os || "";
    $("edtag").textContent = info.edition + " edition · v" + info.version;
    if (info.edition === "Full") {
      const specs = await inv("detect_specs");
      if (specs && specs.recommend_lite) showAdvisory(specs);
    }
  } catch (e) { /* not in app context */ }
  // Pick up where the last session left off: instance status first, then the tunnel.
  // Not awaited: a slow or unreachable Vast must not hold up the rest of the start.
  setInterval(pollTunnel, 10000);
  setInterval(tick, 60000);
  autoSync(true).then(pollTunnel, pollTunnel);
}
init();
