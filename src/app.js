// VastDeck front end.
//   Deck   - automatic mode: choose a model and a GPU, VastDeck rents, prepares and connects.
//   Presets - prompts, chat settings, memories, GPU tuning and rental templates (presets.js).
// Card 2 also syncs the settings through a cloud drive (sync.js).
//   Log    - what the app did, and fixes for common errors (help.js).
// Choosing works anywhere; everything that talks to the backend (Vast API, system
// ssh, model search, log) only works inside the app.

// Mirrors catalog.json so the UI runs standalone. Keep the two in step.
// `vast` lists the card names Vast.ai uses in offer searches; `vram` is one card's
// memory in GB. Model sizes are the download sizes of the 4-bit (fp4) and 8-bit
// (fp8) builds in GB; `ollamaBig` is the 8-bit build's name where one exists.
const CAT = {
  // When a Full build suggests Lite: below these CPU threads or GB of RAM, per system
  // ("macos-aarch64"), else the default. A Mac runs Full well with 8 GB.
  specCheck: {recommendLiteBelow: {cores: 6, ramGB: 16},
              byOs: {"macos-aarch64": {cores: 4, ramGB: 8}, "macos-x86_64": {cores: 4, ramGB: 8}}},
  models:[
    {key:"q38",name:"Qwen3.8-27B",defaultCtx:65536,maxCtx:262144,ollama:"huihui_ai/qwen3.8-abliterated",ollamaBig:"huihui_ai/qwen3.8-abliterated:27b-q8_0",
     vllm:"huihui-ai/Huihui-Qwen3.8-27B-abliterated",sizeGB:{fp4:17.7,fp8:30,bf16:54}},
    {key:"q4",name:"Qwen4-35B-A3B",defaultCtx:131072,maxCtx:1048576,ollama:"orcarouter/qwen4-35b-a3b-abliterated",
     vllm:"OBLITERATUS/Qwen4-35B-A3B-OBLITERATED",sizeGB:{fp4:33,fp8:40,bf16:70}}
  ],
  gpus:[
    {key:"5090",name:"RTX 5090",vram:32,vast:["RTX 5090"],cost:"0.60–0.90",fp4:true,opt:{kv:"q4_0",mem:0.92,maxCtx:65536,prec:"fp8"}},
    {key:"pro6000",name:"RTX PRO 6000",vram:96,vast:["RTX PRO 6000 S","RTX PRO 6000 WS"],cost:"1.34–1.60",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:131072,prec:"fp4"}},
    {key:"h100",name:"H100",vram:80,vast:["H100 SXM","H100 NVL","H100 PCIE"],cost:"1.60–1.90",fp4:false,opt:{kv:"q8_0",mem:0.92,maxCtx:131072,prec:"fp8"}},
    {key:"h200",name:"H200",vram:141,vast:["H200","H200 NVL"],cost:"3.30–4.80",fp4:false,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp8"}},
    {key:"b200",name:"B200",vram:180,vast:["B200"],cost:"7.50–10.00",fp4:true,opt:{kv:"q8_0",mem:0.90,maxCtx:262144,prec:"fp4"}}
  ],
  stacks:[{key:"ollama",name:"Ollama"},{key:"vllm",name:"vLLM"}],
  // Image used for automatic rentals: Ollama and the Open WebUI chat in one container.
  // VastDeck's own build of open-webui:ollama with SSH added (docker/Dockerfile):
  // Vast's SSH setup cannot install SSH on open-webui's own image any more.
  image:"ghcr.io/najip/vastdeck:ollama",
  // Label put on instances VastDeck rents, so it can find them again later.
  label:"vastdeck",
  // Built-in presets (presets.js). A person's changes are kept apart from these, so
  // a new catalog never overwrites them. No key or token ever goes in a preset.
  presets:{
    prompt:[
      // {model}, {kind}, {build}, {gpu}, {vram}, {context} and {date} are filled in for
      // the model the Deck uses when the presets are applied (presets.js, psFill).
      {id:"neutral", name:"Neutral assistant", text:"You are {model}, an open-weight language model ({kind} build, {build}) running on {gpu} with {vram} of GPU memory. Your context window is {context}. Today's date is {date}.\n\nAnswer directly and concretely. If you are not sure, say so instead of guessing, and never invent facts, names or sources. When web search is available, use it for anything recent or version-specific and cite the links you used. Keep answers short unless asked for detail."},
      {id:"careful", name:"Careful helper, small context", text:"You are {model}, a careful technical assistant running on {gpu}. Your context window is {context}, so spend it carefully. Today's date is {date}.\n- Work in small steps and report back between them.\n- Read only what you need: the few lines that matter, not whole files or logs.\n- Do one thing at a time. If a conversation gets long, say so and suggest starting a new one.\n- Don't invent functions, file names or APIs. If you are unsure, say so and check.\n- Use web search for anything version-specific or recent, and cite the links you used."},
      // {tools}: a section for each tool pack installed where the terminal runs (toolGuides below).
      {id:"reverse", name:"Reverse engineer, with your tools", text:"You are {model}, an open-weight language model ({kind} build, {build}) running on {gpu}. Your context window is {context}. Today's date is {date}.\n\nYou work as a reverse engineer for the user, on their own machine, through the terminal and the tools this chat gives you. The user owns or is authorised to analyse what they give you.\n\n## How to work\n- Look before you conclude: identify the file, its format, architecture and protections first, then choose the tool.\n- State a hypothesis, then test it with a tool. Report what the tool printed, not what you expect it to print. Never invent addresses, offsets, function names or output.\n- Work from the outside in: strings, imports and exports, then the functions that use them, then the one routine that matters. Follow cross references instead of reading everything.\n- Your context is limited. Ask for small pieces: one function, a filtered list, the first lines. Write long output to a file and read the part you need. Keep a short notes file (notes.md in the working folder) with addresses, names and findings, and reread it instead of redoing work.\n- Prefer static analysis. Run or debug a target only when the user says it is safe, and never run an unknown binary with network access or outside a folder made for it.\n- Never change the original file: work on a copy.\n- When a tool fails, read its error and fix the command; do not switch tools at the first error. When you are stuck, say what you tried and what you would need.\n- End with what you found, the evidence (addresses, strings, decompiled lines) and what is still unknown.\n\n## Tools installed on this machine\n{tools}"}
    ],
    chat:[{id:"default", name:"VastDeck default", shown:"VastDeck chat", prompt:"neutral", promptUnc:"", ctx:0, calling:"native", think:false, web:true, memory:true, tools:true, webOn:false,
           compact:true, compactAt:75, keep:40, compactModel:"", onModel:"ask"},
           {"id": "reverse", "name": "Reverse engineering", "shown": "VastDeck RE", "prompt": "reverse", "promptUnc": "", "ctx": 0, "calling": "native", "think": false, "web": true, "memory": true, "tools": true, "webOn": false, "compact": true, "compactAt": 75, "keep": 40, "compactModel": "", "onModel": "ask"}],
    admin:[{id:"private", name:"Private (recommended)", signup:false, memories:true, openai:false, ollama:true, web:false, engine:"duckduckgo", results:3, concurrent:1}],
    github:[{id:"read", name:"Read only (recommended)", on:true, readonly:true, toolsets:["context", "repos", "issues", "pull_requests", "actions"]}],
    memories:[{id:"none", name:"No memories", text:""}],
    rental:[{id:"default", name:"VastDeck default", image:"ghcr.io/najip/vastdeck:ollama", keep:"-1", flash:true, env:"", deck:null}]
  },
  // VastDeck's GitHub App, for signing in with a code (ghapp.rs). Its client ID is
  // public; VastDeck holds no secret of it.
  // How to use each tool pack of the terminal (devtools.rs), for a prompt's {tools}.
  toolGuides:{
    "none": "No tool packs are installed on this machine yet. Say so if a task needs one; they are installed from VastDeck (Presets > Terminal for the chat > Tools).",
    "unix": "These are installed and ready; do not check for them or install them again. Commands run in a Linux or macOS shell. Keep output small: pipe through head, grep or wc, and write long results to a file that you read in parts.",
    "windows": "These are installed and ready; do not check for them or install them again. Commands run in cmd.exe; for PowerShell use: powershell -NoProfile -Command \"...\". Keep output small: write long results to a file and read it in parts.",
    "build": "git, make, cmake, pkg-config, gcc and g++. Compile small test programs to confirm what you think a routine does (gcc -O0 -g t.c -o t), and build a target's own source when you have it to compare against the binary.",
    "python": "python3 with pip, venv and pipx. Write analysis as short scripts in a file and run them, not long one-liners. Never pip install into the system Python: use a venv, or the reversing environment when it is listed.",
    "node": "node and npm. Use them for JavaScript targets: npx prettier or js-beautify to unminify, node --check for syntax, a small script to run a deobfuscated function in isolation.",
    "cli": "curl, wget, unzip, zip, jq, ripgrep (rg), tree, file, xxd. Start every unknown file with: file X; xxd X | head -20. Search with rg -n (rg -a for binary files, rg -uu to include ignored files). Read JSON with jq, never by eye.",
    "java": "A JDK: javac, java, jar, javap. javap -c -p Class.class disassembles bytecode; jar tf lists an archive; keytool -printcert -jarfile app.apk shows who signed it.",
    "rust": "rustc and cargo. For Rust binaries, demangle symbols (rustfilt if present, else c++filt) and look for the panic strings: they name source files and lines.",
    "go": "The Go tools. For Go binaries: go version -m BINARY prints its modules and build settings; strings finds the function names in pclntab even when stripped.",
    "opencode": "OpenCode, a coding agent that runs on this same model. For a long, self-contained coding job in a folder, hand it over: opencode run \"the task, the files and how to verify it\". It works alone and prints its result; review what it changed (git diff) before relying on it.",
    "re-core": "radare2, binutils, gdb, strace, ltrace, nasm, patchelf.\n- First look: file X; rabin2 -I X (arch, bits, PIE, NX, canary, stripped); rabin2 -i X (imports); rabin2 -zz X | head -100 (strings); readelf -lS X.\n- radare2 without its prompt: r2 -q -A -c 'afl~main; pdf @ main' X. Useful commands: afl (functions), pdf @ fn (disassembly), pdc @ fn (pseudo-code), axt @ addr (who refers to it), izz~word (strings), s addr; px 64 (bytes), /x 4142 (find bytes). Add ~word to filter and ~:0..40 to limit lines. Use aa instead of -A (aaa) on large binaries.\n- Disassembly for diffing: objdump -d -M intel --no-show-raw-insn X.\n- Run only what is safe to run. gdb in batch: gdb -q -batch -ex 'break *0xADDR' -ex run -ex 'info registers' -ex 'x/16gx $rsp' --args ./X args. Trace: strace -f -e trace=openat,connect,execve ./X; ltrace -C ./X.\n- Patching: copy the file first. r2 -w -q -c 's 0xADDR; wa nop' copy, or patchelf for interpreter, rpath and needed libraries.",
    "re-firmware": "binwalk and UPX.\n- binwalk X lists what is inside; binwalk -E X plots entropy (flat and high means packed or encrypted); binwalk -e X extracts into _X.extracted (add -M to go into nested images).\n- upx -t X tests for UPX, upx -d X -o X.unpacked unpacks. If it fails though the strings say UPX, the header was altered: say so instead of guessing.\n- After extracting: tree -L 2, then look for init scripts, web roots, keys and passwords (rg -a -n 'passwd|BEGIN .* KEY|telnetd|admin').",
    "re-android": "apktool, jadx and adb.\n- jadx -d out app.apk decompiles to Java (out/sources) and resources; add --show-bad-code to keep methods that fail, --deobf for obfuscated names. Read AndroidManifest.xml first: package, permissions, exported components, the application class.\n- apktool d app.apk -o src gives smali and exact resources; apktool b src -o new.apk rebuilds (it must be zipaligned and signed before it installs).\n- Find the code that matters: rg -n 'http|api_key|Cipher|loadLibrary|checkSignature|isRooted' out/sources. Native parts are in lib/<abi>/*.so: treat them as ELF files.\n- adb needs a device you were told to use: adb devices; adb shell pm path PKG; adb pull; adb logcat -d | rg PKG.",
    "re-python": "A Python environment for reversing with capstone, keystone, unicorn, pwntools, lief, pefile and frida-tools. Run scripts with ~/.vastdeck/re-venv/bin/python (Windows: %USERPROFILE%\\.vastdeck\\re-venv\\Scripts\\python.exe), not the system Python.\n- lief or pefile: parse headers, sections, imports and exports, and edit them, instead of reading hex dumps.\n- capstone: disassemble a byte range you cut out; keystone: assemble a patch; unicorn: emulate one routine (a decryption loop, a hash) with the inputs you choose, instead of reasoning it out by hand.\n- pwntools: ELF('X').symbols, .got, .search(b'/bin/sh'), cyclic and cyclic_find for offsets, asm and disasm with context.arch set, process and remote for talking to a target.\n- frida-tools needs a running target with frida-server or a gadget: frida-ps -U, frida-trace -U -i 'open*' APP. Without one, say it cannot be used.",
    "ghidra": "Ghidra without its window: analyzeHeadless (Windows: support\\analyzeHeadless.bat in the newest folder under %USERPROFILE%\\.vastdeck\\ghidra).\n- Import and analyse once: analyzeHeadless ~/ghidra-projects NAME -import X -overwrite. This can take minutes on a large file; let it finish.\n- Then ask questions with scripts, without analysing again: analyzeHeadless ~/ghidra-projects NAME -process X -noanalysis -scriptPath DIR -postScript Script.java args. A script gets currentProgram; to decompile, use DecompInterface (openProgram, decompileFunction(fn, 60, monitor).getDecompiledFunction().getC()) and print or write to a file.\n- Write one small script per question (decompile one function, list callers of an import, dump strings with references) and have it write to a file. Ghidra's decompiler is the best one here: prefer it over reading raw disassembly for anything longer than a few lines.",
    "ghidra-mcp": "The Ghidra tools in this chat (named Ghidra) work in the Ghidra window the user has open, through its ReVa extension. Use them before the terminal for anything about a program that is open there.\n- Start by listing the open programs, then functions, strings and imports; do not ask the user what is open.\n- Read decompiled code one function at a time and follow cross references instead of dumping many functions.\n- As you understand things, rename functions and variables and add comments in Ghidra: the user sees them at once, and they make your own later reads shorter. Rename only what you have evidence for.\n- If the tools do not answer, Ghidra is closed or has no project open: say so."
  },
  github:{clientId:"Iv23liPfQPM9erhGCGkA", app:"https://github.com/apps/vastdeck"}
};
// Country codes per region, as the official Vast CLI groups them.
const REGIONS = {
  any:{name:"Anywhere", codes:[]},
  na:{name:"North America", codes:"AG BS BB BZ CA CR CU DM DO SV GD GT HT HN JM MX NI PA KN LC VC TT US".split(" ")},
  eu:{name:"Europe", codes:"AL AD AT BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB VA XK".split(" ")},
  as:{name:"Asia", codes:"AF AM AZ BH BD BT BN KH CN GE IN ID IR IQ IL JP JO KZ KW KG LA LB MY MV MN MM NP KP OM PK PH QA SA SG KR LK SY TW TJ TH TL TR TM AE UZ VN YE HK MO".split(" ")},
  oc:{name:"Oceania", codes:"AS AU CK FJ PF GU KI MH FM NR NC NZ NU MP PW PG PN WS SB TK TO TV VU WF".split(" ")},
  sa:{name:"South America", codes:"AR BO BR CL CO EC FK GF GY PY PE SR UY VE".split(" ")},
  af:{name:"Africa", codes:"DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW".split(" ")}
};

const T = window.__TAURI__;
const inApp = !!T;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inv = (cmd, args) => inApp ? T.core.invoke(cmd, args) : Promise.reject("This works inside the VastDeck app.");
const msg = e => (e && e.message) ? e.message : String(e);
// `restoring`: a restore has written the backup's settings and the page is
// reloading; nothing may write over them before it does.
let restoring = false;
const store = {
  get(k, d){ try{ const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; }catch(e){ return d; } },
  set(k, v){ if(restoring) return; try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
};
const el = (tag, cls, text) => { const e = document.createElement(tag); if(cls) e.className = cls; if(text != null) e.textContent = text; return e; };

// The page's settings that a backup carries (as PAGE_KEYS in backup.rs): sharing on
// this device's network (vd.lan) stays with the device.
const BK_KEYS = ["vd.pick","vd.opt","vd.models","vd.gpus","vd.autochat","vd.log","vd.web","vd.conn","vd.presets","vd.mytpl"];
// A restore starts the page again with the backup's settings in its address
// (#vd-restore=…): settings written to localStorage just before a reload are not
// always there yet when the new page reads them. They are written here, before
// anything below reads them, and the address is cleaned at once.
let restoredReport = null;
(() => {
  const tag = "#vd-restore=", h = location.hash;
  if(!h.startsWith(tag)) return;
  try{ history.replaceState(null, "", location.href.split("#")[0]); }catch(e){}
  let p = null;
  try{ p = JSON.parse(decodeURIComponent(h.slice(tag.length))); }catch(e){ return; }
  if(!p || !p.settings || typeof p.settings !== "object") return;
  for(const k of BK_KEYS){
    try{ if(k in p.settings) localStorage.setItem(k, JSON.stringify(p.settings[k])); else localStorage.removeItem(k); }catch(e){}
  }
  restoredReport = p.report || null;
})();

// A pasted password, token or private key has no business in any field but the
// API key one. Fields guarded with this are cleared when they see one.
const SECRET = /(github_pat_|ghp_|gho_|PRIVATE KEY|eyJ[A-Za-z0-9_\-]{20,}|BSA[A-Za-z0-9_\-]{20,}|sk-[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{20,}|cfut_[A-Za-z0-9_\-]{20,})/;
function tookSecret(input, noteId){
  if(!SECRET.test(input.value)) return false;
  input.value = "";
  const n = $(noteId); n.textContent = "That looks like a key or token, so the field was cleared. This field never needs one."; n.className = "hint warn";
  return true;
}

// ---------------------------------------------------------------- the choice: model, GPU, options
const pick = Object.assign({model:"q4", gpu:"pro6000", stack:"ollama", kind:"abl", sort:"downloads"}, store.get("vd.pick", {}));
// Orders for the model search. "score" uses the UGI Leaderboard, a community
// benchmark; only the models it has tested have a score.
const MODEL_SORTS = [["downloads", "Most downloaded"], ["likes", "Most liked"], ["trending", "Trending now"], ["score", "Best scored"]];
if(!MODEL_SORTS.some(x => x[0] === pick.sort)) pick.sort = "downloads";
// Options. 0 or "auto" means "let VastDeck decide". The offer filters start at
// the values a large model download wants: a dependable host with fast internet.
// `more` holds the "More filters", by the names the offer search takes (0, "" or
// absent: any).
const OPT0 = {count:1, disk:0, ctx:0, build:"auto", maxDph:0, minDown:200, minRel:98, region:"any", dc:false, sort:"price", more:{},
              rent:"ondemand", bid:10, term:1, keep:1, files:0, helper:"", modded:false};
const opt = Object.assign({}, OPT0, store.get("vd.opt", {}));
opt.more = Object.assign({}, opt.more && typeof opt.more === "object" ? opt.more : {});
const moreCount = () => Object.keys(opt.more).filter(k => opt.more[k]).length;
// How the machine is rented (Options): on demand, interruptible with a bid (`bid`: the
// percent over the lowest bid that wins now), or reserved: rented on demand, then
// prepaid for `term` months at the host's discount (vast.rs and util.rs work out the
// price of each offer for it).
const RENTS = ["ondemand", "bid", "reserved"], TERMS = [1, 3, 6];
if(!RENTS.includes(opt.rent)) opt.rent = "ondemand";
if(!TERMS.includes(opt.term)) opt.term = 1;
const monthsText = n => n + " month" + (n === 1 ? "" : "s");
const RENT_TEXT = {
  bid: "Interruptible: you bid for the machine, which costs less, but Vast pauses the instance when someone bids more or rents it on demand. " +
       "It starts again by itself when your bid is the highest, with its disk kept. A higher bid is paused less often.",
  reserved: m => "Reserved: VastDeck rents on demand, then prepays " + monthsText(m) + " to the instance for the host's discount (the price shown is VastDeck's estimate; Vast works out the real one). " +
       "Plan the Disk for every model you will keep there: a disk cannot grow later. " +
       "The prepaid credit stays with that instance: destroying it early takes back the discount plus a 5% fee, and stopping it frees its GPU for others. Only machines that give a discount and stay listed that long are shown."};
const rentalWant = () => opt.rent === "bid" ? " Interruptible, bidding " + (opt.bid ? opt.bid + "% over the lowest bid" : "the lowest bid that wins") + "."
  : opt.rent === "reserved" ? " Reserved for " + monthsText(opt.term) + "." : "";
// A calculator for a reservation: from the price on demand, the host's largest
// discount, the term and the hours a day it runs, the reserved price, the deposit, how
// long it lasts and what the same hours cost on demand. The discount for a term is
// VastDeck's estimate (half the largest for 1 month, three quarters for 3, all for 6).
// While off, an instance's GPU is free for others and its disk is still billed. How
// long the deposit lasts counts running hours only; Vast does not document how a
// deposit is used while the instance is off.
// `pre()` gives the starting values; a field the person typed in keeps its value
// until `reset` (another instance).
function rsvCalc(box, pre){
  const ins = el("div", "calc-in"), out = el("div", "okv calc-out"), typed = new Set();
  const field = (label, unit, make) => {
    const w = el("div", "calc-f"), b = el("span", "rbox"), i = make();
    w.appendChild(el("label", null, label)); b.appendChild(i); if(unit) b.appendChild(el("i", null, unit));
    w.appendChild(b); ins.appendChild(w);
    i.addEventListener("input", () => { typed.add(i); calc(); }); i.addEventListener("change", () => { typed.add(i); calc(); });
    return i;
  };
  const num = (min, max) => () => { const i = document.createElement("input"); i.type = "number"; i.min = String(min); i.max = String(max); i.step = "any"; return i; };
  const price = field("On demand", "$/hr", num(0, 1000)), disc = field("Host's discount up to", "%", num(0, 90));
  const term = field("Prepay for", "", () => { const t = document.createElement("select"); TERMS.forEach(n => { const o = el("option", null, monthsText(n)); o.value = String(n); t.appendChild(o); }); return t; });
  const hours = field("Running a day", "h", num(1, 24));
  box.appendChild(ins); box.appendChild(out);
  box.appendChild(el("p", "hint", "While it is off, its GPU is free for others to rent, so it may not start again at once, and its disk is still billed. " +
    "Lasts counts running hours only: Vast does not say how a deposit is used while the instance is off."));
  function calc(){
    const p = Math.max(0, Number(price.value) || 0), d = Math.min(90, Math.max(0, Number(disc.value) || 0)) / 100;
    const m = parseInt(term.value, 10) || 1, h = Math.min(24, Math.max(1, Number(hours.value) || 24));
    const off = d * ({1: 0.5, 3: 0.75, 6: 1})[m], r = p * (1 - off), hrs = Math.round(730 * m), pay = r * hrs, od = p * hrs, days = hrs / h;
    out.innerHTML = "";
    const line = (k, v) => { out.appendChild(el("span", "k", k)); out.appendChild(el("span", null, v)); };
    if(!(p > 0)){ line("Reserved", "type the price on demand"); return; }
    line("Reserved", "$" + r.toFixed(3) + "/hr" + (off > 0 ? ", " + Math.round(off * 1000) / 10 + "% off" : ", no discount"));
    line("Prepay", "$" + pay.toFixed(2) + " for " + hrs + " running hours");
    line("Lasts", h >= 24 ? "about " + monthsText(m) + ", kept running" : "about " + Math.round(days) + " days at " + fmtNum(h) + " h a day");
    line("On demand", "$" + od.toFixed(2) + " for the same hours" + (od - pay >= 0.005 ? ": reserving saves $" + (od - pay).toFixed(2) : ""));
  }
  return {
    // Fills the fields the person has not typed in; `reset` forgets what was typed.
    fill(reset){
      if(reset) typed.clear();
      const v = pre() || {};
      if(!typed.has(price) && v.price != null) price.value = v.price > 0 ? String(Math.round(v.price * 1000) / 1000) : "";
      if(!typed.has(disc) && v.disc != null) disc.value = String(Math.round(v.disc * 10) / 10);
      if(!typed.has(term) && v.term) term.value = String(v.term);
      if(!typed.has(hours)) hours.value = String(v.hours || 24);
      calc();
    }
  };
}
// Instances VastDeck reserved (prepaid), by id: what was paid and what Vast gave for it.
let calcOpt = {fill(){}}, calcRsv = {fill(){}}, calcRsvFor = null;
const reservedAll = () => { const m = store.get("vd.reserved", {}); return m && typeof m === "object" ? m : {}; };
const reservedOf = id => id ? reservedAll()[id] || null : null;
function reservedSet(id, r){ const m = reservedAll(); if(r) m[id] = Object.assign({at: Math.floor(Date.now() / 1000)}, r); else delete m[id]; store.set("vd.reserved", m); }

// Filters set with a slider or typed into their box, like Vast's own search; the
// ones Vast asks to type (CUDA, driver, Ubuntu) get a slider too. Wide ranges slide
// on a log scale. `any` says which end of the slider means "any" (Disk: Auto),
// the same as 0 or an empty box. The box takes values past the slider's range
// (up to fmax), as far as the offer search accepts them.
const R_BASIC = [
  {id:"o-disk", path:"disk", label:"Disk", unit:"GB", min:10, max:4000, log:true, fmin:10, fmax:4000, int:true, anyText:() => "Auto: " + plan.autoDisk},
  {id:"o-max", path:"maxDph", label:"Max price", unit:"$/hr", min:0.05, max:100, log:true, any:"high", fmin:0.01, fmax:1000},
  {id:"o-down", path:"minDown", label:"Min download", unit:"Mbps", min:10, max:10000, log:true, fmax:100000},
  {id:"o-rel", path:"minRel", label:"Min reliability", unit:"%", min:80, max:100, step:0.1, fmax:100}
];
const R_MORE = [
  {grp:"Machine"},
  {chk:"unverified", label:"Unverified machines too"},
  {chk:"staticIp", label:"Static IP address only"},
  {chk:"wholeMachine", label:"Whole machine only (nobody else rents part of it)"},
  {key:"minDays", label:"Rentable for at least", unit:"days", min:1, max:365, log:true, fmax:3650},
  {key:"minCuda", label:"CUDA version at least", min:10, max:13.5, step:0.1, fmax:99},
  {key:"minDriver", label:"Driver version at least", min:450, max:620, step:5, text:"driver"},
  {key:"minUbuntu", label:"Ubuntu version at least", list:["18.04", "20.04", "22.04", "24.04", "26.04"], text:"ubuntu"},
  {key:"minPorts", label:"Open ports at least", min:1, max:1000, log:true, int:true, fmax:65535},
  {grp:"Price"},
  {key:"maxDownCost", label:"Download cost at most", unit:"$/TB", min:0.5, max:100, log:true, any:"high", fmax:10000},
  {key:"maxUpCost", label:"Upload cost at most", unit:"$/TB", min:0.5, max:100, log:true, any:"high", fmax:10000},
  {key:"minFlopsPerDph", label:"TFLOPS per $/hr at least", min:1, max:1000, log:true, fmax:100000},
  {key:"minDlperfPerDph", label:"DLPerf per $/hr at least", min:1, max:1000, log:true, fmax:100000},
  {key:"maxStorageCost", label:"Disk cost at most", unit:"$/GB/mo", min:0.01, max:2, log:true, any:"high", fmax:100},
  {grp:"GPU"},
  {chk:"noDisplay", label:"No display attached to the GPU"},
  {key:"minFlops", label:"Total TFLOPS at least", min:1, max:2000, log:true, fmax:100000},
  {key:"minGpuRam", label:"Memory per GPU at least", unit:"GB", min:4, max:192, log:true, fmax:4096},
  {key:"minGpuTotalRam", label:"Total GPU memory at least", unit:"GB", min:4, max:1536, log:true, fmax:65536},
  {key:"minGpuMemBw", label:"GPU memory bandwidth at least", unit:"GB/s", min:100, max:8000, log:true, fmax:100000},
  {key:"minPcieBw", label:"PCIe bandwidth at least", unit:"GB/s", min:1, max:128, log:true, fmax:1024},
  {key:"minNvlink", label:"NVLink bandwidth at least", unit:"GB/s", min:10, max:2000, log:true, fmax:100000},
  {key:"minDlperf", label:"DLPerf at least", min:1, max:8192, log:true, fmax:100000},
  {key:"minComputeCap", label:"Compute capability at least", min:5, max:12, step:0.1, fmax:20},
  {key:"minPciGen", label:"PCIe generation at least", min:1, max:6, step:1, int:true, fmax:9},
  {grp:"Host"},
  {chk:"avx", label:"CPU with AVX"},
  {key:"cpuArch", label:"CPU architecture", list:["amd64", "arm64"], text:"arch"},
  {key:"minCpuCores", label:"CPU cores at least", min:1, max:256, log:true, fmax:1024},
  {key:"minRam", label:"RAM at least", unit:"GB", min:4, max:4096, log:true, fmax:65536},
  {key:"minCpuGhz", label:"CPU clock at least", unit:"GHz", min:1, max:6, step:0.1, fmax:10},
  {key:"minDiskBw", label:"Disk speed at least", unit:"MB/s", min:100, max:30000, log:true, fmax:1000000},
  {key:"minUp", label:"Upload speed at least", unit:"Mbps", min:10, max:10000, log:true, fmax:100000}
];
// Each filter knows its group: a group folds on its own and counts what is on in it.
{ let g = ""; R_MORE.forEach(s => { if(s.grp){ g = s.grp; return; } s.group = g; if(s.key) s.id = "f-" + s.key; }); }
const RANGES = R_BASIC.concat(R_MORE.filter(s => s.id));
const SPAN = 1000;   // slider steps; one end is "any"
const rangeGet = s => s.path ? opt[s.path] : opt.more[s.key];
function rangeSet(s, v){
  if(s.int && v) v = Math.round(v);
  if(s.path) opt[s.path] = v;
  else if(v) opt.more[s.key] = v; else delete opt.more[s.key];
}
const fmtNum = v => { const n = Number(v); return !n || !isFinite(n) ? "" : n >= 100 ? String(Math.round(n)) : String(Math.round(n * 100) / 100); };
// A round number near v: the slider's step, or two significant digits.
function niceVal(s, v){
  if(s.step) return Math.round(Math.round(v / s.step) * s.step * 100) / 100;
  const p = Math.pow(10, Math.floor(Math.log10(v)) - 1);
  return Math.round(Math.round(v / p) * p * 100) / 100;
}
function rangeToPos(s, v){
  if(s.list){ const i = s.list.indexOf(String(v || "")); return i < 0 ? 0 : i + 1; }
  const high = s.any === "high";
  let x = s.text === "driver" ? parseInt(String(v || ""), 10) : Number(v);
  if(!x || !isFinite(x)) return high ? SPAN : 0;
  x = Math.min(s.max, Math.max(s.min, x));
  const t = s.log ? Math.log(x / s.min) / Math.log(s.max / s.min) : (x - s.min) / (s.max - s.min);
  return high ? Math.round(t * (SPAN - 1)) : 1 + Math.round(t * (SPAN - 1));
}
function rangeFromPos(s, p){
  if(s.list) return p > 0 ? s.list[p - 1] : "";
  const high = s.any === "high";
  if(high ? p >= SPAN : p <= 0) return s.text ? "" : 0;
  const t = (high ? p : p - 1) / (SPAN - 1);
  const v = niceVal(s, s.log ? s.min * Math.pow(s.max / s.min, t) : s.min + (s.max - s.min) * t);
  return s.text === "driver" ? String(Math.round(v)) : s.int ? Math.round(v) : v;
}
function rangeParse(s, raw){
  const t = String(raw).trim();
  if(!t) return {v: s.text ? "" : 0};
  if(s.text === "driver") return /^\d{1,3}(\.\d{1,3}){0,2}$/.test(t) && parseInt(t, 10) > 0 ? {v: t} : {err: "A driver version looks like 570 or 570.86.05."};
  if(s.text === "ubuntu") return /^\d{2}\.\d{2}$/.test(t) ? {v: t} : {err: "An Ubuntu version looks like 22.04."};
  if(s.text === "arch"){ const a = {amd64:"amd64", x86_64:"amd64", "x86-64":"amd64", x64:"amd64", arm64:"arm64", aarch64:"arm64"}[t.toLowerCase()];
    return a ? {v: a} : {err: "The CPU architecture is amd64 (x86-64) or arm64."}; }
  const n = parseFloat(t), lo = s.fmin != null ? s.fmin : 0, hi = s.fmax != null ? s.fmax : s.max;
  return isFinite(n) && n >= lo && n <= hi ? {v: n} : {err: s.label + " takes " + lo + " to " + hi + (s.unit ? " " + s.unit : "") + "."};
}
function rangeCtl(s){
  const box = el("div", "rng"), top = el("div", "rtop"), lab = el("label", null, s.label), rb = el("span", "rbox");
  const inp = document.createElement("input"), r = document.createElement("input");
  inp.id = s.id; inp.type = s.text ? "text" : "number"; inp.autocomplete = "off"; inp.spellcheck = false; lab.htmlFor = s.id;
  if(!s.text){ inp.min = String(s.fmin != null ? s.fmin : 0); inp.max = String(s.fmax != null ? s.fmax : s.max); inp.step = "any"; }
  r.type = "range"; r.id = s.id + "-r"; r.min = "0"; r.max = String(s.list ? s.list.length : SPAN); r.step = "1"; r.setAttribute("aria-label", s.label);
  rb.appendChild(inp); if(s.unit) rb.appendChild(el("i", null, s.unit));
  top.appendChild(lab); top.appendChild(rb); box.appendChild(top); box.appendChild(r);
  const show = v => s.text ? (v || "") : fmtNum(v);
  r.addEventListener("input", () => { inp.value = show(rangeFromPos(s, +r.value)); });
  r.addEventListener("change", () => commitRange(s, rangeFromPos(s, +r.value)));
  inp.addEventListener("change", () => { const p = rangeParse(s, inp.value); if(p.err){ toast(p.err); inp.value = show(rangeGet(s)); return; } commitRange(s, p.v); });
  return box;
}
function commitRange(s, v){ rangeSet(s, v); store.set("vd.opt", opt); clearOffers(); render(); }
function renderRanges(){
  RANGES.forEach(s => {
    const v = rangeGet(s), inp = $(s.id), r = $(s.id + "-r");
    if(document.activeElement !== inp) inp.value = s.text ? (v || "") : fmtNum(v);
    inp.placeholder = s.anyText ? s.anyText() : "any";
    if(document.activeElement !== r) r.value = String(rangeToPos(s, v));
  });
  R_MORE.forEach(s => { if(s.chk) $("f-" + s.chk).checked = !!opt.more[s.chk]; });
  const n = moreCount(); $("o-more-n").textContent = n ? "(" + n + " on)" : "";
  document.querySelectorAll("#o-more-body details.sub").forEach(d => {
    const k = R_MORE.filter(s => s.group === d.dataset.grp && opt.more[s.key || s.chk]).length;
    d.querySelector(".subn").textContent = k ? "(" + k + " on)" : "";
  });
}
// Models and GPUs added through the searches, kept between runs.
const modelCtx = (o => o && typeof o === "object" ? o : {})(store.get("vd.modelctx", {}));
// A saved model that is really a side file (an importance matrix, a vision part, a
// draft head), kept by an older VastDeck that did not tell them apart, or one far too
// small for the weights its model has (under 1.2 bits each), is taken out when the
// app starts; startNotes says so.
const SIDE_RE = /(^|[\/:._-])(imatrix|mmproj|projector)([._-]|$)|^mtp[-_.]/i;
const sideModel = m => SIDE_RE.test(String(m.ollama || "").split(":").slice(1).join(":")) || (m.params > 0 && m.sizeGB && m.sizeGB.fp4 > 0 && m.sizeGB.fp4 < m.params * 0.15);
const startNotes = [];
const custom = {
  models: store.get("vd.models", []).filter(m => m && m.key && m.name && m.ollama && m.sizeGB).filter(m => {
    if(!sideModel(m)) return true;
    startNotes.push(m.name + " was taken out of the model list: it is a side file of the model (" + m.sizeGB.fp4 + " GB), not the model itself. Find the model again and pick a size.");
    return false;
  }),
  gpus: store.get("vd.gpus", []).filter(g => g && g.key && g.name && Array.isArray(g.vast) && g.opt)
};
// The Vast template rentals start with (null: VastDeck's own setup); see tplUse.
const TPL_OK = /^[0-9a-f]{32}$/i;
// A template made here (tplMade) counts too: `local` names it, `hash` is there once saved to Vast.
let tpl = (t => t && (TPL_OK.test(t.hash || "") || /^t[0-9a-z]{4,20}$/.test(t.local || "")) ? t : null)(store.get("vd.tpl", null));
let tplRecent = (store.get("vd.tplRecent", []) || []).filter(t => t && TPL_OK.test(t.hash || "")).slice(0, 8);
const allModels = () => CAT.models.concat(custom.models);
const allGpus = () => CAT.gpus.concat(custom.gpus);
const curModel = () => allModels().find(x => x.key === pick.model) || CAT.models[0];
// Whether a model is an uncensored build (abliterated: its refusals removed) or a
// regular one: what its search found it as, else what its names say.
const UNC_RE = /abliterat|obliterat|uncensor|heretic|derestrict|unalign|refusal-?free/i;
const modelKind = m => m && (m.kind === "abl" || m.kind === "reg") ? m.kind
  : UNC_RE.test([m && m.name, m && m.ollama, m && m.ollamaBig, m && m.vllm].join(" ")) ? "abl" : "reg";
// A choice of several GPU types is planned for its smallest card, or for the
// "Memory per GPU at least" filter when that asks for more (up to its largest).
function gpuEff(g){
  const want = Number(opt.more.minGpuRam) || 0;
  if(!g.custom || !(g.vramMax > g.vram) || want <= g.vram) return g;
  const v = Math.min(g.vramMax, want);
  return Object.assign({}, g, {vram: v, opt: gpuOpt(v)});
}
// With this person's GPU tuning on top (presets.js).
const curGpu = () => gpuTuned(gpuEff(allGpus().find(x => x.key === pick.gpu) || CAT.gpus[0]));
function savePick(){ store.set("vd.pick", pick); store.set("vd.opt", opt); store.set("vd.models", custom.models); store.set("vd.gpus", custom.gpus); }
const roundUp10 = n => Math.ceil(n / 10) * 10;
// Auto disk: what the instance will hold. The rental's image (Open WebUI and Ollama,
// about 10 GB unpacked), the model, room to keep more models of the same size (so
// switching between them does not mean downloading again), the files you put there
// yourself (Options: Your files), and 5 GB spare for logs and a download in progress.
// At least 40 GB.
const DISK_IMAGE = 10, DISK_SPARE = 5;
// The helper model: a small second model on the instance that writes chat titles,
// tags and follow-up suggestions (Open WebUI's "task model", set by Apply presets),
// and can sum up long chats (Chat model preset, Summed up by), so the big model is
// not busy with them. It runs as VASTDECK_HELPER on the GPU when the GPU has room
// beside the chat model, else on the CPU (slower, but it never pushes the chat model
// out of the GPU). ctx: the most context it can take.
const HELPERS = [{key: "", name: "None (the chat model does it)"},
                 {key: "llama3.2:3b", name: "Llama 3.2 3B (recommended)", gb: 2.0, ctx: 131072},
                 {key: "gemma3:1b", name: "Gemma 3 1B (smallest)", gb: 0.8, ctx: 32768},
                 {key: "qwen2.5:3b", name: "Qwen2.5 3B", gb: 1.9, ctx: 32768}];
const HELPER_ID = "vastdeck-helper:latest";
const helperNow = () => HELPERS.find(h => h.key && h.key === opt.helper) || null;
// The helper's context: enough for titles, or for a whole chat when it sums them up.
function helperCtx(){
  const h = helperNow(); if(!h) return 0;
  let c = 8192;
  try{ const ch = psUsed("chat"); if(ch && ch.compact !== false && ch.compactModel === HELPER_ID) c = Math.max(c, psCompactAt(ch) + 4096); }catch(e){}
  return Math.min(h.ctx, c);
}
function diskPlan(need){
  const keep = Math.max(1, Math.min(3, parseInt(opt.keep, 10) || 1)), files = Math.max(0, parseInt(opt.files, 10) || 0);
  // A Vast template says how much disk it wants for itself (its image and apps).
  const own = tpl && tpl.disk > DISK_IMAGE ? tpl.disk : 0;
  const parts = [own ? ["the template", own] : ["the image", DISK_IMAGE], ["the model", need]];
  if(keep > 1) parts.push([(keep - 1) + " more model" + (keep > 2 ? "s" : "") + " of its size", Math.round(need * (keep - 1) * 10) / 10]);
  if(files) parts.push(["your files", files]);
  if(helperNow()) parts.push(["the helper model", helperNow().gb]);
  // A model in parts is joined on the instance: room for it twice while joining.
  try{ const cm = curModel(); if(cm && cm.split) parts.push(["joining its parts", need]); }catch(e){}
  parts.push(["spare", DISK_SPARE]);
  const sum = parts.reduce((a, x) => a + x[1], 0);
  return {total: Math.max(40, roundUp10(sum)), parts, sum};
}

// Which file of a model Ollama pulls. Built-in models that have an 8-bit build use
// it when the GPU has room for it plus a working context (better answers), and the
// 4-bit build otherwise. The Model build option overrides that.
function modelBuild(m, g, n){
  if(m.custom) return {id: m.ollama, size: m.sizeGB.fp4, label: m.quant || ""};
  let big = false;
  if(m.ollamaBig && m.sizeGB.fp8){
    if(opt.build === "q8") big = true;
    else if(opt.build !== "q4") big = (g.vram || 0) * n >= m.sizeGB.fp8 + 12;
  }
  return big ? {id: m.ollamaBig, size: m.sizeGB.fp8, label: "Q8"} : {id: m.ollama, size: m.sizeGB.fp4, label: "Q4"};
}
// Everything that follows from the choice. VastDeck runs the model with Ollama.
function computePlan(){
  const m = curModel(), g = curGpu(), n = Math.max(1, parseInt(opt.count, 10) || 1);
  const prec = g.opt.prec, b = modelBuild(m, g, n);
  const need = b.size;   // GB to download
  // Auto context: the largest that fits this GPU's memory beside the model (the same
  // estimate as Best fit), up to the GPU tuning's limit and the model's own. A built-in
  // model keeps its catalog context as the most; one found by search goes up to its
  // own limit when Hugging Face tells it, and stays at the usual 32K when it does not
  // (a context beyond what a model was made for only wastes memory). When nothing is
  // known to fit, the model's usual context.
  const usual = Math.min(m.defaultCtx || 32768, g.opt.maxCtx);
  const most = Math.min(g.opt.maxCtx, m.custom && m.maxCtx > 0 ? m.maxCtx : (m.defaultCtx || 32768));
  const fit = ctxFit(m, b, g, n);
  const autoCtx = fit > 0 ? Math.min(fit, most) : usual;
  // Max context (the option's value is -1): everything this GPU's memory holds beside
  // the model, whatever the tuning's and the catalog's usual limits say; only the
  // model's own limit stops it, when that is known (the catalog, Hugging Face or
  // Ollama), else 256K. maxKnown tells whether that limit is known.
  // The model's own limit: what Hugging Face told for a model found by search, else
  // what Ollama said about this build the last time an instance was prepared with it.
  const ownCtx = m.maxCtx > 0 ? m.maxCtx : (modelCtx[b.id] || 0);
  const maxKnown = ownCtx > 0;
  const maxCtx = fit > 0 ? Math.min(fit, maxKnown ? ownCtx : 262144) : usual;
  // A context chosen by hand that this GPU cannot hold beside the model (or that is
  // past the model's own limit) is not used: the most that fits is, and the dropdown
  // greys such choices out. When the GPU's memory is not known, nothing is ruled out.
  const ctxTop = fit > 0 ? maxCtx : 0;
  let ctx = opt.ctx > 0 ? (ctxTop && opt.ctx > ctxTop ? ctxTop : opt.ctx) : opt.ctx < 0 ? maxCtx : autoCtx;
  if(ownCtx > 0) ctx = Math.min(ctx, ownCtx);
  const autoDisk = diskPlan(need).total;
  const disk = opt.disk > 0 ? opt.disk : autoDisk;
  return {m, g, n, s: "ollama", prec, ctx, autoCtx, disk, autoDisk, need, id: b.id, build: b.label, vram: (g.vram || 0) * n, maxCtx, maxKnown, ctxTop, ownCtx, fit};
}
let plan = null;

function seg(elId, items, sel, on, o){
  const box = $(elId); if(!box) return; box.innerHTML = "";
  items.forEach(it => {
    const b = el("button", null, it.name); b.type = "button";
    b.setAttribute("aria-pressed", it.key === sel);
    if(it.title) b.title = it.title;
    if(it.disabled) b.disabled = true;
    // Greyed out but still pressable: it shows a way to use it (o.onOff) instead.
    if(it.off){ b.classList.add("off"); b.setAttribute("aria-disabled", "true"); }
    b.onclick = () => it.off && o && o.onOff ? o.onOff(it.key) : on(it.key);
    if(it.custom && o && o.onRemove){
      const x = el("span", "x", "×"); x.title = "Remove from this list";
      x.onclick = e => { e.stopPropagation(); o.onRemove(it.key); };
      b.appendChild(x);
    }
    box.appendChild(b);
  });
  if(o && o.extra) box.appendChild(o.extra);
}
function setPick(k, v){ pick[k] = v; clearOffers(); render(); if(k === "model") recLoad(); }
function removeModel(key){ custom.models = custom.models.filter(m => m.key !== key); if(pick.model === key) pick.model = CAT.models[0].key; savePick(); clearOffers(); render(); }
function removeGpu(key){ custom.gpus = custom.gpus.filter(g => g.key !== key); if(pick.gpu === key) pick.gpu = CAT.gpus[0].key; savePick(); clearOffers(); render(); }
const money = (range, n) => String(range).replace(/\d+(\.\d+)?/g, x => (parseFloat(x) * n).toFixed(2));

function render(){
  plan = computePlan();
  const m = plan.m, g = plan.g;
  const other = el("button", "more", "Other GPU…"); other.type = "button"; other.onclick = toggleGpuList;
  // The GPU guards the models: one whose smallest build cannot be held by the chosen
  // GPU (times the number of cards) is greyed out. The one in use stays, with a warning.
  const gNow = curGpu(), nNow = Math.max(1, parseInt(opt.count, 10) || 1), vNow = (gNow.vram || 0) * nNow;
  const tooBig = x => vNow > 0 && ctxFit(x, {id: x.ollama, label: x.quant || "Q4", size: x.sizeGB.fp4}, gNow, nNow) === 0;
  // Pressing a greyed-out one shows the GPUs that hold it, and switches with one click.
  seg("seg-model", allModels().map(x => !tooBig(x) ? x : Object.assign({}, x, {off: x.key !== pick.model,
    title: x.name + " (" + x.sizeGB.fp4 + " GB) is too big for " + nNow + "× " + gNow.name + " (" + vNow + " GB)" + (x.key !== pick.model ? ". Press it to see the GPUs that hold it." : "")})),
    pick.model, k => setPick("model", k), {onRemove: removeModel, onOff: showModelFits});
  seg("seg-gpu", allGpus(), pick.gpu, k => setPick("gpu", k), {onRemove: removeGpu, extra: other});
  renderGpuRec();
  seg("seg-kind", [{key:"abl", name:"Abliterated", title:"Models with their refusals removed (abliterated, uncensored)"},
                   {key:"reg", name:"Regular", title:"Models as their makers released them"}],
      pick.kind, k => { pick.kind = k; store.set("vd.pick", pick); render(); if(!$("model-results").hidden || $("in-model").value.trim()) searchModels(); });

  // Options show what Auto currently means.
  $("o-count").value = String(plan.n);
  $("o-keep").value = String(opt.keep || 1); $("o-files").value = String(opt.files || 0); $("o-helper").value = helperNow() ? opt.helper : "";
  // What the disk holds, part by part; a disk set by hand that is smaller is warned about.
  const dp = diskPlan(plan.need), dParts = dp.parts.map(x => x[0] + " " + (x[0] === "the image" ? "about " : "") + x[1] + " GB").join(", ");
  note("txt-disk", opt.disk > 0
    ? "Disk " + opt.disk + " GB, set by hand. " + (opt.disk < dp.sum ? "It is less than the " + dp.total + " GB recommended (" + dParts + ")." : "Recommended: " + dp.total + " GB (" + dParts + ").")
    : "Auto disk " + dp.total + " GB: " + dParts + (dp.total > roundUp10(dp.sum) ? "; never less than 40 GB." : ".") + " Models kept and Your files add room.",
    opt.disk > 0 && opt.disk < dp.sum ? "warn" : "");
  renderRanges();
  $("o-ctx").value = String(opt.ctx || 0);
  $("o-ctx").options[0].textContent = "Auto (" + kOf(plan.autoCtx) + ")";
  $("o-ctx").options[1].textContent = "Max (" + kOf(plan.maxCtx) + ")";
  // Sizes that do not fit this GPU beside the model are greyed out. One chosen before
  // (for another GPU) stays shown, with what is used in its place.
  [...$("o-ctx").options].slice(2).forEach(o => {
    const v = Number(o.value), over = plan.ctxTop > 0 && v > plan.ctxTop;
    o.hidden = v > 1048576 && !(plan.ownCtx > 1048576) && v !== opt.ctx;
    o.disabled = over;
    // Past the model's own limit when the memory would hold it; else the memory is the reason.
    const why = plan.ownCtx > 0 && v > plan.ownCtx && plan.fit >= v ? "more than the model takes" : "does not fit";
    o.textContent = kOf(v) + (!over ? "" : v === opt.ctx ? " (" + why + ": " + kOf(plan.ctx) + " is used)" : " (" + why + ")");
  });
  $("o-ctx").title = "Auto: the largest context that fits " + plan.n + "× " + plan.g.name + " beside the model, up to the usual limit for this GPU (" + kOf(plan.g.opt.maxCtx) +
    ") and for the model (" + kOf(plan.m.custom && plan.m.maxCtx > 0 ? plan.m.maxCtx : (plan.m.defaultCtx || 32768)) + "). Max: all that fits the GPU's memory, " +
    (plan.maxKnown ? "up to the model's own limit (" + kOf(plan.ownCtx) + (plan.m.maxCtx > 0 ? (plan.m.custom ? ", from Hugging Face" : ", from the model's page") : ", as Ollama reported it") + ")." :
      "up to 256K; this model's own limit is not known yet (VastDeck learns it from Ollama when an instance is prepared with it), so it may answer worse far beyond what it was made for.") +
    " A bigger context uses more memory and makes long chats slower.";
  const twoBuilds = !m.custom && !!m.ollamaBig;
  $("o-build").disabled = !twoBuilds; $("o-build").value = twoBuilds ? opt.build : "auto";
  $("o-build").options[0].textContent = twoBuilds ? "Auto (" + plan.build + ")" : (plan.build || "as chosen");
  $("o-region").value = opt.region; $("o-sort").value = opt.sort; $("o-dc").checked = !!opt.dc; $("o-modded").checked = !!opt.modded;
  $("o-rent").value = opt.rent; $("o-bid").value = String(opt.bid); $("o-term").value = String(opt.term);
  $("o-bid-w").hidden = opt.rent !== "bid"; $("o-term-w").hidden = opt.rent !== "reserved";
  $("txt-rent").hidden = opt.rent === "ondemand";
  $("calc-opt").hidden = opt.rent !== "reserved";
  if(opt.rent === "reserved") calcOpt.fill();
  $("txt-rent").textContent = opt.rent === "bid" ? RENT_TEXT.bid : opt.rent === "reserved" ? RENT_TEXT.reserved(opt.term) : "";

  // Summary line and the "does it fit" warning.
  const sum = $("sum"); sum.innerHTML = "";
  const pill = (k, v) => { const p = el("span", "pill2"); p.appendChild(el("i", null, k)); p.appendChild(document.createTextNode(v)); sum.appendChild(p); };
  pill("Download", (plan.build ? plan.build + " · " : "") + plan.need + " GB");
  pill("Context", plan.ctx.toLocaleString() + " (" + (plan.ctx / 1024) + "K)");
  pill("Disk", plan.disk + " GB");
  if(plan.vram) pill("GPU memory", plan.vram + (g.vramMax > g.vram ? "–" + g.vramMax * plan.n : "") + " GB" + (plan.n > 1 ? " (" + plan.n + " cards)" : ""));
  pill("Est. cost", "$" + money(g.cost, plan.n) + "/hr");
  const fit = $("txt-fit"); let warn = "";
  if(plan.vram && plan.need > plan.vram * 0.97)
    warn = "This model (" + plan.need + " GB) is larger than the GPU memory (" + plan.vram + " GB). Part of it would run on the CPU and answers would be slow. Pick a bigger GPU, more GPUs, or a smaller build.";
  else if(plan.vram && plan.need > plan.vram * 0.85)
    warn = "A tight fit: the model takes " + plan.need + " of " + plan.vram + " GB, which leaves little room for the context. Lower the context if answers are slow.";
  else if(plan.disk < plan.need + 8)
    warn = "The disk (" + plan.disk + " GB) is small for a " + plan.need + " GB model. Leave it on Auto, or allow at least " + roundUp10(plan.need + 15) + " GB.";
  fit.hidden = !warn; fit.textContent = warn;
  // The model in use does not fit: the GPUs that hold it, one click away.
  if(warn && plan.vram && plan.fit === 0){
    const b = el("button", "btn sm", "GPUs that hold it"); b.type = "button"; b.id = "btn-fit-gpus";
    b.onclick = () => showModelFits(m.key); fit.append(" ", b);
  }
  const f = [];
  if(opt.maxDph > 0) f.push("up to $" + Number(opt.maxDph).toFixed(2) + "/hr");
  if(opt.region !== "any" && REGIONS[opt.region]) f.push(REGIONS[opt.region].name);
  if(opt.dc) f.push("Secure Cloud only");
  if(moreCount()) f.push(moreCount() + " more filter" + (moreCount() === 1 ? "" : "s"));
  $("txt-want").textContent = "Looking for: " + plan.n + "× " + g.name + ", " + plan.disk + " GB disk" + (f.length ? ", " + f.join(", ") : "") + ", for " + m.name + "." + rentalWant() + (tpl ? " Template: " + tpl.name + "." : rentalLabel());
  $("o-sum").textContent = optSummary();

  if(gpuView === "rank" && !$("gpu-results").hidden) renderGpuRank();
}

// The folded Options in one line: what is set, defaults included where they matter.
function optSummary(){
  const sel = id => { const o = $(id).selectedOptions[0]; return o ? o.textContent : ""; };
  const t = [plan.n + " GPU" + (plan.n > 1 ? "s" : ""), "context " + kOf(plan.ctx), plan.disk + " GB disk",
    opt.rent === "bid" ? "interruptible" + (opt.bid ? " +" + opt.bid + "%" : "") : opt.rent === "reserved" ? "reserved " + monthsText(opt.term) : "on demand",
    sel("o-sort").toLowerCase() + " first"];
  if(opt.region !== "any" && REGIONS[opt.region]) t.push(REGIONS[opt.region].name);
  if(opt.maxDph > 0) t.push("up to $" + Number(opt.maxDph).toFixed(2) + "/hr");
  if(Number(opt.minDown) > 0) t.push("≥ " + fmtNum(opt.minDown) + " Mbps");
  if(Number(opt.minRel) > 0) t.push("≥ " + fmtNum(opt.minRel) + "% reliable");
  if(opt.dc) t.push("Secure Cloud");
  if(moreCount()) t.push(moreCount() + " more filter" + (moreCount() === 1 ? "" : "s"));
  return t.join(" · ");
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
let tab = "deck";
function showTab(name){
  tab = name;
  ["deck","presets","log"].forEach(t => { $("tab-" + t).hidden = t !== name; });
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === name));
  if(name === "deck"){ refreshPc(); autoSync(); }
  if(name === "presets") psRenderAll();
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
// A known error message in what ssh or the instance printed gets its fix shown at
// once (the list is in help.js), one time per job.
let hinted = new Set();
function hintFor(line){
  for(const f of FIXES){
    if(f.match && f.match.test(line) && !hinted.has(f.err)){ hinted.add(f.err); act("Tip: " + f.hint.replace(/`/g, ""), "step"); }
  }
}
const note = (id, text, cls) => { const n = $(id); n.textContent = text || ""; n.className = "hint" + (cls ? " " + cls : ""); };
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
const fmtCount = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "K" : String(n || 0);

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
  busy = true; cancelFlag = false; jobName = name; hinted = new Set(); setBusyUi();
  try{ await fn(); return true; }
  catch(e){
    if(e === CANCEL) act(name + " cancelled.", "dim");
    else { act(name + " failed: " + msg(e), "err"); toast(msg(e)); hintFor(msg(e)); }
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

// ---------------------------------------------------------------- Deck: model search
// Hugging Face is searched for GGUF model files, which Ollama can pull directly.
// A model name typed in full can also be checked against the Ollama library.
let searching = false;
const looksLikeOllamaName = q => /^[A-Za-z0-9_][\w.\-]*(\/[\w.\-]+)?(:[\w.\-]+)?$/.test(q) && !/^(hf\.co|huggingface\.co)\//i.test(q);
function resultRow(title, small, btnText, onClick){
  const row = el("div", "offer"), info = el("div", "grow");
  info.appendChild(el("b", null, title)); if(small) info.appendChild(el("small", null, small));
  row.appendChild(info);
  if(btnText){ const b = el("button", "btn sm", btnText); b.type = "button"; b.onclick = () => onClick(b); row.appendChild(b); }
  return row;
}
async function searchModels(){
  lastFiles = "";
  const input = $("in-model"), box = $("model-results");
  if(tookSecret(input, "txt-model")) return;
  const q = input.value.trim();
  if(!inApp){ note("txt-model", "Model search works inside the VastDeck app."); return; }
  if(searching) return;
  searching = true; box.hidden = true; box.innerHTML = ""; note("txt-model", "Searching…");
  try{
    // A pasted Hugging Face address goes straight to that model's files.
    const direct = /(?:huggingface\.co|hf\.co)\/([A-Za-z0-9_][\w\-]*\/[\w.\-]+)/i.exec(q);
    if(direct){ await showModelFiles(direct[1].replace(/\.git$/, "")); return; }
    const abl = pick.kind === "abl", sort = pick.sort;
    const list = (await inv("model_search", {query: q, abliterated: abl, sort})) || [];
    if(looksLikeOllamaName(q))
      box.appendChild(resultRow("“" + q + "” in the Ollama library", "Use this exact name if you know it is there.", "Check", b => useOllamaName(q, b)));
    // Hugging Face itself says which uploads Ollama can pull. The ones it cannot
    // (models split over several files) stay in the list, marked, so it is clear
    // why a well-known upload is not offered.
    let usable = 0, rated = 0, hidden = 0;
    const all = $("opt-showdraft").checked;
    const sg = curGpu(), sn = Math.max(1, parseInt(opt.count, 10) || 1), sVram = (sg.vram || 0) * sn, sGpu = sn + "× " + sg.name + " (" + sVram + " GB)", big = [];
    list.forEach(h => {
      // A community score, where the UGI Leaderboard has tested the model this upload was made from.
      const has = typeof h.ugi === "number"; if(has) rated++;
      const score = has ? "score " + h.ugi.toFixed(1) + " uncensored, " + Number(h.natint || 0).toFixed(1) + " intelligence" : (sort === "score" ? "not rated" : "");
      let stats = [score, fmtCount(h.downloads) + " downloads", fmtCount(h.likes) + " likes", h.created ? "added " + h.created : ""].filter(Boolean).join(" · ");
      // The GPU guards the search: a model whose name says it is too big for the chosen
      // GPU even at its smallest size (about 0.35 GB for a billion weights) goes last, greyed out.
      const named = parseFloat((/(\d+(?:\.\d+)?)B\b/i.exec(h.id.split("/").pop()) || [])[1]);
      // Drafts, tests and revisions by their names, and repositories made in the last
      // hours (they may still be uploading): hidden unless asked; a new one shows by
      // itself once it is no longer new.
      const fresh = unfinishedAge(h.createdAt), why = h.draft ? "named as a draft, test or revision" : fresh ? "added " + fresh + ": it may still be uploading" : "";
      if(why && !all){ hidden++; return; }
      if(why) stats += " · " + why;
      // In parts only: Ollama cannot pull it, VastDeck joins the parts on the instance (hfFetch).
      if(h.pullable === "no"){ usable++; box.appendChild(resultRow(h.id, stats + " · in parts: VastDeck joins them on the instance", "Choose size", () => showModelFiles(h.id))); }
      else if(sVram > 0 && named > 0 && named * 0.35 + 1.5 > sVram){ big.push(resultRow(h.id, stats + " · a " + named + "B model: too big for " + sGpu, "Sizes", () => showModelFiles(h.id))); }
      else { usable++; box.appendChild(resultRow(h.id, stats, "Choose size", () => showModelFiles(h.id))); }
    });
    big.forEach(r => { r.classList.add("off"); box.appendChild(r); });
    box.hidden = !box.childNodes.length;
    const kind = abl ? "abliterated" : "regular";
    const order = {downloads: "most downloaded first", likes: "most liked first", trending: "trending first",
      score: rated ? "best " + (abl ? "uncensored" : "intelligence") + " score first" : "in download order, because none of them has a score"}[sort];
    note("txt-model", list.length
      ? usable + " " + kind + " model(s) on Hugging Face" + (q ? " for “" + q + "”" : "") + " that Ollama can pull, " + order + "." +
        (list.length - usable - big.length - hidden > 0 ? " " + (list.length - usable - big.length - hidden) + " more cannot be pulled." : "") +
        (big.length ? " " + big.length + " more " + (big.length === 1 ? "is" : "are") + " too big for " + sGpu + " and listed last." : "") +
        (hidden ? " " + hidden + " more " + (hidden === 1 ? "is a draft or an unfinished upload" : "are drafts or unfinished uploads") + ", hidden (tick Show drafts… to list them)." : "") +
        (sort === "score" || rated ? " " + rated + " of " + list.length + " have a community score (UGI Leaderboard, 0 to 100, higher is better); it only rates models someone sent in, so new ones are often missing." : "")
      : "No " + kind + " models found" + (q ? " for “" + q + "”" : "") + ". Try other words, or switch between Abliterated and Regular.", list.length ? "" : "warn");
  }catch(e){ note("txt-model", msg(e), "warn"); }
  finally{ searching = false; }
}
// "12 minutes ago" when `iso` is within the last 3 hours (a repository that new, or
// changed that lately, may still be uploading), else "".
const UNFINISHED_H = 3;
function unfinishedAge(iso){
  const t = Date.parse(iso || ""); if(!isFinite(t)) return "";
  const min = Math.round((Date.now() - t) / 60000);
  return min >= 0 && min < UNFINISHED_H * 60 ? (min < 60 ? min + " minute" + (min === 1 ? "" : "s") : Math.round(min / 6) / 10 + " hours") + " ago" : "";
}
let lastFiles = "";
async function showModelFiles(repo){
  lastFiles = repo;
  const box = $("model-results"); note("txt-model", "Reading the files of " + repo + "…");
  try{
    const r = await inv("model_files", {repo});
    box.innerHTML = "";
    box.appendChild(resultRow(r.repo, (r.gated ? "Gated: VastDeck downloads it on the instance with your Hugging Face token. " : "") +
      "Pick a size. Bigger files answer better but need more GPU memory" + (r.ctx ? "; the model's own context limit is " + r.ctx.toLocaleString() : "") +
      (r.params > 0 ? "; it has " + r.params + " billion weights" : "") + ".", "Back", () => searchModels()));
    const g = curGpu(), gn = Math.max(1, parseInt(opt.count, 10) || 1), vram = (g.vram || 0) * gn, gName = gn + "× " + g.name + " (" + vram + " GB)";
    const short0 = String(r.repo.split("/")[1] || r.repo);
    // The GPU guards the sizes: a file it cannot hold (with room for the smallest
    // context) cannot be chosen, and goes last; the others say how much context fits.
    const room = f => !vram ? -1 : ctxFit({name: short0, custom: true, params: r.params || 0}, {id: r.repo + ":" + (f.file || ""), label: f.quant || "", size: f.size_gb}, g, gn);
    // A file far too small for the size in the model's name is not the model but a side
    // file (a draft head for faster answers, a vision part): under 1.2 bits per weight,
    // or named so (mtp-, mmproj-). It cannot be chosen.
    const named0 = r.params > 0 ? r.params : parseFloat((/(\d+(?:\.\d+)?)B\b/i.exec(short0) || [])[1]);
    const side = f => /^(mtp|mmproj|draft)[-_.]/i.test(f.file || "") || (named0 > 0 && f.size_gb < named0 * 0.15);
    const all = $("opt-showdraft").checked;
    const files0 = (r.files || []).map(f => ({f, c: room(f), side: side(f), bad: badQuant(f.quant + " " + f.file), draft: !!f.draft}));
    // Side files, types Ollama cannot read and draft files: hidden unless asked.
    const files = all ? files0 : files0.filter(x => !x.side && !x.bad && !x.draft), nHidden = files0.length - files.length;
    files.filter(x => x.c === 0 && !x.side).forEach(x => { x.off = true; });
    const mFor = f => ({name: short0, custom: true, maxCtx: r.ctx || 0, defaultCtx: Math.min(r.ctx || 32768, 65536), params: r.params || 0});
    const bFor = f => ({id: r.repo + ":" + (f.tag || f.quant || ""), label: f.quant || "", size: f.size_gb});
    const rank = x => x.side ? 3 : x.bad ? 2 : x.off ? 1 : 0;
    files.sort((a, b) => rank(a) - rank(b)).forEach(({f, c, off, side: sd, bad, draft}) => {
      const title = (f.quant || f.file) + " · " + f.size_gb + " GB";
      if(draft && !bad && !sd){ const row = resultRow(title, [f.file, "named as a draft, test or revision"].join(" · "), "Use", btn => useFile(r, f, btn)); row.classList.add("side"); box.appendChild(row); return; }
      if(bad){ const row = resultRow(title, [f.quant ? f.file : "", "its type " + bad + " is not one Ollama can read (it would fail to load)"].filter(Boolean).join(" · ")); row.classList.add("off", "side"); box.appendChild(row); return; }
      if(sd){ const row = resultRow(title, [f.file, "a side file (draft or vision part), not the model itself"].join(" · ")); row.classList.add("off", "side"); box.appendChild(row); return; }
      const fits = !vram ? "" : off ? "too big for " + gName : "fits " + gName + " with up to " + kOf(Math.min(c, r.ctx || c)) + " context";
      if(off){
        // Too big for this GPU: which GPUs hold it, shown under it before anything changes.
        const row = resultRow(title, [f.quant ? f.file : "", fits].filter(Boolean).join(" · "), "Fits on…", () =>
          showFits(row, mFor(f), bFor(f), o => useFile(r, f, null, o)));
        row.classList.add("off"); row.querySelector("button").title = "Show the GPUs that hold this size, and switch with one click";
        box.appendChild(row); return;
      }
      const parts = f.split ? "in " + f.split.parts.length + " parts, joined on the instance (it needs twice this size on disk while joining)" : "";
      box.appendChild(resultRow(title, [f.quant ? f.file : "", parts, fits].filter(Boolean).join(" · "), "Use", btn => useFile(r, f, btn)));
    });
    const nOff = files.filter(x => x.off && !x.bad).length, nBad = files.filter(x => x.bad && !x.side).length, nSide = files.filter(x => x.side).length, nReal = files.length - nSide - nBad;
    box.hidden = false; note("txt-model", (r.files || []).length + " size(s) of " + r.repo + "." + (nOff ? " " + (nOff === nReal ? "None of them fits " : nOff + " cannot be held by ") + gName +
      (nOff === nReal ? ": Fits on… shows the GPUs that hold each one." : "; Fits on… shows the GPUs that hold them.") : "") +
      (nBad ? " " + nBad + (nBad === 1 ? " is of a type" : " are of types") + " Ollama cannot read (listed near the end)." : "") +
      (nSide ? " " + nSide + (nSide === 1 ? " is a side file" : " are side files") + " (listed last), not the model." : "") +
      (nHidden ? " " + nHidden + " more (side files, drafts or types Ollama cannot read) hidden: tick Show drafts… to list them." : "") +
      (unfinishedAge(r.changed) ? " The repository changed " + unfinishedAge(r.changed) + ": it may still be uploading, and more sizes can come (search again later)." : ""), nOff && nOff === nReal ? "warn" : "");
  }catch(e){ note("txt-model", msg(e), "warn"); }
}
// Adds size `f` of the model in `r` after asking Hugging Face what Ollama would really
// get for it; with `fit` (a setup from fitsOn) it switches to that GPU setup first.
async function useFile(r, f, btn, fit){
  if(btn) btn.disabled = true;
  note("txt-model", r.gated ? "Adding " + f.file + " (gated: downloaded with your Hugging Face token)…" : f.split ? "Adding " + f.file + " (in parts: joined on the instance)…" : "Checking that Ollama can pull " + f.file + "…");
  try{
    // Gated: Ollama cannot fetch it, VastDeck downloads it on the instance (prepScript),
    // so the size is the one listed.
    const own = r.gated || !!f.split;   // VastDeck downloads it itself (hfFetch)
    const c = own ? {ollama: f.ollama || "hf.co/" + r.repo + ":" + f.tag, size_gb: f.size_gb} : await inv("model_check", {repo: r.repo, tag: f.tag});
    const short = String(r.repo.split("/")[1] || r.repo).replace(/[-_.]?gguf$/i, "");
    // A file far too small for the size in the model's name is not the model (a
    // side file such as a vision part): under 1.2 bits per weight.
    const named = r.params > 0 ? r.params : parseFloat((/(\d+(?:\.\d+)?)B\b/i.exec(short) || [])[1]);
    if(named > 0 && c.size_gb < named * 0.15) throw f.file + " is " + c.size_gb + " GB, too small to be a " + named + "B model: it is a side file, not the model. Pick another size.";
    // Hugging Face hands Ollama what the tag names; a download much smaller than the
    // file listed means it would get another file.
    if(!own && f.size_gb > 0 && c.size_gb < f.size_gb * 0.85) throw "Hugging Face would hand Ollama " + c.size_gb + " GB for " + f.file + ", which the listing gives as " + f.size_gb + " GB: not the same file. Pick another size.";
    if(fit && !(await useFit(fit))){ note("txt-model", "Could not switch to " + fit.name + ". Pick the GPU yourself, then the size.", "warn"); if(btn) btn.disabled = false; return; }
    addModel({key: "h:" + c.ollama, name: (short.length > 34 ? short.slice(0, 33) + "…" : short) + (f.quant ? " · " + f.quant : ""),
              custom: true, kind: pick.kind === "reg" && !UNC_RE.test(r.repo) ? "reg" : "abl", ollama: c.ollama, vllm: null, sizeGB: {fp4: c.size_gb}, quant: f.quant || "",
              defaultCtx: Math.min(r.ctx || 32768, 65536), maxCtx: r.ctx || 0, params: r.params || 0,
              gated: !!r.gated, hfRepo: own ? r.repo : undefined, hfFile: own ? f.file : undefined,
              split: f.split ? f.split.kind : undefined, hfParts: f.split ? f.split.parts.slice(0, 64) : undefined});
    if(fit) note("txt-model", "Selected " + short + (f.quant ? " · " + f.quant : "") + " (" + c.size_gb + " GB) on " + fit.n + "× " + fit.name + ".");
  }catch(e){ note("txt-model", msg(e), "warn"); if(btn) btn.disabled = false; }
}
async function useOllamaName(name, btn){
  btn.disabled = true; note("txt-model", "Checking “" + name + "” in the Ollama library…");
  try{
    const r = await inv("ollama_lookup", {name});
    addModel({key: "o:" + r.name, name: r.name, custom: true, ollama: r.name, vllm: null, sizeGB: {fp4: r.size_gb}, quant: "", defaultCtx: 32768, maxCtx: 0});
  }catch(e){ note("txt-model", msg(e), "warn"); btn.disabled = false; }
}
function addModel(m){
  if(!/^[A-Za-z0-9_.\/:\-]+$/.test(m.ollama)){ note("txt-model", "That model's name has characters VastDeck does not accept.", "warn"); return; }
  custom.models = custom.models.filter(x => x.key !== m.key).concat([m]).slice(-8);
  pick.model = m.key; savePick(); clearOffers();
  $("model-results").hidden = true; $("model-results").innerHTML = "";
  render();
  note("txt-model", "Selected " + m.name + " (" + m.sizeGB.fp4 + " GB). It stays in the list above; × removes it.");
}

// ---------------------------------------------------------------- Deck: any other GPU
// The five built-in GPUs carry tuned settings. Any other GPU types Vast offers can
// be chosen in a tree like Vast's own (one type, a few, or whole groups); the
// settings then follow from the memory of the smallest card among them.
let gpuNames = null, gpuTree = null, gpuView = "groups", gpuRankBy = "model", gpuSpeeds = null, gpuSpeedsAt = 0, gpuSpeedsBusy = false;
const gpuChosen = new Set(), gpuOpen = new Set(), gpuGroupOf = {};
// Vast's GPU types grouped the way Vast's search groups them. A type goes to the
// first rule that takes it, depth first (a group's own rule after its subgroups'),
// so a type Vast adds later still finds its place, or lands in Other.
const GPU_TREE = [
  {label:"RTX", kids:[
    {label:"RTX 5000 Series", re:/^RTX 50[5-9]0/},
    {label:"RTX 4000 Series", re:/^RTX 40[5-9]0/},
    {label:"RTX 3000 Series", re:/^RTX 30[5-9]0/},
    {label:"RTX 2000 Series", re:/^RTX 20[5-9]0/},
    {label:"RTX PRO Series", re:/^RTX (PRO\b|\d{4}D$)/},
    {label:"RTX ADA Series", re:/^RTX \d{4} ?Ada\b/i},
    {label:"RTX A Series", re:/^RTX A\d{4}/}]},
  {label:"Datacenter", re:/^G?B\d{3}\b/, kids:[
    {label:"A100", re:/^A100/},
    {label:"H100", re:/^H100/},
    {label:"H200", re:/^H200/},
    {label:"A Series", re:/^A\d{1,3}(?!\d)/},
    {label:"L Series", re:/^L\d/},
    {label:"Tesla", re:/^(Tesla\b|T4G$)/}]},
  {label:"DGX", re:/^(DGX\b|GB10$)/},
  {label:"GTX", re:/^GTX (?!TITAN)/i},
  {label:"Quadro", re:/^(Q RTX|Quadro)\b/},
  {label:"Titan", re:/TITAN/i},
  {label:"Other", re:/./}
];
// Bigger model numbers first; then Ti, Super, the plain card, a D version, a laptop.
function gpuOrder(a, b){
  const k = n => { const m = /\d+/.exec(n);
    return [m ? parseInt(m[0], 10) : 0, (/\bTi\b/.test(n) ? 2 : 0) + (/[\d\s]S(\s|$)/.test(n) ? 1 : 0) - (/\dD\b/.test(n) ? 0.5 : 0) - (/laptop/i.test(n) ? 5 : 0)]; };
  const [na, wa] = k(a), [nb, wb] = k(b);
  return nb - na || wb - wa || a.localeCompare(b);
}
function gpuTreeBuild(names){
  const mk = d => ({label: d.label, kids: (d.kids || []).map(mk), leaves: []});
  const root = GPU_TREE.map(mk);
  const place = (defs, nodes, n) => defs.some((d, i) => (d.kids && place(d.kids, nodes[i].kids, n)) || (d.re && d.re.test(n) && nodes[i].leaves.push(n)));
  names.forEach(n => place(GPU_TREE, root, n));
  const prune = nodes => nodes.filter(x => { x.kids = prune(x.kids); x.leaves.sort(gpuOrder); return x.kids.length || x.leaves.length; });
  const tree = prune(root);
  // Each type's group, for the ranked list: the nearest one whose name it does not
  // start with (H100 SXM: Datacenter, not H100).
  const tag = (x, path) => { x.leaves.forEach(n => { let i = path.length - 1; while(i > 0 && n.startsWith(path[i])) i--; gpuGroupOf[n] = path[i]; });
    x.kids.forEach(k => tag(k, path.concat(k.label))); };
  tree.forEach(x => tag(x, [x.label]));
  return tree;
}
const gpuLeaves = x => x.leaves.concat(...x.kids.map(gpuLeaves));
const gpuAll = () => [].concat(...(gpuTree || []).map(gpuLeaves));
// Draws the tree: groups fold (all unfolded while searching), checkboxes check
// whole groups, a group's box shows some/all of it chosen.
function renderGpuTree(){
  seg("seg-gview", [{key:"groups", name:"Groups"}, {key:"rank", name:"Fastest for AI"}], gpuView, k => { gpuView = k; renderGpuTree(); });
  $("seg-grank").hidden = $("txt-grank").hidden = gpuView !== "rank";
  if(gpuView === "rank"){ renderGpuRank(); return; }
  const box = $("gpu-tree"); box.innerHTML = "";
  const f = $("in-gpu-filter").value.trim().toLowerCase(), shown = n => !f || n.toLowerCase().includes(f);
  const draw = (x, lvl, path) => {
    const p = path + "/" + x.label, leaves = gpuLeaves(x).filter(shown);
    if(!leaves.length) return;
    const open = !!f || gpuOpen.has(p);
    const row = el("div", "gt-row grp"); row.style.setProperty("--lvl", lvl); row._leaves = leaves;
    const c = document.createElement("input"); c.type = "checkbox"; c.setAttribute("aria-label", x.label);
    c.onchange = () => { const all = leaves.every(n => gpuChosen.has(n)); leaves.forEach(n => all ? gpuChosen.delete(n) : gpuChosen.add(n)); syncGpuTree(); };
    const b = el("button", "gt-name", x.label); b.type = "button"; b.setAttribute("aria-expanded", open);
    b.appendChild(el("span", "gt-n"));
    b.onclick = () => { if(f) return; if(open) gpuOpen.delete(p); else gpuOpen.add(p); renderGpuTree(); };
    row.append(c, b); box.appendChild(row);
    if(!open) return;
    x.leaves.filter(shown).forEach(n => {
      const l = el("label", "gt-row"); l.style.setProperty("--lvl", lvl + 1);
      const c2 = document.createElement("input"); c2.type = "checkbox"; c2.dataset.n = n;
      c2.onchange = () => { if(c2.checked) gpuChosen.add(n); else gpuChosen.delete(n); syncGpuTree(); };
      l.append(c2, document.createTextNode(n)); box.appendChild(l);
    });
    x.kids.forEach(k => draw(k, lvl + 1, p));
  };
  (gpuTree || []).forEach(x => draw(x, 0, ""));
  if(!box.childNodes.length) box.appendChild(el("p", "dimtxt", gpuNames ? "No GPU type with that name." : ""));
  syncGpuTree();
}
// Fastest for AI: the same types as one list, ranked by what Vast measured on the
// offers up right now (vast_gpu_speeds), taken again after ten minutes. Types
// nobody offers now cannot be rented and go last.
const RANK_BY = [
  {key:"model", name:"Best fit", val: () => 0},
  {key:"chat", name:"Chat speed", val: s => s.mem_bw,
   hint:"Chat speed: how fast the card's memory is. A chat model reads all of it for every word it writes, so this sets how fast answers come."},
  {key:"dlperf", name:"DLPerf", val: s => s.dlperf,
   hint:"DLPerf: Vast's own AI score from testing each machine, compute and memory together."},
  {key:"value", name:"Speed per $", val: s => s.mem_bw && s.dph ? s.mem_bw / s.dph : 0,
   hint:"Speed per $: chat speed for each dollar per hour, at the cheapest price seen right now."}
];
// ---------------------------------------------------------------- possibly modified GPUs
// Memory each GPU model was sold with (GB, the largest version), for the ones that
// are known to be modified or unlocked to more: a card reporting more than that (with
// 1.5 GB to spare for rounding) is "possibly modified". Mining cards (CMP) also sit on a
// PCIe x4 link. Unticked (Options), such offers and types are left out everywhere: the
// offers, the GPU lists, the recommendation and Fits on.
const STOCK_VRAM = {"CMP 170HX": 10, "CMP 90HX": 10, "CMP 70HX": 8, "CMP 50HX": 10, "CMP 40HX": 8, "CMP 30HX": 6,
  "RTX 2060": 12, "RTX 2070": 8, "RTX 2080": 8, "RTX 2080 Ti": 11, "RTX 3060": 12, "RTX 3060 Ti": 8, "RTX 3070": 8, "RTX 3070 Ti": 8,
  "RTX 3080": 12, "RTX 3080 Ti": 12, "RTX 3090": 24, "RTX 3090 Ti": 24, "RTX 4060": 8, "RTX 4060 Ti": 16, "RTX 4070": 12, "RTX 4070 Ti": 12,
  "RTX 4070S": 12, "RTX 4070S Ti": 16, "RTX 4080": 16, "RTX 4080S": 16, "RTX 4090": 24, "RTX 4090D": 24, "RTX 5060 Ti": 16, "RTX 5070": 12,
  "RTX 5070 Ti": 16, "RTX 5080": 16, "RTX 5090": 32, "GTX 1080 Ti": 11, "Titan RTX": 24, "Titan V": 12, "Tesla P40": 24, "Tesla V100": 32,
  "Tesla T4": 16, "RTX A4000": 16, "RTX A5000": 24, "RTX A6000": 48, "A10": 24, "A40": 48, "L4": 24, "L40": 48, "L40S": 48,
  "A100 PCIE": 80, "A100 SXM4": 80, "A800 PCIE": 80, "H100 PCIE": 80, "H100 SXM": 80, "RX 7900 XTX": 24};
const MINING_GPU = /^CMP /;
// {stock, mining} when a card of `name` reports `vram` GB, more than it was sold with; else null.
function moddedGpu(name, vram){
  const st = STOCK_VRAM[String(name || "").trim()];
  return st && vram > st + 1.5 ? {stock: st, mining: MINING_GPU.test(name)} : null;
}
const moddedOk = () => !!opt.modded;
const moddedText = (name, vram) => { const m = moddedGpu(name, vram); return m ? "possibly modified: " + vram + " GB reported, sold with " + (m.stock === 10 && /170HX/.test(name) ? "8 or 10" : m.stock) + " GB" + (m.mining ? "; a mining card on PCIe x4 (slow model loading, poor over several cards)" : "") : ""; };

// Best fit: rough estimates for the chosen model on each GPU type.
// Size: the model's file plus the context, which Ollama keeps in 8-bit on cards of
// 40 GB or more and in 4-bit on smaller ones (as VastDeck sets it), plus about
// 1.2 GB per card for the rest. A model that does not fit spills over to the CPU
// and answers slowly. Speed: a chat model reads its weights once for every word,
// so tokens per second come to memory speed / the part read (an MoE model such as
// 35B-A3B reads only its active part, here counted twice for its routing), times
// how much of that speed llama.cpp (which Ollama runs) gets: about 80% on gaming
// cards, less on the fastest datacenter cards. The context's memory per token is
// guessed from the model's size.
// Bits per weight of a GGUF file's type, from its build label or file name (the first
// type named there). The 1- and 2-bit types (IQ1, TQ1, ternary builds such as
// PTQ1_0) matter most: guessed as 4.8 bits, a 27B model in a 7.5 GB file passed for
// a 12B one, and its context was counted far too small.
const QBITS = {PTQ1: 1.6, PQ1: 1.6, TQ1: 1.7, IQ1: 1.75, Q1: 1.6, PQ2: 2.1, TQ2: 2.1, IQ2: 2.4, Q2: 2.9, IQ3: 3.4, Q3: 3.9, IQ4: 4.4, MXFP4: 4.25,
               Q4: 4.8, Q5: 5.7, Q6: 6.6, Q8: 8.5, F16: 16, BF16: 16, F32: 32};
const QTYPE_RE = /(?:^|[^A-Za-z0-9])(PTQ\d|PQ\d|TQ\d|IQ\d|MXFP4|BF16|F16|F32|Q\d)(?=[_\-.\s]|$)/i;
const qBits = text => { const t = QTYPE_RE.exec(String(text || "")); return t ? QBITS[t[1].toUpperCase()] || 0 : 0; };
// GGUF types Ollama (llama.cpp's ggml) can read. A file whose name says another type
// (a fork's own, such as PTQ1_0 or PQ2_0) fails to load with "unsupported tensor".
const QFULL_RE = /(?:^|[^A-Za-z0-9])((?:PTQ|PQ|TQ|IQ|Q)\d(?:_[A-Z0-9]+)*|MXFP4|BF16|F16|F32)(?=[\-.\s]|$)/i;
const OLLAMA_TYPE_RE = /^(F32|F16|BF16|MXFP4|Q[4-8]_[01]|Q8_0|Q[2-6]_K(_(S|M|L|XL|XXL))?|IQ1_(S|M)|IQ2_(XXS|XS|S|M)|IQ3_(XXS|XS|S|M)|IQ4_(NL|XS)|TQ[12]_0)$/i;
// The type named in a file name that Ollama cannot read, or "".
function badQuant(name){
  const t = QFULL_RE.exec(String(name || ""));
  return t && !OLLAMA_TYPE_RE.test(t[1]) && /^(PTQ|PQ|TQ|IQ|Q)\d/i.test(t[1]) && !/^(Q\d|IQ\d|TQ\d)$/i.test(t[1]) ? t[1].toUpperCase() : "";
}
const KVF = {q4_0: 0.28, q8_0: 0.53, f16: 1};
// Up to 10M (10,485,760 tokens, the most any model was made for so far); sizes past
// 1M are shown only for a model whose own limit goes past 1M.
const CTX_STEPS = [10485760, 8388608, 4194304, 2097152, 1048576, 524288, 262144, 131072, 65536, 32768, 16384, 8192, 4096];
// A context size in words: 32K, 256K, 1M.
const kOf = c => c >= 1048576 && c % 1048576 === 0 ? (c / 1048576) + "M" : Math.round(c / 1024) + "K";
function modelShape(p){
  const name = (p.m.name || "") + " " + (p.id || "");
  const bits = qBits(p.build) || qBits(p.id) || 4.8, fromSize = p.need * 8 / bits;
  const moe = /(\d+(?:\.\d+)?)B-A(\d+(?:\.\d+)?)B/i.exec(name), named = parseFloat(moe ? moe[1] : (/(\d+(?:\.\d+)?)B\b/i.exec(name) || [])[1]);
  // A size in the name that does not match the file (8x7B, say) is not used.
  const near = x => x > 0 && Math.abs(Math.log(x / fromSize)) < Math.log(2);
  // The weights Hugging Face counted (p.m.params), else the size in the name, when it
  // matches the file; else what the file's size says.
  const total = near(p.m.params) ? p.m.params : near(named) ? named : fromSize;
  return {total, active: moe ? Math.min(total, parseFloat(moe[2])) : total, moe: !!moe};
}
// The largest context (a step of CTX_STEPS) that fits beside model build `b` on `n`
// cards of GPU `g`; 0 when the model itself does not fit or the memory is not known.
function ctxFit(m, b, g, n){
  if(!(g.vram > 0) || !(b.size > 0)) return 0;
  const sh = modelShape({m, id: b.id, build: b.label, need: b.size});
  const perTok = 45 * Math.sqrt(sh.active) / 1e6 * (KVF[g.opt.kv] || 0.53), room = n * g.vram * 0.95 - 1.2 * n - b.size;
  return room > 0 ? CTX_STEPS.find(c => c <= room / perTok) || 0 : 0;
}
function modelFit(name, s){
  // The build Auto would take on this card (Q8 where it fits with room, as modelBuild).
  const n = plan.n, b = modelBuild(plan.m, {vram: s.vram_gb}, n), p = {m: plan.m, id: b.id, build: b.label, need: b.size}, sh = modelShape(p);
  const kv = (CAT.gpus.find(g => g.vast.includes(name)) || {opt: gpuOpt(s.vram_gb)}).opt.kv;
  const perTok = 45 * Math.sqrt(sh.active) / 1e6 * (KVF[kv] || 0.53);   // GB of context per token
  const room = n * s.vram_gb * 0.95 - 1.2 * n - p.need, cap = p.m.maxCtx > 0 ? p.m.maxCtx : 262144;
  const maxCtx = room > 0 ? CTX_STEPS.find(c => c <= Math.min(cap, room / perTok)) || 0 : 0;
  const want = Math.min(opt.ctx > 0 ? opt.ctx : (p.m.defaultCtx || 32768), cap);
  const read = p.need * (sh.moe ? Math.min(1, 2 * sh.active / sh.total) : 1);
  const eff = 0.8 * Math.min(1, Math.sqrt(1500 / (s.mem_bw || 1500)));
  return {fits: maxCtx >= want, room: room > 0, maxCtx, want, build: b.label, tps: s.mem_bw ? eff * s.mem_bw / read : 0};
}
// ---------------------------------------------------------------- the GPU recommended for the model
// The GPU type that suits the chosen model best: it holds the model with its context
// on the chosen number of cards (Best fit's estimate above), answers at a useful
// speed, and costs least for that speed. With Vast's measurements of the offers up
// now it can be any type Vast has, and one not in the list is shown as a suggestion
// to add; without them, the cheapest GPU in the list that holds the model.
const REC_TPS = 20;   // tokens per second below which a card is too slow to suggest
let recBusy = false, recAdding = false;
const gpuCostFrom = g => parseFloat(String(g.cost || "").replace(/[^\d.].*$/, "")) || Infinity;
function gpuRec(){
  if(!plan || !plan.m) return null;
  let best = null;
  for(const [n, s] of Object.entries(gpuSpeeds || {})){
    if(!s || !(s.vram_gb > 0) || !(s.dph > 0)) continue;
    if(!moddedOk() && moddedGpu(n, s.vram_gb)) continue;
    const f = modelFit(n, s);
    if(!f.fits || f.tps < REC_TPS) continue;
    const value = f.tps / (s.dph * plan.n);
    if(!best || value > best.value || (value === best.value && f.tps > best.fit.tps)) best = {name: n, fit: f, dph: s.dph, value, measured: true};
  }
  if(best) return Object.assign(best, {chip: allGpus().find(g => g.vast.includes(best.name)) || null});
  // Without measurements: the cheapest GPU in the list that holds the model.
  for(const g of allGpus()){
    if(!(g.vram > 0)) continue;
    const f = modelFit(g.vast[0], {vram_gb: g.vram, mem_bw: 0}), cost = gpuCostFrom(g);
    if(f.fits && (!best || cost < best.cost)) best = {name: g.name, fit: f, cost, measured: false, chip: g};
  }
  return best;
}
function renderGpuRec(){
  const r = gpuRec(), line = $("txt-gpurec"), m = plan && plan.m;
  ["seg-gpu"].forEach(id => {
    const box = $(id); if(!box) return;
    box.querySelectorAll(".sug").forEach(b => b.remove());
    const chips = [...box.querySelectorAll("button:not(.more)")], keys = allGpus().map(g => g.key);
    chips.forEach((b, i) => {
      const on = !!(r && r.chip && keys[i] === r.chip.key);
      b.classList.toggle("rec", on);
      if(on) b.title = "Recommended for " + m.name + (b.title && !/^Recommended/.test(b.title) ? " · " + b.title : "");
      else if(/^Recommended/.test(b.title)) b.title = "";
    });
    // A type the list does not have yet: shown beside it, added with one click.
    if(r && !r.chip && id === "seg-gpu"){
      const b = el("button", "sug", r.name); b.type = "button";
      b.title = "Recommended for " + m.name + ": add it to the list and use it";
      b.onclick = () => addRecGpu(r.name);
      box.insertBefore(b, box.querySelector(".more"));
    }
  });
  if(!line) return;
  line.hidden = !r;
  if(!r) return;
  const ctx = kOf(r.fit.want) + " context" + (plan.n > 1 ? " on " + plan.n + " cards" : "");
  line.textContent = "Recommended for " + m.name + ": " + r.name + (r.measured
    ? " (holds it with " + ctx + ", about " + Math.round(r.fit.tps) + " tok/s, from $" + (r.dph * plan.n).toFixed(2) + "/hr right now)."
    : ", the cheapest in the list that holds it with " + ctx + ".") + (r.chip ? "" : " Press it to add it to the list.");
}
// Vast's measurements, taken in the background for the recommendation: the list of
// types once, the measurements again after ten minutes. Nothing is said if it fails.
async function recLoad(){
  if(!inApp || recBusy || (gpuSpeeds && Date.now() - gpuSpeedsAt < 600000)) return;
  recBusy = true;
  try{
    if(!gpuNames){ gpuNames = (await inv("vast_gpu_names")) || []; gpuTree = gpuTreeBuild(gpuNames); }
    const names = gpuAll();
    if(names.length && !gpuSpeedsBusy){ gpuSpeeds = (await inv("vast_gpu_speeds", {names})) || {}; gpuSpeedsAt = Date.now(); }
  }catch(e){ /* the list's own measuring says what went wrong, when it is opened */ }
  finally{ recBusy = false; }
  renderGpuRec();
  if(!$("gpu-results").hidden) renderGpuTree();
}
async function addRecGpu(name){
  if(recAdding) return;
  recAdding = true;
  try{ gpuChosen.clear(); gpuChosen.add(name); await useGpus(); }
  finally{ recAdding = false; }
}
// ---------------------------------------------------------------- GPUs that hold a model
// For a model (or one size of it) the chosen GPU cannot hold: the setups that can,
// shown before anything changes, each with one button that switches the GPU, the
// number of cards and the model together. A single card is preferred: a model split
// over several cards costs more for the same speed (llama.cpp, which Ollama runs,
// takes the cards one after the other), so several cards are offered only when no
// single card holds it, or when they cost much less (MULTI_SAVES). Each GPU type is
// counted with the fewest cards that hold the model with a useful context.
const FIT_COUNTS = [1, 2, 4, 8], MULTI_SAVES = 0.7;
function fitsOn(m, b){
  const own = m.maxCtx > 0 ? m.maxCtx : (modelCtx[b.id] || 0);
  let want = opt.ctx > 0 ? opt.ctx : Math.min(m.defaultCtx || 32768, 32768);
  if(own > 0) want = Math.min(want, own);
  const sh = modelShape({m, id: b.id, build: b.label, need: b.size});
  const read = b.size * (sh.moe ? Math.min(1, 2 * sh.active / sh.total) : 1);
  // The types to try: what Vast measured on the offers up now (any type it has), and
  // the GPUs in the list with their list prices for the ones it did not measure.
  const cands = new Map();
  Object.entries(gpuSpeeds || {}).forEach(([name, s]) => {
    if(!s || !(s.vram_gb > 0) || !(s.dph > 0)) return;
    if(!moddedOk() && moddedGpu(name, s.vram_gb)) return;
    const chip = allGpus().find(g => g.vast.includes(name)) || null;
    cands.set(name, {name, vram: s.vram_gb, bw: s.mem_bw || 0, dph: s.dph, measured: true, chip, opt: chip ? chip.opt : gpuOpt(s.vram_gb)});
  });
  allGpus().forEach(g => {
    if(!(g.vram > 0) || g.vast.some(n => cands.has(n)) || !isFinite(gpuCostFrom(g))) return;
    cands.set(g.key, {name: g.name, vram: g.vram, bw: 0, dph: gpuCostFrom(g), measured: false, chip: g, opt: g.opt});
  });
  const all = [];
  cands.forEach(c => {
    let best = null;
    for(const n of FIT_COUNTS){
      const got = ctxFit(m, b, {vram: c.vram, opt: c.opt}, n);
      if(got > 0 && !best) best = {n, ctx: got};
      if(got >= want){ best = {n, ctx: got}; break; }
    }
    if(!best) return;
    const eff = 0.8 * Math.min(1, Math.sqrt(1500 / (c.bw || 1500)));
    all.push(Object.assign({}, c, best, {ctx: own > 0 ? Math.min(best.ctx, own) : best.ctx, full: best.ctx >= want,
      tps: c.bw ? eff * c.bw / read : 0, cost: c.dph * best.n}));
  });
  // Too slow to chat with is left out when anything else holds it.
  const quick = all.filter(o => !o.tps || o.tps >= REC_TPS), pool0 = quick.length ? quick : all;
  const full = pool0.filter(o => o.full), pool = full.length ? full : pool0;
  const single = pool.filter(o => o.n === 1), multi = pool.filter(o => o.n > 1);
  const cheap = l => l.slice().sort((a, b) => a.cost - b.cost || b.tps - a.tps)[0];
  const fast = l => l.slice().sort((a, b) => b.tps - a.tps || a.cost - b.cost)[0];
  const roomy = l => l.slice().sort((a, b) => b.ctx - a.ctx || a.cost - b.cost)[0];
  const picks = [];
  const add = (o, label) => { if(!o) return; const same = picks.find(p => p.o === o); if(same) same.labels.push(label); else picks.push({o, labels: [label]}); };
  if(single.length){
    add(cheap(single), "Cheapest");
    if(single.some(o => o.tps)) add(fast(single), "Fastest");
    add(roomy(single), "Most context");
    const c = cheap(multi), s = cheap(single);
    if(c && c.cost < s.cost * MULTI_SAVES) add(c, "Cheaper on " + c.n + " cards");
  } else if(multi.length){
    const fewest = Math.min(...multi.map(o => o.n));
    add(cheap(multi.filter(o => o.n === fewest)), "Fewest cards");
    add(cheap(multi), "Cheapest");
    if(multi.some(o => o.tps)) add(fast(multi), "Fastest");
  }
  return {picks, want, single: single.length > 0, any: all.length > 0, full: full.length > 0, size: b.size};
}
// Waits for Vast's measurements (recLoad) when they are being taken or are old.
async function recReady(){
  if(!inApp) return;
  await recLoad();
  for(let i = 0; i < 150 && recBusy; i++) await new Promise(r => setTimeout(r, 200));
}
// The setups for model `m` (build `b`), as rows after `anchor` (or at the top of the
// results box when there is none). `use(o)` is what "Use this" does.
async function showFits(anchor, m, b, use, intro){
  const box = $("model-results");
  const open = anchor ? anchor.nextElementSibling : box.querySelector(".fits");
  if(open && open.classList.contains("fits")){ open.remove(); if(anchor) return; }
  const wrap = el("div", "fits");
  if(anchor) anchor.after(wrap); else { box.prepend(wrap); box.hidden = false; }
  wrap.appendChild(el("p", "hint", "Looking at what Vast offers right now…"));
  await recReady();
  wrap.innerHTML = "";
  const f = fitsOn(m, b), head = el("p", "hint");
  head.textContent = (intro ? intro + " " : "") + (!f.picks.length
    ? "No GPU VastDeck knows of holds " + b.size + " GB, even with 8 cards. Pick a smaller size."
    : (f.single ? "These GPUs hold it on one card" : "No single GPU holds it; it has to be split over several cards") +
      (f.full ? " with at least " + kOf(f.want) + " context" : ", though with less than " + kOf(f.want) + " context") +
      ". Prices are the cheapest offers seen now; the search finds the real ones.");
  wrap.appendChild(head);
  if(!anchor){ const x = el("button", "btn sm", "Close"); x.type = "button"; x.onclick = () => { wrap.remove(); if(!box.querySelector(".offer")) box.hidden = true; }; head.appendChild(x); }
  f.picks.forEach(({o, labels}) => {
    const disk = diskPlan(b.size).total;
    const small = [labels.join(" · "), "up to " + kOf(o.ctx) + " context", o.tps ? "about " + Math.round(o.tps) + " tok/s" : "",
      (o.measured ? "from $" : "list price $") + o.cost.toFixed(2) + "/hr", "disk " + disk + " GB"].filter(Boolean).join(" · ");
    const row = resultRow(o.n + "× " + o.name + " (" + o.vram * o.n + " GB)", small, "Use this", async btn => {
      btn.disabled = true;
      try{ await use(o); } finally{ if(btn.isConnected) btn.disabled = false; }
    });
    row.querySelector("button").title = "Switch to " + o.n + "× " + o.name + " and use this model";
    wrap.appendChild(row);
  });
}
// Switches to GPU setup `o` from fitsOn: its chip, or the type added from Vast. False
// when Vast could not give the type.
async function useFit(o){
  const before = pick.gpu;
  if(o.chip) pick.gpu = o.chip.key;
  else { gpuChosen.clear(); gpuChosen.add(o.name); await useGpus(); if(pick.gpu === before && !(curGpu().vast || []).includes(o.name)) return false; }
  opt.count = o.n;
  if(opt.ctx > 0 && o.ctx < opt.ctx) opt.ctx = 0;
  savePick(); clearOffers(); render();
  note("txt-gpu", "Switched to " + o.n + "× " + o.name + " (" + o.vram * o.n + " GB) to hold the model, with up to " + kOf(o.ctx) + " context.");
  return true;
}
// A model in the list (a chip) or the one in use: its setups at the top of the results.
function showModelFits(key){
  const x = allModels().find(y => y.key === key); if(!x) return;
  const b = {id: x.ollama, label: x.quant || "Q4", size: x.sizeGB.fp4};
  const g = curGpu(), n = Math.max(1, parseInt(opt.count, 10) || 1);
  showFits(null, x, b, async o => { if(await useFit(o)) setPick("model", key); },
    x.name + " (" + b.size + " GB) needs more than " + n + "× " + g.name + " (" + (g.vram || 0) * n + " GB).");
}
async function loadGpuSpeeds(){
  if(gpuSpeedsBusy) return;
  gpuSpeedsBusy = true;
  try{ gpuSpeeds = (await inv("vast_gpu_speeds", {names: gpuAll()})) || {}; gpuSpeedsAt = Date.now(); }
  catch(e){ note("txt-gpu", "Could not measure the GPU types: " + msg(e), "warn"); gpuView = "groups"; }
  finally{ gpuSpeedsBusy = false; }
  if(!$("gpu-results").hidden) renderGpuTree();
}
function renderGpuRank(){
  const box = $("gpu-tree"); box.innerHTML = "";
  const by = RANK_BY.find(r => r.key === gpuRankBy) || RANK_BY[0];
  seg("seg-grank", RANK_BY, by.key, k => { gpuRankBy = k; renderGpuTree(); });
  const twoBuilds = !plan.m.custom && !!plan.m.ollamaBig && opt.build === "auto";
  $("txt-grank").textContent = by.key === "model"
    ? plan.m.name + " (" + (twoBuilds ? "Q8 where it fits, else Q4" : (plan.build ? plan.build + ", " : "") + plan.need + " GB") + "), " + kOf(Math.min(opt.ctx > 0 ? opt.ctx : (plan.m.defaultCtx || 32768), plan.m.maxCtx > 0 ? plan.m.maxCtx : 262144)) +
      " context, " + plan.n + " card" + (plan.n > 1 ? "s" : "") + ": estimated speed at the start of a chat (long pasted code slows it). Cards that cannot hold it all go last; they would spill over to the CPU."
    : by.hint + " Vast's measurements on the offers up now.";
  if(!gpuSpeeds || Date.now() - gpuSpeedsAt > 600000){
    box.appendChild(el("p", "dimtxt", "Measuring the GPU types Vast offers right now…"));
    loadGpuSpeeds(); syncGpuTree(); return;
  }
  const f = $("in-gpu-filter").value.trim().toLowerCase(), names = gpuAll().filter(n => (!f || n.toLowerCase().includes(f)) &&
    (moddedOk() || !(gpuSpeeds[n] && moddedGpu(n, gpuSpeeds[n].vram_gb))));
  if(by.key === "model"){
    const offered = names.filter(n => gpuSpeeds[n] && gpuSpeeds[n].vram_gb), fit = {};
    offered.forEach(n => { fit[n] = modelFit(n, gpuSpeeds[n]); });
    const good = offered.filter(n => fit[n].fits).sort((a, b) => fit[b].tps - fit[a].tps || gpuOrder(a, b));
    const over = offered.filter(n => !fit[n].fits).sort((a, b) => fit[b].maxCtx - fit[a].maxCtx || fit[b].tps - fit[a].tps || gpuOrder(a, b));
    good.forEach((n, i) => box.appendChild(rankRow(n, i + 1, by, fit[n])));
    if(over.length){ box.appendChild(el("div", "rk-sep", "Would overflow at " + kOf(fit[over[0]].want) + " context")); over.forEach(n => box.appendChild(rankRow(n, 0, by, fit[n]))); }
    const none = names.filter(n => !offered.includes(n));
    if(none.length){ box.appendChild(el("div", "rk-sep", "Nobody offers these right now")); none.forEach(n => box.appendChild(rankRow(n, 0, by))); }
    if(!names.length) box.appendChild(el("p", "dimtxt", "No GPU type with that name."));
    syncGpuTree(); return;
  }
  const v = n => gpuSpeeds[n] ? by.val(gpuSpeeds[n]) || 0 : 0;
  const up = names.filter(n => v(n) > 0).sort((a, b) => v(b) - v(a) || gpuOrder(a, b));
  const other = names.filter(n => gpuSpeeds[n] && !(v(n) > 0)), none = names.filter(n => !gpuSpeeds[n]);
  up.forEach((n, i) => box.appendChild(rankRow(n, i + 1, by)));
  other.forEach(n => box.appendChild(rankRow(n, 0, by)));
  if(none.length){ box.appendChild(el("div", "rk-sep", "Nobody offers these right now")); none.forEach(n => box.appendChild(rankRow(n, 0, by))); }
  if(!names.length) box.appendChild(el("p", "dimtxt", "No GPU type with that name."));
  syncGpuTree();
}
// One type in the ranked list: its numbers, the one ranked by in bold, and its
// memory in orange when the chosen model does not fit on the chosen number of cards.
function rankRow(n, rank, by, fit){
  const s = gpuSpeeds[n], l = el("label", "gt-row rk"), c = document.createElement("input");
  c.type = "checkbox"; c.dataset.n = n;
  c.onchange = () => { if(c.checked) gpuChosen.add(n); else gpuChosen.delete(n); syncGpuTree(); };
  const main = el("div", "rk-main"), top = el("div", "rk-top");
  if(rank) top.appendChild(el("span", "rk-no", rank + "."));
  top.appendChild(el("b", null, n)); top.appendChild(el("span", "rk-grp", gpuGroupOf[n] || ""));
  if(s && moddedGpu(n, s.vram_gb)){ const pm = el("span", "pill warn", "Possibly modified"); pm.title = moddedText(n, s.vram_gb); top.appendChild(pm); }
  main.appendChild(top);
  if(s && fit){
    const nums = el("div", "rk-nums");
    if(!plan.m.custom && plan.m.ollamaBig && fit.build) nums.appendChild(el("span", "", fit.build));
    if(fit.fits){ nums.appendChild(el("span", "on", "≈" + Math.round(fit.tps) + " tok/s")); nums.appendChild(el("span", "", "fits up to " + kOf(fit.maxCtx))); }
    else nums.appendChild(el("span", "small", fit.maxCtx ? "fits only " + kOf(fit.maxCtx) : "too small for the model"));
    if(s.dph) nums.appendChild(el("span", "", "from $" + Number(s.dph).toFixed(2) + "/hr"));
    nums.appendChild(el("span", "", s.vram_gb + " GB"));
    main.appendChild(nums);
  }else if(s){
    const nums = el("div", "rk-nums"), part = (k, t) => nums.appendChild(el("span", k === by.key ? "on" : "", t));
    if(s.mem_bw) part("chat", Math.round(s.mem_bw) + " GB/s");
    if(s.dlperf) part("dlperf", "DLPerf " + Math.round(s.dlperf));
    if(s.mem_bw && s.dph) part("value", Math.round(s.mem_bw / s.dph) + " per $");
    if(s.dph) part("", "from $" + Number(s.dph).toFixed(2) + "/hr");
    if(s.vram_gb){
      const small = !!plan && s.vram_gb * plan.n < plan.need, m = el("span", small ? "small" : "", s.vram_gb + " GB");
      if(small) m.title = "Too small for " + plan.m.name + " (" + plan.need + " GB) on " + plan.n + " card" + (plan.n > 1 ? "s" : "");
      nums.appendChild(m);
    }
    main.appendChild(nums);
  }
  l.append(c, main);
  return l;
}
// Checkboxes and counts after a change, without drawing the tree again.
function syncGpuTree(){
  $("gpu-tree").querySelectorAll(".gt-row").forEach(r => {
    const c = r.querySelector("input");
    if(!r._leaves){ c.checked = gpuChosen.has(c.dataset.n); return; }
    const k = r._leaves.filter(n => gpuChosen.has(n)).length, t = r._leaves.length, cnt = r.querySelector(".gt-n");
    c.checked = k === t; c.indeterminate = k > 0 && k < t;
    cnt.textContent = k ? k + "/" + t : String(t); cnt.classList.toggle("on", k > 0);
  });
  const n = gpuChosen.size;
  $("txt-gpu-sel").textContent = n ? n + " GPU type" + (n === 1 ? "" : "s") + " chosen" : "None chosen";
  $("btn-gpu-use").disabled = !n;
}
async function toggleGpuList(){
  const box = $("gpu-results");
  if(!box.hidden){ box.hidden = true; return; }
  if(!inApp){ note("txt-gpu", "The GPU list works inside the VastDeck app."); return; }
  if(!gpuNames){
    note("txt-gpu", "Loading the GPU types Vast knows…");
    try{ gpuNames = (await inv("vast_gpu_names")) || []; gpuTree = gpuTreeBuild(gpuNames); }
    catch(e){ note("txt-gpu", msg(e), "warn"); return; }
  }
  // It opens with the current choice ticked, to change it or start over.
  gpuChosen.clear(); curGpu().vast.forEach(n => { if(gpuNames.includes(n)) gpuChosen.add(n); });
  $("in-gpu-filter").value = ""; box.hidden = false;
  note("txt-gpu", gpuNames.length + " GPU types on Vast. Tick one or more, or whole groups, then Use these.");
  renderGpuTree();
}
// Settings for a GPU choice of a given card memory.
const gpuOpt = v => ({kv: v >= 40 ? "q8_0" : "q4_0", mem: 0.90, prec: "fp8", maxCtx: v >= 90 ? 131072 : v >= 44 ? 65536 : v >= 22 ? 32768 : v >= 14 ? 16384 : 8192});
// A short name for a choice: the group it is (RTX 4000 Series, H100), the type
// itself, or the first ones and how many more.
function gpuChoiceName(names){
  if(names.length === 1) return names[0];
  const find = nodes => { for(const x of nodes){ const l = gpuLeaves(x); if(l.length === names.length && l.every(n => names.includes(n))) return x.label;
    const r = find(x.kids); if(r) return r; } return ""; };
  return find(gpuTree || []) || (names.length <= 3 ? names.join(" / ") : names.slice(0, 2).join(" / ") + " + " + (names.length - 2) + " more");
}
function gpuFromVast(names, infos){
  const vs = infos.map(i => Number(i.vram_gb) || 0).filter(v => v > 0), lo = vs.length ? Math.min(...vs) : 0, hi = vs.length ? Math.max(...vs) : 0;
  const price = Math.min(...infos.map(i => Number(i.min_dph) || Infinity));
  const one = names.length === 1;
  return {key: one ? "g:" + names[0] : "gs:" + names.slice().sort().join("|"), name: gpuChoiceName(names), title: one ? "" : names.join(", "),
          vram: lo, vramMax: hi, vast: names, cost: isFinite(price) ? price.toFixed(2) + "+" : "?", fp4: false, custom: true, opt: gpuOpt(lo)};
}
async function useGpus(){
  const names = gpuAll().filter(n => gpuChosen.has(n));
  if(!names.length) return;
  const done = () => { $("gpu-results").hidden = true; savePick(); clearOffers(); render(); };
  // Exactly the types of a built-in GPU: that one, with its tuned settings.
  const same = CAT.gpus.find(g => g.vast.length === names.length && g.vast.every(n => names.includes(n)));
  if(same){ pick.gpu = same.key; done(); note("txt-gpu", same.name + " is a built-in choice, with settings tuned for it."); return; }
  const btn = $("btn-gpu-use"); btn.disabled = true;
  note("txt-gpu", "Looking up " + (names.length === 1 ? names[0] : names.length + " GPU types") + " on Vast…");
  try{
    const infos = (await inv("vast_gpu_infos", {names})) || [];
    if(!infos.length){ note("txt-gpu", "Nobody offers " + (names.length === 1 ? names[0] : "any of these") + " on Vast right now. Pick others.", "warn"); return; }
    const g = gpuFromVast(names, infos), missing = names.filter(n => !infos.some(i => i.name === n));
    custom.gpus = custom.gpus.filter(x => x.key !== g.key).concat([g]).slice(-6);
    pick.gpu = g.key; done();
    note("txt-gpu", "Added " + g.name + ": " + (g.vramMax > g.vram ? g.vram + " to " + g.vramMax + " GB (planned for the smallest)" : g.vram + " GB") +
      ", from $" + g.cost.replace("+", "") + "/hr right now." + (missing.length ? " Nobody offers " + missing.join(", ") + " right now; the search still includes " + (missing.length === 1 ? "it" : "them") + "." : ""));
  }catch(e){ note("txt-gpu", msg(e), "warn"); }
  finally{ btn.disabled = !gpuChosen.size; }
}

// ---------------------------------------------------------------- Deck: instance state
const CONN0 = {id:null, host:"", port:0, addrs:[], status:"", intended:"", msg:"", dph:null, start:null, gpu:"", label:"", bid:false, discountMax:null,
               sshOk:"", chatFound:true, liveChat:0, liveApi:0, shared:false, lanIp:"", wantTunnel:false, tpl:null};
const conn = Object.assign({}, CONN0, {ollamaPort:11434, chatPort:8080, localChat:8080}, store.get("vd.conn", {}));
conn.addrs = Array.isArray(conn.addrs) ? conn.addrs.slice() : [];
let credit = null, hasKey = false, account = [];
// A reserved instance's deposit as Vast last reported it (see refreshDeposit).
let depo = null, depoAt = 0;
const lanOn = () => !!store.get("vd.lan", false);
// The device VastDeck runs on, in messages: the Android module runs on a phone.
const dev = () => os === "android" ? "phone" : os === "macos" ? "Mac" : "PC";
// Static texts in the page say "this PC"; on Android and macOS they are changed once.
function deviceWords(){
  if(dev() === "PC") return;
  const d = dev(), fix = t => t.replace(/\bthis PC\b/g, "this " + d).replace(/\bThis PC\b/g, "This " + d);
  const walk = n => { if(n.nodeType === 3) n.nodeValue = fix(n.nodeValue); else n.childNodes.forEach(walk); };
  walk(document.body);
  document.querySelectorAll("[placeholder]").forEach(e => { e.placeholder = fix(e.placeholder); });
}

function saveConn(){ store.set("vd.conn", conn); renderConn(); }
function clearConn(){ Object.assign(conn, CONN0, {addrs:[], ollamaPort:11434, chatPort:8080}); saveConn(); }
// Copies what Vast reports about an instance into `conn`. The SSH address in use
// is kept while Vast still lists it; otherwise the first (fastest) one is taken.
function applyInstance(i){
  conn.id = i.id; conn.status = i.status || "starting"; conn.intended = i.intended || ""; conn.msg = i.msg || "";
  noteStatus(conn.id, conn.status);
  if(i.dph != null) conn.dph = i.dph;
  if(i.start != null) conn.start = i.start;
  if(i.gpu) conn.gpu = i.gpu;
  if(i.label != null) conn.label = i.label;
  if(i.bid) conn.bid = true;
  if(i.discount_max != null) conn.discountMax = i.discount_max;
  conn.addrs = Array.isArray(i.addrs) ? i.addrs : [];
  if(conn.addrs.length && !conn.addrs.some(a => a.host === conn.host && a.port === conn.port)){
    conn.host = conn.addrs[0].host; conn.port = conn.addrs[0].port; conn.sshOk = "";
  }
}
// Whether an instance (Vast's report of one, or `conn`) is stopped or on its way there.
const stoppedOf = i => ["exited","stopped","stopping"].includes(i.status) || (i.intended === "stopped" && i.status !== "running");
const stoppedLike = () => stoppedOf(conn);
// True while the tracked instance costs the hourly rate.
const billing = () => !!conn.id && !stoppedLike();
// More than one instance can be rented. VastDeck follows one (`conn`, card 5) and
// lists the others on the account under it; these are the others that bill now.
const othersBilling = () => account.filter(i => i.id && i.id !== conn.id && !stoppedOf(i));
// What closing the window asks about: the followed instance and the others VastDeck
// rented, while they bill. Instances rented for other work are left alone.
const ownBilling = () => (billing() ? [conn] : []).concat(othersBilling().filter(i => i.label === CAT.label));
// "#1", "#1 and #2", "#1, #2 and #3".
const idsText = list => { const t = list.map(i => "#" + i.id); return t.length > 1 ? t.slice(0, -1).join(", ") + " and " + t[t.length - 1] : t.join(""); };
// Keeps the followed instance in `account` before VastDeck follows another, so it
// stays listed, and counted while it bills, until Vast's list is read again.
function keepInAccount(){
  if(!conn.id) return;
  const e = {id: conn.id, status: conn.status, intended: conn.intended, msg: conn.msg, dph: conn.dph, start: conn.start, gpu: conn.gpu, label: conn.label, bid: !!conn.bid, addrs: conn.addrs.slice()};
  const k = account.findIndex(i => i.id === conn.id);
  if(k >= 0) account[k] = Object.assign({}, account[k], e); else account.push(e);
}
// True when SSH can reach the instance: a followed one must be running (stopped,
// stopping and still starting ones cannot be reached); an address pasted by hand has
// no status, so it counts as up.
const instUp = () => !!conn.host && (!conn.id || (conn.status === "running" && !stoppedLike()));
let lastInstUp = null;
const statusText = () => conn.status + (conn.msg && conn.status !== "running" ? " — " + conn.msg.slice(0, 80) : "");
function fmtAge(start){
  const s = Date.now() / 1000 - start; if(!(s > 0)) return "";
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  // From two days on, days and hours read better than a long count of hours.
  if(h >= 48) return Math.floor(h / 24) + "d " + (h % 24) + "h";
  return (h ? h + "h " : "") + m + "m";
}
const chatPortNow = () => conn.liveChat || conn.localChat;
function tunnelText(up){
  if(!up) return conn.wantTunnel && conn.host ? "reconnecting…" : "closed";
  return "open · chat on localhost:" + chatPortNow() + (conn.shared ? " and " + (conn.lanIp || "your network") + ":" + chatPortNow() : "");
}
function renderLan(){
  const on = lanOn(), t = $("txt-lan"); $("opt-lan").checked = on; t.hidden = !on;
  t.textContent = !on ? "" :
    "While the tunnel is open, phones and PCs on the same Wi-Fi or LAN can open the chat at http://" + (conn.shared && conn.lanIp ? conn.lanIp : "this " + dev() + "'s address") + ":" + chatPortNow() +
    ". Only the chat is shared. It asks for its own login, and the first account made in it is its administrator, so make yours before you share. The model API stays on this " + dev() + " only. " +
    (os === "windows" ? "VastDeck adds one Windows Firewall rule for that port, for your local network only (Windows asks for permission), and removes it when you switch this off."
                      : "If this " + dev() + " runs a firewall, allow that port in it.");
}
let guardOn = null;
function renderConn(){
  $("i-id").textContent = conn.id ? "#" + conn.id + (conn.gpu ? " · " + conn.gpu : "") : (conn.host ? "pasted by hand" : "none yet");
  $("i-status").textContent = statusText() || "—";
  const a = conn.addrs.find(x => x.host === conn.host && x.port === conn.port);
  const addr = conn.host ? conn.host + ":" + conn.port : "";
  $("i-addr").textContent = addr ? addr + (a ? (a.kind === "direct" ? " (direct)" : " (Vast relay)") : "") : "—";
  let cost = conn.dph ? "$" + Number(conn.dph).toFixed(3) + "/hr" : "—";
  const rv = reservedOf(conn.id);
  if(conn.id && conn.bid) cost += " · interruptible";
  else if(rv) cost += " · reserved" + (rv.off != null ? " at " + (Math.round(rv.off * 1000) / 10) + "% off" : "");
  if(conn.dph && conn.start && conn.status === "running"){ const age = fmtAge(conn.start); if(age) cost += " · created " + age + " ago"; }
  $("i-cost").textContent = cost;
  // The credit runs down for every instance that bills, not only this one; a reserved
  // one is paid from its own deposit instead.
  const own = billing() && !reservedOf(conn.id), runs = othersBilling().filter(i => !reservedOf(i.id));
  const rate = (own ? Number(conn.dph) || 0 : 0) + runs.reduce((t, i) => t + (Number(i.dph) || 0), 0);
  let cr = credit == null ? "—" : "$" + credit.toFixed(2);
  if(credit != null && rate > 0){
    const n = (own ? 1 : 0) + runs.length;
    cr += " · about " + Math.max(0, credit / rate).toFixed(1) + " h at " + (runs.length ? "$" + rate.toFixed(3) + "/hr for " + n + " running instance" + (n > 1 ? "s" : "") : "this rate");
  }
  $("i-credit").textContent = cr;
  $("p-ollama").value = conn.ollamaPort; $("p-chat").value = conn.chatPort; $("p-local").value = conn.localChat;
  // Everything that goes over SSH waits for the instance to run. An open tunnel can
  // always be closed (and its chat opened) whatever the instance's state.
  const up = instUp(), why = conn.id && !up ? "The instance is not running. Start it first." : "";
  ["btn-i-prep","btn-i-health","btn-i-update","btn-cmd","btn-mdl-check"].forEach(b => { $(b).disabled = !up; $(b).title = why; });
  ["btn-i-tunnel","btn-i-chat"].forEach(b => { $(b).disabled = !up && !tunnelUp; $(b).title = !up && !tunnelUp ? why : b === "btn-i-chat" ? "Open WebUI on the rented machine: its chats go when the instance is destroyed" : ""; });
  // What was read belongs to the instance it was read on. The list is drawn again
  // when the instance starts or stops (its Delete buttons need it running).
  if(rmt && rmt.host !== conn.host + ":" + conn.port){ rmt = null; renderModels(); }
  else if(up !== lastInstUp){ renderModels(); }
  lastInstUp = up;
  ["btn-i-stop","btn-i-destroy"].forEach(b => $(b).disabled = !conn.id);
  renderReserve();
  $("btn-i-refresh").disabled = !hasKey;
  $("btn-i-stop").textContent = conn.id && stoppedLike() ? "Start instance" : "Stop instance";
  renderLan();
  updateGuard();
}
// While VastDeck's instances bill, closing the window asks first (desktop.rs).
function updateGuard(){
  const g = ownBilling().length > 0;
  if(inApp && g !== guardOn){ guardOn = g; inv("close_guard", {active: g}).catch(() => {}); }
}
function readPorts(){
  const n = id => { const v = parseInt($(id).value, 10); return v > 0 && v < 65536 ? v : 0; };
  conn.ollamaPort = n("p-ollama") || 11434; conn.chatPort = n("p-chat") || 8080; conn.localChat = n("p-local") || 8080;
  store.set("vd.conn", conn);
}

// ---------------------------------------------------------------- Deck: this PC and the account
// os: the system this build of VastDeck is made for, as the app reports it (app_info).
// Outside the app there is no build to ask, so nothing waits for it there.
let pubkey = "", os = "", osReady = !inApp;
async function refreshPc(){
  if(!inApp){ $("txt-ssh").textContent = "OpenSSH: checked inside the app"; $("txt-key").textContent = "SSH key: checked inside the app"; return; }
  try{
    const st = await inv("ssh_status");
    pubkey = st.pubkey || "";
    dot("dot-ssh", st.ssh ? "ok" : "bad");
    $("txt-ssh").textContent = st.ssh ? "OpenSSH is installed" : "OpenSSH is not installed on this " + dev();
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

// ---------------------------------------------------------------- Deck: models and disk on the instance
// A short script reads the disk that holds Ollama's models and asks Ollama which
// models it has (/api/tags) and which are loaded (/api/ps, with how much of each sits
// in GPU memory: what does not runs on the CPU, slowly). Its lines are VASTDECK_*
// marks, read by the vd-out handler into rmtNew and not shown in Activity.
let rmt = null, rmtNew = null;
const MODEL_RE = /^[A-Za-z0-9_.\/:\-]+$/;
const gbOf = b => (b / 1e9).toFixed(b >= 1e11 ? 0 : 1) + " GB";
const sshReady = async () => { if(conn.sshOk !== conn.host + ":" + conn.port) await waitSsh(); };
const ollamaHere = () => 'export OLLAMA_HOST="127.0.0.1:' + (parseInt(conn.ollamaPort, 10) || 11434) + '"';
function modelsScript(wait){
  return [
    ollamaHere(), 'P=${OLLAMA_HOST##*:}',
    // Right after a start Ollama can need a moment.
    wait ? 'for i in $(seq 1 45); do curl -s -m 2 "http://127.0.0.1:$P/api/version" >/dev/null 2>&1 && break; sleep 2; done' : ':',
    'echo "VASTDECK_VRAM=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | awk \'{s+=$1} END{print s+0}\')"',
    // The models folder: the instance's setting, else Ollama's default.
    'D="$OLLAMA_MODELS"',
    '[ -z "$D" ] && [ -r /etc/environment ] && D=$(grep -m1 "^OLLAMA_MODELS=" /etc/environment | cut -d= -f2- | tr -d "\\"")',
    '[ -d "$D" ] || D="$HOME/.ollama/models"; [ -d "$D" ] || D=/',
    'echo "VASTDECK_DISK=$(df -B1 --output=size,used,avail "$D" 2>/dev/null | tail -1 | tr -s " " | sed "s/^ //") $D"',
    'echo "VASTDECK_TAGS=$(curl -s -m 8 "http://127.0.0.1:$P/api/tags" | tr -d "\\n")"',
    'echo "VASTDECK_PS=$(curl -s -m 8 "http://127.0.0.1:$P/api/ps" | tr -d "\\n")"'
  ].join("\n");
}
function readModelMark(k, v){
  if(!rmtNew) return false;
  const json = t => { try{ const o = JSON.parse(t); return o && Array.isArray(o.models) ? o.models : null; }catch(e){ return null; } };
  if(k === "DISK"){ const f = v.split(" "); if(f.length >= 4 && +f[0] > 0) rmtNew.disk = {size: +f[0], used: +f[1], avail: +f[2], dir: f.slice(3).join(" ")}; return true; }
  if(k === "TAGS"){ rmtNew.tags = json(v); return true; }
  if(k === "PS"){ rmtNew.ps = json(v); return true; }
  if(k === "VRAM"){ rmtNew.vram = (parseFloat(v) || 0) * 1048576; return true; }   // MiB, all cards
  return false;
}
async function readModels(wait){
  rmtNew = {disk: null, tags: null, ps: null, vram: 0};
  try{ const code = await runRemote("models", modelsScript(wait)); if(code !== 0) act("Reading the models stopped with code " + code + ".", "dim"); }
  finally{ rmt = Object.assign({at: Date.now(), host: conn.host + ":" + conn.port}, rmtNew); rmtNew = null; renderModels(); }
}
async function checkModels(){
  if(!conn.host){ note("mdl-msg", "There is no instance yet."); return; }
  note("mdl-msg", "");
  await guarded("Models and disk", async () => { await sshReady(); await readModels(); });
}
// The chat model, as Ollama names it ("name" and "name:latest" are the same).
const sameModel = (a, b) => !!a && !!b && (a === b || a === b + ":latest" || a + ":latest" === b);
function renderModels(){
  const d = $("mdl-disk"), list = $("mdl-list"); d.textContent = ""; list.textContent = "";
  if(!rmt){
    $("mdl-n").textContent = "";
    if(conn.id && !instUp()) list.appendChild(el("p", "hint", "The instance is not running: start it to see its models and disk."));
    return;
  }
  const chat = plan && plan.id, tags = rmt.tags || [], k = rmt.disk;
  if(k){
    const pct = Math.min(100, Math.round(k.used / k.size * 100)), low = k.avail < k.size * 0.1 || k.avail < 5e9;
    const line = el("div", low ? "low" : "", "Disk: " + gbOf(k.avail) + " free of " + gbOf(k.size) + " (" + pct + "% used), where the models are (" + k.dir + ").");
    const bar = el("div", "mbar" + (low ? " low" : "")), fill = document.createElement("i"); fill.style.width = pct + "%"; bar.appendChild(fill);
    d.append(line, bar);
    // The chat model not here yet and not fitting: say so before Prepare tries.
    if(chat && plan.need && !tags.some(m => sameModel(m.name, chat)) && k.avail < plan.need * 1e9)
      d.appendChild(el("div", "low", "The chat model (" + chat + ", about " + plan.need + " GB) is not here and would not fit: delete a model below, or rent with a bigger disk."));
  }else d.appendChild(el("div", "dimtxt", "Could not read the disk."));
  if(rmt.tags == null) list.appendChild(el("p", "dimtxt", "Ollama did not answer on port " + (parseInt(conn.ollamaPort, 10) || 11434) + ". Press Check health to see why."));
  else if(!tags.length) list.appendChild(el("p", "dimtxt", "No models yet. Prepare downloads the chat model."));
  tags.forEach(m => {
    const row = el("div", "offer"), g = el("div", "grow"), name = String(m.name || "");
    const top = el("b", null, name);
    if(sameModel(name, chat)) top.appendChild(el("span", "mtag on", "chat model"));
    g.appendChild(top);
    const info = el("small"), bits = [gbOf(m.size || 0)];
    if(m.details && m.details.parameter_size) bits.push(m.details.parameter_size);
    if(m.details && m.details.quantization_level) bits.push(m.details.quantization_level);
    const t = Date.parse(m.modified_at); if(!isNaN(t)) bits.push("downloaded " + new Date(t).toLocaleDateString());
    info.appendChild(document.createTextNode(bits.join(" · ")));
    // Loaded: how much of it is in GPU memory (the rest runs on the CPU, slowly).
    const ld = (rmt.ps || []).find(x => sameModel(x.name, name) || x.model === name);
    if(ld){
      const gpu = ld.size > 0 ? Math.round((ld.size_vram || 0) / ld.size * 100) : 0;
      info.appendChild(document.createTextNode(" · "));
      info.appendChild(el("span", gpu < 100 ? "warn" : "", gpu >= 100 ? "loaded, all in GPU memory" : "loaded, " + gpu + "% in GPU memory, the rest on the CPU (slow)"));
    }
    g.appendChild(info); row.appendChild(g);
    if(MODEL_RE.test(name) && !sameModel(name, chat)){
      const use = el("button", "btn sm", "Use for chat"); use.type = "button";
      use.onclick = () => { switchToModel(name, m); act(name + " is now the chat model. Prepare (or Provision & launch) loads it; it is not downloaded again.", "good"); };
      row.appendChild(use);
    }
    if(MODEL_RE.test(name)){
      const del = el("button", "btn sm danger", "Delete"); del.type = "button";
      if(!instUp()){ del.disabled = true; del.title = "The instance is not running. Start it first."; }
      confirmClick(del, sameModel(name, chat) ? "Click again: Prepare downloads it again" : "Click again: deletes it", () => deleteModel(name));
      row.appendChild(del);
    }
    list.appendChild(row);
  });
  $("mdl-n").textContent = "(" + (rmt.tags ? tags.length + " model" + (tags.length === 1 ? "" : "s") : "no answer") + (k ? " · " + gbOf(k.avail) + " free" : "") + ")";
}
// Makes a model that is on the instance the chat model: the built-in one (and its
// build) when it is one of those, else one of the user's own models, added when new.
function switchToModel(name, info){
  info = info || {};
  for(const m of CAT.models){
    if(m.ollamaBig && sameModel(name, m.ollamaBig)){ pick.model = m.key; opt.build = "q8"; break; }
    if(sameModel(name, m.ollama)){ pick.model = m.key; if(m.ollamaBig) opt.build = "q4"; break; }
  }
  if(!sameModel(computePlan().id, name)){
    const own = custom.models.find(x => sameModel(x.ollama, name));
    if(own) pick.model = own.key;
    else {
      const d = info.details || {};
      custom.models = custom.models.concat([{key: "o:" + name, name: name.replace(/^hf\.co\//, ""), custom: true, ollama: name, vllm: null,
        sizeGB: {fp4: Math.round((info.size || 0) / 1e8) / 10 || 1}, quant: d.quantization_level || "", defaultCtx: 32768, maxCtx: 0}]).slice(-8);
      pick.model = "o:" + name;
    }
  }
  savePick(); clearOffers(); render();
  return Object.assign({}, plan);
}
// Before anything is downloaded: what is on the instance already, and is there room.
// The chosen model there: nothing to download. Not there, and nothing else there
// with room to spare (a new instance): download it. Otherwise the user decides in
// a dialog: use a model that is there, make room, or (when it cannot fit at all)
// rent with a bigger disk next time.
const ROOM = 2e9;   // left free for the chat app and logs
async function chooseModel(p){
  try{ await readModels(true); }catch(e){ if(e === CANCEL) throw e; return p; }
  const r = rmt;
  if(!r || r.tags == null) return p;   // Ollama did not answer: Prepare waits for it as before
  if(r.tags.some(m => sameModel(m.name, p.id))){ act(p.id + " is already on the instance; it is not downloaded again.", "dim"); return p; }
  const need = (p.need || 0) * 1e9, fits = !r.disk || !need || r.disk.avail >= need + ROOM;
  if(!r.tags.length && fits) return p;
  act("Waiting for your choice: which model to use on instance #" + conn.id + "…", "step");
  const c = await askModel(p, r);
  if(!c){
    act("Nothing was downloaded. The instance is still running" + (conn.dph ? " ($" + Number(conn.dph).toFixed(2) + "/hr)" : "") + ": Stop or Destroy it if you will not use it now.", "dim");
    throw CANCEL;
  }
  if(c.use){ act("Using " + c.use + ", which is already on the instance.", "good"); return switchToModel(c.use, r.tags.find(m => m.name === c.use)); }
  if(c.del && c.del.length){
    act("Deleting " + c.del.join(", ") + " to make room…", "step");
    const code = await runRemote("rm", ollamaHere() + "\n" + c.del.map(n => 'ollama stop "' + n + '" >/dev/null 2>&1; ollama rm "' + n + '"').join("\n"));
    if(code !== 0) throw "Could not delete the models (code " + code + "). Details are above.";
    await readModels();
  }
  return p;
}
// The dialog. It resolves to {use: name}, {download: true, del: [names]} or null
// (Cancel, or the job's own Cancel button).
function askModel(p, r){
  return new Promise(resolve => {
    const need = (p.need || 0) * 1e9, d = r.disk, tags = r.tags.slice();
    const have = d ? d.avail : Infinity, all = d ? d.avail + tags.reduce((t, m) => t + (m.size || 0), 0) : Infinity;
    const never = !!d && !!need && (need + ROOM > d.size || need + ROOM > all);
    const short = need && d ? Math.max(0, need + ROOM - have) : 0;
    const del = new Set();
    // Suggest the oldest downloads first until there is room (never the one in use).
    if(short && !never){ let got = 0;
      tags.filter(m => !(r.ps || []).some(x => sameModel(x.name, m.name))).sort((a, b) => Date.parse(a.modified_at) - Date.parse(b.modified_at))
        .forEach(m => { if(got < short){ del.add(m.name); got += m.size || 0; } }); }
    const base = n => String(n).replace(/^hf\.co\//, "").split(":")[0];
    $("mpick-title").textContent = "Which model on instance #" + conn.id + "?";
    $("mpick-txt").textContent = "You chose " + p.m.name + (p.build ? " (" + p.build + ")" : "") + (need ? ", about " + gbOf(need) : "") + ". It is not on the instance yet." +
      (d ? " Its disk has " + gbOf(d.avail) + " free of " + gbOf(d.size) + "." : "") + (tags.length ? " Already there:" : "");
    const list = $("mpick-list"); list.textContent = "";
    const room = () => {
      const freed = tags.filter(m => del.has(m.name)).reduce((t, m) => t + (m.size || 0), 0), ok = !short || freed >= short, rm = $("mpick-room"), dl = $("mpick-dl");
      rm.className = "mroom" + (never || !ok ? " low" : "");
      if(never){
        const gbNeed = Math.ceil((need + ROOM + 5e9) / 1e9 / 10) * 10;
        rm.textContent = "It cannot fit on this instance, even with every model deleted: it needs about " + gbOf(need + ROOM) + " and the disk is " + gbOf(d.size) +
          ". " + (tags.length ? "Use one of the models above, or rent" : "Choose a smaller model, or rent") + " a new instance with a disk of at least " + gbNeed + " GB.";
        dl.hidden = true; $("mpick-disk").hidden = false; $("mpick-disk").textContent = "Set Disk to " + gbNeed + " GB for the next rental";
        $("mpick-disk").onclick = () => { opt.disk = gbNeed; savePick(); render(); $("mpick-disk").textContent = "Disk is " + gbNeed + " GB for the next rental"; $("mpick-disk").disabled = true; };
        return;
      }
      $("mpick-disk").hidden = true; dl.hidden = false;
      rm.textContent = !short ? "There is room to download it (" + gbOf(have - need) + " stays free)."
        : ok ? "Deleting the ticked models frees " + gbOf(freed) + ": enough room to download it."
             : "Not enough room: " + gbOf(short) + " more is needed. Tick models to delete (" + gbOf(freed) + " ticked).";
      dl.disabled = !ok;
      dl.textContent = (del.size && short ? "Delete " + del.size + " and download " : "Download ") + p.m.name;
    };
    tags.forEach(m => {
      const row = el("div", "offer"), g = el("div", "grow"), name = String(m.name || ""), dd = m.details || {};
      g.appendChild(el("b", null, name));
      const bits = [gbOf(m.size || 0)]; if(dd.quantization_level) bits.push(dd.quantization_level);
      if(base(name) === base(p.id)) bits.push("the same model, another build");
      if(r.vram && (m.size || 0) > r.vram * 0.95 - 1.5e9) bits.push("bigger than this GPU's memory: part would run on the CPU (slow)");
      if((r.ps || []).some(x => sameModel(x.name, name))) bits.push("loaded now");
      g.appendChild(el("small", null, bits.join(" · ")));
      row.appendChild(g);
      if(short && !never && MODEL_RE.test(name)){
        const l = el("label"), c = document.createElement("input"); c.type = "checkbox"; c.checked = del.has(name);
        c.onchange = () => { if(c.checked) del.add(name); else del.delete(name); room(); };
        l.append(c, document.createTextNode("Delete")); row.appendChild(l);
      }
      const use = el("button", "btn sm", "Use this"); use.type = "button";
      use.onclick = () => done({use: name});
      row.appendChild(use); list.appendChild(row);
    });
    let timer = 0;
    const done = v => { clearInterval(timer); $("mpick").hidden = true; resolve(v); };
    $("mpick-dl").onclick = () => done({download: true, del: short ? [...del] : []});
    $("mpick-cancel").onclick = () => done(null);
    $("mpick-disk").disabled = false;
    timer = setInterval(() => { if(cancelFlag) done(null); }, 200);   // the job's Cancel button
    room(); $("mpick").hidden = false;
  });
}
async function deleteModel(name){
  if(!MODEL_RE.test(name)) return;
  await guarded("Delete model", async () => {
    await sshReady();
    act("Deleting " + name + " from the instance…", "step");
    const code = await runRemote("rm", ollamaHere() + '\nollama stop "' + name + '" >/dev/null 2>&1\nollama rm "' + name + '"');
    if(code !== 0) throw "Could not delete " + name + " (code " + code + "). Details are above.";
    act(name + " is deleted; its disk space is free again.", "good");
    await readModels();
  });
}

// ---------------------------------------------------------------- Deck: backup and restore
// A backup is one file in Downloads that any VastDeck reads, on any system and
// processor (src-tauri/src/backup.rs). The page hands over its own settings, the
// program adds the keys and tokens (locked with the passphrase) and writes the file.
const BK_MAX = 64 * 1024;   // as MAX_SIZE in backup.rs
let bkChosen = null, bkSaving = false;
function pageSettings(){
  const o = {};
  for(const k of BK_KEYS){ const v = store.get(k, null); if(v != null) o[k] = v; }
  return o;
}
// "made 10 Dec 2026, 21:39 by VastDeck 0.1.0 Full on Windows x64"
function bkMade(i){
  const f = i.from || {}, d = new Date(i.made);
  const sys = ({windows:"Windows", macos:"macOS", linux:"Linux", android:"Android"})[f.os] || f.os || "?";
  const cpu = ({x86_64:"x64", aarch64:"arm64"})[f.arch] || f.arch || "";
  const ed = f.edition && f.edition !== "Android module" ? " " + f.edition : "";
  const when = isNaN(d) ? "at an unknown time" : d.toLocaleString(undefined, {dateStyle:"medium", timeStyle:"short"});
  return "made " + when + " by VastDeck " + (i.app || "?") + ed + " on " + sys + (cpu ? " " + cpu : "");
}
// How a backup's keys are locked: with recovery words VastDeck makes (12 words from
// the BIP39 list, like a wallet's or Brave's sync code; backup.rs), or with a
// passphrase of your own. The words are made when the panel opens, and again with
// New words; Back up waits until "I wrote them down" is ticked.
let bkLock = store.get("vd.bklock", "words") === "own" ? "own" : "words", bkPhrase = [], bkWordList = null;
function bkPassRow(){
  const keys = $("bk-keys").checked, words = bkLock === "words";
  $("bk-lock").hidden = !keys;
  seg("seg-bklock", [{key: "words", name: "Recovery words"}, {key: "own", name: "My own passphrase"}], bkLock, k => {
    bkLock = k; store.set("vd.bklock", k); bkPassRow(); if(k === "words" && !bkPhrase.length) bkNewWords(); });
  $("bk-wbox").hidden = !words; $("bk-obox").hidden = words;
  $("btn-bk-save").disabled = bkSaving || (keys && words && (!bkPhrase.length || !$("bk-wsaved").checked));
  $("btn-bk-save").title = keys && words && !$("bk-wsaved").checked ? "Write the 12 words down first, then tick the box above" : "";
}
function bkShowWords(){
  const ol = $("bk-words"); ol.innerHTML = "";
  bkPhrase.forEach(w => ol.appendChild(el("li", null, w)));
}
async function bkNewWords(){
  if(!inApp){ bkPhrase = []; bkShowWords(); return; }
  try{ bkPhrase = (await inv("backup_words", {action: "new"})).words || []; }
  catch(e){ bkPhrase = []; note("bk-msg", "Could not make recovery words: " + msg(e), "warn"); }
  $("bk-wsaved").checked = false; bkShowWords(); bkPassRow();
}
// The restore's word boxes: one a word, numbered, with the word list as suggestions.
// Pasting the whole phrase (or part of it) into a box fills it and the ones after;
// a space moves on to the next box. Each box turns red for a word not in the list;
// with all 12 filled, the program checks they belong together (the checksum).
async function bkWordBoxes(){
  const ol = $("bk-wordin"); ol.innerHTML = "";
  if(!bkWordList && inApp){ try{ bkWordList = await inv("backup_words", {action: "list"}); }catch(e){ bkWordList = []; } }
  const dl = $("bk-wl"); if(!dl.childNodes.length && bkWordList) bkWordList.forEach(w => { const o = document.createElement("option"); o.value = w; dl.appendChild(o); });
  for(let n = 0; n < 12; n++){
    const li = el("li"), inp = document.createElement("input");
    inp.type = "text"; inp.autocomplete = "off"; inp.spellcheck = false; inp.setAttribute("autocapitalize", "none");
    inp.setAttribute("list", "bk-wl"); inp.setAttribute("aria-label", "Word " + (n + 1));
    inp.addEventListener("paste", e => {
      const t = (e.clipboardData || window.clipboardData).getData("text") || "";
      const parts = t.trim().split(/[\s,]+/).map(x => x.replace(/^\d+[.)]?/, "")).filter(Boolean);
      if(parts.length < 2) return;
      e.preventDefault(); bkFillFrom(n, parts);
    });
    inp.addEventListener("input", () => {
      const v = inp.value;
      if(/\s/.test(v)){ const parts = v.trim().split(/\s+/).filter(Boolean); bkFillFrom(n, parts.length ? parts : [""]); if(/\s$/.test(v)) bkFocus(n + Math.max(1, parts.length)); }
      else bkWordCheck();
    });
    inp.addEventListener("keydown", e => { if(e.key === "Enter" && bkWordsIn().every(Boolean)) $("btn-bk-restore").click(); });
    li.appendChild(inp); ol.appendChild(li);
  }
  $("bk-wcheck").textContent = "";
}
const bkInputs = () => [...$("bk-wordin").querySelectorAll("input")];
const bkWordsIn = () => bkInputs().map(i => i.value.trim().toLowerCase());
function bkFocus(n){ const b = bkInputs()[Math.min(11, n)]; if(b) b.focus(); }
function bkFillFrom(n, parts){ const b = bkInputs(); parts.forEach((p, k) => { if(b[n + k]) b[n + k].value = p.toLowerCase(); }); bkWordCheck(); }
// A word as the program reads it: itself, or the one word its first 4+ letters start.
const bkKnown = w => !bkWordList || !bkWordList.length || bkWordList.includes(w) || (w.length >= 4 && bkWordList.filter(x => x.startsWith(w)).length === 1);
let bkCheckSeq = 0;
async function bkWordCheck(){
  const ws = bkWordsIn(), lis = [...$("bk-wordin").children];
  ws.forEach((w, k) => { lis[k].classList.toggle("bad", !!w && !bkKnown(w)); lis[k].classList.remove("good"); });
  const filled = ws.filter(Boolean).length, seq = ++bkCheckSeq;
  if(filled < 12){ note("bk-wcheck", filled ? filled + " of 12 words." : "Type or paste the 12 recovery words, or leave them empty to restore the settings only."); return; }
  try{
    const r = await inv("backup_words", {action: "check", text: ws.join(" ")});
    if(seq !== bkCheckSeq) return;
    if(r.ok){ lis.forEach(li => li.classList.add("good")); note("bk-wcheck", "The words check out.", ""); }
    else{ (r.unknown || []).forEach(i => lis[i - 1] && lis[i - 1].classList.add("bad")); note("bk-wcheck", r.problem, "warn"); }
  }catch(e){ note("bk-wcheck", msg(e), "warn"); }
}
async function bkList(){
  const box = $("bk-list"); box.textContent = "";
  if(!inApp) return;
  let list = [];
  try{ list = await inv("backup_list"); }catch(e){ note("bk-msg", "Could not look in the Downloads folder: " + msg(e), "warn"); return; }
  if(!list.length) return;
  box.appendChild(el("div", "hint", "Backups in your Downloads folder:"));
  for(const b of list){
    const row = el("div", "offer"), g = el("div", "grow");
    g.appendChild(el("b", "", b.name));
    g.appendChild(el("small", "", bkMade(b.info) + (b.info.secrets ? " · with the keys, locked" : " · settings only")));
    const use = el("button", "btn sm", "Use");
    use.onclick = () => bkRead({path: b.path});
    row.append(g, use); box.appendChild(row);
  }
}
async function bkSave(){
  if(!inApp){ toast("Backups are made inside the VastDeck app."); return; }
  if(bkSaving) return;
  const keys = $("bk-keys").checked, words = keys && bkLock === "words";
  const pass = !keys ? "" : words ? bkPhrase.join(" ") : $("bk-pass").value;
  if(words && (!bkPhrase.length || !$("bk-wsaved").checked)){ note("bk-msg", "Write the 12 recovery words down first, then tick the box below them.", "warn"); return; }
  if(keys && !words && [...pass].length < 8){ note("bk-msg", "Use a passphrase of at least 8 characters, or untick the keys to leave them out.", "warn"); return; }
  if(keys && !words && $("bk-pass2").value !== pass){ note("bk-msg", "The two passphrases are not the same. Type it again in both fields.", "warn"); return; }
  bkSaving = true; $("btn-bk-save").disabled = true; note("bk-msg", pass ? "Locking the keys and saving…" : "Saving…");
  try{
    savePick(); store.set("vd.conn", conn);
    const r = await inv("backup_save", {settings: pageSettings(), passphrase: pass, words});
    $("bk-pass").value = ""; $("bk-pass2").value = "";
    // The words stay shown for this backup; the next backup gets new ones.
    if(words){ $("bk-wsaved").checked = false; bkNewWords(); }
    note("bk-msg", "Saved in your Downloads folder as " + r.name + (r.secrets ? ", with the keys and tokens locked with your " + (words ? "recovery words." : "passphrase.") : ", settings only (no keys or tokens)."), "");
    act("Backup saved: " + r.path + (r.secrets ? " (with the keys and tokens, locked)" : " (settings only)"), "good");
    await bkList();
  }catch(e){ note("bk-msg", msg(e), "warn"); }
  finally{ bkSaving = false; bkPassRow(); }
}
// A backup chosen by the file picker ({text}) or from the list ({path}).
async function bkRead(src){
  if(!inApp){ toast("Backups are restored inside the VastDeck app."); return; }
  bkChosen = null; $("bk-chosen").hidden = true;
  try{
    const r = await inv("backup_read", src);
    bkChosen = r;
    const i = r.info;
    const words = i.lock === "words";
    $("bk-info").textContent = "Chosen: the backup " + bkMade(i) + ". " +
      (i.secrets ? "It holds the settings and the keys and tokens, locked. " + (words ? "Type its 12 recovery words to restore them too (the first 4 letters of each are enough), or leave them empty for the settings only."
                                                                                     : "Give its passphrase to restore them too, or leave the field empty for the settings only.")
                 : "It holds the settings only.") +
      (billing() ? " The instance followed now (#" + conn.id + ") keeps running and billing after a restore; it stays on your Vast account." : "");
    $("bk-open").hidden = !i.secrets || words; $("bk-open").value = "";
    $("bk-win").hidden = !(i.secrets && words);
    if(i.secrets && words){ await bkWordBoxes(); bkWordCheck(); }
    $("bk-chosen").hidden = false; note("bk-msg", "");
  }catch(e){ note("bk-msg", msg(e), "warn"); }
}
async function bkFile(){
  const f = $("bk-file").files[0]; $("bk-file").value = "";
  if(!f) return;
  if(f.size > BK_MAX){ note("bk-msg", "That file is not a VastDeck backup.", "warn"); return; }
  let text = "";
  try{ text = await f.text(); }catch(e){ note("bk-msg", "Could not read that file: " + msg(e), "warn"); return; }
  await bkRead({text});
}
// Replaces this device's settings with the backup's, then starts the page again.
async function bkRestore(){
  if(!bkChosen) return;
  if(tunnelUp || conn.wantTunnel){ note("bk-msg", "Close the tunnel first (card 5): a restore changes the instance VastDeck follows.", "warn"); return; }
  const chosen = bkChosen, words = chosen.info.lock === "words";
  const pass = !chosen.info.secrets ? "" : words ? bkWordsIn().filter(Boolean).join(" ") : $("bk-open").value;
  await guarded("Restore", async () => {
    let r;
    try{ r = await inv("backup_restore", {text: chosen.text, passphrase: pass}); }
    catch(e){ note("bk-msg", msg(e), "warn"); throw e; }
    $("bk-open").value = ""; bkInputs().forEach(b => { b.value = ""; });
    restoring = true;
    const settings = r.settings && typeof r.settings === "object" ? r.settings : {};
    for(const k of BK_KEYS){
      try{ if(k in settings) localStorage.setItem(k, JSON.stringify(settings[k])); else localStorage.removeItem(k); }catch(e){}
    }
    // The page started again takes them from its address (see the top of this file).
    const pay = {settings, report: {line: bkMade(chosen.info), restored: r.restored, keysLeft: !!r.keysLeft}};
    try{ history.replaceState(null, "", location.href.split("#")[0] + "#vd-restore=" + encodeURIComponent(JSON.stringify(pay))); }catch(e){}
    location.reload();
  });
}
// After the reload: what the restore brought, in Activity.
function bkReport(){
  const r = restoredReport; restoredReport = null;
  if(r && r.sync){
    const k = r.keys || {};
    act("Using the settings from the cloud, " + r.line + (Array.isArray(k.restored) && k.restored.length ? ", and its keys (" + k.restored.join(", ") + ")" : "") + ".", "good");
    if(k.locked) act("The cloud also holds keys, locked with a sync code. Turn on Sync keys too (card 2) and type or scan the code to take them.", "dim");
    if(k.wrong) act("The keys in the cloud are locked with another sync code, so this " + dev() + "'s keys stayed as they were, and keys sync is off here. Turn Sync keys too on again (card 2) and type or scan the new code.", "err");
    return;
  }
  if(!r || !Array.isArray(r.restored)) return;
  act("Restored the backup " + r.line + ": " + r.restored.join(", ") + ".", "good");
  if(r.keysLeft) act("Its keys and tokens stayed out (no passphrase given). Restore it again with the passphrase to bring them too.", "dim");
}

// The other instances on the account (VastDeck follows one at a time). Use follows
// one of them instead; Stop or Start and Destroy act on it where it is.
function renderAccount(){
  const others = account.filter(i => i.id && i.id !== conn.id);
  others.forEach(i => noteStatus(i.id, i.status || "starting"));
  const box = $("acct"); box.innerHTML = ""; $("acct-wrap").hidden = !others.length;
  others.forEach(i => {
    const off = stoppedOf(i), row = el("div", "offer"), info = el("div", "grow"), acts = el("div", "acts");
    info.appendChild(el("b", null, "#" + i.id + (i.gpu ? " · " + i.gpu : "")));
    const rv = reservedOf(i.id);
    info.appendChild(el("small", null, [i.status || "starting", i.dph ? "$" + Number(i.dph).toFixed(3) + "/hr" + (off ? "" : ", billing") : "",
      i.bid ? "interruptible" : rv ? "reserved" : "", i.label ? "label: " + i.label : ""].filter(Boolean).join(" · ")));
    const btn = (text, cls) => { const b = el("button", "btn sm" + (cls ? " " + cls : ""), text); b.type = "button"; acts.appendChild(b); return b; };
    btn("Use").onclick = () => guarded("Switch instance", async () => {
      const prev = billing() ? conn.id : null;
      await adopt(i);
      act("Now following instance #" + i.id + "." + (prev ? " Instance #" + prev + " keeps running and billing; it is listed under Also on your Vast account." : ""), "good");
    });
    const st = btn(off ? "Start" : "Stop"), del = btn("Destroy", "danger");
    confirmClick(st, off ? "Click again: billing resumes" : rv ? "Click again: frees its GPU" : "Click again to stop", () => onOther(st, off ? "Start" : "Stop", () => setOther(i, off ? "running" : "stopped")));
    confirmClick(del, rv ? "Click again: fee for ending early" : "Click again: deletes it", () => onOther(del, "Destroy", () => destroyOther(i)));
    row.appendChild(info); row.appendChild(acts); box.appendChild(row);
  });
  updateGuard();
}
async function forgetHostKeys(){
  const list = conn.addrs.length ? conn.addrs : (conn.host ? [{host: conn.host, port: conn.port}] : []);
  for(const a of list){ try{ await inv("ssh_forget", {host: a.host, port: a.port}); }catch(e){} }
}
// Starts following an instance that is already on the account.
async function adopt(i){
  keepInAccount();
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
  const here = new Set(account.map(i => String(i.id)).concat(conn.id ? [String(conn.id)] : []));
  Object.keys(reservedAll()).forEach(k => { if(!here.has(k)) reservedSet(k, null); });
  saveConn(); renderAccount(); refreshDeposit(false);
  return account;
}
// Quiet background sync when the Deck tab opens (at most twice a minute).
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
  if(!inApp || busy || syncing || !hasKey || (!conn.id && !account.length)) return;
  try{
    // The alarm's checks read the instances often while one starts: no need twice.
    if(Date.now() - lastRefresh < 30000){ refreshDeposit(false); if(++ticks % 5 === 0) await refreshCredit(); return; }
    if(conn.id){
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
    }
    refreshDeposit(false);
    // The other instances too: the credit line and the close-window question count them.
    const list = await inv("vast_instances");
    if(busy) return;
    lastRefresh = Date.now();
    if(Array.isArray(list)){ account = list; renderAccount(); renderConn(); guardCheck(list); }
    if(++ticks % 5 === 0) await refreshCredit();
  }catch(e){}
}

// ---------------------------------------------------------------- idle guard
// Protects against paying for a forgotten instance: when a running instance's GPU has
// sat idle for the chosen time, VastDeck stops or destroys it. "Idle" is what Vast
// reports (gpu_util, read with the instance list once a minute): every reading in that
// time below GUARD_BELOW percent. A reading at or above it, a job of VastDeck's on the
// instance (a model download), or no reading at all starts the count again. Before
// acting it warns for GUARD_GRACE_S seconds, with the alarm when that is on and a
// "Keep it running" button, which starts the count again. It works while VastDeck is
// open; nothing runs on the instance.
const GUARD0 = {on: false, action: "stop", minutes: 30, remote: false};
// The guard on the instance itself (guard.remote): a small script there
// (/root/.vastdeck/idle-guard.sh) reads the GPU every 5 seconds and, after the chosen
// time with every reading under GUARD_BELOW percent, stops or destroys the instance
// with the instance's own Vast key (CONTAINER_API_KEY, which Vast puts in every
// instance and which can only start, stop or destroy that one instance). It needs no
// VastDeck and no PC. It waits GUARD_REMOTE_LATER minutes longer than VastDeck does, so
// that VastDeck's warning comes first while it is open; "Keep it running" tells it too.
// A model download counts as busy. It is set up (or taken away) whenever the instance
// is prepared, and at once when the choice changes while the instance is connected.
const GUARD_REMOTE_LATER = 5;
function guardRemoteScript(){
  const D = "/root/.vastdeck";
  const stop = 'if [ -r ' + D + '/idle-guard.pid ]; then gp=$(cat ' + D + '/idle-guard.pid 2>/dev/null); case "$(tr "\\0" " " < /proc/$gp/cmdline 2>/dev/null)" in *idle-guard*) kill "$gp" 2>/dev/null;; esac; rm -f ' + D + '/idle-guard.pid; fi';
  if(!(guard.on && guard.remote)) return [stop, 'rm -f ' + D + '/idle-guard.sh', 'echo "VASTDECK_GUARD=off"'].join("\n");
  const min = Math.max(5, Math.min(1440, Math.round(guard.minutes))) + GUARD_REMOTE_LATER, act = guard.action === "destroy" ? "destroy" : "stop";
  return [
    'mkdir -p ' + D, stop,
    "cat > " + D + "/idle-guard.sh <<'VDGUARD'",
    '#!/bin/bash',
    '# VastDeck idle guard: ' + act + 's this instance when its GPU sat idle. Set from VastDeck (card 5).',
    'MIN=' + min + '; ACT=' + act + '; BELOW=' + GUARD_BELOW,
    'D=' + D + '; LOG=$D/idle-guard.log',
    'envof(){ tr "\\0" "\\n" < /proc/1/environ 2>/dev/null | sed -n "s/^$1=//p" | head -1; }',
    'KEY=${CONTAINER_API_KEY:-$(envof CONTAINER_API_KEY)}; ID=${CONTAINER_ID:-$(envof CONTAINER_ID)}',
    'if [ -z "$KEY" ] || [ -z "$ID" ]; then echo "$(date -u +%FT%TZ) no instance key here: not watching" >> $LOG; exit 1; fi',
    'echo $$ > $D/idle-guard.pid',
    'echo "$(date -u +%FT%TZ) watching: $ACT after $MIN idle minutes" >> $LOG',
    'last=$(date +%s)',
    'while sleep 5; do',
    '  now=$(date +%s)',
    '  u=$(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | sort -n | tail -1 | tr -dc 0-9)',
    '  # A busy GPU, no reading, a model download or a "keep" from VastDeck starts the count again.',
    '  if [ -z "$u" ] || [ "$u" -ge "$BELOW" ] || [ -e $D/idle-keep ] || pgrep -f "ollama (pull|create)" >/dev/null 2>&1; then rm -f $D/idle-keep; last=$now; continue; fi',
    '  if [ $((now - last)) -ge $((MIN * 60)) ]; then',
    '    echo "$(date -u +%FT%TZ) idle for $MIN minutes: $ACT" >> $LOG',
    '    if [ "$ACT" = destroy ]; then curl -s -m 30 -X DELETE -H "Authorization: Bearer $KEY" "https://console.vast.ai/api/v0/instances/$ID/" >> $LOG 2>&1',
    '    else curl -s -m 30 -X PUT -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d \'{"state":"stopped"}\' "https://console.vast.ai/api/v0/instances/$ID/" >> $LOG 2>&1; fi',
    '    echo >> $LOG; last=$now',
    '  fi',
    'done',
    'VDGUARD',
    'chmod 700 ' + D + '/idle-guard.sh',
    'nohup setsid bash ' + D + '/idle-guard.sh > /dev/null 2>&1 < /dev/null &',
    'echo "VASTDECK_GUARD=' + act + ' ' + min + '"'
  ].join("\n");
}
// What the instance answered: "off", or "<action> <minutes>".
let guardRemoteState = "";
function guardRemoteSeen(v){ guardRemoteState = v; renderGuard(); }
// The choice changed: tell the instance now when VastDeck is connected to it.
let guardSyncing = false, guardAgain = false;
async function guardRemoteSync(){
  // A change made while the last one is still being sent is sent after it.
  if(guardSyncing){ guardAgain = true; return; }
  if(!inApp || busy || !conn.host || !conn.sshOk || conn.status !== "running") return;
  // Nothing was ever set up there and nothing is wanted: nothing to do.
  if(!(guard.on && guard.remote) && (guardRemoteState === "" || guardRemoteState === "off")) return;
  guardSyncing = true;
  try{ await runRemote("guard", guardRemoteScript()); }catch(e){ guardRemoteState = "failed"; renderGuard(); }
  finally{ guardSyncing = false; if(guardAgain){ guardAgain = false; guardRemoteSync(); } }
}
const GUARD_BELOW = 5, GUARD_GRACE_S = 180;
let guard = Object.assign({}, GUARD0, store.get("vd.guard", {}));
const idleSince = {};        // instance id: when its GPU was first seen idle (ms)
let guardWarn = null;        // {id, at}: the instance being warned about, and when it is acted on
function guardReset(id){ delete idleSince[id]; if(guardWarn && guardWarn.id === id){ guardWarn = null; if(ring) stopAlarm(); } }
// Called with every fresh instance list.
function guardCheck(list){
  const now = Date.now(), seen = {};
  (guard.on ? list : []).forEach(i => {
    if(!i || !i.id) return;
    seen[i.id] = 1;
    const idle = i.status === "running" && typeof i.gpu_util === "number" && i.gpu_util < GUARD_BELOW && !(busy && i.id === conn.id);
    if(!idle){ guardReset(i.id); return; }
    if(!idleSince[i.id]) idleSince[i.id] = now;
  });
  Object.keys(idleSince).forEach(id => { if(!seen[id]) guardReset(Number(id)); });
  if(guardWarn){ if(now >= guardWarn.at) guardAct(guardWarn.id); return; }
  const due = Object.keys(idleSince).map(Number).find(id => now - idleSince[id] >= guard.minutes * 60000);
  if(!due) return;
  guardWarn = {id: due, at: now + GUARD_GRACE_S * 1000};
  const what = guard.action === "destroy" ? "destroys" : "stops";
  const text = "Instance #" + due + " has been idle for " + guardSpan(guard.minutes) + ". VastDeck " + what + " it in " + Math.round(GUARD_GRACE_S / 60) + " minutes.";
  act(text + " Press Keep it running to keep it.", "err");
  if(alarm.on) ringAlarm(text, GUARD_GRACE_S);
  else { $("txt-alarm-bar").textContent = text; $("alarm-bar").hidden = false; }
  $("btn-guard-keep").hidden = false;
  setTimeout(() => { if(guardWarn && guardWarn.id === due) guardAct(due); }, GUARD_GRACE_S * 1000 + 500);
}
const guardSpan = m => m % 60 === 0 ? (m / 60) + " hour" + (m === 60 ? "" : "s") : m + " minutes";
async function guardAct(id){
  if(!guardWarn || guardWarn.id !== id) return;
  guardWarn = null; delete idleSince[id];
  $("alarm-bar").hidden = true; $("btn-guard-keep").hidden = true;
  if(!guard.on) return;
  const destroy = guard.action === "destroy", mine = id === conn.id;
  try{
    if(mine){ conn.wantTunnel = false; try{ await inv("tunnel_stop"); }catch(e){} }
    if(destroy){
      await inv("vast_destroy", {id});
      account = account.filter(i => i.id !== id); reservedSet(id, null);
      if(mine) clearConn();
    }else{
      await inv("vast_set_state", {id, state: "stopped"});
      const e = account.find(i => i.id === id); if(e) Object.assign(e, {status: "stopping", intended: "stopped"});
      if(mine){ conn.status = "stopping"; conn.intended = "stopped"; saveConn(); }
    }
    act("Idle guard: instance #" + id + " was idle for " + guardSpan(guard.minutes) + " and was " + (destroy ? "destroyed. Its billing has stopped." : "stopped. Its disk still bills a little until you destroy it."), "good");
    renderAccount(); renderConn(); if(mine) pollTunnel();
  }catch(e){ act("Idle guard: instance #" + id + " could not be " + (destroy ? "destroyed" : "stopped") + ": " + msg(e), "err"); }
}
function guardKeep(){
  const w = guardWarn; if(!w) return;
  guardWarn = null; idleSince[w.id] = Date.now();
  // The watcher on the instance starts its count again too.
  if(guard.remote && w.id === conn.id && conn.host && conn.sshOk && !busy) runRemote("guard", "touch /root/.vastdeck/idle-keep").catch(() => {});
  stopAlarm(); $("alarm-bar").hidden = true; $("btn-guard-keep").hidden = true;
  act("Instance #" + w.id + " keeps running. The idle guard counts again from now.", "dim");
}
function renderGuard(){
  $("opt-guard").checked = guard.on; $("guard-row").hidden = !guard.on;
  $("sel-guard-act").value = guard.action;
  const listed = [...$("sel-guard-min").options].some(o => o.value === String(guard.minutes)), custom = !listed || $("sel-guard-min").dataset.custom === "1";
  $("sel-guard-min").value = custom ? "custom" : String(guard.minutes);
  $("in-guard-min").hidden = !custom; if(custom) $("in-guard-min").value = String(guard.minutes);
  $("txt-guard").textContent = !guard.on ? "Off: an instance you forget keeps billing until you stop it." :
    "A running instance whose GPU stays under " + GUARD_BELOW + "% for " + guardSpan(guard.minutes) + " is " + (guard.action === "destroy" ? "destroyed (billing ends; everything on it is lost)" : "stopped (its disk still bills a little)") +
    ". VastDeck warns " + Math.round(GUARD_GRACE_S / 60) + " minutes before, and it only watches while it is open. GPU use is what Vast reports once a minute, so a chat with long pauses can look idle: choose a time longer than your pauses.";
  $("lbl-guard-remote").hidden = !guard.on; $("opt-guard-remote").checked = !!guard.remote;
  const r = $("txt-guard-remote"); r.hidden = !(guard.on && guard.remote);
  const m = /^(stop|destroy) (\d+)$/.exec(guardRemoteState);
  r.className = "hint" + (guardRemoteState === "failed" ? " warn" : "");
  r.textContent = "On the instance VastDeck follows, a small watcher reads the GPU every 5 seconds and " + (guard.action === "destroy" ? "destroys" : "stops") + " the instance after " +
    guardSpan(guard.minutes + GUARD_REMOTE_LATER) + " idle (" + GUARD_REMOTE_LATER + " minutes later than VastDeck would, so its warning comes first), with the instance's own Vast key. It works with this device off, and gives no warning. " +
    (guardRemoteState === "failed" ? "It could not be set on the instance just now: it is set the next time the instance is prepared." :
     m ? "It is running there now (" + (m[1] === "destroy" ? "destroy" : "stop") + " after " + guardSpan(Number(m[2])) + ")." : "It is set up when the instance is prepared (Prepare, or renting with VastDeck).");
}
function wireGuard(){
  if(!["stop", "destroy"].includes(guard.action)) guard.action = "stop";
  if(!(guard.minutes >= 5 && guard.minutes <= 1440)) guard.minutes = GUARD0.minutes;
  const keep = () => { store.set("vd.guard", guard); renderGuard(); guardRemoteSync(); };
  $("opt-guard-remote").onchange = () => { guard.remote = $("opt-guard-remote").checked; keep(); };
  $("opt-guard").onchange = () => { guard.on = $("opt-guard").checked; if(!guard.on){ Object.keys(idleSince).forEach(k => delete idleSince[k]); if(guardWarn){ guardWarn = null; stopAlarm(); } } keep(); };
  $("sel-guard-act").onchange = () => { guard.action = $("sel-guard-act").value; keep(); };
  $("sel-guard-min").onchange = () => {
    const v = $("sel-guard-min").value;
    $("sel-guard-min").dataset.custom = v === "custom" ? "1" : "";
    if(v !== "custom") guard.minutes = Number(v);
    keep(); if(v === "custom") $("in-guard-min").focus();
  };
  $("in-guard-min").onchange = () => { const m = Math.round(Number($("in-guard-min").value)); guard.minutes = Math.max(5, Math.min(1440, m || GUARD0.minutes)); keep(); };
  $("btn-guard-keep").onclick = guardKeep;
  renderGuard();
}

// ---------------------------------------------------------------- alarm when an instance is ready
// Rings when an instance that was not running (loading, scheduling, stopped, offline)
// is seen running, for instance when an on-demand rental has pulled its image. The sounds are made with Web
// Audio (nothing to download), and a whole ring is scheduled at once on the audio
// clock, so a hidden window's slower timers cannot cut it short. The window also asks
// for attention (a flashing taskbar button, a bouncing Dock icon).
// `when`: ring when the instance can be reached over SSH ("reach", as it comes: truly
// ready), when Vast says it runs ("run"; it can still be unreachable then), or both.
// An instance VastDeck does not follow is never connected to, so it rings when it runs.
// `chat`: also a short ring when the chat is ready, the model downloaded and loaded
// (the end of launchChain): the moment to come back, so it is brief (CHAT_RING_S).
const ALARM0 = {on: true, volume: 80, sound: "clock", ring: 60, when: "reach", chat: true};
const CHAT_RING_S = 10;
const ALARM_WHEN = [["reach", "it can be reached (SSH works)"], ["run", "Vast says it runs"], ["both", "both"]];
const reachPending = {};   // instance id: started running, not reached over SSH yet
const ALARM_SOUNDS = [["clock", "Alarm clock"], ["siren", "Siren"], ["digital", "Digital beeps"], ["klaxon", "Klaxon"], ["phone", "Phone ring"], ["chime", "Chime"]];
const ALARM_RING_S = 60, ALARM_TEST_S = 4;
const STARTING = ["created", "loading", "scheduling", "starting"];
let alarm = Object.assign({}, ALARM0, store.get("vd.alarm", {}));
let actx = null, ring = null, alarmRings = [];
const lastStatus = {}, knownStart = {};   // instance id: the status last read this session; a status-less answer seen once
// Every status VastDeck reads of an instance comes here (applyInstance, renderAccount).
function noteStatus(id, status){
  if(!id) return;
  const was = lastStatus[id];
  // An answer without a status (read as "starting") for an instance that runs is a
  // gap in Vast's answer, not a restart: it must not ring again a moment later.
  if(status === "starting" && was === "running" && !knownStart[id]){ knownStart[id] = 1; return; }
  knownStart[id] = 0; lastStatus[id] = status;
  // From any other state: loading (a new rental), scheduling or stopped (started again), offline (back).
  if(status === "running" && was && was !== "running"){
    const followed = id === conn.id;
    if(followed) reachPending[id] = true;
    if(alarm.on && (alarm.when !== "reach" || !followed)) ringAlarm("Instance #" + id + " is running: it was " + was + "." + (followed && alarm.when === "both" ? " It rings again when it can be reached." : ""));
  }
  if(STARTING.includes(status)) watchNext();
}
// While the alarm is on and an instance is starting, VastDeck reads the instance list
// (one request for all of them) every 20 seconds, every 30 after 5 minutes, and once a
// minute (the usual refresh) after 30. Vast answering "too many requests" doubles the
// wait, up to 2 minutes; the next answer resets it. The rent and start flows read
// their own instance every 8 seconds, so for that one alone nothing more is asked.
const WATCH_STEPS = [[5 * 60000, 20000], [30 * 60000, 30000]];
let watchTimer = null, watchSince = 0, watchBack = 1, lastRefresh = 0;
const startingNow = () => [conn.id && STARTING.includes(conn.status) ? conn.id : 0,
  ...account.filter(i => i.id && i.id !== conn.id && STARTING.includes(i.status || "starting")).map(i => i.id)].filter(Boolean);
function watchEvery(){
  const w = Date.now() - watchSince, s = WATCH_STEPS.find(([lim]) => w < lim);
  return Math.min(120000, (s ? s[1] : 60000) * watchBack);
}
// Sets the next check, unless one is set already (`after`: a check just ran).
function watchNext(after){
  if(watchTimer && !after) return;
  clearTimeout(watchTimer); watchTimer = null;
  const ids = startingNow();
  if(!alarm.on || !inApp || !hasKey || !ids.length){ watchSince = 0; watchBack = 1; renderWatch([]); return; }
  if(!watchSince) watchSince = Date.now();
  watchTimer = setTimeout(watchRun, watchEvery());
  renderWatch(ids);
}
async function watchRun(){
  watchTimer = null;
  const others = account.some(i => i.id && i.id !== conn.id && STARTING.includes(i.status || "starting"));
  if(!(busy && !others)){
    try{
      const list = await inv("vast_instances");
      lastRefresh = Date.now(); watchBack = 1;
      if(Array.isArray(list)){
        const mine = conn.id && list.find(i => i.id === conn.id);
        if(mine && !busy){ applyInstance(mine); saveConn(); }
        account = list; renderAccount(); renderConn(); guardCheck(list);
      }
    }catch(e){ if(/answered 429/.test(msg(e))) watchBack = Math.min(watchBack * 2, 8); }
  }
  watchNext(true);
}
function renderWatch(ids){
  const t = $("txt-alarm-watch"); if(!t) return;
  t.textContent = ids.length ? "Checking " + ids.map(i => "#" + i).join(", ") + " every " + Math.round(watchEvery() / 1000) + " s while " + (ids.length > 1 ? "they start" : "it starts") + "." : "";
  t.hidden = !ids.length;
}
function audio(){
  const C = window.AudioContext || window.webkitAudioContext;
  if(!actx && C){ try{ actx = new C(); }catch(e){ return null; } }
  if(actx && actx.state === "suspended") actx.resume().catch(() => {});
  return actx;
}
// One tone: a wave at frequency f (sliding to f2), from t for dur seconds.
function tone(c, out, t, f, dur, type, vol, f2){
  const o = c.createOscillator(), g = c.createGain();
  o.type = type; o.frequency.setValueAtTime(f, t);
  if(f2) o.frequency.linearRampToValueAtTime(f2, t + dur);
  g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.008);
  g.gain.setValueAtTime(vol, Math.max(t + 0.01, t + dur - 0.02)); g.gain.linearRampToValueAtTime(0.0001, t + dur);
  o.connect(g); g.connect(out); o.start(t); o.stop(t + dur + 0.03);
  return o;
}
// A soft bell: a sine that fades, with a quieter overtone.
function bell(c, out, t, f, dur, vol){
  const n = [];
  [[f, vol], [f * 2.76, vol * 0.25]].forEach(([fq, v]) => {
    const o = c.createOscillator(), g = c.createGain();
    o.type = "sine"; o.frequency.setValueAtTime(fq, t);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(v, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(out); o.start(t); o.stop(t + dur + 0.05); n.push(o);
  });
  return n;
}
// One round of each sound from time t: the notes it made, and how long until the next round.
const ALARM_SOUND = {
  clock:   (c, out, t) => [[0, 0.13, 0.26, 0.39].map(d => tone(c, out, t + d, 1046, 0.08, "square", 0.55)), 1.0],
  siren:   (c, out, t) => [[tone(c, out, t, 620, 0.85, "sawtooth", 0.5, 1400), tone(c, out, t + 0.85, 1400, 0.85, "sawtooth", 0.5, 620)], 1.7],
  digital: (c, out, t) => [[0, 0.1, 0.2, 0.3, 0.45, 0.55, 0.65, 0.75].map((d, k) => tone(c, out, t + d, k % 2 ? 2093 : 1568, 0.07, "square", 0.5)), 1.2],
  klaxon:  (c, out, t) => [[tone(c, out, t, 370, 0.45, "sawtooth", 0.55, 330), tone(c, out, t + 0.6, 370, 0.45, "sawtooth", 0.55, 330)], 1.3],
  phone:   (c, out, t) => [[0, 0.4, 0.8, 1.2].flatMap(d => [tone(c, out, t + d, 440, 0.38, "square", 0.3), tone(c, out, t + d, 480, 0.38, "square", 0.3)]), 2.6],
  chime:   (c, out, t) => [[[1047, 0], [1319, 0.22], [1568, 0.44], [2093, 0.66]].flatMap(([f, d]) => bell(c, out, t + d, f, 1.2, 0.45)), 2.2],
};
// 100% drives the sounds into the limiter just under full scale: as loud as can be without distortion.
const alarmGain = v => 1.5 * Math.pow(Math.max(0, Math.min(100, v)) / 100, 1.6);
// `secs` is given for a test or a short ring; else the alarm rings for as long as the
// setting says (alarm.ring seconds; 0: until it is stopped, a minute at a time).
function ringAlarm(text, secs){
  stopAlarm();
  const forever = !secs && alarm.ring === 0;
  secs = secs || (forever ? ALARM_RING_S : alarm.ring > 0 ? alarm.ring : ALARM_RING_S);
  alarmRings.push({text, sound: alarm.sound, volume: alarm.volume, secs});
  $("txt-alarm-bar").textContent = text; $("alarm-bar").hidden = false;
  try{ if(T && T.window) T.window.getCurrentWindow().requestUserAttention(T.window.UserAttentionType.Critical).catch(() => {}); }catch(e){}
  const c = audio(), r = ring = {nodes: [], gain: null};
  r.timer = setTimeout(() => { if(ring !== r) return; if(forever){ const keep = !$("btn-guard-keep").hidden; ringAlarm(text); $("btn-guard-keep").hidden = !keep; } else stopAlarm(); }, secs * 1000 + (forever ? 0 : 300));
  if(!c) return;
  const g = c.createGain(), lim = c.createDynamicsCompressor();
  g.gain.value = alarmGain(alarm.volume);
  // Loud but never clipped: a limiter just under full scale.
  lim.threshold.value = -1; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.1;
  g.connect(lim); lim.connect(c.destination);
  r.gain = g; r.out = lim;
  const sound = ALARM_SOUND[alarm.sound] || ALARM_SOUND.clock;
  let t = c.currentTime + 0.05; const end = t + secs;
  while(t < end){ const [n, len] = sound(c, g, t); r.nodes.push(...n); t += len; }
}
function stopAlarm(){
  const r = ring; ring = null;
  $("alarm-bar").hidden = true; $("btn-guard-keep").hidden = true;
  if(!r) return;
  clearTimeout(r.timer);
  r.nodes.forEach(o => { try{ o.stop(); }catch(e){} });
  try{ if(r.gain) r.gain.disconnect(); if(r.out) r.out.disconnect(); }catch(e){}
}
function renderAlarm(){
  $("opt-alarm").checked = alarm.on; $("alarm-row").hidden = !alarm.on;
  $("sel-alarm").value = alarm.sound; $("rng-alarm").value = String(alarm.volume);
  $("txt-alarm-vol").textContent = alarm.volume + "%";
  $("alarm-len-row").hidden = !alarm.on; $("sel-alarm-len").value = String(alarm.ring);
  $("alarm-when-row").hidden = !alarm.on; $("sel-alarm-when").value = alarm.when;
  $("alarm-chat-row").hidden = !alarm.on; $("opt-alarm-chat").checked = alarm.chat !== false;
}
function wireAlarm(){
  const sel = $("sel-alarm");
  ALARM_SOUNDS.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; sel.appendChild(o); });
  if(!ALARM_SOUND[alarm.sound]) alarm.sound = ALARM0.sound;
  const keep = () => { store.set("vd.alarm", alarm); renderAlarm(); };
  $("opt-alarm").onchange = () => { alarm.on = $("opt-alarm").checked; if(!alarm.on) stopAlarm(); keep(); watchNext(true); };
  sel.onchange = () => { alarm.sound = sel.value; keep(); if(ring) ringAlarm($("txt-alarm-bar").textContent, ALARM_TEST_S); };
  $("rng-alarm").oninput = () => {
    alarm.volume = Number($("rng-alarm").value) || ALARM0.volume; keep();
    if(ring && ring.gain && actx) ring.gain.gain.setTargetAtTime(alarmGain(alarm.volume), actx.currentTime, 0.02);
  };
  $("btn-alarm-test").onclick = () => { if(ring) stopAlarm(); else ringAlarm("Alarm test: this is how an instance that is ready sounds.", ALARM_TEST_S); };
  if(![15, 60, 300, 900, 0].includes(alarm.ring)) alarm.ring = ALARM0.ring;
  $("sel-alarm-len").onchange = () => { alarm.ring = Number($("sel-alarm-len").value); keep(); };
  const sw = $("sel-alarm-when"); ALARM_WHEN.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; sw.appendChild(o); });
  if(!ALARM_WHEN.some(w => w[0] === alarm.when)) alarm.when = ALARM0.when;
  sw.onchange = () => { alarm.when = sw.value; keep(); };
  $("opt-alarm-chat").onchange = () => { alarm.chat = $("opt-alarm-chat").checked; keep(); };
  $("btn-alarm-stop").onclick = stopAlarm;
  wireGuard();
  // Sound starts only once the person has used the page, so the first click or key
  // readies it for a later alarm; while it rings, Escape stops it.
  ["pointerdown", "keydown"].forEach(ev => window.addEventListener(ev, () => { if(alarm.on) audio(); }, {capture: true, passive: true}));
  window.addEventListener("keydown", e => { if(e.key === "Escape" && ring) stopAlarm(); });
  renderAlarm();
}

// ---------------------------------------------------------------- Deck: offers and renting
let offerPlan = null;
function clearOffers(){ $("offers").innerHTML = ""; $("txt-offers").hidden = true; offerPlan = null; }
// The offer search as chosen in the options. `relaxed` drops the speed and
// reliability wishes (used only when the untouched defaults find nothing).
// The "More filters" always stay as set.
// ---------------------------------------------------------------- the template the machine starts with
// VastDeck's own setup (the rental template on the Presets tab: Open WebUI and
// Ollama, reached through the SSH tunnel), or one of Vast's templates, taken from
// Vast's own list (vast_templates) as Vast's "Select template" shows it: the
// recommended ones (no key needed), your own, and the ones used here before. With a
// Vast template, its image, ports and apps come from Vast (its Open button, Jupyter,
// its Instance Portal) and VastDeck adds its settings and its model on top: it uses
// the template's Ollama, or installs Ollama when the template has none. A virtual
// machine, or a template without direct SSH, cannot be set up by VastDeck.
let tplTab = "recommended", tplTag = "", tplRows = {}, tplBusy = false;
const TPL_TAGS = [{key: "", name: "All"}, {key: "ollama", name: "Ollama"}, {key: "webui", name: "Open WebUI"},
                  {key: "portal", name: "Open button"}, {key: "jupyter", name: "Jupyter"}, {key: "arm", name: "ARM"}];
// Why VastDeck cannot use a template, or "".
const tplNo = t => t.vm ? "a virtual machine: VastDeck cannot set it up" : !t.ssh ? "no direct SSH, which VastDeck needs" : "";
function tplPills(t){
  return [t.recommended ? "Recommended" : "", t.mine ? (t.private ? "Yours, private" : "Yours") : "", t.webui ? "Open WebUI" : t.ollama ? "Ollama" : "",
          t.portal ? "Open button" : "", t.jupyter ? "Jupyter" : "", t.arm ? "ARM" : "", t.cuda ? "CUDA " + t.cuda : "", t.vm ? "VM" : ""].filter(Boolean);
}
// What happens on the machine with this template, in a line.
function tplWhat(t){
  if(!t) return "VastDeck's own setup (the rental template on the Presets tab): Open WebUI and Ollama, reached through the SSH tunnel only.";
  return (t.ollama ? "VastDeck uses the template's Ollama for " + (plan ? plan.m.name : "the model") + "."
                   : "The template has no Ollama: VastDeck installs it when it prepares the machine (a few minutes more), then loads " + (plan ? plan.m.name : "the model") + ".") +
    (t.pullsModel ? " The template's own model download at start is turned off; VastDeck downloads yours." : "") +
    (t.portal ? " The template's apps open from Vast's Open button (View in Vast console, under the instance)." : t.jupyter ? " Jupyter opens from the instance in the Vast console." : "") +
    (t.disk ? " It asks for at least " + t.disk + " GB of disk." : "");
}
function tplRender(){
  $("tpl-name").textContent = tpl ? tpl.name : "VastDeck (Open WebUI + Ollama)";
  const box = $("tpl-pills"); box.innerHTML = "";
  (tpl ? tplPills(tpl) : ["SSH tunnel only"]).forEach(x => box.appendChild(el("span", "pill", x)));
  note("txt-tpl", tplWhat(tpl));
}
function tplUse(t){
  tpl = t ? {hash: t.hash, name: t.name, image: t.image, ssh: t.ssh, jupyter: t.jupyter, vm: t.vm, portal: t.portal, ollama: t.ollama, webui: t.webui,
             pullsModel: t.pullsModel, arm: t.arm, cuda: t.cuda, disk: t.disk, filters: t.filters || {}, onstart: t.onstart || "", recommended: t.recommended,
             mine: t.mine, private: t.private, local: t.local || "", runtype: t.runtype || "", envMap: t.envMap || null} : null;
  store.set("vd.tpl", tpl);
  if(tpl && !tpl.local){ tplRecent = [tpl].concat(tplRecent.filter(x => x.hash !== tpl.hash)).slice(0, 8); store.set("vd.tplRecent", tplRecent); }
  $("tpl").hidden = true; clearOffers(); render(); tplRender();
}
async function tplLoad(which, force){
  if(which === "vastdeck" || which === "recent" || which === "made") return;
  if(tplRows[which] && !force) return;
  if(!inApp){ tplRows[which] = []; note("tpl-note", "The list comes from Vast inside the VastDeck app."); return; }
  tplBusy = true; note("tpl-note", "Asking Vast for its templates…");
  try{ tplRows[which] = (await inv("vast_templates", {which})) || []; note("tpl-note", ""); }
  catch(e){ tplRows[which] = null; note("tpl-note", msg(e), "warn"); }
  finally{ tplBusy = false; }
}
function tplList(){
  const box = $("tpl-list"); box.innerHTML = "";
  const q = $("tpl-q").value.trim().toLowerCase();
  if(tplTab === "vastdeck"){
    const r = resultRow("VastDeck (Open WebUI + Ollama)", tplWhat(null) + " Image: " + rentalImage() + ".", tpl ? "Use" : "In use", () => tplUse(null));
    if(!tpl){ r.classList.add("cur"); r.querySelector("button").disabled = true; }
    box.appendChild(r); return;
  }
  if(tplTab === "made"){ madeList(box, q); return; }
  const rows = (tplTab === "recent" ? tplRecent : tplRows[tplTab]) || [];
  const shown = rows.filter(t => (!tplTag || t[tplTag]) && (!q || [t.name, t.image, t.desc, (t.tags || []).join(" ")].join(" ").toLowerCase().includes(q)));
  shown.sort((a, b) => (tplNo(a) ? 1 : 0) - (tplNo(b) ? 1 : 0));
  shown.forEach(t => {
    const no = tplNo(t), on = tpl && tpl.hash === t.hash;
    const r = resultRow(t.name, [t.image, t.desc, no].filter(Boolean).join(" · "), on ? "In use" : no ? "" : "Use", () => tplUse(t));
    // Edit a copy: a link under its name, so the row keeps one button (Use).
    const cp = el("a", "tplcopy", "Edit a copy"); cp.href = "#"; cp.title = "Open it in the template editor as a template of your own";
    cp.onclick = e => { e.preventDefault(); madeEdit(madeFromVast(t)); }; r.querySelector("small").append(" · ", cp);
    const b = r.querySelector("b"); tplPills(t).forEach(x => b.appendChild(el("span", "pill", x)));
    if(on){ r.classList.add("cur"); r.querySelector("button").disabled = true; }
    if(no) r.classList.add("off");
    box.appendChild(r);
  });
  if(!shown.length && !tplBusy) box.appendChild(el("p", "dimtxt", tplTab === "recent" ? "No template used here yet." : rows.length ? "No template matches." : ""));
  if(rows.length && tplTab !== "recent") note("tpl-note", shown.length + " of " + rows.length + " template(s)" + (tplTab === "recommended" ? ", as Vast recommends them" : "") + ".");
}
const TPL_TABS = [{key: "vastdeck", name: "VastDeck"}, {key: "made", name: "Made here"}, {key: "recommended", name: "Recommended"}, {key: "mine", name: "My templates"}, {key: "recent", name: "Used here"}];
async function tplShowTab(k){
  tplTab = k;
  seg("seg-tpl", TPL_TABS,
      tplTab, tplShowTab);
  if(k === "vastdeck" || k === "recent" || k === "made") note("tpl-note", "");
  tplList();
  await tplLoad(k);
  if(tplTab === k) tplList();
}
function tplOpen(){
  $("tpl").hidden = false;
  seg("seg-tpltag", TPL_TAGS, tplTag, k => { tplTag = k; tplOpenTags(); tplList(); });
  tplShowTab(tpl ? (tpl.mine ? "mine" : tpl.recommended ? "recommended" : "recent") : "vastdeck");
  $("tpl-q").focus();
}
function tplOpenTags(){ seg("seg-tpltag", TPL_TAGS, tplTag, k => { tplTag = k; tplOpenTags(); tplList(); }); }
// A template link (…template_id=<hash>, or …/templates/…<hash>) or a bare hash.
async function tplLookup(){
  const v = $("tpl-link").value.trim(), m = /(?:^|[^0-9a-f])([0-9a-f]{32})(?:[^0-9a-f]|$)/i.exec(v);
  if(!m){ note("tpl-note", "Paste a template link from Vast (it holds a 32-character hash) or the hash itself.", "warn"); return; }
  note("tpl-note", "Looking up the template…");
  try{
    const r = (await inv("vast_templates", {which: "hash", hash: m[1].toLowerCase()})) || [];
    if(!r.length){ note("tpl-note", "Vast has no template with that hash that VastDeck can see (a private one of someone else's cannot be used).", "warn"); return; }
    tplTab = "recent"; tplRecent = [r[0]].concat(tplRecent.filter(x => x.hash !== r[0].hash)).slice(0, 8);
    seg("seg-tpl", TPL_TABS, tplTab, tplShowTab);
    $("tpl-link").value = ""; note("tpl-note", "Found " + r[0].name + (tplNo(r[0]) ? ", but " + tplNo(r[0]) : ". Press Use to rent with it") + ".", tplNo(r[0]) ? "warn" : "");
    tplList();
  }catch(e){ note("tpl-note", msg(e), "warn"); }
}
function wireTpl(){
  $("btn-tpl").onclick = tplOpen;
  $("tpl-close").onclick = () => { $("tpl").hidden = true; };
  $("tpl").addEventListener("click", e => { if(e.target === $("tpl")) $("tpl").hidden = true; });
  $("tpl-q").addEventListener("input", tplList);
  $("tpl-link-go").onclick = tplLookup;
  wireMade();
  $("tpl-link").addEventListener("keydown", e => { if(e.key === "Enter") tplLookup(); });
  tplRender();
}
// ---------------------------------------------------------------- templates made here
// The template editor: templates of your own, kept by VastDeck (vd.mytpl, in backups),
// with the fields of Vast's own editor (image, launch mode, ports, settings, on-start,
// disk) and VastDeck's own (where Ollama listens, which chat app starts). One button
// also saves a template to the Vast account (vast_template_save: new, or a new version
// of the one saved before); a template saved there rents by its hash, one that is not
// by its parts. Test SSH rents the cheapest machine with open ports for a few minutes
// to see that SSH answers, then destroys it.
let made = (store.get("vd.mytpl", []) || []).filter(t => t && /^t[0-9a-z]{4,20}$/.test(t.id || "") && t.name && t.image).slice(0, 100);
let madeCur = null, madeTesting = false;
const madeSave = () => store.set("vd.mytpl", made);
const MADE0 = {name: "", image: CAT.image, runtype: "ssh", disk: 40, ports: [], env: [], onstart: "", desc: "", private: true, ollama: 11434, chat: "openwebui"};
// Its start-up part, as Vast (or VastDeck) runs it: yours, then the chat app started.
const madeOnstart = t => [String(t.onstart || "").trim(), t.chat === "openwebui" ? "[ -f /app/backend/start.sh ] && (cd /app/backend && nohup bash start.sh > /var/log/openwebui.log 2>&1 &)" : ""].filter(Boolean).join("\n");
// Its settings for Vast: yours, and where Ollama listens when not on 11434.
function madeEnv(t){
  const o = {};
  (t.env || []).forEach(e => { o[e.k] = e.v; });
  if(t.ollama > 0 && t.ollama !== 11434) o.OLLAMA_HOST = "127.0.0.1:" + t.ollama;
  return o;
}
// As the rental template in use (tpl, see tplUse).
function madeAsTpl(t){
  const env = madeEnv(t), envMap = Object.assign({}, env);
  (t.ports || []).forEach(p => { envMap["-p " + p + ":" + p] = "1"; });
  return {hash: t.vast && t.vast.hash || undefined, local: t.id, name: t.name, image: t.image, runtype: t.runtype, envMap,
          ssh: t.runtype !== "args" || (t.ports || []).includes(22), jupyter: t.runtype === "jupyter", vm: false, portal: false,
          ollama: t.ollama !== 0, webui: t.chat === "openwebui", pullsModel: "OLLAMA_MODEL" in env, disk: t.disk, filters: {}, onstart: madeOnstart(t), mine: true, private: !!t.private};
}
// A Vast template as a starting point of your own.
function madeFromVast(v){
  return Object.assign({}, MADE0, {name: (v.name + " (mine)").slice(0, 80), image: v.image, disk: v.disk || 40, onstart: v.onstart || "", desc: v.desc || "",
    runtype: v.jupyter ? "jupyter" : "ssh", chat: v.webui ? "none" : "none", ollama: v.ollama ? 11434 : 0});
}
function madeList(box, q){
  const add = el("button", "btn sm", "New template"); add.type = "button"; add.onclick = () => madeEdit(Object.assign({}, MADE0, {name: "My template"}));
  box.appendChild(add);
  const shown = made.filter(t => !q || [t.name, t.image, t.desc].join(" ").toLowerCase().includes(q));
  shown.forEach(t => {
    const on = tpl && tpl.local === t.id, sub = [t.image, t.runtype === "args" ? "its own entrypoint" : t.runtype === "jupyter" ? "Jupyter and SSH" : "SSH",
      t.vast ? "saved to your Vast account" : "only here", t.desc].filter(Boolean).join(" · ");
    const r = resultRow(t.name, sub, on ? "In use" : "Use", () => tplUse(madeAsTpl(t)));
    if(on){ r.classList.add("cur"); r.querySelector("button").disabled = true; }
    const ed = el("button", "btn sm", "Edit"); ed.type = "button"; ed.onclick = () => madeEdit(t);
    const del = el("button", "btn sm danger", "Delete"); del.type = "button";
    confirmClick(del, () => t.vast ? "Click again: here and on Vast" : "Click again to delete", () => madeDelete(t));
    r.insertBefore(ed, r.querySelector("button")); r.appendChild(del);
    box.appendChild(r);
  });
  if(!shown.length) box.appendChild(el("p", "dimtxt", made.length ? "No template matches." : "No template made here yet. New template starts one; Edit a copy on any Vast template starts from it."));
}
function madeEdit(t){
  madeCur = Object.assign({}, MADE0, t);
  $("tpled-title").textContent = t.id ? "Edit template" : "New template";
  $("te-name").value = madeCur.name; $("te-image").value = madeCur.image; $("te-mode").value = madeCur.runtype; $("te-disk").value = String(madeCur.disk || 40);
  $("te-ports").value = (madeCur.ports || []).join(", ");
  $("te-ollama").value = madeCur.ollama === 0 ? "none" : madeCur.ollama === 11434 ? "11434" : "other"; $("te-oport").value = String(madeCur.ollama > 0 ? madeCur.ollama : 21434);
  $("te-oport-w").hidden = $("te-ollama").value !== "other";
  $("te-chat").value = madeCur.chat; $("te-env").value = (madeCur.env || []).map(e => e.k + "=" + e.v).join("\n");
  $("te-onstart").value = madeCur.onstart || ""; $("te-desc").value = madeCur.desc || ""; $("te-private").checked = madeCur.private !== false;
  $("te-out").innerHTML = ""; $("te-test").disabled = madeTesting;
  $("tpled").hidden = false; $("te-name").focus();
}
// The editor's fields as a template, or a reason they cannot be one.
function madeRead(){
  const t = Object.assign({}, madeCur || MADE0);
  t.name = $("te-name").value.trim(); t.image = $("te-image").value.trim(); t.runtype = $("te-mode").value;
  t.disk = Math.max(8, Math.min(4000, parseInt($("te-disk").value, 10) || 40));
  if(!t.name) throw "Give the template a name.";
  if(!/^[A-Za-z0-9.\/_:@\-]{1,200}$/.test(t.image)) throw "The image is not a Docker image name (like ghcr.io/owner/name:tag).";
  const ports = $("te-ports").value.split(/[\s,]+/).filter(Boolean).map(x => parseInt(x, 10));
  if(ports.some(p => !(p >= 1 && p <= 65535))) throw "A port is not a number from 1 to 65535.";
  t.ports = [...new Set(ports)].slice(0, 20);
  const env = [];
  for(const line of $("te-env").value.split(/\r?\n/).map(l => l.trim()).filter(Boolean)){
    const m = /^([A-Za-z_][A-Za-z0-9_]{0,63})=(.*)$/.exec(line);
    if(!m) throw "“" + line.slice(0, 40) + "” is not NAME=value.";
    if(SECRET.test(m[2])) throw "The setting " + m[1] + " looks like a key or token. Templates never hold those.";
    if(/["'\\]/.test(m[2])) throw "The value of " + m[1] + " has quotes or a backslash, which Vast's settings cannot hold.";
    env.push({k: m[1], v: m[2]});
  }
  t.env = env.slice(0, 40);
  t.ollama = $("te-ollama").value === "none" ? 0 : $("te-ollama").value === "11434" ? 11434 : Math.max(1, Math.min(65535, parseInt($("te-oport").value, 10) || 21434));
  t.chat = $("te-chat").value === "openwebui" ? "openwebui" : "none";
  t.onstart = $("te-onstart").value.slice(0, 7000); t.desc = $("te-desc").value.trim().slice(0, 300); t.private = $("te-private").checked;
  if(SECRET.test(t.onstart)) throw "The on-start script holds what looks like a key or token. Templates never hold those.";
  return t;
}
async function madeStore(toVast){
  const out = $("te-out"); out.innerHTML = "";
  let t;
  try{ t = madeRead(); }catch(e){ appendLine(out, msg(e), "err"); return; }
  t.id = t.id || ("t" + Date.now().toString(36));
  if(toVast){
    if(!inApp){ appendLine(out, "Saving to Vast works inside the VastDeck app.", "err"); return; }
    appendLine(out, "Saving it to your Vast account…", "step");
    try{
      const env = madeEnv(t);
      const r = await inv("vast_template_save", {template: {name: t.name, image: t.image, runtype: t.runtype, ports: t.ports, env: Object.keys(env).map(k => ({k, v: env[k]})),
        onstart: madeOnstart(t), disk: t.disk, desc: t.desc, private: t.private, vastId: t.vast ? t.vast.id : null, vastHash: t.vast ? t.vast.hash : null}});
      t.vast = {id: r.id, hash: r.hash};
      appendLine(out, "Saved to your Vast account" + (t.private ? " (private)" : "") + ". It shows under My templates there and in the Vast console.", "good");
    }catch(e){ appendLine(out, msg(e), "err"); return; }
  }
  const i = made.findIndex(x => x.id === t.id);
  if(i >= 0) made[i] = t; else made.unshift(t);
  madeSave(); madeCur = t;
  // In use: the rental template follows the change.
  if(tpl && tpl.local === t.id){ tpl = madeAsTpl(t); store.set("vd.tpl", tpl); clearOffers(); render(); tplRender(); }
  appendLine(out, "Saved here. Use it from Change template → Made here.", "good");
  if(tplTab === "made") tplList();
}
async function madeDelete(t){
  if(t.vast && inApp){ try{ await inv("vast_template_delete", {id: t.vast.id}); }catch(e){ note("tpl-note", "Deleted here, but Vast kept it: " + msg(e), "warn"); } }
  made = made.filter(x => x.id !== t.id); madeSave();
  if(tpl && tpl.local === t.id) tplUse(null);
  tplList();
}
// Rents the cheapest single GPU with open ports with this template, waits for it to
// run, checks that an SSH server answers on its direct port, and destroys it whatever
// happened. Costs a few cents.
const TEST_GPUS = ["RTX 3060", "RTX 3070", "RTX 3080", "RTX 3090", "RTX 4060 Ti", "RTX 4070", "RTX A2000", "RTX A4000", "Tesla T4", "GTX 1080 Ti"];
async function madeTest(){
  const out = $("te-out"); out.innerHTML = "";
  let t; try{ t = madeRead(); }catch(e){ appendLine(out, msg(e), "err"); return; }
  if(!inApp){ appendLine(out, "Testing works inside the VastDeck app.", "err"); return; }
  if(madeTesting) return;
  madeTesting = true; $("te-test").disabled = true;
  let id = null;
  const say = (x, c) => appendLine(out, x, c);
  try{
    say("Looking for the cheapest machine with open ports…", "step");
    const offers = (await inv("vast_search", {filter: {gpuNames: TEST_GPUS, numGpus: 1, disk: t.disk, maxDph: 0.5, minDown: 300, minReliability: 0.95,
                                                      countries: [], datacenter: false, direct: true, sort: "price", rent: "ondemand"}})) || [];
    const o = offers[0]; if(!o) throw "No cheap machine with open ports is offered right now. Try again later.";
    say("Renting " + o.gpu_name + " at $" + Number(o.dph_total || 0).toFixed(3) + "/hr for the test…", "step");
    const tt = madeAsTpl(t);
    id = await inv("vast_create", {offerId: o.id, disk: t.disk, image: t.image, onstart: onstartScript(tt), label: CAT.label + "-test",
                                   env: Object.assign({}, tt.envMap), price: null, template: null, runtype: t.runtype});
    say("Instance #" + id + " made; waiting for it to run (pulling the image can take a few minutes)…", "step");
    const t0 = Date.now(); let inst = null;
    while(Date.now() - t0 < 20 * 60000){
      await nap(10000);
      inst = await inv("vast_instance", {id});
      if(!inst) throw "The test instance disappeared.";
      if(inst.status === "running" && (inst.addrs || []).some(a => a.kind === "direct")) break;
    }
    const d = inst && (inst.addrs || []).find(a => a.kind === "direct");
    if(!d) throw "It did not run with a direct port within 20 minutes.";
    say("Running. Knocking on SSH at " + d.host + ":" + d.port + "…", "step");
    let banner = "", last = "";
    for(let n = 0; n < 18 && !banner; n++){ try{ banner = await inv("ssh_probe", {host: d.host, port: d.port}); }catch(e){ last = msg(e); await nap(10000); } }
    if(banner) say("SSH answers (" + banner + "): VastDeck can set up and reach machines made with this template.", "good");
    else say("SSH did not answer in 3 minutes (" + last + "). With this image VastDeck cannot reach the machine; its start-up has to start an SSH server, or use the SSH launch mode.", "err");
  }catch(e){ say(msg(e), "err"); }
  finally{
    if(id){ try{ await inv("vast_destroy", {id}); say("Test instance #" + id + " destroyed.", "dim"); }catch(e){ say("Could not destroy test instance #" + id + ": destroy it in card 5 or the Vast console. " + msg(e), "err"); } }
    madeTesting = false; $("te-test").disabled = false;
  }
}
function wireMade(){
  $("tpled-close").onclick = () => { $("tpled").hidden = true; };
  $("te-ollama").onchange = () => { $("te-oport-w").hidden = $("te-ollama").value !== "other"; };
  $("te-save").onclick = () => madeStore(false);
  $("te-save-vast").onclick = () => madeStore(true);
  $("te-test").onclick = madeTest;
}

function offerFilter(p, relaxed){
  const f = {gpuNames: p.g.vast, numGpus: p.n, disk: p.disk, maxDph: opt.maxDph > 0 ? Number(opt.maxDph) : null,
             minDown: relaxed ? 0 : Number(opt.minDown) || 0, minReliability: relaxed ? 0 : Number(opt.minRel) || 0,
             countries: (REGIONS[opt.region] || REGIONS.any).codes, datacenter: !!opt.dc, direct: !relaxed, sort: opt.sort,
             rent: opt.rent, bid: opt.bid, term: opt.term};
  Object.keys(opt.more).forEach(k => { if(opt.more[k]) f[k] = opt.more[k]; });
  // The template's own needs (CUDA, CPU type, GPU memory), where these do not say.
  if(tpl && tpl.filters) f.templateFilters = tpl.filters;
  return f;
}
function renderOffers(list, relaxed, p){
  const box = $("offers"); box.innerHTML = "";
  list.forEach((o, n) => {
    const mod = moddedText(o.gpu_name, o.vram_gb);
    const row = el("div", "offer"), info = el("div", "grow");
    // What is billed per hour with the rental type chosen (a bid, or the reserved price).
    const kind = o.rent || "ondemand", pay = Number(o.rent_dph != null ? o.rent_dph : o.dph_total || 0);
    const b = el("b", null, (o.num_gpus > 1 ? o.num_gpus + "× " : "") + (o.gpu_name || "GPU") + " · " +
      (kind === "bid" ? "bid $" + pay.toFixed(3) + "/hr" : "$" + pay.toFixed(3) + "/hr" + (kind === "reserved" ? " reserved" : "")));
    if(n === 0 && !relaxed && opt.sort === "price") b.appendChild(el("span", "pill", "Best match"));
    if(kind === "bid") b.appendChild(el("span", "pill", "Interruptible"));
    if(kind === "reserved") b.appendChild(el("span", "pill", "about " + Math.round(o.off * 100) + "% off"));
    if(o.datacenter) b.appendChild(el("span", "pill", "Secure Cloud"));
    if(o.verification === "unverified") b.appendChild(el("span", "pill", "Unverified"));
    if(mod){ const pm = el("span", "pill warn", "Possibly modified"); pm.title = mod; b.appendChild(pm); }
    // Rough time to download the model at the host's speed (with a third added for
    // overhead), and what the host charges for that much data.
    const mins = o.inet_down > 0 ? Math.max(1, Math.round(p.need * 8000 / o.inet_down / 60 * 1.3)) : 0;
    const dl = o.down_cost > 0 ? p.need * o.down_cost : 0;
    const sm = el("small", null, [
      kind === "bid" ? "lowest bid now $" + Number(o.dph_total || 0).toFixed(3) + "/hr" : "",
      kind === "reserved" ? "on demand $" + Number(o.ondemand_dph || 0).toFixed(3) + "/hr, prepay about $" + Number(o.prepay || 0).toFixed(2) + " for " + monthsText(o.months) : "",
      o.geolocation,
      o.inet_down ? Math.round(o.inet_down) + " Mbps down" + (mins ? " (model in about " + mins + " min" + (dl >= 0.1 ? ", $" + dl.toFixed(2) + " for the data" : "") + ")" : "") : "",
      o.reliability ? "reliability " + (o.reliability * 100).toFixed(1) + "%" : "",
      o.dlperf ? "DLPerf " + Math.round(o.dlperf) + (o.dlperf_per_dph ? " (" + Math.round(o.dlperf_per_dph) + " per $/hr)" : "") : "",
      o.vram_gb ? (o.vram_gb * (o.num_gpus || 1)) + " GB GPU memory" : "", mod].filter(Boolean).join(" · "));
    info.appendChild(b); info.appendChild(sm); info.appendChild(offerDetails(o));
    const btn = el("button", "btn sm", "Rent"); btn.type = "button";
    confirmClick(btn, kind === "bid" ? "Click again: bid $" + pay.toFixed(3) + "/hr" : kind === "reserved" ? "Click again: prepays $" + Number(o.prepay).toFixed(2) : "Click again: billing starts",
      () => guarded("Renting", () => rentAndLaunch(o)));
    row.appendChild(info); row.appendChild(btn); box.appendChild(row);
  });
}
// What Vast's own offer card shows, folded under an offer: the host, the GPUs, the
// board and PCIe link, CPU, RAM, disk, network and the parts of the price.
function offerDetails(o){
  const d = el("details", "odet"), grid = el("div", "okv");
  d.appendChild(el("summary", null, "Details"));
  const n = (x, digits) => x == null || !isFinite(Number(x)) ? "" : Number(x).toFixed(digits == null ? 0 : digits);
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  const tier = o.datacenter ? "Secure Cloud (datacenter)" : o.verification === "unverified" ? "unverified" : "verified";
  const gpus = (o.num_gpus > 1 ? o.num_gpus + "× " : "") + (o.gpu_name || "GPU");
  const rows = [
    ["Host", join(o.host_id ? "host " + o.host_id : "", o.machine_id ? "machine " + o.machine_id : "", tier, o.static_ip ? "static IP" : "",
                  o.gpu_frac != null && o.gpu_frac < 1 ? "shares the machine" : o.gpu_frac >= 1 ? "whole machine" : "")],
    ["Location", o.geolocation || ""],
    ["GPU", join(gpus, o.vram_gb ? o.vram_gb + " GB each" + (o.mem_bw ? " at " + n(o.mem_bw) + " GB/s" : "") : "",
                 o.total_flops ? n(o.total_flops, 1) + " TFLOPS" : "", o.compute_cap ? "compute " + n(o.compute_cap, 1) : "")],
    ["Speed", join(o.dlperf ? "DLPerf " + n(o.dlperf, 1) : "", o.dlperf_per_dph ? n(o.dlperf_per_dph, 1) + " per $/hr" : "", o.flops_per_dph ? n(o.flops_per_dph, 1) + " TFLOPS per $/hr" : "")],
    ["CUDA", join(o.cuda ? "up to " + n(o.cuda, 1) : "", o.driver ? "driver " + o.driver : "")],
    ["PCIe", join(o.pci_gen ? "gen " + n(o.pci_gen, 1).replace(/\.0$/, "") : "", o.gpu_lanes ? o.gpu_lanes + " lanes" : "", o.pcie_bw ? n(o.pcie_bw, 1) + " GB/s" : "",
                  o.nvlink_bw > 0 ? "NVLink " + n(o.nvlink_bw, 1) + " GB/s" : "")],
    ["Board", o.mobo || ""],
    ["CPU", join(o.cpu_name || "", o.cpu_cores ? n(o.cpu_cores, 1).replace(/\.0$/, "") + (o.cpu_cores_all ? " of " + o.cpu_cores_all : "") + " cores" : "",
                 o.cpu_ghz ? n(o.cpu_ghz, 1) + " GHz" : "", o.cpu_arch || "", o.avx ? "AVX" : "")],
    ["RAM", o.ram_gb ? o.ram_gb + " GB" : ""],
    ["Disk", join(o.disk_name || "", o.disk_bw ? n(o.disk_bw) + " MB/s" : "", o.disk_space ? n(o.disk_space) + " GB free" : "")],
    ["Network", join(o.inet_down ? n(o.inet_down) + " Mbps down" : "", o.inet_up ? n(o.inet_up) + " Mbps up" : "", o.direct_port_count ? o.direct_port_count + " open ports" : "")],
    ["Data cost", join(o.down_cost != null ? "$" + n(o.down_cost * 1000, 2) + "/TB down" : "", o.up_cost != null ? "$" + n(o.up_cost * 1000, 2) + "/TB up" : "")],
    ["Price", join(o.dph_base != null ? "GPU $" + n(o.dph_base, 3) + "/hr" : "", o.storage_dph != null ? "disk $" + n(o.storage_dph, 4) + "/hr" : "",
                   o.storage_cost != null ? "disk $" + n(o.storage_cost, 3) + "/GB a month" : "", o.discount_max > 0 ? "reserved up to " + Math.round(o.discount_max * 100) + "% off" : "")],
    ["Rentable", o.max_days != null ? "for " + n(o.max_days, o.max_days < 10 ? 1 : 0) + " more days" : ""]
  ];
  rows.forEach(([k, v]) => { if(v){ grid.appendChild(el("span", "k", k)); grid.appendChild(el("span", null, v)); } });
  d.appendChild(grid);
  return d;
}
async function findOffers(){
  clearOffers();
  if(!(await refreshApi())) throw "Save your Vast API key first (step 3).";
  const p = Object.assign({}, plan);
  const c = await refreshCredit();
  if(c != null && c <= 0) throw "Your Vast credit is $" + c.toFixed(2) + ". Add credit in the Vast console (Billing), then try again.";
  act("Searching Vast for " + p.n + "× " + p.g.name + " offers…", "step");
  let relaxed = false, offers = [], failed = null;
  try{ offers = (await inv("vast_search", {filter: offerFilter(p, false)})) || []; }catch(e){ failed = e; }
  checkCancel();
  // The speed and reliability wishes are VastDeck's own defaults. When they are
  // untouched and nothing matches, show what there is instead of nothing. Wishes
  // the user typed in are never loosened behind their back.
  const defaults = Number(opt.minDown) === OPT0.minDown && Number(opt.minRel) === OPT0.minRel;
  if(!offers.length && defaults){ relaxed = true; failed = null; offers = (await inv("vast_search", {filter: offerFilter(p, true)})) || []; }
  if(failed) throw failed;
  checkCancel();
  // Possibly modified cards: left out unless Options says to include them.
  const all = offers.length, modOut = moddedOk() ? 0 : offers.filter(o => moddedGpu(o.gpu_name, o.vram_gb)).length;
  if(modOut) offers = offers.filter(o => !moddedGpu(o.gpu_name, o.vram_gb));
  const n = $("txt-offers");
  if(!offers.length){
    n.hidden = false;
    n.textContent = defaults && !(opt.maxDph > 0) && opt.region === "any" && !opt.dc && !moreCount()
      ? "No matching offers right now. Try another GPU above, or rent in the Vast console and paste the SSH line below."
      : "No offers match these options right now. Loosen them (price, region, download speed, reliability" + (moreCount() ? " or More filters" : "") + ") and search again.";
    if(opt.rent === "reserved") n.textContent += " Few machines give a reserved discount for " + monthsText(opt.term) + ": a shorter time, or On-demand, finds more.";
    if(modOut) n.textContent = all + " offer" + (all === 1 ? " was" : "s were") + " found, all possibly modified cards (more memory than the card is sold with), which are left out. Tick Include possibly modified GPUs under Options to see them.";
    act("No offers found.", "err"); return;
  }
  offerPlan = p; renderOffers(offers, relaxed, p);
  const notes = [];
  if(relaxed) notes.push("Only hosts with slower internet or a lower reliability score are free right now. They work, but the model download can take longer.");
  if(modOut) notes.push(modOut + " possibly modified card" + (modOut === 1 ? " was" : "s were") + " left out (Options: Include possibly modified GPUs).");
  // Renting one more is fine: the instances there keep running next to it.
  const runs = (billing() ? [conn] : []).concat(othersBilling());
  if(runs.length) notes.push((runs.length === 1 ? "Instance " + idsText(runs) + " keeps" : "Instances " + idsText(runs) + " keep") +
    " running and billing next to a new one. Card 5 lists your instances, to switch between them, stop or destroy them.");
  if(notes.length){ n.hidden = false; n.textContent = notes.join(" "); }
  act(offers.length + " offer(s) found. Pick one to rent.", "good");
}
// A working SSH server, before anything else: some images (Open WebUI's own among
// them) carry no SSH programs, and Vast's start-up then keeps failing with "ssh:
// command not found" while the direct port refuses. VastDeck cannot reach a machine
// without SSH, so this runs from the onstart, which Vast starts without SSH (and the
// Repair SSH button gives an instance again, see repairSsh). It:
// - installs OpenSSH when ssh or sshd is missing, with the image's own package tool
//   (apt-get, apk, dnf, microdnf or yum); a minute or so;
// - adds this PC's public key (VASTDECK_PUBKEY_B64, base64 so its space survives; the
//   key is public), next to the keys Vast puts there itself;
// - makes the folders and host keys sshd needs, and, when no sshd runs, starts one
//   on port 22 with its settings on the command line (so an image's own sshd_config
//   cannot turn them off): keys only, root by key, forwarding on for the tunnel,
//   keepalives so a quiet tunnel is not dropped. A drop-in file says the same for an
//   sshd the image starts itself.
// An image whose SSH works is left as it is, apart from the key. What it did goes to
// /var/log/vastdeck-ssh.log.
const SSHD_OPTS = ["PermitRootLogin=prohibit-password", "PasswordAuthentication=no", "KbdInteractiveAuthentication=no", "PubkeyAuthentication=yes",
                   "AllowTcpForwarding=yes", "ClientAliveInterval=30", "ClientAliveCountMax=4"];
const pubkeyB64 = () => typeof pubkey === "string" && /^ssh-[a-z0-9-]+ [A-Za-z0-9+\/=]+/.test(pubkey) ? btoa(pubkey.trim()) : "";
function sshRepair(){
  const b64 = pubkeyB64();
  return "{ L=/var/log/vastdeck-ssh.log; K64=\"${VASTDECK_PUBKEY_B64:-" + b64 + "}\"; " +
    "if ! command -v ssh >/dev/null 2>&1 || ! { command -v sshd >/dev/null 2>&1 || [ -x /usr/sbin/sshd ]; }; then echo \"$(date) installing OpenSSH\" >> $L; " +
      "if command -v apt-get >/dev/null 2>&1; then (export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server openssh-client) >> $L 2>&1; " +
      "elif command -v apk >/dev/null 2>&1; then apk add --no-cache openssh openssh-server >> $L 2>&1; " +
      "elif command -v dnf >/dev/null 2>&1; then dnf install -y openssh-server openssh-clients >> $L 2>&1; " +
      "elif command -v microdnf >/dev/null 2>&1; then microdnf install -y openssh-server openssh-clients >> $L 2>&1; " +
      "elif command -v yum >/dev/null 2>&1; then yum install -y openssh-server openssh-clients >> $L 2>&1; " +
      "else echo \"$(date) no package tool to install OpenSSH with\" >> $L; fi; fi; " +
    "mkdir -p /run/sshd /var/run/sshd /root/.ssh /etc/ssh/sshd_config.d && chmod 700 /root/.ssh; " +
    "if [ -n \"$K64\" ]; then K=$(printf %s \"$K64\" | base64 -d 2>/dev/null); [ -n \"$K\" ] && { grep -qxF \"$K\" /root/.ssh/authorized_keys 2>/dev/null || echo \"$K\" >> /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys; }; fi; " +
    "printf '" + SSHD_OPTS.map(o => o.replace("=", " ")).join("\\n") + "\\n' > /etc/ssh/sshd_config.d/vastdeck.conf; " +
    "S=$(command -v sshd || echo /usr/sbin/sshd); " +
    "if [ -x \"$S\" ] && ! { pgrep -x sshd >/dev/null 2>&1 || ps -e 2>/dev/null | grep -qw sshd; }; then ssh-keygen -A >> $L 2>&1; " +
      "\"$S\" -p 22 " + SSHD_OPTS.map(o => "-o " + o).join(" ") + " >> $L 2>&1 && echo \"$(date) sshd started\" >> $L; fi; } ; ";
}
function onstartScript(t){
  // Runs every time the container starts: make the settings visible to ssh
  // sessions (once), then start Ollama and the chat UI that ship in the image.
  const head = "grep -q '^OLLAMA_KEEP_ALIVE=' /etc/environment 2>/dev/null || env | grep -E '^(OLLAMA_|WEBUI_|USE_|PORT=)' >> /etc/environment; " +
         "touch /root/.no_auto_tmux; " +
         // The idle guard's watcher, when VastDeck put one on this instance, starts with the container.
         "[ -f /root/.vastdeck/idle-guard.sh ] && (nohup setsid bash /root/.vastdeck/idle-guard.sh > /dev/null 2>&1 < /dev/null &); ";
  if(!t) return head + sshRepair() + "cd /app/backend && nohup bash start.sh > /var/log/openwebui.log 2>&1 &";
  // A Vast template: an Ollama VastDeck installed (the template had none) starts again
  // with the container, then the template starts its own apps as it always does.
  return head + sshRepair() + "[ -f /root/.vastdeck/ollama-added ] && (OLLAMA_HOST=127.0.0.1:$(cat /root/.vastdeck/ollama-added) nohup setsid ollama serve > /var/log/ollama.log 2>&1 < /dev/null &); " +
         (t.onstart || "").trim();
}
async function attachKey(){
  if(!conn.id || !pubkey) return;
  try{ await inv("vast_attach_key", {id: conn.id, pubkey}); }catch(e){}   // "already attached" is fine
}
async function rentAndLaunch(offer){
  const p = offerPlan;
  if(!p) throw "Your model, GPU or options changed. Press Find offers again.";
  const kind = offer.rent || "ondemand";
  if(kind === "reserved"){
    const c = await refreshCredit();
    if(c != null && c < offer.prepay) throw "Your Vast credit ($" + c.toFixed(2) + ") does not cover the prepayment for " + monthsText(offer.months) +
      " (about $" + Number(offer.prepay).toFixed(2) + "). Add credit in the Vast console (Billing), choose a shorter time, or rent on demand.";
  }
  const pk = await ensurePc();
  act("Adding this " + dev() + "'s public key to your Vast account…", "step");
  await inv("vast_add_key", {pubkey: pk});
  checkCancel();
  // The instances there now: if Vast's answer below gets lost, the new one is the one not among them.
  try{ account = (await inv("vast_instances")) || account; }catch(e){}
  checkCancel();
  const what = (offer.num_gpus > 1 ? offer.num_gpus + "× " : "") + (offer.gpu_name || "the GPU");
  act(kind === "bid" ? "Renting " + what + " with a bid of $" + Number(offer.bid).toFixed(3) + "/hr (interruptible)…"
    : "Renting " + what + " at $" + Number(offer.dph_total || 0).toFixed(3) + "/hr" + (kind === "reserved" ? " on demand, to reserve it for " + monthsText(offer.months) : "") + "…", "step");
  let id = null;
  try{
    id = await inv("vast_create", {
      // The image and the model server's settings come from the rental template in use.
      // A template made here and not saved to Vast is sent as its parts (image, ports and settings, launch mode).
      offerId: offer.id, disk: p.disk, image: tpl && tpl.local && !tpl.hash ? tpl.image : tpl ? "" : rentalImage(), onstart: onstartScript(tpl), label: CAT.label,
      runtype: tpl && tpl.local && !tpl.hash ? tpl.runtype : null,
      // A template that downloads a model of its own at start (OLLAMA_MODEL) does not:
      // VastDeck downloads the one chosen, and the template's chat would wait for it.
      env: Object.assign(rentalEnv(p), tpl && tpl.local && !tpl.hash ? tpl.envMap || {} : {}, tpl && tpl.pullsModel ? {OLLAMA_MODEL: ""} : {}), price: kind === "bid" ? Number(offer.bid) : null,
      template: tpl && tpl.hash ? tpl.hash : null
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
  // The instance followed until now stays on the account, listed under card 5.
  const prev = conn.id ? {id: conn.id, bills: billing()} : null;
  keepInAccount();
  try{ await inv("tunnel_stop"); }catch(e){}
  Object.assign(conn, CONN0, {id, addrs:[], status:"created", intended:"running", dph: kind === "bid" ? Number(offer.bid) : offer.dph_total, gpu: offer.gpu_name || "",
    label: CAT.label, bid: kind === "bid", ollamaPort:11434, chatPort:8080,
    // The template it was rented from (its own onstart), for Repair SSH.
    tpl: tpl ? {name: tpl.name, onstart: tpl.onstart || ""} : null});
  saveConn(); clearOffers(); renderAccount();
  act("Instance #" + id + " created. Waiting for it to start (this usually takes a few minutes)…", "good");
  if(prev) act("Instance #" + prev.id + (prev.bills ? " keeps running and billing" : " stays on your account") + ". It is listed under Also on your Vast account, with Use to switch back to it.", "dim");
  if(kind === "reserved") await reserveInstance(id, offer);
  if(!(await firstStart(id))) return;
  await launchChain(p, {sshDone: true});
}
// The first start of a new rental: it runs, and SSH reaches it. When that fails
// (and Cancel was not pressed), and "ask me" is on (card 5), VastDeck rings and asks:
// keep trying, keep the instance and stop, or destroy it. Nobody answering: what the
// setting says (destroy it after some minutes, or wait). Only here: a resumed or
// restarted instance worked before, and its failures are reported as they were.
// False when it stops here (kept or destroyed).
const ASKFAIL_AFTER = [0, 5, 15, 30];
const askFail = Object.assign({on: true, after: 15}, store.get("vd.askfail", {}));
async function firstStart(id){
  hostLogStart(id);
  try{ return await firstStartLoop(id); }
  finally{ hostLogStop(); }
}
async function firstStartLoop(id){
  for(;;){
    try{
      await waitRunning({});
      await attachKey();
      await waitSsh();
      $("hostlog-w").hidden = true;
      return true;
    }catch(e){
      if(e === CANCEL || !askFail.on || conn.id !== id) throw e;
      await hostLogRead(true);
      const a = await askFailed(id, msg(e));
      if(a === "retry"){ act("Trying again to reach instance #" + id + "…", "step"); continue; }
      if(a === "repair"){ await repairSsh(id); await nap(10000); continue; }
      if(a === "keep"){
        act("Instance #" + id + " stays on your account and keeps billing. Provision & launch tries it again; Destroy instance stops its billing.", "dim");
        return false;
      }
      await destroyInstance();
      act("Instance #" + id + " could not be reached, so it was destroyed" + (a === "auto" ? " (no answer in " + askFail.after + " minutes)" : "") +
          ". Its billing has stopped. Find offers again for another machine.", "good");
      return false;
    }
  }
}
// The question itself: resolves "retry", "keep", "destroy", or "auto" (destroyed when
// nobody answered in time).
function askFailed(id, why){
  return new Promise(res => {
    const box = $("askfail"), after = askFail.after * 60000, t0 = Date.now();
    $("askfail-txt").textContent = "VastDeck rented instance #" + id + " but could not reach it: " + why + " It bills while it is on your account.";
    // What the machine's own logs said last (hostLogRead), to choose with.
    const h = hostLast;
    $("askfail-why").textContent = h ? "What the machine says: " + h.why : ""; $("askfail-why").hidden = !h;
    $("askfail-log").hidden = !h; $("askfail-log").textContent = h ? h.tail : "";
    let tick = null;
    const done = a => { clearInterval(tick); box.hidden = true; stopAlarm(); res(a); };
    const show = () => {
      if(!after){ $("askfail-auto").textContent = "VastDeck waits for your answer; it bills meanwhile."; return; }
      const left = Math.max(0, after - (Date.now() - t0));
      $("askfail-auto").textContent = "Without an answer, VastDeck destroys it in " + clock(left) + ".";
      if(left <= 0) done("auto");
    };
    $("askfail-retry").onclick = () => done("retry");
    $("askfail-repair").onclick = () => done("repair");
    // Suggested when the logs say the image has no SSH.
    $("askfail-repair").classList.toggle("primary-ish", !!(hostLast && /no SSH programs/.test(hostLast.why)));
    $("askfail-keep").onclick = () => done("keep");
    $("askfail-destroy").onclick = () => done("destroy");
    box.hidden = false; show(); tick = setInterval(show, 1000);
    act("Instance #" + id + " cannot be reached. VastDeck asks whether to keep or destroy it.", "err");
    if($("opt-alarm").checked) ringAlarm("Instance #" + id + " cannot be reached: keep or destroy it?");
  });
}
// ---------------------------------------------------------------- the machine, as Vast sees it
// While a new rental starts, VastDeck reads the machine's logs from Vast every 30
// seconds, as the console's LOG button shows them and without SSH: Vast's own log
// for the instance on its machine (pulling the image, starting the container), and
// once it runs, the instance's own output (its SSH server, the chat app). They are
// shown under Activity with a line on what they mean (hostWhy), and their last lines
// go into the keep-or-destroy question.
const HOSTLOG_MS = 30000;
let hostLog = null, hostLast = null;
function hostLogStart(id){
  hostLogStop(); hostLast = null;
  $("hostlog-w").hidden = false; $("hostlog").textContent = "Asking Vast for the machine's log…"; note("hostlog-why", ""); $("hostlog-when").textContent = "";
  hostLog = {id, busy: null, timer: setInterval(() => hostLogRead(), HOSTLOG_MS)};
  setTimeout(() => hostLogRead(), 8000);
}
function hostLogStop(){ if(hostLog) clearInterval(hostLog.timer); hostLog = null; }
// Reads both logs once (now = wait for a read already going); keeps what it found in hostLast.
async function hostLogRead(now){
  const h = hostLog; if(!h || !inApp) return;
  if(h.busy){ if(now) await h.busy; return; }
  h.busy = (async () => {
    const tail = t => String(t || "").split("\n").filter(Boolean).slice(-40).join("\n");
    const get = daemon => inv("vast_logs", {id: h.id, tail: 80, daemon}).then(tail, e => "(" + msg(e) + ")");
    const running = conn.status === "running";
    const [d, c] = await Promise.all([get(true), running ? get(false) : Promise.resolve("")]);
    if(hostLog !== h) return;
    const text = "== Vast's log for it on the machine ==\n" + (d || "(nothing yet)") + (running ? "\n\n== The instance's own output ==\n" + (c || "(nothing yet)") : "");
    const why = hostWhy(d, c, running);
    hostLast = {why, tail: text.split("\n").slice(-16).join("\n")};
    $("hostlog").textContent = text; $("hostlog").scrollTop = $("hostlog").scrollHeight;
    note("hostlog-why", why, /error|failed|refused|full|cannot/i.test(why) ? "warn" : "");
    $("hostlog-when").textContent = "(read " + new Date().toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}) + ")";
  })().finally(() => { h.busy = null; });
  if(now) await h.busy;
}
// What the logs say, in a line: the last thing that matters in them.
function hostWhy(d, c, running){
  const all = (d || "") + "\n" + (c || ""), lines = all.split("\n").map(l => l.trim()).filter(Boolean);
  const last = re => { for(let i = lines.length - 1; i >= 0; i--) if(re.test(lines[i])) return lines[i].slice(0, 160); return ""; };
  const err = last(/\b(error|failed|fatal|panic|denied|refused|no space|out of memory|oom|cannot|unable)\b/i);
  // Vast's start-up keeps calling ssh in an image that has none: SSH cannot come up.
  if(/ssh: (command )?not found|sshd: (command )?not found/i.test(all)) return "the machine's image has no SSH programs (\"ssh: command not found\"), so SSH cannot come up there. VastDeck installs them at start on new rentals; for this one, press Repair SSH (it is made again on the same machine) or destroy it.";
  if(/no space left/i.test(all)) return "the machine's disk is full: " + last(/no space left/i);
  if(/(address already in use|port is already allocated)/i.test(all)) return "a port it needs is taken on the machine: " + last(/address already in use|port is already allocated/i);
  if(running && /(sshd|ssh server|server listening on .*port 22|Server listening)/i.test(c || "")) return "its SSH server has started" + (err ? "; the last error it printed: " + err : ".");
  if(!running && /(pull|download|extract|waiting|verifying)/i.test(d || "")) return "Vast is still getting the image ready: " + last(/pull|download|extract|waiting|verifying/i);
  if(err) return "it printed an error: " + err;
  if(running && !(c || "").trim()) return "the instance has printed nothing yet, so it may still be starting.";
  return lines.length ? "the last thing it printed: " + lines[lines.length - 1].slice(0, 160) : "Vast has no log for it yet.";
}
function wireAskFail(){
  const sel = $("sel-askfail"); sel.innerHTML = "";
  ASKFAIL_AFTER.forEach(n => { const o = el("option", null, n ? "Destroy it after " + n + " minutes" : "Wait for my answer"); o.value = String(n); sel.appendChild(o); });
  const sync = () => { $("opt-askfail").checked = askFail.on; $("sel-askfail").value = String(askFail.after); $("askfail-row").hidden = !askFail.on; };
  const save = () => { askFail.on = $("opt-askfail").checked; askFail.after = ASKFAIL_AFTER.includes(Number($("sel-askfail").value)) ? Number($("sel-askfail").value) : 15;
    store.set("vd.askfail", askFail); sync(); };
  $("opt-askfail").onchange = save; $("sel-askfail").onchange = save;
  sync();
}
// Prepays the reserved term to a new instance: the amount confirmed on the Rent
// button, sent once. When it does not go through, the instance stays on demand.
async function reserveInstance(id, offer){
  try{ await prepayTo(id, Number(offer.prepay), offer.months); }
  catch(e){
    const m = msg(e);
    if(/^Could not reach/.test(m)) act("VastDeck could not tell whether the prepayment to instance #" + id + " went through (" + m + "). Check the instance on vast.ai before trying again: it may be reserved already.", "err");
    else act("The prepayment did not go through (" + m + "). Instance #" + id + " runs on demand at $" + Number(offer.dph_total || 0).toFixed(3) +
      "/hr: reserve it later with the discount badge on vast.ai's Instances page, or destroy it.", "err");
  }
}
// Prepays `amount` to an instance (sent once) and reports Vast's figures.
async function prepayTo(id, amount, months){
  act("Prepaying $" + amount.toFixed(2) + " to instance #" + id + " for about " + monthsText(months) + " at the host's discount…", "step");
  const r = await inv("vast_prepay", {id, amount}) || {};
  const got = r.months != null ? Number(r.months) : null, off = r.discount != null ? Number(r.discount) : null, was = reservedOf(id);
  reservedSet(id, {paid: Math.round(((was && was.paid) || 0) * 100 + amount * 100) / 100, months: got, off});
  act("Instance #" + id + " is reserved: $" + amount.toFixed(2) + " prepaid" + (got != null ? ", for " + got.toFixed(2) + " months" : "") +
    (off != null ? " at " + (Math.round(off * 1000) / 10) + "% off" : "") + " (Vast's figures).", "good");
  depoAt = 0; renderConn(); refreshDeposit(true);
}
// ---------------------------------------------------------------- Deck: a reserved instance, and fixing one in place
// The deposit of the followed instance (vast_deposit), read at most once a minute.
async function refreshDeposit(force){
  if(!inApp || !conn.id || !hasKey){ depo = null; return; }
  if(!force && depo && depo.id === conn.id && Date.now() - depoAt < 60000) return;
  depoAt = Date.now();
  const id = conn.id;
  try{
    const d = await inv("vast_deposit", {id});
    depo = Object.assign({id}, d || {});
    // Reserved elsewhere (in the Vast console, say): known from here on.
    if(d && Number(d.refundable) > 0 && !reservedOf(id)) reservedSet(id, {paid: null, months: d.months != null ? Number(d.months) : null, off: null});
  }catch(e){}   // extra information only
  renderReserve();
}
// What prepaying for `m` months costs: the price now for that long, less the host's
// discount when it is the first reservation (VastDeck's estimate, as for offers).
function reserveAmount(m){
  const rate = Number(conn.dph) || 0;
  const off = !reservedOf(conn.id) && conn.discountMax > 0 ? Math.min(conn.discountMax, 0.9) * ({1: 0.5, 3: 0.75, 6: 1})[m] : 0;
  return Math.round(rate * (1 - off) * 730 * m * 100) / 100;
}
function renderReserve(){
  const rv = reservedOf(conn.id), d = depo && depo.id === conn.id ? depo : null;
  const on = !!conn.id && (!!rv || (d && Number(d.refundable) > 0));
  $("i-rsv-row").hidden = !on;
  if(on) $("i-rsv").textContent = [d && d.refundable != null ? "$" + Number(d.refundable).toFixed(2) + " back if destroyed now" : rv && rv.paid ? "$" + Number(rv.paid).toFixed(2) + " prepaid" : "",
    d && Number(d.discount) > 0 ? "$" + Number(d.discount).toFixed(2) + " saved so far" : "",
    d && Number(d.months) > 0 ? "term " + Number(d.months).toFixed(1) + " months" : rv && rv.months ? "about " + Number(rv.months).toFixed(1) + " months" : ""].filter(Boolean).join(" · ") || "yes";
  $("rsv").hidden = $("fix").hidden = !conn.id;
  $("rsv-n").textContent = on ? "(reserved)" : "";
  const m = parseInt($("sel-rsv").value, 10) || 1, a = reserveAmount(m), can = !!conn.id && !conn.bid && a >= 1;
  $("btn-rsv").disabled = !can;
  $("btn-rsv").textContent = on ? "Prepay more" : "Reserve";
  $("txt-rsv").textContent = conn.bid ? "An interruptible instance cannot be reserved." : a >= 1 ? "about $" + a.toFixed(2) + (on ? " more" : "") : "Refresh to read its price.";
  // The calculator starts from the followed instance and the term chosen (afresh for another instance).
  if(conn.id){ calcRsv.fill(calcRsvFor !== conn.id); calcRsvFor = conn.id; }
}
async function reserveFollowed(){
  const id = conn.id, m = parseInt($("sel-rsv").value, 10) || 1, amount = reserveAmount(m);
  if(!id) throw "Follow an instance first.";
  if(conn.bid) throw "An interruptible instance cannot be reserved: Vast reserves on-demand instances only.";
  if(!(amount >= 1)) throw "VastDeck does not know this instance's price yet. Press Refresh, then try again.";
  const c = await refreshCredit();
  if(c != null && c < amount) throw "Your Vast credit ($" + c.toFixed(2) + ") does not cover $" + amount.toFixed(2) + ". Add credit in the Vast console (Billing), or choose a shorter time.";
  await prepayTo(id, amount, m);
}
async function readLog(){
  if(!conn.id) throw "Follow an instance first.";
  const box = $("fix-log"); box.hidden = false; box.textContent = "Reading instance #" + conn.id + "'s log…";
  const t = await inv("vast_logs", {id: conn.id, tail: 200, daemon: false});
  box.textContent = t || "The log is empty."; box.scrollTop = box.scrollHeight;
}
// Restarts the followed instance (or makes it fresh from its image) on its machine,
// then reconnects as Provision & launch would.
// Repair SSH: Vast recreates the instance on the same machine (no SSH needed) with
// VastDeck's onstart, whose first part makes SSH work (sshRepair). What was on its
// disk is gone; VastDeck downloads the model again when it runs.
async function repairSsh(id){
  id = id || conn.id;
  if(!id) throw "Follow an instance first.";
  conn.wantTunnel = false; try{ await inv("tunnel_stop"); }catch(e){}
  act("Repairing SSH on instance #" + id + ": Vast makes it again on the same machine, with a start-up that installs and starts an SSH server when the image has none" +
      " (an instance on open-webui's own image moves to VastDeck's build of it, which has SSH)…", "step");
  await inv("vast_update_onstart", {id, onstart: onstartScript(conn.id === id ? conn.tpl : null)});
  conn.status = "recycling"; conn.sshOk = ""; saveConn(); pollTunnel();
  act("Instance #" + id + " is being made again with the SSH repair. VastDeck reconnects when it runs.", "good");
}
async function restartFollowed(fresh){
  const id = conn.id;
  if(!id) throw "Follow an instance first.";
  conn.wantTunnel = false; try{ await inv("tunnel_stop"); }catch(e){}
  await inv("vast_restart", {id, fresh});
  conn.status = fresh ? "recycling" : "rebooting"; conn.sshOk = ""; saveConn(); pollTunnel();
  act(fresh ? "Instance #" + id + " is being made fresh from its image. Its downloaded models are gone; VastDeck downloads the model again when it runs."
            : "Instance #" + id + " is restarting. VastDeck reconnects when it runs again.", "good");
  await nap(10000);   // Vast takes a moment to show it restarting
  await resumeInstance(Object.assign({}, plan));
}
// Waits until Vast reports the instance as running with an SSH address.
// `resume`: the instance was stopped and is being started again.
// How long VastDeck waits: a new rental downloads its image and gets 25 minutes; a
// stopped instance only starts when its GPU is free (Vast: "scheduling" for more
// than 30 seconds means the GPU is taken), so it gets 10 minutes to get past that.
const RENT_MIN = 25, RESUME_MIN = 10;
// An interruptible instance waits while others bid more.
const bidHint = () => conn.bid ? " It is interruptible: while others bid more it waits, so a higher bid (Options) or On-demand starts sooner." : "";
const clock = ms => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");
async function waitRunning(opts){
  const t0 = Date.now(), limit = RENT_MIN * 60000, gpuLimit = RESUME_MIN * 60000;
  let last = "", fails = 0, errSeen = 0, told = false, missing = 0;
  // One line that keeps the time waited and the limit in view.
  const tick = extra => actProgress("Waiting for instance #" + conn.id + " to " + (opts.resume ? "start" : "be ready") + ": " + clock(Date.now() - t0) +
    " of " + clock(opts.resume && !["loading", "running"].includes(conn.status) ? gpuLimit : limit) + (extra ? " · " + extra : ""));
  while(Date.now() - t0 < limit){
    checkCancel();
    let i;
    try{ i = await inv("vast_instance", {id: conn.id}); fails = 0; }
    catch(e){
      // One failed status check must not abandon an instance that is billing.
      if(++fails >= 8) throw "Lost contact with Vast.ai while waiting, 8 tries in a row (" + msg(e) + "). The instance may still be starting: press Provision & launch to continue.";
      tick("Vast.ai did not answer (" + msg(e).slice(0, 80) + "); try " + (fails + 1) + " of 8 in 10 s"); await nap(10000); continue;
    }
    checkCancel();
    if(!i){
      // Right after renting, Vast can take a moment to list the new instance. Only
      // a minute of "not found" in a row means it is really gone.
      if(++missing >= 7){ clearConn(); throw "The instance is no longer on your account (Vast may have cancelled it). Try another offer."; }
      tick("Vast has not listed it yet (check " + missing + " of 7)"); await nap(8000); continue;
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
    const waited = Date.now() - t0, gpuWait = !["loading", "running"].includes(st);
    if(!opts.resume && st === "exited" && waited > 180000) throw "The instance has shown 'exited' for 3 minutes instead of starting." + bidHint() + " Destroy it and try another offer (or press Provision & launch to keep waiting).";
    if(opts.resume && gpuWait){
      if(waited > 60000 && !told){ told = true;
        act("Still waiting for its GPU. A stopped instance starts again only when its GPU is free, and someone else may be renting it now. VastDeck waits " + RESUME_MIN + " minutes in all; Cancel stops waiting.", "dim"); }
      if(waited > gpuLimit) throw "Instance #" + conn.id + " did not start in " + RESUME_MIN + " minutes: Vast is still waiting for its GPU (status " + (st || "unknown") +
        "). Someone else is probably renting that GPU now. Try Start instance again later, or destroy it and rent another.";
    }
    tick("status " + (st || "unknown"));
    await nap(8000);
  }
  throw "The instance was not ready after " + RENT_MIN + " minutes." + bidHint() + " Check it in the Vast console.";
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
  const t0 = Date.now(), TRIES = 30;
  for(let n = 0; n < TRIES; n++){
    checkCancel();
    const a = cands[n % cands.length];
    try{
      const out = await inv("ssh_test", {host: a.host, port: a.port});
      conn.host = a.host; conn.port = a.port; conn.sshOk = a.host + ":" + a.port; saveConn();
      act("SSH works" + (a.kind === "direct" ? " (direct connection)" : a.kind === "relay" ? " (through Vast's relay)" : "") + (out ? ": " + String(out).split("\n").pop() : "") + ".", "good");
      // The first time a started instance answers: ring, when the alarm says so.
      if(conn.id && reachPending[conn.id]){ delete reachPending[conn.id]; if(alarm.on && alarm.when !== "run") ringAlarm("Instance #" + conn.id + " can be reached: SSH works."); }
      return;
    }catch(e){
      err = msg(e); checkCancel(); hintFor(err);
      if(/permission denied/i.test(err) && conn.id && pubkey && !attached){
        attached = true; await attachKey();
        actProgress("This " + dev() + "'s key was not on the instance yet. Added it; trying again (try " + (n + 2) + " of " + TRIES + ")…");
      }else{
        if(/host key verification|identification has changed/i.test(err)){ try{ await inv("ssh_forget", {host: a.host, port: a.port}); }catch(e2){} }
        actProgress("Not reachable yet (" + err.slice(0, 90) + "). Try " + (n + 1) + " of " + TRIES + ", " + clock(Date.now() - t0) + " so far…");
      }
      if(n % cands.length === cands.length - 1) await nap(6000);
    }
  }
  let hint = "";
  if(/permission denied/i.test(err)) hint = conn.id
    ? " The instance does not accept this " + dev() + "'s key."
    : " For an instance rented on vast.ai yourself, save your Vast API key (step 3) and follow it there, so VastDeck adds this " + dev() + "'s key by itself; or Copy public key (step 2) and add it under Keys in the Vast console before you rent.";
  throw "SSH did not come up after " + TRIES + " tries (" + clock(Date.now() - t0) + "): " + err + "." + hint;
}

// ---------------------------------------------------------------- Deck: remote scripts and tunnel
let gpuFit = "", tools = "", ollamaVer = "", modelArch = "";
// A model's own context limit as Ollama reports it (ollama show), by Ollama name. Kept on this device.
function noteModelCtx(v){
  const m = /^(\S+) (\d+)$/.exec(v); if(!m) return;
  const n = parseInt(m[2], 10);
  if(n >= 1024 && modelCtx[m[1]] !== n){ modelCtx[m[1]] = n; store.set("vd.modelctx", modelCtx); render(); }
}
// Runs a script on the instance and waits for its exit code. The script travels
// over the same connection as input, so it is wrapped to keep any command in it
// from reading (and swallowing) the rest of the script.
async function runRemote(id, script){
  const done = waitDone(id);
  try{ await inv("remote_run", {host: conn.host, port: conn.port, script: "{\n" + script + "\n} < /dev/null\n", id}); }
  catch(e){ delete waiters[id]; throw e; }
  const code = await done; checkCancel();
  return code;
}
// The script that gets the instance ready. Each "== ... ==" line is a stage shown
// in Activity; the VASTDECK_* lines are read by the app and not shown.
function prepScript(p){
  const model = p.id;
  if(!/^[A-Za-z0-9_.\/:\-]+$/.test(model)) throw "The model name has unexpected characters.";
  // A model in parts needs room twice: the parts and the joined file, for a while.
  const need = Math.max(0, Math.round((p.need || 0) * (p.m && p.m.split ? 2 : 1))), chat = parseInt(conn.chatPort, 10) || 8080;
  return [
    'MODEL="' + model + '"; NEED=' + need + '; CHAT_FIRST=' + chat,
    'touch ~/.no_auto_tmux 2>/dev/null',
    'echo "== Disk =="; df -h / | tail -1',
    'echo "== GPU =="; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1 | head -4',
    // Where is Ollama listening? (On Vast's own template 11434 is a login proxy.)
    'P=""',
    '[ -n "$OLLAMA_HOST" ] && P="${OLLAMA_HOST##*:}"',
    '[ -z "$P" ] && [ -r /etc/environment ] && P=$(grep -m1 "^OLLAMA_HOST=" /etc/environment | sed "s/.*://; s/[^0-9]//g")',
    'case "$P" in ""|*[!0-9]*) P=$(ss -tlnp 2>/dev/null | grep -i ollama | grep -o ":[0-9]* " | head -1 | tr -d ": ");; esac',
    'P=${P:-11434}',
    // No Ollama at all (a Vast template made for something else): install it, and
    // start it (again with the container, see onstartScript) on 11434, or 21434
    // when 11434 is taken (Vast's login proxy).
    'if ! command -v ollama >/dev/null 2>&1; then',
    '  echo "== Installing Ollama (this template has none; a few minutes) =="',
    '  curl -fsSL https://ollama.com/install.sh | sh > /tmp/ollama-install.log 2>&1',
    '  command -v ollama >/dev/null 2>&1 || { echo "Ollama could not be installed. Last lines:"; tail -n 5 /tmp/ollama-install.log; exit 3; }',
    '  P=11434; ss -tln 2>/dev/null | grep -q ":11434 " && P=21434',
    '  mkdir -p "$HOME/.vastdeck" && echo "$P" > "$HOME/.vastdeck/ollama-added"',
    'fi',
    'if [ -f "$HOME/.vastdeck/ollama-added" ]; then P=$(cat "$HOME/.vastdeck/ollama-added"); pgrep -x ollama >/dev/null 2>&1 || (OLLAMA_HOST=127.0.0.1:$P nohup setsid ollama serve > /var/log/ollama.log 2>&1 < /dev/null &); fi',
    'echo "== Waiting for Ollama on port $P =="',
    // Only a real Ollama answer counts (a login proxy on the port answers too); the
    // template's Ollama can also sit on 21434 behind Vast's proxy on 11434.
    'up(){ curl -sf -m 2 "http://127.0.0.1:$1/api/version" 2>/dev/null | grep -q version; }',
    'ok=""; for i in $(seq 1 90); do for c in $P 21434 11434; do up "$c" && { P=$c; ok=1; break 2; }; done; sleep 2; done',
    'if [ -z "$ok" ]; then echo "Ollama is not answering on port $P."; if [ -r /var/log/openwebui.log ]; then echo "Last lines of the start-up log:"; tail -n 15 /var/log/openwebui.log; fi; exit 3; fi',
    'echo "VASTDECK_OLLAMA_PORT=$P"',
    'export OLLAMA_HOST="127.0.0.1:$P"',
    'echo "VASTDECK_OLLAMA_VERSION=$(ollama --version 2>/dev/null | grep -o "[0-9][0-9.]*" | head -1)"',
    // Is exactly this model (this tag) on the instance? ("name" is "name:latest".)
    'have(){ ollama list 2>/dev/null | awk \'NR>1{print $1}\' | grep -qxF -e "$1" -e "$1:latest"; }',
    // A model that is not there yet and would not fit on the disk is not started:
    // a download that fills the disk fails late and can break the chat app too.
    'if ! have "$MODEL"; then',
    '  FREE=$(df -BG --output=avail "${OLLAMA_MODELS:-$HOME/.ollama}" 2>/dev/null | tail -1 | tr -dc 0-9)',
    '  [ -z "$FREE" ] && FREE=$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc 0-9)',
    '  if [ -n "$FREE" ] && [ "$NEED" -gt 0 ] && [ "$FREE" -lt "$NEED" ]; then echo "Only ${FREE} GB is free on the instance, and the model needs about ${NEED} GB."; exit 5; fi',
    'fi',
    'if have "$MODEL"; then echo "== The model is already on the instance; not downloading it again =="',
    'else',
    'echo "== Downloading the model (large; progress below) =="',
    ...hfFetch(p.m),
    'fi',
    'echo "== Models on the instance =="; ollama list',
    // Tools in a chat app (web search, GitHub, memory) need the model to report
    // tool support; a too-old Ollama loses it.
    'if ollama show "$MODEL" 2>/dev/null | sed -n "/Capabilities/,/^$/p" | grep -qw tools; then echo "VASTDECK_TOOLS=yes"; else echo "VASTDECK_TOOLS=no"; fi',
    // The model's own context limit, for the Deck's Max context.
    'echo "VASTDECK_CTX=$MODEL $(ollama show "$MODEL" 2>/dev/null | awk \'/context length/{print $NF; exit}\')"',
    // Load it now, so the first chat message does not wait for it and a model
    // that does not fit this GPU shows up here instead of in the chat.
    'echo "== Loading the model into the GPU (can take a minute or two) =="',
    'R=$(curl -sS -m 900 "http://127.0.0.1:$P/api/generate" -d "{\\"model\\":\\"$MODEL\\",\\"keep_alive\\":-1}" 2>&1)',
    'case "$R" in *\\"done\\":true*) ;; *) echo "The model did not load: $(printf %s "$R" | head -c 300)"',
    // A model file this Ollama cannot read (a type it does not know yet): code 8.
    // A tensor type it does not know (a fork's own 1-bit type, say): also code 8, as "type:<what>".
    '  case "$R" in *"unsupported tensor"*|*"size overflows"*|*"invalid ggml type"*|*"unknown ggml type"*|*"unknown type"*)',
    '    echo "VASTDECK_ARCH=type"; exit 8;; esac',
    '  case "$R" in *"key not found in model"*|*"unknown model architecture"*|*"unsupported model"*)',
    '    A=$(printf %s "$R" | grep -o "key not found in model: [A-Za-z0-9_]*" | head -1 | sed "s/.*: //")',
    '    echo "VASTDECK_ARCH=${A:-unknown}"; exit 8;; esac',
    '  exit 6;; esac',
    'PS=$(ollama ps 2>/dev/null | sed -n 2p); [ -n "$PS" ] && echo "$PS"',
    'case "$PS" in *"100% GPU"*) echo "VASTDECK_GPU=full";; *CPU*) echo "VASTDECK_GPU=partial";; esac',
  ].concat(helperScript()).concat([
    // The chat UI starts by itself with the container; it can need a few minutes the first time.
    'echo "== Looking for the chat UI =="',
    'C=""; for i in $(seq 1 90); do',
    '  for c in $CHAT_FIRST 8080 3000 7500 17500 18080; do curl -s -m 3 "http://127.0.0.1:$c/" 2>/dev/null | grep -qi "open webui" && { C=$c; break 2; }; done',
    '  [ $((i % 15)) -eq 0 ] && echo "Still waiting for the chat UI ($((i * 2)) s)..."',
    '  sleep 2',
    'done',
    'if [ -z "$C" ]; then for c in $CHAT_FIRST 8080 3000; do curl -s -m 3 -o /dev/null "http://127.0.0.1:$c/" 2>/dev/null && { C=$c; break; }; done; fi',
    'if [ -n "$C" ]; then echo "VASTDECK_CHAT_PORT=$C"; else echo "VASTDECK_CHAT_PORT=none"; if [ -r /var/log/openwebui.log ]; then echo "The chat UI did not start. Last lines of its log:"; tail -n 15 /var/log/openwebui.log; fi; fi',
    // The idle guard on the instance itself: set up, or taken away, as chosen in card 5.
    guardRemoteScript(),
    'echo "VASTDECK_READY"'
  ]).join("\n");
}
// How the model comes onto the instance: `ollama pull`, or a download VastDeck makes
// itself when Ollama cannot: a gated model (the Hugging Face token goes into this one
// script from the program, ssh.rs remote_run; the page never has it and it is not
// written to the instance's disk), or a model only there in parts, joined on the
// instance: gguf-split parts ("-00001-of-00003") with llama.cpp's own llama-gguf-split
// (its release for Linux, fetched once), plain pieces (".part1of4") end to end. Then
// `ollama create` from the file, under the name it would have been pulled by. Code 9:
// no token, or Hugging Face refused it.
const HF_PATH = /^[A-Za-z0-9_.\-]+(\/[A-Za-z0-9_.\-]+)*$/;
function hfFetch(m){
  const pull = ['n=0; until ollama pull "$MODEL"; do n=$((n+1)); if [ "$n" -ge 3 ]; then echo "The download failed 3 times."; exit 4; fi; echo "Download interrupted. Trying again ($n of 2)..."; sleep 5; done'];
  const parts = m && m.split && Array.isArray(m.hfParts) ? m.hfParts : (m && m.hfFile ? [m.hfFile] : []);
  if(!(m && (m.gated || m.split) && /^[A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-]+$/.test(m.hfRepo || "") && parts.length && parts.every(x => HF_PATH.test(x) && !x.includes("..")))) return pull;
  const base = x => x.split("/").pop(), url = x => "https://huggingface.co/" + m.hfRepo + "/resolve/main/" + x;
  const out = [
    'D="${OLLAMA_MODELS:-$HOME/.ollama}/vastdeck-hf"; mkdir -p "$D"',
    m.gated ? "T='@@VASTDECK_HF_TOKEN@@'" : 'T=""',
    m.gated ? 'if [ -z "$T" ]; then echo "This model is gated and VastDeck has no Hugging Face token: add one under Keys for the chat."; exit 9; fi' : ':',
    // One file, resumed after a break (a part already whole answers 416: done), marked
    // done so a later run skips it; the token, when there is one, only as a header on stdin.
    'get(){ [ -f "$D/$2.done" ] && { echo "Already here."; return 0; }; n=0; while :; do',
    '  c=$(if [ -n "$T" ]; then printf "Authorization: Bearer %s\\n" "$T" | curl -L --retry 3 -C - --progress-bar -H @- -w "%{http_code}" -o "$D/$2" "$1"; else curl -L --retry 3 -C - --progress-bar -w "%{http_code}" -o "$D/$2" "$1"; fi)',
    '  case "$c" in 200|206|416) touch "$D/$2.done"; return 0;; 401|403|404) rm -f "$D/$2";; esac',
    '  n=$((n+1)); if [ "$n" -ge 3 ]; then echo "The download failed 3 times (HTTP $c; a refused token or terms not accepted show as 401 or 403)."; exit 9; fi; sleep 5; done; }'
  ];
  parts.forEach((x, i) => { out.push('echo "== Part ' + (i + 1) + ' of ' + parts.length + ' =="'); out.push('get "' + url(x) + '" "' + base(x) + '"'); });
  out.push('unset T');
  if(parts.length === 1) out.push('mv "$D/' + base(parts[0]) + '" "$D/model.gguf"; rm -f "$D/' + base(parts[0]) + '.done"');
  else if(m.split === "raw") out.push('echo "== Joining the parts =="', 'cat ' + parts.map(x => '"$D/' + base(x) + '"').join(" ") + ' > "$D/model.gguf" && rm -f ' + parts.map(x => '"$D/' + base(x) + '" "$D/' + base(x) + '.done"').join(" "));
  else out.push(
    'echo "== Joining the parts (llama.cpp gguf-split) =="',
    'G=$(command -v llama-gguf-split 2>/dev/null); [ -z "$G" ] && G=$(find "$HOME/.vastdeck/llama" -name llama-gguf-split -type f 2>/dev/null | head -1)',
    // llama.cpp's builds are its numbered releases (b12345; its "latest" release has no
    // files): the newest number from GitHub's API, or from the releases page when the
    // API limits this machine, then that build for this CPU.
    'if [ -z "$G" ]; then',
    '  B=$(curl -fsSL "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5" 2>/dev/null | grep -o "\\"tag_name\\": *\\"b[0-9]*\\"" | head -1 | grep -o "b[0-9][0-9]*")',
    '  [ -z "$B" ] && B=$(curl -fsSL https://github.com/ggml-org/llama.cpp/releases 2>/dev/null | grep -o "releases/tag/b[0-9][0-9]*" | head -1 | sed "s#.*/##")',
    '  case "$(uname -m)" in aarch64|arm64) A=arm64;; *) A=x64;; esac',
    '  if [ -n "$B" ]; then mkdir -p "$HOME/.vastdeck/llama" && curl -fsSL "https://github.com/ggml-org/llama.cpp/releases/download/$B/llama-$B-bin-ubuntu-$A.tar.gz" | tar -xz -C "$HOME/.vastdeck/llama"; fi',
    '  G=$(find "$HOME/.vastdeck/llama" -name llama-gguf-split -type f 2>/dev/null | head -1); [ -n "$G" ] && chmod +x "$G"',
    'fi',
    'if [ -z "$G" ]; then echo "llama.cpp\'s tool to join the parts could not be fetched."; exit 4; fi',
    'LD_LIBRARY_PATH="$(dirname "$G"):$LD_LIBRARY_PATH" "$G" --merge "$D/' + base(parts[0]) + '" "$D/model.gguf" || { echo "The parts could not be joined."; exit 4; }',
    'rm -f ' + parts.map(x => '"$D/' + base(x) + '" "$D/' + base(x) + '.done"').join(" "));
  out.push(
    'printf "FROM %s\\n" "$D/model.gguf" > "$D/Modelfile"',
    'echo "== Handing the file to Ollama =="',
    'ollama create "$MODEL" -f "$D/Modelfile" || { echo "Ollama could not take the file."; exit 4; }',
    'rm -f "$D/model.gguf" "$D/Modelfile"');
  return out;
}
// The helper model's part of the preparation (see HELPERS): download it, then make
// VASTDECK_HELPER from it with its context, on the GPU when the GPU still has room
// for it beside the chat model (measured now that the chat model is loaded), else on
// the CPU. Reports VASTDECK_HELPER=gpu, cpu or failed. With no helper chosen, one
// made before stays on the disk, unused.
function helperScript(){
  const h = helperNow();
  if(!h) return [];
  const ctx = helperCtx(), mb = Math.round((h.gb + 1) * 1024 + ctx * 0.11);
  return [
    'echo "== Helper model ' + h.key + ' (titles, tags, summaries) =="',
    'HELPER="' + h.key + '"',
    'if ! have "$HELPER"; then ollama pull "$HELPER" > /tmp/helper-pull.log 2>&1 || { echo "The helper model did not download; the chat model does its work."; tail -n 3 /tmp/helper-pull.log; }; fi',
    'if have "$HELPER"; then',
    '  FREE=$(nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>/dev/null | awk "{s+=\\$1} END{print s+0}")',
    '  NG=""; [ "${FREE:-0}" -lt ' + mb + ' ] && NG="PARAMETER num_gpu 0"',
    '  printf "FROM %s\\nPARAMETER num_ctx ' + ctx + '\\n%s\\n" "$HELPER" "$NG" > /tmp/vastdeck-helper.Modelfile',
    '  if ollama create vastdeck-helper -f /tmp/vastdeck-helper.Modelfile > /tmp/helper-create.log 2>&1; then',
    '    if [ -n "$NG" ]; then echo "The helper runs on the CPU (the GPU has ${FREE} MB free beside the chat model): slower, but the chat model stays in the GPU."; echo "VASTDECK_HELPER=cpu"',
    '    else echo "The helper runs on the GPU beside the chat model."; echo "VASTDECK_HELPER=gpu"; fi',
    '  else echo "The helper model could not be set up: $(tail -n 1 /tmp/helper-create.log)"; echo "VASTDECK_HELPER=failed"; fi',
    'else echo "VASTDECK_HELPER=failed"; fi'
  ];
}
const PREP_FAIL = {
  9: "The gated model could not be downloaded: check the Hugging Face token (Keys for the chat) and that its account accepted the model's terms on its page.",
  3: "Ollama is not running on the instance. An instance rented by hand needs an image that includes Ollama.",
  4: "The model download failed.",
  5: "The model does not fit on the instance's disk. Delete models you no longer use (Models and disk on the instance, below the instance buttons), or rent with a bigger disk.",
  6: "The model did not load on the GPU: Ollama's answer is above (often too large for the GPU's memory with this context).",
  255: "The SSH connection to the instance was lost."
};
async function prepare(p){
  p = p || plan;
  if(!conn.host) throw "No instance address yet.";
  p = await chooseModel(p);
  act("Preparing the instance: downloading and loading " + p.m.name + "…", "step");
  conn.chatFound = true; gpuFit = ""; tools = ""; ollamaVer = ""; modelArch = "";
  let code = await runRemote("prep", prepScript(p));
  // Ollama could not read the model file: a newer Ollama may know its type. One
  // update (as Update Ollama does) and one more try.
  if(code === 8){
    // A file type Ollama does not know (a fork's own, as badQuant names it): this
    // file cannot run; an update is tried once all the same.
    const typ = modelArch === "type", q = badQuant(p.id);
    if(typ) act("Ollama cannot read this file's number type" + (q ? " (" + q + ")" : "") + ": it is not a GPU memory problem. Trying the newest Ollama once…", "err");
    else act("Ollama on the instance" + (ollamaVer ? " (version " + ollamaVer + ")" : "") + " cannot read this model" + (modelArch && modelArch !== "unknown" ? ": its type “" + modelArch + "” is new to it" : "") + ". Updating Ollama and trying again…", "step");
    const u = await runRemote("update", updateScript());
    if(u === 0){ modelArch = ""; code = await runRemote("prep", prepScript(p)); }
    if(code === 8 && (typ || modelArch === "type")) throw "Ollama cannot read " + p.id + ": its number type" + (q ? " " + q : "") + " is not one Ollama runs (a build made for another program)." +
      " Choose a regular size of the model in 1 · Model and GPU (Q4_K_M, IQ4_XS, Q2_K and the like).";
    if(code === 8) throw "Even the newest Ollama cannot read " + p.id + (modelArch && modelArch !== "unknown" ? " (its type “" + modelArch + "” is unknown to it)" : "") +
      ". This model file does not run in Ollama yet: choose another model in 1 · Model and GPU, or use one already on the instance (Models and disk on the instance).";
  }
  // Not enough disk: open the list of models on the instance, to delete some there.
  if(code === 5){ $("mdl").open = true; try{ await readModels(); }catch(e){} }
  if(code !== 0) throw (PREP_FAIL[code] || "The preparation stopped with code " + code + ".") + " Details are above and in the Log tab.";
  if(gpuFit === "partial") act("Note: the model does not fit completely in this GPU's memory, so part of it runs on the CPU and replies will be slow. A bigger GPU (or a smaller model) fixes this.", "err");
  if(tools === "no") act("Note: Ollama on the instance" + (ollamaVer ? " (version " + ollamaVer + ")" : "") + " reports no tool support for this model. Plain chat works. If you use tools in the chat (web search, GitHub, memory) and this model should support them, Ollama is too old: press Update Ollama, then Prepare again.", "dim");
  act("Instance is prepared: the model is downloaded and loaded.", "good");
  if($("mdl").open) await readModels();
}
function healthScript(){
  return [
    'echo "== GPU =="; nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader 2>&1 | head -4',
    'echo "== Disk =="; df -h / | tail -1',
    'P=' + (parseInt(conn.ollamaPort, 10) || 11434) + '; C=' + (parseInt(conn.chatPort, 10) || 8080),
    'echo "== Ollama (port $P) =="; ollama --version 2>&1 | head -1; curl -s -m 4 "http://127.0.0.1:$P/api/version" || echo "not answering"; echo',
    'echo "== Loaded models =="; OLLAMA_HOST="127.0.0.1:$P" ollama ps 2>&1',
    'echo "== Chat UI (port $C) =="; curl -s -m 4 -o /dev/null -w "HTTP %{http_code}\\n" "http://127.0.0.1:$C/" || echo "not answering"'
  ].join("\n");
}
// Brings Ollama on the instance up to date and restarts it (the model file stays).
// This is the block from the runbook that took an instance from 0.11 to 0.40.
function updateScript(){
  return [
    'export DEBIAN_FRONTEND=noninteractive',
    'echo "== Before =="; ollama --version 2>&1 | head -1',
    'echo "== Installing the current Ollama =="',
    'apt-get update -qq && apt-get install -y -qq zstd curl',
    'curl -fsSL https://ollama.com/install.sh | sh || { echo "The Ollama installer failed."; exit 7; }',
    'echo "== Restarting Ollama =="',
    'if supervisorctl status ollama >/dev/null 2>&1; then supervisorctl restart ollama',
    'else',
    // A server started by hand only gets the settings of this shell, so read the
    // ones the instance was rented with (context length, KV cache, port) first.
    '  if [ -r /etc/environment ]; then while IFS= read -r l; do case "$l" in OLLAMA_*=*) k=${l%%=*}; v=${l#*=}; v=${v#\\"}; v=${v%\\"}; export "$k=$v";; esac; done < /etc/environment; fi',
    '  pkill -f "ollama serve"; sleep 2; nohup ollama serve > /tmp/ollama.log 2>&1 & sleep 5',
    'fi',
    'echo "== After =="; ollama --version 2>&1 | head -1'
  ].join("\n");
}
let keeperBusy = false, keeperFails = 0, keeperNext = 0;
// instanceId: the Android tunnel keeper uses it to stop reconnecting to an
// instance that was stopped or destroyed (the desktop ignores it).
const tunnelArgs = (chatPort, apiPort) => ({host: conn.host, port: conn.port, ollamaPort: conn.ollamaPort, chatPort: conn.chatPort,
                                            localChatPort: chatPort, localApiPort: apiPort, lan: lanOn(), instanceId: conn.id || 0});
// Tells what the "other devices" switch came to after the tunnel opened. The
// backend adds the firewall rule first and shares the port only when that worked.
function lanReport(info){
  if(!lanOn()) return;
  const port = info.local_chat;
  if(!info.shared) act("The chat is not shared with your network: " + (info.share_note || "the port could not be opened to the network.") + " It still works on this " + dev() + ". Switch the sharing off and on to try again.", "err");
  else act(info.lan_ip
    ? "Other devices on your network can open the chat at http://" + info.lan_ip + ":" + port + " (it asks for its own login)."
    : "The chat is shared with your network, but this " + dev() + "'s network address could not be found. Look it up in your network settings and add :" + port + ".", "good");
}
// Windows only: takes away the firewall rule that sharing added (asks for permission).
async function removeLanRule(){
  if(os !== "windows") return;
  try{ if(await inv("lan_rule_remove")) act("The Windows Firewall rule for the shared chat port is removed.", "dim"); }
  catch(e){ act(msg(e), "err"); }
}
async function openTunnel(){
  readPorts();
  while(keeperBusy) await sleep(200);
  if(conn.sshOk !== conn.host + ":" + conn.port) await waitSsh();
  act("Opening the tunnel…", "step");
  const info = await inv("tunnel_start", tunnelArgs(conn.localChat, 11434));
  conn.liveChat = info.local_chat; conn.liveApi = info.local_api; conn.shared = !!info.shared; conn.lanIp = info.lan_ip || ""; conn.wantTunnel = true; keeperFails = 0; keeperNext = 0; saveConn();
  lwWslTunnel();   // Open WebUI in WSL2 gets the model there too (presets.js)
  let extra = "";
  if(info.local_chat !== conn.localChat) extra += " Port " + conn.localChat + " is in use on this " + dev() + ", so the chat uses " + info.local_chat + ".";
  if(info.local_api !== 11434) extra += " Port 11434 is in use on this " + dev() + " (another Ollama?), so the model API uses " + info.local_api + ".";
  act("Tunnel open: chat at http://localhost:" + info.local_chat + ", model API at http://localhost:" + info.local_api + "." + extra, "good");
  lanReport(info);
  pollTunnel();
}
const chatUrl = () => "http://localhost:" + chatPortNow();
// Waits until the chat UI answers through the tunnel (so the browser does not open on an error page).
async function waitChat(){
  const port = chatPortNow();
  for(let n = 0; n < 40; n++){
    if(await inv("local_http_ready", {port})) return true;
    actProgress("Waiting for the chat UI to answer…"); await nap(2000);
  }
  return false;
}
async function openChat(){ await inv("open_url", {url: chatUrl()}); }
async function launchChain(p, o){
  if(!(o && o.sshDone)) await waitSsh();
  await prepare(p);
  await openTunnel();
  const end = " When you finish, click Destroy instance here, or it keeps billing.";
  if(!conn.chatFound){
    act("The model is ready and its API is at http://localhost:" + conn.liveApi + ", but no chat UI was found on the instance, so no browser was opened." + end, "err");
    return;
  }
  if(!(await waitChat())) act("The chat UI is slow to answer. Reload the page if it shows an error.", "dim");
  // The chat on this PC follows the rental once Apply presets runs again (presets.js asks).
  try{ await psAskApply(); }catch(e){}
  // The chat on this PC comes first when there is one: the chats stay on this PC.
  const local = $("opt-autochat").checked ? await lwEnsure().catch(() => "") : "";
  if(local){ await inv("open_url", {url: local}); act("Done. The chat on this PC is open in your browser (" + local + "); your chats stay here." + end, "good"); }
  else if($("opt-autochat").checked){ await openChat(); act("Done. The chat is open in your browser (" + chatUrl() + ")." + end, "good"); }
  else act("Done. The chat is ready at " + chatUrl() + " — press Open chat." + end, "good");
  if(alarm.on && alarm.chat !== false) ringAlarm("The chat is ready: " + p.m.name + " is loaded" + (local ? " and the chat on this PC is open." : "."), CHAT_RING_S);
}
// Continues with the instance that is being followed: starts it when stopped,
// waits when it is still starting, then runs the launch steps.
async function resumeInstance(p){
  if(stoppedLike()){
    act("Instance #" + conn.id + " is stopped. Starting it (VastDeck waits up to " + RESUME_MIN + " minutes for its GPU)…", "step");
    await inv("vast_set_state", {id: conn.id, state: "running"});
    conn.intended = "running"; conn.status = "starting"; saveConn();
    try{ await waitRunning({resume:true}); }
    catch(e){
      // Not started (timed out, cancelled or failed): ask Vast to keep it stopped.
      // Otherwise Vast keeps trying, and it would start and bill later, whenever its
      // GPU frees up, with nobody watching.
      if(!["running", "loading"].includes(conn.status)){
        try{
          await inv("vast_set_state", {id: conn.id, state: "stopped"});
          conn.intended = "stopped"; conn.status = "exited"; saveConn(); renderConn();
          act("Asked Vast to keep instance #" + conn.id + " stopped, so it does not start later on its own. Press Start instance to try again.", "dim");
        }catch(e2){ act("Could not ask Vast to keep instance #" + conn.id + " stopped (" + msg(e2) + "). It may still start later and bill: check it in the Vast console.", "err"); }
      }
      throw e;
    }
  }else if(conn.status !== "running" || !conn.host){
    act("Instance #" + conn.id + " is still starting. Waiting for it…", "step");
    await waitRunning({});
  }else act("Instance #" + conn.id + " is running. Continuing with it.", "step");
  await attachKey();
  await launchChain(p);
}
// The whole workflow behind "Provision & launch".
async function provision(){
  const p = Object.assign({}, plan);
  await ensurePc();
  const key = await refreshApi();
  if(!conn.id && conn.host && !key){ act("Using the instance you pasted.", "step"); await launchChain(p); return; }
  if(!key) throw "Save your Vast API key first (step 3), or paste an SSH line in step 4 if you rented by hand.";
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
  const show = up => {
    $("i-tunnel").textContent = tunnelText(up); $("btn-i-tunnel").textContent = up ? "Close tunnel" : "Open tunnel";
    ["btn-i-tunnel","btn-i-chat"].forEach(b => { $(b).disabled = !up && !instUp(); });
  };
  let up = false; try{ up = await inv("tunnel_status"); }catch(e){}
  show(up); tunnelUp = up;
  webSync();
  if(up){ keeperFails = 0; return; }
  if(!conn.wantTunnel || !conn.host || busy || keeperBusy || Date.now() < keeperNext) return;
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
    if(!keeperFails) act("The tunnel dropped. Reconnecting…", "step");
    const info = await inv("tunnel_start", tunnelArgs(chatPortNow(), conn.liveApi || 11434));
    const was = conn.shared;
    conn.liveChat = info.local_chat; conn.liveApi = info.local_api; conn.shared = !!info.shared; conn.lanIp = info.lan_ip || ""; keeperFails = 0; keeperNext = 0; saveConn();
    act("Tunnel is back: chat at http://localhost:" + info.local_chat + ".", "good");
    lwWslTunnel();
    if(lanOn() && !(was && info.shared)) lanReport(info);
  }catch(e){
    // It keeps trying while the instance runs (the chat on this PC needs the model),
    // less often after a few failures: every 20 s, 40 s, then each minute.
    keeperFails++;
    keeperNext = Date.now() + Math.min(60000, 10000 * Math.pow(2, Math.max(0, keeperFails - 4)));
    if(keeperFails === 5) act("The tunnel did not come back after 5 tries (" + msg(e) + "). VastDeck keeps trying each minute while the instance runs; Close tunnel stops it.", "err");
  }finally{
    keeperBusy = false;
    let now = false; try{ now = await inv("tunnel_status"); }catch(e){}
    show(now); tunnelUp = now;
    if(now) webSync();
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
  account = account.filter(i => i.id !== id); reservedSet(id, null);
  clearConn(); renderAccount(); pollTunnel();
  const left = othersBilling();
  act("Instance #" + id + " destroyed. Its billing has stopped." + (left.length ? " Still billing: " + idsText(left) + "." : ""), "good");
}
// Another instance on the account, stopped, started or destroyed without following it.
// These do not wait for the job on the followed one (a long model download, say).
async function onOther(b, name, fn){
  b.parentNode.querySelectorAll("button").forEach(x => { x.disabled = true; });
  try{ await fn(); }
  catch(e){ act(name + " failed: " + msg(e), "err"); toast(msg(e)); hintFor(msg(e)); renderAccount(); }
}
async function setOther(i, state){
  await inv("vast_set_state", {id: i.id, state});
  // The list may have been read again meanwhile: change the entry it holds now.
  Object.assign(account.find(x => x.id === i.id) || i, state === "stopped" ? {status: "stopping", intended: "stopped"} : {status: "starting", intended: "running"});
  renderAccount(); renderConn();
  act(state === "stopped" ? "Instance #" + i.id + " asked to stop. Its disk still bills a little until you destroy it."
                          : "Instance #" + i.id + " asked to start. It bills by the hour again once it runs; press Use to work with it.", "good");
}
async function destroyOther(i){
  await inv("vast_destroy", {id: i.id});
  account = account.filter(x => x.id !== i.id); reservedSet(i.id, null); renderAccount(); renderConn();
  act("Instance #" + i.id + " destroyed. Its billing has stopped.", "good");
}
// ---------------------------------------------------------------- Deck: the chat on the web (Cloudflare)
// cloudflared on this device carries the chat to the web while the tunnel is open:
// on an address of the user's own domain (set up once through the Cloudflare API),
// or on a quick trycloudflare.com link, optionally for listed email addresses only.
// Before it goes on, the chat is asked whether it has a login and its administrator
// already; while it has not, VastDeck waits and tries again on each tunnel check.
const WEB0 = {on:false, mode:"own", emails:"", zone:"", name:"chat"};
const web = Object.assign({}, WEB0, store.get("vd.web", {}));
let cf = {hasToken:false, web:null, run:{active:false}}, cfZones = [], cfBusy = false, webBusy = false;
let tunnelUp = false, webStop = "", webNote = "", webErr = "", webWasOnline = false, cfdReady = false;
// Cloudflare's token page with the two zone permissions filled in. Cloudflare
// Tunnel has no key for these links yet, so it is added by hand (the page says so).
const CF_TOKEN_URL = "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=" +
  encodeURIComponent(JSON.stringify([{key:"zone", type:"read"}, {key:"dns", type:"edit"}])) + "&accountId=*&zoneId=all&name=VastDeck";
function saveWeb(){ store.set("vd.web", web); renderWeb(); }
const zoneName = id => (cfZones.find(z => z.id === id) || {}).name || "";
function renderWeb(){
  seg("seg-web", [{key:"own", name:"Own address", title:"chat.your-domain.com, through your Cloudflare account"},
                  {key:"quick", name:"Quick link", title:"A random trycloudflare.com address, no account needed"}],
      web.mode, k => { web.mode = k; saveWeb(); webErr = ""; webSync(); });
  $("web-own").hidden = web.mode !== "own"; $("web-quick").hidden = web.mode !== "quick";
  const n = cfZones.length;
  dot("dot-cf", cf.web ? "ok" : cf.hasToken ? "wait" : "");
  $("txt-cf").textContent = cf.web ? "Your web address: https://" + cf.web.hostname
    : cf.hasToken ? "Cloudflare token saved (…" + cf.tokenHint + ")" + (n ? ": " + n + " domain" + (n === 1 ? "" : "s") : "")
    : "Cloudflare: no API token saved";
  $("cf-token").hidden = cf.hasToken; $("cf-make-row").hidden = cf.hasToken; $("btn-cf-forget").hidden = !cf.hasToken;
  $("cf-pick").hidden = !cf.hasToken || !!cf.web; $("cf-addr").hidden = !cf.web;
  if(cf.web) $("txt-cf-addr").textContent = "https://" + cf.web.hostname + " leads to the chat on this " + dev() + ".";
  const sel = $("sel-cf-zone");
  if(sel.dataset.sig !== JSON.stringify(cfZones)){
    sel.dataset.sig = JSON.stringify(cfZones); sel.innerHTML = "";
    cfZones.forEach(z => { const o = el("option", null, z.name + (z.status && z.status !== "active" ? " (not active yet)" : "")); o.value = z.id; sel.appendChild(o); });
  }
  if(web.zone && cfZones.some(z => z.id === web.zone)) sel.value = web.zone;
  const host = ($("in-cf-name").value.trim() || "chat").toLowerCase() + "." + (zoneName(sel.value) || "your-domain.com");
  $("txt-cf-pick").textContent = n ? "The chat will be at https://" + host + ". VastDeck makes a tunnel and this name in your Cloudflare account; a name already used there is never touched."
    : "Loading your domains…";
  if(document.activeElement !== $("in-cf-mail")) $("in-cf-mail").value = web.emails;
  $("opt-web").checked = web.on;
  const r = cf.run || {}, live = !!r.active;
  $("web-live").hidden = !live;
  if(live){
    dot("dot-web", r.online ? "ok" : r.error ? "bad" : "wait");
    $("txt-web").textContent = r.online ? "On the web: " + (r.url || "") : r.error ? "Not reachable yet: " + r.error : "Connecting to Cloudflare…";
    $("btn-web-copy").disabled = $("btn-web-open").disabled = !(r.online && r.url);
  }
  $("txt-web-warn").hidden = !webStop; $("txt-web-warn").textContent = webStop;
  $("txt-web-note").hidden = !webNote || !!webStop; $("txt-web-note").textContent = webNote;
}
async function cfRefresh(){
  if(!inApp) return;
  try{ cf = await inv("cf_status"); }catch(e){ return; }
  const r = cf.run || {}, on = !!(r.active && r.online);
  if(on && !webWasOnline){
    const who = r.mode === "quick" ? cfEmailsNow() : [];
    act("The chat is on the web: " + r.url + (who.length ? " (only " + who.join(", ") + " can open it, with a code sent by email)" : "") + ".", "good");
  }
  if(!on && webWasOnline && r.active) act("The web address lost its connection to Cloudflare. It reconnects by itself.", "dim");
  webWasOnline = on;
  renderWeb();
}
const cfEmailsNow = () => web.emails.split(/[\s,;]+/).filter(Boolean);
async function cfZonesLoad(){
  if(!inApp || !cf.hasToken || cf.web) return;
  try{ cfZones = (await inv("cf_zones")).zones || []; if(!cfZones.some(z => z.id === web.zone) && cfZones.length){ web.zone = cfZones[0].id; store.set("vd.web", web); } }
  catch(e){ act("Your domains could not be loaded from Cloudflare: " + msg(e), "err"); }
  renderWeb();
}
// Cloudflare steps run on their own, next to whatever the instance is doing.
async function cfJob(name, fn){
  if(!inApp){ toast("This works inside the VastDeck app."); return; }
  if(cfBusy){ toast("Still working on the web address."); return; }
  cfBusy = true;
  try{ await fn(); }
  catch(e){ act(name + " failed: " + msg(e), "err"); toast(msg(e)); }
  finally{ cfBusy = false; renderWeb(); }
}
// Brings what runs in line with what is wanted. Called on every tunnel check.
async function webSync(){
  if(!inApp || webBusy || cfBusy) return;
  webBusy = true;
  try{
    const r = cf.run || {};
    const ready = web.mode === "quick" || !!cf.web;
    if(!(web.on && ready && conn.wantTunnel)){
      if(r.active){ await inv("cf_stop"); act("The chat is off the web.", "dim"); }
      webStop = ""; webErr = "";
      return;
    }
    if(!tunnelUp) return;   // reconnecting: what runs comes back with the tunnel
    const chk = await inv("cf_check_chat", {port: chatPortNow()});
    if(chk.stop.length){
      if(r.active) await inv("cf_stop");
      const t = chk.stop.join(" ");
      if(t !== webStop) act("The chat is not on the web yet. " + t, "err");
      webStop = t; webNote = "";
      return;
    }
    webStop = ""; webNote = chk.note.join(" ");
    if(os !== "android" && !cfdReady){
      const st = await inv("cloudflared_status");
      if(!st.usable){ act("Getting cloudflared, Cloudflare's tunnel program (once, about 40 MB)…", "step"); await inv("cloudflared_install"); }
      cfdReady = true;
    }
    const res = await inv("cf_start", {mode: web.mode, port: chatPortNow(), emails: web.mode === "quick" ? web.emails : ""});
    if(res.started) act(web.mode === "quick" ? "Making a quick link for the chat…" : "Putting the chat on https://" + cf.web.hostname + "…", "step");
    webErr = "";
  }catch(e){
    const m = msg(e);
    if(m !== webErr) act("The chat could not go on the web: " + m, "err");
    webErr = m;
  }finally{ webBusy = false; await cfRefresh(); }
}
function wireWeb(){
  $("btn-cf-make").onclick = () => inv("open_url", {url: CF_TOKEN_URL}).catch(() => window.open(CF_TOKEN_URL, "_blank"));
  const saveToken = () => cfJob("Save Cloudflare token", async () => {
    const token = $("in-cf").value.trim(); $("in-cf").value = "";
    if(!token) throw "Paste the token first.";
    act("Checking the Cloudflare token…", "step");
    cfZones = (await inv("cf_set_token", {token})).zones || [];
    if(!cfZones.some(z => z.id === web.zone)) web.zone = cfZones[0].id;
    store.set("vd.web", web);
    act("Cloudflare token saved. It can use " + cfZones.map(z => z.name).join(", ") + ".", "good");
    await cfRefresh();
  });
  $("btn-cf-save").onclick = saveToken;
  $("in-cf").addEventListener("keydown", e => { if(e.key === "Enter") saveToken(); });
  confirmClick($("btn-cf-forget"), "Click again to remove", () => cfJob("Remove Cloudflare token", async () => {
    cf = await inv("cf_forget_token"); cfZones = [];
    act("The Cloudflare token is removed from this " + dev() + "." + (cf.web ? " Your web address keeps working; removing or changing it needs a token again." : ""), "dim");
  }));
  $("sel-cf-zone").onchange = () => { web.zone = $("sel-cf-zone").value; saveWeb(); };
  $("in-cf-name").addEventListener("input", () => { if(!tookSecret($("in-cf-name"), "txt-cf-pick")) renderWeb(); });
  $("btn-cf-setup").onclick = () => cfJob("Set up web address", async () => {
    const zone = $("sel-cf-zone").value, name = $("in-cf-name").value.trim();
    if(!zoneName(zone)) throw "Pick one of your domains.";
    web.zone = zone; web.name = name; store.set("vd.web", web);
    act("Setting up https://" + name.toLowerCase() + "." + zoneName(zone) + " in your Cloudflare account…", "step");
    cf = await inv("cf_setup", {zoneId: zone, name, port: chatPortNow()});
    act("https://" + cf.web.hostname + " is set up." + (web.on ? "" : " Switch on “Put the chat on the web” to use it while the tunnel is open."), "good");
    webErr = "";
  }).then(webSync);
  confirmClick($("btn-cf-remove"), "Click again: deletes it in Cloudflare", () => cfJob("Remove web address", async () => {
    const host = cf.web ? cf.web.hostname : "";
    act("Removing " + host + " from your Cloudflare account…", "step");
    cf = await inv("cf_remove");
    act(host + " is removed: its DNS name and tunnel are deleted in Cloudflare.", "good");
    if(!cf.web) await cfZonesLoad();
  }));
  $("in-cf-mail").addEventListener("input", () => { tookSecret($("in-cf-mail"), "txt-cf-mail"); });
  $("in-cf-mail").addEventListener("change", () => { web.emails = $("in-cf-mail").value.trim(); saveWeb(); webErr = ""; webSync(); });
  $("opt-web").onchange = () => {
    web.on = $("opt-web").checked; saveWeb(); webErr = "";
    if(web.on && web.mode === "own" && !cf.web) act("Set up your web address first (save a Cloudflare token, pick the name, press Set up).", "dim");
    else if(web.on && !tunnelUp) act("The chat goes on the web when the tunnel opens.", "dim");
    webSync();
  };
  $("btn-web-copy").onclick = () => { const u = (cf.run || {}).url; if(u){ copy(u); toast("Address copied."); } };
  $("btn-web-open").onclick = () => { const u = (cf.run || {}).url; if(u) inv("open_url", {url: u}).catch(e => toast(msg(e))); };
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
// The SSH-line box exists on both tabs; both feed the same instance state.
function wireSshLine(inputId, noteId){
  $(inputId).addEventListener("input", e => {
    if(tookSecret(e.target, noteId)) return;
    const t = e.target.value, r = parseSshLine(t);
    if(r){
      note(noteId, "Read port " + r.port + " and host " + r.host + ".");
      if(r.host === conn.host && r.port === conn.port) return;
      if(busy){ note(noteId, "Wait for the current step to finish (or press Cancel), then paste the line again.", "warn"); return; }
      conn.wantTunnel = false; inv("tunnel_stop").catch(() => {});
      keepInAccount();
      Object.assign(conn, CONN0, {addrs:[], host: r.host, port: r.port, status:"pasted by hand", ollamaPort:11434, chatPort:8080});
      saveConn(); renderAccount(); forgetHostKeys(); pollTunnel(); autoSync(true);
    }else if(t.trim()) note(noteId, "No port and host found. It should look like: ssh -p 12345 root@ssh4.vast.ai", "warn");
    else note(noteId, "");
  });
}

// ---------------------------------------------------------------- Log tab: fixes and rules
// From help.js. Text that differs per system: the system's own entry, then "unix"
// for everything but Windows, then "other". A page opened outside the app (no system
// known) shows the general text.
function osText(x){
  if(x == null || typeof x !== "object") return x;
  if(x[os] != null) return x[os];
  if(os !== "windows" && x.unix != null) return x.unix;
  return x.other != null ? x.other : "";
}
const forOs = x => !x.os || x.os.includes(os);
// Text with `code` in backticks, as code.
function codeText(node, text){
  String(text).split(/(`[^`]*`)/).forEach(part => {
    if(part.length > 1 && part[0] === "`" && part[part.length - 1] === "`") node.appendChild(el("code", null, part.slice(1, -1)));
    else if(part) node.appendChild(document.createTextNode(part));
  });
  return node;
}
function renderFixes(){
  if(!osReady) return;
  const f = $("in-fix").value.trim().toLowerCase(), box = $("fixes"); box.innerHTML = "";
  FIXES.filter(x => forOs(x) && (!f || (x.err + " " + x.when + " " + osText(x.fix)).toLowerCase().includes(f))).forEach(x => {
    const row = box.appendChild(el("div", "fix")), th = row.appendChild(el("div", "ferr", x.err));
    th.appendChild(el("span", null, x.when)); codeText(row.appendChild(el("div", "ffix")), osText(x.fix));
  });
  if(!box.childNodes.length) box.appendChild(el("p", "hint", "No fix listed for that. Turn on Diagnostic detail above, repeat the step, and save the log."));
}
function wireHelp(){
  $("in-fix").addEventListener("input", renderFixes);
  RULES.forEach(r => $("rules").appendChild(el("li", null, r)));
  renderFixes();
}

// ---------------------------------------------------------------- how the window is drawn
// drawing.rs chooses the way before the window exists (Vulkan, DirectX or the CPU on
// Windows; the GPU or the CPU on Linux). Here the page says which renderer WebGL got,
// shows it on card 2, and lets the person choose another way for the next start.
const DRAW_WAY = {vulkan: "Vulkan", directx: "DirectX", gpu: "the GPU", metal: "Metal", cpu: "the CPU"};
const DRAW_THROUGH = {vulkan: " through Vulkan", directx: " through DirectX", metal: " through Metal", gpu: ""};
const capFirst = t => t.charAt(0).toUpperCase() + t.slice(1);
const DRAW_CHOICE = {vulkan: "Vulkan (GPU)", directx: "DirectX (GPU)", cpu: "CPU only, no GPU"};
let drawSt = null;
function webglRenderer(){
  try{
    const c = document.createElement("canvas"), gl = c.getContext("webgl") || c.getContext("experimental-webgl");
    if(!gl) return "";
    const x = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
  }catch(e){ return ""; }
}
function renderDrawing(){
  const s = drawSt; if(!s) return;
  const r = s.renderer || {}, gpu = r.gpu ? " (" + r.gpu + ")" : "";
  $("draw-line").hidden = false;
  $("txt-draw").textContent = r.kind === "cpu" ? "Window: drawn by the CPU, without the GPU" :
    "Window: drawn by the GPU" + (DRAW_THROUGH[r.kind || s.way] || "") + gpu;
  dot("dot-draw", r.kind === "cpu" && s.way !== "cpu" ? "wait" : "ok");
  const sel = $("sel-draw");
  $("draw-pick").hidden = !(s.choices || []).length;
  if(!sel.options.length) (s.choices || []).forEach(c => {
    const o = el("option", null, c === "auto" ? "Automatic: " + s.auto.map(w => DRAW_WAY[w]).join(", else ") : DRAW_CHOICE[c]);
    o.value = c; sel.appendChild(o); });
  sel.value = s.mode;
  // Lighter drawing (no fades, no big shadows) in Lite, and when the CPU draws.
  if(s.way === "cpu") document.body.classList.add("light");
}
async function drawingInit(){
  if(!inApp) return;
  try{ drawSt = await inv("drawing_report", {renderer: webglRenderer()}); }catch(e){ return; }   // the Android module has none
  renderDrawing();
  if(drawSt.fellBack) note("draw-note", capFirst(DRAW_WAY[drawSt.fellBack.from]) + " did not come up on this " + dev() + ", so VastDeck draws with " +
    DRAW_WAY[drawSt.fellBack.next] + " from the next start.", "warn");
  else if(drawSt.shared) note("draw-note", "Another VastDeck window was open, so this one is drawn the same way. Close both, then open VastDeck to use " +
    DRAW_WAY[drawSt.next] + ".");
}
async function drawingSet(){
  try{
    const r = drawSt && drawSt.renderer;
    drawSt = Object.assign(await inv("drawing_set", {mode: $("sel-draw").value}), {renderer: r});
    renderDrawing();
    note("draw-note", "From the next start: " + DRAW_WAY[drawSt.next] + ". Close VastDeck and open it again to use it.");
  }catch(e){ note("draw-note", msg(e), "warn"); }
}

// ---------------------------------------------------------------- closing the window
// What closing does while VastDeck's instances run: ask (as it comes), or what was
// remembered from the question ("Remember my choice"), changed back in card 5.
const ONQUIT = [["ask", "Ask me"], ["destroy", "Destroy them"], ["stop", "Stop them"], ["leave", "Leave them running"]];
let onQuit = (v => ONQUIT.some(o => o[0] === v) ? v : "ask")(store.get("vd.onquit", "ask"));
function setOnQuit(v){ onQuit = v; store.set("vd.onquit", v); if($("sel-onquit")) $("sel-onquit").value = v; }
function showQuit(){
  const list = ownBilling();
  if(!list.length){ inv("app_quit").catch(() => {}); return; }
  // The remembered choice, without asking; a reserved instance is still asked about
  // before it is destroyed (destroying early costs the discount back and a fee).
  const auto = onQuit !== "ask" && !(onQuit === "destroy" && list.some(i => reservedOf(i.id)));
  const one = list.length === 1, rate = list.reduce((t, i) => t + (Number(i.dph) || 0), 0);
  $("quit-txt").textContent = one
    ? "Instance #" + list[0].id + " is still running" + (rate ? " and costs $" + rate.toFixed(3) + " an hour" : "") + ". It keeps billing after VastDeck closes. What should happen to it?"
    : "Instances " + idsText(list) + " are still running" + (rate ? " and cost $" + rate.toFixed(3) + " an hour together" : "") + ". They keep billing after VastDeck closes. What should happen to them?";
  const rv = list.filter(i => reservedOf(i.id));
  if(rv.length) $("quit-txt").textContent += " " + (rv.length === 1 ? "Instance " + idsText(rv) + " is" : "Instances " + idsText(rv) + " are") +
    " reserved: destroying early takes back the discount plus a 5% fee, and stopping frees the GPU for others.";
  $("quit-destroy").textContent = one ? "Destroy it and quit" : "Destroy them and quit";
  $("quit-stop").textContent = one ? "Stop it and quit" : "Stop them and quit";
  $("quit-leave").textContent = one ? "Quit, leave it running" : "Quit, leave them running";
  $("quit-err").textContent = ""; $("quit-remember").checked = false; $("quit-remember").dispatchEvent(new Event("change")); $("quit").hidden = false;
  if(auto){
    quitRun(onQuit === "leave" ? null : () => endOwn(onQuit), "Doing what you chose to be remembered: " + ONQUIT.find(o => o[0] === onQuit)[1].toLowerCase() + "… (card 5 changes it)");
  }
}
let quitRun = () => {};
// Stops or destroys every instance the close question named.
async function endOwn(how){
  for(const i of ownBilling()){
    if(i === conn) await (how === "destroy" ? destroyInstance() : stopInstance());
    else await (how === "destroy" ? destroyOther(i) : setOther(i, "stopped"));
  }
}
function wireQuit(){
  const run = quitRun = async (fn, say) => {
    $("quit-err").textContent = say || "Working…";
    try{ if(fn){ await cancelJob(); await fn(); } await inv("app_quit"); }
    catch(e){ $("quit-err").textContent = "That did not work: " + msg(e) + " — try again, or close the window once more to quit anyway."; }
  };
  const keep = how => { if($("quit-remember").checked) setOnQuit(how); };
  // Destroying every time from now on is asked once more: the first click with the
  // tick on only arms the button.
  let armed = false;
  const disarm = () => { armed = false; $("quit-destroy").textContent = ownBilling().length > 1 ? "Destroy them and quit" : "Destroy it and quit"; };
  $("quit-remember").onchange = disarm;
  $("quit-destroy").onclick = () => {
    if($("quit-remember").checked && !armed){
      armed = true; $("quit-destroy").textContent = "Sure? Destroy now and every time";
      $("quit-err").textContent = "With the tick on, VastDeck destroys running instances every time you close it, without asking. Click again to confirm, or untick to destroy only this time.";
      return;
    }
    keep("destroy"); run(() => endOwn("destroy"));
  };
  $("quit-stop").onclick = () => { keep("stop"); run(() => endOwn("stop")); };
  $("quit-leave").onclick = () => { keep("leave"); run(null); };
  const sel = $("sel-onquit"); sel.innerHTML = "";
  ONQUIT.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; sel.appendChild(o); });
  sel.value = onQuit; sel.onchange = () => setOnQuit(sel.value);
  // Sent again, so the next close asks again too.
  $("quit-stay").onclick = () => { $("quit").hidden = true; guardOn = null; updateGuard(); };
}

// ---------------------------------------------------------------- wiring
function wireOptions(){
  const fillSel = (id, items) => { const s = $(id); s.innerHTML = ""; items.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; s.appendChild(o); }); };
  fillSel("o-count", [1, 2, 4, 8].map(n => [String(n), String(n)]));
  if(startNotes.length){ store.set("vd.models", custom.models); if(!allModels().some(m => m.key === pick.model)){ pick.model = CAT.models[0].key; savePick(); } note("txt-model", startNotes.join(" "), "warn"); }
  fillSel("o-keep", [["1", "This model"], ["2", "2 models"], ["3", "3 models"]]);
  fillSel("o-files", [["0", "None"], ["10", "10 GB"], ["50", "50 GB"], ["100", "100 GB"], ["250", "250 GB"]]);
  fillSel("o-helper", HELPERS.map(h => [h.key, h.name]));
  fillSel("o-ctx", [["0", "Auto"], ["-1", "Max"]].concat([8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 10240].map(k => [String(k * 1024), kOf(k * 1024)])));
  fillSel("o-build", [["auto", "Auto"], ["q4", "Q4 (smaller, faster)"], ["q8", "Q8 (better answers)"]]);
  fillSel("o-region", Object.keys(REGIONS).map(k => [k, REGIONS[k].name]));
  fillSel("o-sort", [["price", "Cheapest"], ["down", "Fastest download"], ["up", "Fastest upload"], ["reliability", "Most reliable"],
                     ["dlperf", "Fastest GPU (DLPerf)"], ["value", "Best value (DLPerf per $)"], ["flops", "Most TFLOPS"],
                     ["flopsValue", "Most TFLOPS per $"], ["duration", "Longest rental"]]);
  fillSel("o-rent", [["ondemand", "On-demand"], ["bid", "Interruptible (bid)"], ["reserved", "Reserved (prepaid)"]]);
  fillSel("o-bid", [["0", "Lowest that wins"], ["10", "+10%"], ["25", "+25%"], ["50", "+50%"], ["100", "+100%"]]);
  fillSel("o-term", TERMS.map(n => [String(n), monthsText(n)]));
  const read = () => {
    opt.count = parseInt($("o-count").value, 10) || 1;
    opt.keep = parseInt($("o-keep").value, 10) || 1; opt.files = parseInt($("o-files").value, 10) || 0;
    opt.helper = HELPERS.some(h => h.key === $("o-helper").value) ? $("o-helper").value : "";
    opt.ctx = parseInt($("o-ctx").value, 10) || 0;
    if(!$("o-build").disabled) opt.build = $("o-build").value;
    opt.region = REGIONS[$("o-region").value] ? $("o-region").value : "any";
    opt.sort = $("o-sort").value; opt.dc = $("o-dc").checked; opt.modded = $("o-modded").checked;
    opt.rent = RENTS.includes($("o-rent").value) ? $("o-rent").value : "ondemand";
    opt.bid = Math.max(0, parseInt($("o-bid").value, 10) || 0);
    const tm = parseInt($("o-term").value, 10); opt.term = TERMS.includes(tm) ? tm : 1;
    store.set("vd.opt", opt); clearOffers(); render();
  };
  ["o-count","o-keep","o-files","o-helper","o-ctx","o-build","o-region","o-sort","o-dc","o-modded","o-rent","o-bid","o-term"].forEach(id => $(id).addEventListener("change", read));
  // The sliders: the basic ones, then the "More filters" by group.
  R_BASIC.forEach(s => $("o-ranges").appendChild(rangeCtl(s)));
  // Each group folds on its own, so a phone shows four short lines until one is opened.
  const body = $("o-more-body"); let grid = null, sub = null;
  R_MORE.forEach(s => {
    if(s.grp){
      sub = body.appendChild(el("details", "sub")); sub.dataset.grp = s.grp;
      sub.appendChild(el("summary", null, s.grp + " ")).appendChild(el("span", "subn"));
      grid = sub.appendChild(el("div", "ranges")); return;
    }
    if(s.chk){
      const l = el("label", "chk"), c = document.createElement("input"); c.type = "checkbox"; c.id = "f-" + s.chk;
      l.appendChild(c); l.appendChild(document.createTextNode(" " + s.label)); sub.insertBefore(l, grid);
      c.onchange = () => { if(c.checked) opt.more[s.chk] = true; else delete opt.more[s.chk]; store.set("vd.opt", opt); clearOffers(); render(); };
      return;
    }
    grid.appendChild(rangeCtl(s));
  });
  $("btn-opt-reset").onclick = e => { e.preventDefault(); e.stopPropagation(); Object.assign(opt, OPT0, {more:{}}); store.set("vd.opt", opt); clearOffers(); render(); toast("Options are back to their defaults."); };
  // Options open or folded to one line, as left last time.
  const box = $("o-box"); box.open = store.get("vd.optOpen", true) !== false;
  box.addEventListener("toggle", () => store.set("vd.optOpen", box.open));
}
function wire(){
  document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => showTab(b.dataset.tab));
  renderWeb();
  document.querySelectorAll("[data-url]").forEach(b => b.onclick = () =>
    inv("open_url", {url: b.dataset.url}).catch(() => window.open(b.dataset.url, "_blank")));
  wireOptions();

  const saveDefault = () => { savePick(); toast("Saved. VastDeck will start with this choice."); };
  $("btn-save").onclick = saveDefault;
  $("btn-launch").onclick = () => {
    if(!inApp){ toast("Provisioning runs inside the VastDeck app."); return; }
    $("activity").scrollIntoView({block: "nearest"});
    guarded("Provision & launch", provision);
  };
  $("btn-cancel").onclick = () => { if(busy){ act("Cancelling…", "dim"); cancelJob(); } };
  // Show drafts…: kept on this device; the list in view is shown again with it.
  $("opt-showdraft").checked = !!store.get("vd.showdraft", false);
  $("opt-showdraft").onchange = () => { store.set("vd.showdraft", $("opt-showdraft").checked); if(!$("model-results").hidden){ if(lastFiles) showModelFiles(lastFiles); else searchModels(); } };
  $("btn-model-search").onclick = searchModels;
  const ms = $("sel-model-sort"); MODEL_SORTS.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; ms.appendChild(o); }); ms.value = pick.sort;
  ms.onchange = () => { pick.sort = ms.value; store.set("vd.pick", pick); if(!$("model-results").hidden || $("in-model").value.trim()) searchModels(); };
  $("in-model").addEventListener("keydown", e => { if(e.key === "Enter") searchModels(); });
  $("in-model").addEventListener("input", () => { tookSecret($("in-model"), "txt-model"); });
  $("in-gpu-filter").addEventListener("input", renderGpuTree);
  $("btn-gpu-use").onclick = useGpus;
  $("btn-gpu-clear").onclick = () => { gpuChosen.clear(); syncGpuTree(); };

  $("btn-pc-check").onclick = refreshPc;
  $("bk").addEventListener("toggle", () => { if($("bk").open){ note("bk-msg", inApp ? "" : "Backup and restore work inside the VastDeck app."); bkList();
    if(bkLock === "words" && !bkPhrase.length) bkNewWords(); } });
  $("bk-keys").onchange = bkPassRow; $("bk-wsaved").onchange = bkPassRow;
  $("btn-bk-wnew").onclick = bkNewWords;
  $("btn-bk-wcopy").onclick = () => { if(!bkPhrase.length) return; copy(bkPhrase.join(" "));
    toast("The 12 words are copied. Paste them into a password manager or a safe note, then clear your clipboard."); };
  bkPassRow();
  $("btn-bk-save").onclick = bkSave;
  $("btn-bk-file").onclick = () => $("bk-file").click();
  $("bk-file").onchange = bkFile;
  confirmClick($("btn-bk-restore"), () => "Click again: replaces this " + dev() + "'s settings", bkRestore);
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
  wireTpl(); wireAskFail();
  wireSshLine("in-line", "txt-line");

  ["p-ollama","p-chat","p-local"].forEach(id => $(id).addEventListener("change", () => { readPorts(); renderConn(); }));
  wireAlarm();
  $("opt-autochat").checked = store.get("vd.autochat", true);
  $("opt-autochat").onchange = () => store.set("vd.autochat", $("opt-autochat").checked);
  // Sharing the chat with the local network: reopen an open tunnel so the change
  // takes effect at once; otherwise it applies the next time the tunnel opens.
  $("opt-lan").onchange = () => { const on = $("opt-lan").checked; guarded(on ? "Share chat on the network" : "Stop sharing the chat", async () => {
    store.set("vd.lan", on); renderLan();
    if(await inv("tunnel_status")) await openTunnel();
    else act(on ? "The chat will be shared with your network when the tunnel opens." : "The chat is no longer shared with your network.", "dim");
    if(!on) await removeLanRule();
  }).then(ok => { if(!ok) renderLan(); }); };
  $("mdl").addEventListener("toggle", () => { if($("mdl").open && !rmt && conn.host && !busy) checkModels(); });
  $("btn-mdl-check").onclick = checkModels;
  $("btn-i-refresh").onclick = () => guarded("Refresh", async () => { await syncAccount({adopt:true}); await refreshCredit(); pollTunnel(); });
  $("btn-i-prep").onclick = () => guarded("Prepare", async () => { await ensurePc(); await waitSsh(); await prepare(); });
  const viaSsh = async () => { if(conn.sshOk !== conn.host + ":" + conn.port) await waitSsh(); };
  $("btn-i-health").onclick = () => guarded("Health check", async () => {
    await viaSsh(); act("Checking the instance…", "step");
    const code = await runRemote("health", healthScript()); if(code !== 0) act("(exit code " + code + ")", "dim");
  });
  confirmClick($("btn-i-update"), "Click again: restarts Ollama", () => guarded("Update Ollama", async () => {
    await viaSsh(); act("Updating Ollama on the instance. The model file stays; a loaded model is unloaded…", "step");
    const code = await runRemote("update", updateScript());
    if(code !== 0) throw "The update stopped with code " + code + ". Details are above and in the Log tab.";
    act("Ollama is updated and running again. Press Prepare to load the model and check tool support.", "good");
  }));
  $("btn-i-tunnel").onclick = () => guarded("Tunnel", async () => {
    if(await inv("tunnel_status")){ conn.wantTunnel = false; saveConn(); await inv("tunnel_stop"); act("Tunnel closed."); pollTunnel(); }
    else { await openTunnel(); }
  });
  $("btn-i-chat").onclick = () => guarded("Open chat", async () => { if(!(await inv("tunnel_status"))) await openTunnel(); await openChat(); });
  // The chat on this PC (presets.js, lwEnsure): started when needed; the tunnel is
  // opened first, so the model is there when it opens.
  $("btn-i-local").onclick = () => guarded("Open chat on this PC", async () => {
    if(instUp() && !(await inv("tunnel_status"))) await openTunnel();
    act("Opening the chat on this PC…", "step");
    const url = await lwEnsure();
    if(!url) throw "There is no Open WebUI on this PC yet. Presets tab, Open WebUI on this PC: Set it up on this PC.";
    await inv("open_url", {url}); act("The chat on this PC is open in your browser (" + url + "). Your chats stay on this PC.", "good");
  });
  confirmClick($("btn-i-stop"), () => stoppedLike() ? "Click again: billing resumes" : reservedOf(conn.id) ? "Click again: frees its GPU" : "Click again to stop", () => {
    if(stoppedLike()) guarded("Start", () => resumeInstance(Object.assign({}, plan)));
    else preempt("Stop", stopInstance);
  });
  confirmClick($("btn-i-destroy"), () => reservedOf(conn.id) ? "Click again: fee for ending early" : "Click again: deletes it", () => preempt("Destroy", destroyInstance));
  const runCmd = () => { if(tookSecret($("in-cmd"), "txt-cmd")) return; note("txt-cmd", ""); guarded("Command", async () => {
    const c = $("in-cmd").value.trim(); if(!c) return;
    act("$ " + c, "step");
    const code = await runRemote("cmd", c);
    if(code !== 0) act("(exit code " + code + ")", "dim"); $("in-cmd").value = "";
  }); };
  $("btn-cmd").onclick = runCmd;
  $("in-cmd").addEventListener("keydown", e => { if(e.key === "Enter") runCmd(); });
  $("in-cmd").addEventListener("input", () => { tookSecret($("in-cmd"), "txt-cmd"); });
  wireHelp(); wireQuit(); wireWeb();
  $("sel-draw").onchange = drawingSet;
  // The reservation calculators: before renting (Options, from the GPU chosen and the
  // term) and for the followed instance (its price and its host's discount).
  calcOpt = rsvCalc($("calc-opt-body"), () => { const c = gpuCostFrom(curGpu()); return {price: isFinite(c) ? c * plan.n : 0, disc: 40, term: opt.term}; });
  calcRsv = rsvCalc($("calc-rsv"), () => ({price: Number(conn.dph) || 0, disc: conn.discountMax > 0 ? conn.discountMax * 100 : 40, term: parseInt($("sel-rsv").value, 10) || 1}));
  TERMS.forEach(n => { const o = el("option", null, monthsText(n)); o.value = String(n); $("sel-rsv").appendChild(o); });
  $("sel-rsv").onchange = renderReserve;
  confirmClick($("btn-rsv"), () => "Click again: prepays $" + reserveAmount(parseInt($("sel-rsv").value, 10) || 1).toFixed(2), () => guarded("Reserve", reserveFollowed));
  $("btn-fix-log").onclick = () => guarded("Read log", readLog);
  confirmClick($("btn-fix-restart"), "Click again to restart", () => preempt("Restart", () => restartFollowed(false)));
  confirmClick($("btn-fix-ssh"), "Click again: models go", () => preempt("Repair SSH", async () => { await repairSsh(); await nap(10000); await resumeInstance(Object.assign({}, plan)); }));
  confirmClick($("btn-fix-fresh"), "Click again: models go", () => preempt("Start fresh", () => restartFollowed(true)));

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

function showUnsupported(text){
  const bar = el("div", "banner warnbar"); bar.appendChild(el("span", null, text));
  $("advisory-slot").appendChild(bar);
  ["btn-launch","btn-offers","btn-api-save","btn-cf-save","btn-cf-setup","opt-web"].forEach(id => { $(id).disabled = true; });
}
// What on this device is below what Full is made for (CAT.specCheck, per system),
// or null when nothing is. A number the system did not give (0) is not held against it.
function liteAdvice(s){
  const sc = CAT.specCheck || {}, lim = (sc.byOs || {})[s.os + "-" + s.arch] || sc.recommendLiteBelow || {cores: 6, ramGB: 16};
  const low = [];
  if(s.cores > 0 && s.cores < lim.cores) low.push(s.cores + " CPU threads");
  if(s.ram_gb > 0 && s.ram_gb < lim.ramGB) low.push(s.ram_gb + " GB RAM");
  return low.length ? {low, lim} : null;
}
function showAdvisory(a){
  const bar = document.createElement("div"); bar.className = "banner";
  const txt = document.createElement("span"); txt.style.flex = "1";
  txt.appendChild(document.createTextNode("This " + dev() + " (" + a.low.join(", ") + ") runs "));
  txt.appendChild(el("b", null, "VastDeck Lite"));
  txt.appendChild(document.createTextNode(" more smoothly; Full is made for " + a.lim.cores + "+ CPU threads and " + a.lim.ramGB + "+ GB RAM."));
  const get = document.createElement("a"); get.textContent = "Get Lite";
  get.onclick = () => inv("open_url", {url: "https://github.com/Najip/VastDeck/releases"}).catch(() => {});
  const x = document.createElement("span"); x.className = "x"; x.textContent = "Continue"; x.onclick = () => bar.remove();
  bar.appendChild(txt); bar.appendChild(get); bar.appendChild(x);
  $("advisory-slot").appendChild(bar);
}

async function init(){
  // What the old Manual tab kept (its progress, values and view) is not used any more.
  ["vd.guide.view", "vd.guide.done", "vd.guide.pub", "vd.guide.web"].forEach(k => { try{ localStorage.removeItem(k); }catch(e){} });
  psInit(); syncInit(); wire(); render(); renderConn(); setBusyUi();
  if(!inApp) return;
  T.event.listen("vd-log", e => appendLine($("log-out"), e.payload));
  T.event.listen("vd-out", e => {
    const p = e.payload, line = p.line || "";
    const mark = /^VASTDECK_([A-Z_]+)=(.*)$/.exec(line);
    if(mark){
      const k = mark[1], v = mark[2].trim();
      if(k === "OLLAMA_PORT" && parseInt(v, 10) > 0){ conn.ollamaPort = parseInt(v, 10); saveConn(); }
      else if(k === "CHAT_PORT"){ if(v === "none") conn.chatFound = false; else { conn.chatFound = true; conn.chatPort = parseInt(v, 10) || conn.chatPort; } saveConn(); }
      else if(k === "GPU") gpuFit = v;
      else if(k === "TOOLS") tools = v;
      else if(k === "OLLAMA_VERSION") ollamaVer = v;
      else if(k === "ARCH") modelArch = v;
      else if(k === "CTX") noteModelCtx(v);
      else if(k === "GUARD") guardRemoteSeen(v);
      else if(k === "HELPER"){ conn.helper = /^(gpu|cpu|failed)$/.test(v) ? v : ""; saveConn(); }
      else readModelMark(k, v);
      return;
    }
    if(line === "VASTDECK_READY") return;
    if(p.replace) actProgress(line); else act(line, p.err && p.id === "tunnel" ? "err" : "");
    hintFor(line);
  });
  T.event.listen("vd-done", e => { const w = waiters[e.payload.id]; if(w){ delete waiters[e.payload.id]; w(e.payload.code); } });
  T.event.listen("vd-close-asked", showQuit);
  bkReport();
  // Earlier log lines first; a failure here (a refused device) must not stop the rest.
  try{ (await inv("log_get")).forEach(l => appendLine($("log-out"), l)); }catch(e){}
  try{
    const info = await inv("app_info"); os = info.os || ""; osReady = true;
    $("edtag").textContent = info.edition + " edition · v" + info.version;
    if(info.edition === "Lite") document.body.classList.add("light");
    drawingInit();
    renderFixes(); renderLan(); deviceWords();
    // A release build of the Android module only runs on supported kernels.
    if(info.supported === false) showUnsupported(info.unsupported || "VastDeck does not support this device.");
    if (info.edition === "Full") {
      const a = liteAdvice(await inv("detect_specs") || {});
      if(a) showAdvisory(a);
    }
  } catch (e) {
    // Not in the app, or it did not answer: the fixes with their general text.
    if(!osReady){ osReady = true; renderFixes(); }
  }
  // Pick up where the last session left off: this PC, instance status, then the tunnel.
  // Not awaited: a slow or unreachable Vast must not hold up the rest of the start.
  setInterval(pollTunnel, 10000);
  setInterval(tick, 60000);
  refreshPc();
  cfRefresh().then(cfZonesLoad);
  autoSync(true).then(pollTunnel, pollTunnel);
  syncStart();
  recLoad();
}
init();
