// Fake VastDeck backend for UI tests. Runs inside the page before app.js.
(() => {
  const S = window.__SCEN || {};
  // Speed time up 200x so waits of several seconds take milliseconds.
  const K = 200, p0 = performance.now(), d0 = Date.now(), realST = window.setTimeout, realSI = window.setInterval;
  Date.now = () => Math.round(d0 + (performance.now() - p0) * K);
  window.setTimeout = (f, ms, ...a) => realST(f, (ms || 0) / K, ...a);
  window.setInterval = (f, ms, ...a) => realSI(f, Math.max(4, (ms || 0) / K), ...a);

  const listeners = {};
  const emit = (ev, payload) => (listeners[ev] || []).forEach(f => f({payload}));
  const st = window.__FAKE = Object.assign({
    calls: [], hasKey: true, credit: 12.5, instances: [], offersStrict: [], offersLoose: [],
    statusSeq: {}, sshFail: {}, tunnelUp: false, tunnelPorts: {local_api: 11434, local_chat: 8080},
    httpReadyAfter: 0, httpAsked: 0, prepLines: null, prepCode: 0, prepHang: false, opened: [], guard: null, quit: 0,
    scripts: {}, createError: null, nextId: 9001, emit,
    filters: [], searches: [], firewall: [], fwRule: 0, modelHits: [], modelFiles: {}, ollamaLib: {}, gpuNames: [], gpuInfo: {}
  }, S);
  const summary = i => JSON.parse(JSON.stringify(i));
  // What util.rs rental_price adds to an offer for the rental type asked for (the same
  // sums, so the page shows what the real program would).
  const rentPrice = (o, f) => {
    const rent = f.rent || "ondemand", dph = o.dph_total;
    if(rent === "bid"){ const bid = Math.ceil(dph * (1 + (f.bid || 0) / 100) * 1000) / 1000; return Object.assign(o, {rent, bid, rent_dph: bid}); }
    if(rent === "reserved"){
      const m = f.term || 1; if(!(o.discount_max > 0)) return null;
      const off = Math.min(o.discount_max, 0.9) * ({1: 0.5, 3: 0.75, 6: 1})[m], ph = dph * (1 - off);
      return Object.assign(o, {rent, ondemand_dph: dph, off: Math.round(off * 1000) / 1000, months: m, prepay: Math.round(ph * 730 * m * 100) / 100, rent_dph: Math.round(ph * 1e4) / 1e4});
    }
    return Object.assign(o, {rent: "ondemand", rent_dph: dph});
  };
  // Cloudflare: st.cf holds what is saved (token, web) and what runs (run);
  // st.chatCheck is what the chat says about its login (stop / note lists).
  const CF_ZONES = [{id: "bbbb0000000000000000000000000001", name: "example.com", account: "aaaa0000000000000000000000000001", status: "active"},
                    {id: "bbbb0000000000000000000000000002", name: "zeta.org", account: "aaaa0000000000000000000000000001", status: "pending"}];
  const cf = () => (st.cf = st.cf || {});
  const runStatus = () => {
    const r = cf().run; if(!r) return {active: false};
    const online = (r.polls++ >= 1) && !st.cfOffline;
    return {active: true, mode: r.mode, port: r.port, running: true, online, connections: online ? 4 : 0,
            url: r.mode === "quick" ? "https://quiet-river-blue-moon.trycloudflare.com" : "https://" + (cf().web || {}).hostname, error: online ? null : st.cfError || null};
  };
  const bkParse = text => { let d; try{ d = JSON.parse(text); }catch(e){ throw "That file is not a VastDeck backup."; }
    if(!d || d.format !== "vastdeck-backup" || typeof d.settings !== "object") throw "That file is not a VastDeck backup."; return d; };
  const bkInfo = d => ({made: d.made, app: d.app, from: d.from, secrets: !!d.secrets, lock: d.secrets ? (d.lock && d.lock.kind === "words" ? "words" : "passphrase") : "none", settings: Object.keys(d.settings).length});
  // Recovery words (backup.rs): a short stand-in list and the phrases that "check out".
  const WL = ["legal", "winner", "thank", "year", "wave", "sausage", "worth", "useful", "yellow", "letter", "advice", "cage", "absurd", "amount", "doctor", "acoustic", "avoid", "above", "abandon", "about"];
  const PHRASES = ["legal winner thank year wave sausage worth useful legal winner thank yellow", "letter advice cage absurd amount doctor acoustic avoid letter advice cage above"];
  const readWords = t => { const ws = String(t || "").split(/[\s,]+/).filter(Boolean).map(w => w.toLowerCase());
    const out = ws.map(w => WL.includes(w) ? w : (w.length >= 4 && WL.filter(x => x.startsWith(w)).length === 1 ? WL.find(x => x.startsWith(w)) : null));
    const unknown = out.map((w, i) => w ? 0 : i + 1).filter(Boolean);
    if(unknown.length) return {ok: false, unknown, problem: "Word" + (unknown.length > 1 ? "s " : " ") + unknown.join(", ") + (unknown.length > 1 ? " are" : " is") + " not in the word list. Check the spelling (the first 4 letters are enough)."};
    if(out.length !== 12) return {ok: false, unknown: [], problem: "The recovery phrase has 12 words; " + out.length + " were given."};
    return PHRASES.includes(out.join(" ")) ? {ok: true, words: out} : {ok: false, unknown: [], problem: "These words do not belong together: one of them is wrong, or two are swapped."}; };
  const cfStatus = () => ({hasToken: !!cf().token, tokenHint: cf().token ? cf().token.slice(-4) : "", web: cf().web || null, run: runStatus()});
  const tm = () => (st.term = st.term || {});
  const termStatus = () => {
    const t = tm(), win = (st.os || "windows") === "windows", run = t.running;
    // The Android module (termux.rs): a distribution in Termux. t.termux = {installed, distros, allowed}.
    if(st.os === "android"){
      const x = t.termux || {installed: true, distros: ["ubuntu"], allowed: false}, d = x.distros.includes(t.distro) ? t.distro : x.distros[0] || "ubuntu";
      return {place: "termux", places: [], distros: x.distros, distro: d, termux: !!x.installed, allowed: !!x.allowed, running: !!run, port: run ? run.port : null,
              runningIn: run ? "termux" : null, version: ((t.versions || {}).termux || {})[d] || "", startDir: t.startDir || "",
              autostart: !!t.autostart, chat: !!t.chat, added: !!t.added, addedPort: t.added ? t.addedPort : null, addedIn: t.added ? t.addedIn : null};
    }
    const place = !win ? "local" : t.place === "windows" ? "windows" : "wsl";
    return {place, places: win ? ["wsl", "windows"] : [], running: !!run, port: run ? run.port : null, runningIn: run ? run.place : null,
            version: (t.versions || {})[place] || "", distro: place === "wsl" ? t.distro || "" : "", startDir: t.startDir || "",
            autostart: !!t.autostart, chat: !!t.chat, added: !!t.added, addedPort: t.added ? t.addedPort : null, addedIn: t.added ? t.addedIn : null};
  };
  const termStart = () => {
    const t = tm(), s = termStatus();
    if(s.place === "termux" && st.termuxDeaf) throw "Termux did not run it. Termux reads its allow-external-apps setting when it starts: close Termux (Exit in its notification), open it again, and try once more. Closing Termux stops what runs in it, an Open WebUI there too.";
    if(!s.version) throw s.place === "windows" ? "Open Terminal is not installed in Windows: press Set up." : s.place === "termux" ? "Open Terminal is not installed in " + s.distro + ": press Set up." : "Open Terminal is not installed in WSL2: press Set up.";
    t.key = t.key || "vdt_test_key"; t.starts = (t.starts || 0) + 1;
    t.running = {port: st.termPortBusy ? 47219 : 47218, place: s.place}; return termStatus();
  };
  // The chat on this PC (Open WebUI) for presets: st.ow = {port, users: {email: {password, role, name}},
  // admin, web, openai, list (model ids)}. It answers like Open WebUI 0.14 (status and body).
  const owCall = a => {
    const o = st.ow;
    st.owLog = (st.owLog || []).concat([a.method + " " + a.path]);
    if(!o || a.port !== o.port) throw "Nothing answered on port " + a.port + " of this device. Is the chat running there?";
    o.tokens = o.tokens || {}; o.memories = o.memories || []; o.models = o.models || {};
    const r = (status, body) => ({status, body: body === undefined ? null : JSON.parse(JSON.stringify(body))});
    const [p, qs] = a.path.split("?"), q = new URLSearchParams(qs || ""), b = a.body || {};
    const missing = {detail: "We could not find what you're looking for :/"};
    if(a.method === "GET" && p === "/api/config") return r(200, {name: o.name || "Open WebUI", version: "0.14.0"});
    if(a.method === "POST" && p === "/api/v1/auths/signin"){
      const u = o.users[b.email];
      if(!u || u.password !== b.password) return r(400, {detail: "The email or password provided is incorrect."});
      const tok = "tok-" + Object.keys(o.tokens).length; o.tokens[tok] = b.email;
      return r(200, {token: tok, token_type: "Bearer", id: "u-" + b.email, email: b.email, name: u.name, role: u.role});
    }
    const who = o.tokens[a.token]; if(!who) return r(401, {detail: "Not authenticated"});
    const admin = o.users[who].role === "admin", refuse = r(401, {detail: "You do not have permission to access this resource."});
    if(p === "/api/v1/auths/admin/config"){ if(!admin) return refuse;
      if(a.method === "GET") return r(200, o.admin);
      if(Object.keys(o.admin).some(k => !(k in b))) return r(422, {detail: "Field required"});   // the whole object, always
      o.admin = b; return r(200, o.admin); }
    if(a.method === "POST" && p === "/api/v1/retrieval/config/update"){ if(!admin) return refuse; o.web = Object.assign({}, o.web, b.web); return r(200, {web: o.web}); }
    if(a.method === "GET" && p === "/openai/config"){ if(!admin) return refuse; return r(200, o.openai); }
    if(a.method === "POST" && p === "/openai/config/update"){ if(!admin) return refuse;
      if(!("OPENAI_API_BASE_URLS" in b) || !("OPENAI_API_KEYS" in b)) return r(422, {detail: "Field required"});
      o.openai = b; return r(200, o.openai); }
    if(a.method === "GET" && p === "/ollama/config"){ if(!admin) return refuse; return r(200, o.ollama); }
    if(a.method === "POST" && p === "/ollama/config/update"){ if(!admin) return refuse;
      if(!Array.isArray(b.OLLAMA_BASE_URLS) || typeof b.OLLAMA_API_CONFIGS !== "object") return r(422, {detail: "Field required"});
      o.ollama = b; return r(200, o.ollama); }
    if(p === "/api/v1/memories/" || p === "/api/v1/memories/add"){
      if(!o.admin.ENABLE_MEMORIES) return r(404, missing);
      if(a.method === "GET") return r(200, o.memories.filter(m => m.user === who).map(m => ({id: m.id, content: m.content})));
      const c = String(b.content || "").trim(); if(!c) return r(400, {detail: "Memory content cannot be empty"});
      const m = {id: "m" + o.memories.length, user: who, content: c}; o.memories.push(m); return r(200, {id: m.id, content: c});
    }
    // Tool servers ("connectors" in 0.14): admin-only; an MCP one with no access grants
    // is for admins only too, so a model naming it is refused for anyone else.
    if(p === "/api/v1/configs/connectors"){ if(!admin) return refuse;
      o.tools = o.tools || [];
      if(a.method === "GET") return r(200, {TOOL_SERVER_CONNECTIONS: o.tools});
      if(!Array.isArray(b.TOOL_SERVER_CONNECTIONS) || b.TOOL_SERVER_CONNECTIONS.some(c => typeof c.url !== "string" || !("key" in c) || !("config" in c))) return r(422, {detail: "Field required"});
      o.tools = b.TOOL_SERVER_CONNECTIONS; return r(200, {TOOL_SERVER_CONNECTIONS: o.tools}); }
    // Machines (terminals): admin-only. o.termRoute "terminal_servers" answers like Open
    // WebUI 0.12, "none" like one without terminals.
    const mRoute = o.termRoute === "terminal_servers" ? ["/api/v1/configs/terminal_servers", "TERMINAL_SERVER_CONNECTIONS"] :
                   o.termRoute === "none" ? [null, null] : ["/api/v1/configs/machines", "MACHINE_CONNECTIONS"];
    if(p === mRoute[0]){ if(!admin) return refuse;
      if(a.method === "GET") return r(200, {[mRoute[1]]: o.machines || null});
      const l = b[mRoute[1]] || b.MACHINE_CONNECTIONS;
      if(!Array.isArray(l) || l.some(c => typeof c.url !== "string")) return r(422, {detail: "Field required"});
      o.machines = l; return r(200, {[mRoute[1]]: o.machines}); }
    const toolOk = id => (o.ownTools || []).includes(id) ||
      (admin && (o.tools || []).some(c => c.type === "mcp" && c.config && c.config.enable && "server:mcp:" + (c.info || {}).id === id));
    if(a.method === "POST" && (p === "/api/v1/models/create" || p === "/api/v1/models/model/update") && ((b.meta || {}).toolIds || []).some(i => !toolOk(i)))
      return r(400, {detail: "A referenced tool is missing or inaccessible."});
    // The chat settings (compaction among them): admin-only, and written back whole.
    if(p === "/api/v1/chats/config"){ if(!admin) return refuse;
      o.chatcfg = o.chatcfg || {ENABLE_CONTEXT_COMPACTION: false, CONTEXT_COMPACTION_MODEL: "", CONTEXT_COMPACTION_TOKEN_THRESHOLD: 80000, CONTEXT_COMPACTION_TOKEN_CAP: 80000,
                                CONTEXT_COMPACTION_RETENTION_PERCENTAGE: 40, CONTEXT_COMPACTION_PROMPT_TEMPLATE: "", TOOL_SEARCH_DECISIONS_API_KEY: "sk-owui-secret-1234"};
      if(a.method === "GET") return r(200, o.chatcfg);
      if(Object.keys(o.chatcfg).some(k => !(k in b))) return r(422, {detail: "Field required"});
      o.chatcfg = b; return r(200, o.chatcfg); }
    if(p === "/api/v1/tasks/config"){ o.tasks = o.tasks || {TASK_MODEL: "", TASK_MODEL_EXTERNAL: "", ENABLE_TITLE_GENERATION: true}; return r(200, o.tasks); }
    if(p === "/api/v1/tasks/config/update"){ o.tasks = Object.assign({}, a.body); st.tasksSet = (st.tasksSet || 0) + 1; return r(200, o.tasks); }
    if(p === "/api/v1/configs/banners"){
      if(a.method === "GET") return r(200, o.banners || []);
      if(!admin) return refuse;
      if(!Array.isArray(b.banners) || b.banners.some(x => typeof x.id !== "string" || typeof x.content !== "string" || typeof x.timestamp !== "number")) return r(422, {detail: "Field required"});
      o.banners = b.banners; return r(200, o.banners); }
    if(a.method === "GET" && p === "/api/models") return r(200, {data: (o.list || []).map(id => ({id}))});
    if(a.method === "GET" && p === "/api/v1/models/model"){ const m = o.models[q.get("id")]; return m ? r(200, Object.assign({}, m, {write_access: true})) : r(404, missing); }
    if(a.method === "POST" && p === "/api/v1/models/create"){
      if(o.models[b.id]) return r(401, {detail: "Uh-oh! This id is already registered. Please choose another id string."});
      o.models[b.id] = b; return r(200, b); }
    if(a.method === "POST" && p === "/api/v1/models/model/update"){ if(!o.models[b.id]) return r(401, missing); o.models[b.id] = b; return r(200, b); }
    return r(404, {detail: "Not Found"});
  };
  const SK_FIELD = {brave: "BRAVE_SEARCH_API_KEY", tavily: "TAVILY_API_KEY", kagi: "KAGI_SEARCH_API_KEY", serper: "SERPER_API_KEY",
                    serpapi: "SERPAPI_API_KEY", exa: "EXA_API_KEY", searxng: "SEARXNG_QUERY_URL"};
  const SK_NAME = {brave: "Brave Search", tavily: "Tavily", kagi: "Kagi", serper: "Serper", serpapi: "SerpApi", exa: "Exa", searxng: "SearXNG (your own)"};
  const skStatus = () => { const o = {}; Object.entries(st.sk || {}).forEach(([e, v]) => {
    o[e] = {hint: e === "searxng" ? v.key.split("://")[1].split(/[\/?]/)[0].split("@").pop() : v.key.slice(-4)}; }); return o; };
  const ghKind = t => t.startsWith("github_pat_") ? "fine-grained" : t.startsWith("ghp_") ? "classic" : "app";
  const ghStatus = () => { const g = st.gh || {}, t = g.token, si = g.signin;
    const v = t ? {hasToken: true, hint: t.slice(-4), kind: ghKind(t)} : {hasToken: false};
    v.signin = si ? {login: si.login, name: si.name, until: si.until, ends: si.ends} : null;
    v.using = si ? "signin" : t ? "token" : null; v.relay = st.relayOff ? null : 47216; return v; };
  // Cloud sync (cloud.rs): st.cloud = {clientId, connected, account, file: {version, modified, text}}.
  // It lives on through a page reload (taking the cloud's settings starts the page again).
  const cl = () => {
    if(!st._cloudLoaded){ st._cloudLoaded = true; try{ const s = sessionStorage.getItem("fakeCloud"); if(s) st.cloud = JSON.parse(s); }catch(e){} st.cloud = st.cloud || {}; }
    return st.cloud;
  };
  const clSave = x => { try{ sessionStorage.setItem("fakeCloud", JSON.stringify(st.cloud)); }catch(e){} return x; };
  // Keys sync: cl().keys and cl().code are this device's; the cloud file's "secrets" here
  // just names the code they were locked with (the real program encrypts them).
  // cl().keysVersion stands for this device's keys: a test raises it when they change.
  const clStatus = () => ({provider: "gdrive", hasClient: !!cl().clientId, clientId: cl().clientId || null, connected: !!cl().connected, account: cl().connected ? (cl().account || "me@gmail.com") : null,
                           keys: !!(cl().keys && cl().code), hasCode: !!cl().code, keysHash: cl().keys && cl().code ? "k" + (cl().keysVersion || 1) + "." + clHash(cl().code) : null});
  const clHash = s => { let x = 7; for(const c of String(s)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x.toString(16); };
  const CODE_ABC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const codeNorm = c => { const raw = String(c).toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    return raw.length === 25 && [...raw].every(x => CODE_ABC.includes(x)) ? raw.match(/.{5}/g).join("-") : null; };
  const codeNew = () => { cl().made = (cl().made || 0) + 1; return codeNorm(("ABCDEFGHJKMNPQRSTVWXYZ01" + cl().made).slice(-25).padStart(25, "0")); };
  const clNeed = () => { if(!cl().connected) throw "Google Drive is not connected."; if(st.cloudError) throw st.cloudError; };
  const H = {
    cloud_status: () => clSave(clStatus()),
    gdrive_connect: a => {
      if(a.clientId){ if(!/\.apps\.googleusercontent\.com$/.test(a.clientId)) throw "That is not a Google client ID: it ends in .apps.googleusercontent.com (step 5 of the guide)."; cl().clientId = a.clientId; }
      else if(!cl().clientId) throw "Paste the client ID and secret from your Google Cloud project first (step 5 of the guide).";
      if(st.cloudDeny) throw "Access was not allowed in the browser, so Google Drive is not connected.";
      st.opened.push("https://accounts.google.com/o/oauth2/v2/auth?client_id=" + cl().clientId);
      cl().connected = true; return clSave(clStatus());
    },
    gdrive_disconnect: () => { cl().connected = false; return clSave(clStatus()); },
    cloud_keys: a => {
      if(a.on){
        const c = a.code === "new" ? codeNew() : a.code ? codeNorm(a.code) : (cl().code || codeNew());
        if(!c) throw "That is not a sync code: it has 25 letters and digits, in five groups.";
        cl().code = c;
      }
      cl().keys = !!a.on; cl().drop = !a.on; return clSave(clStatus());
    },
    cloud_take_keys: () => { clNeed(); const f = cl().file; const d = f && JSON.parse(f.text);
      if(!d || !d.secrets) return {none: true};
      if(d.secrets.lockedWith !== cl().code){ cl().keys = false; cl().drop = false; delete cl().code; clSave(); return {wrong: true}; }
      cl().keysVersion = d.secrets.keysVersion; cl().takes = (cl().takes || 0) + 1; clSave(); return {restored: ["Vast API key", "SSH key"]}; },
    cloud_code: () => { if(!cl().code) throw "This device has no sync code yet."; return {code: cl().code, link: "http://127.0.0.1:47213/vastdeck-pair?code=" + cl().code}; },
    cloud_pair_wait: () => new Promise((res, rej) => realST(() => {
      if(!st.scanned){ rej("No scan came within 3 minutes. Press Scan to try again, or type the code."); return; }
      cl().code = codeNorm(st.scanned); cl().keys = true; cl().drop = false; res(clSave(clStatus()));
    }, 30)),
    cloud_peek: () => { clNeed(); const f = cl().file; cl().peeks = (cl().peeks || 0) + 1; clSave();
      return f ? {exists: true, version: f.version, modified: f.modified, info: bkInfo(JSON.parse(f.text))} : {exists: false}; },
    cloud_push: a => { clNeed(); const f = cl().file;
      if(f && !a.force && f.version !== a.base) return {exists: true, conflict: true, version: f.version, modified: f.modified, info: bkInfo(JSON.parse(f.text))};
      const n = cl().pushes = (cl().pushes || 0) + 1, made = new Date(Date.UTC(2026, 11, 11, 9, n)).toISOString().replace(/\.\d+Z$/, "Z");
      const doc = {format: "vastdeck-backup", version: 1, made, app: "0.1.0", from: {os: st.os || "windows", arch: "x86_64", edition: st.edition || "Full"}, settings: a.settings};
      if(cl().keys && cl().code) doc.secrets = {lockedWith: cl().code, keysVersion: cl().keysVersion || 1};
      else if(!cl().drop && f && JSON.parse(f.text).secrets) doc.secrets = JSON.parse(f.text).secrets;   // another device's, kept
      cl().drop = false;
      const v = String((f ? +f.version : 0) + 1);
      cl().file = {version: v, modified: made, text: JSON.stringify(doc)}; clSave();
      return {conflict: false, version: v, modified: made}; },
    cloud_pull: () => { clNeed(); const f = cl().file; if(!f) throw "There is nothing in the cloud yet. Sync from a device first.";
      cl().pulls = (cl().pulls || 0) + 1; clSave(); const d = JSON.parse(f.text);
      const keys = !d.secrets ? null : !(cl().keys && cl().code) ? {locked: true} : d.secrets.lockedWith === cl().code ? {restored: ["Vast API key", "SSH key"]} : {wrong: true};
      if(keys && keys.wrong){ cl().keys = false; cl().drop = false; delete cl().code; clSave(); }
      if(keys && keys.restored) cl().keysVersion = d.secrets.keysVersion; clSave();
      return {settings: d.settings, version: f.version, modified: f.modified, info: bkInfo(d), keys}; },
    webui_call: a => owCall(a),
    webui_signin: a => {
      const mine = st.owLogin && st.owLogin.port === a.port && st.owLogin.email === a.email, fromSaved = !a.password;
      const pass = fromSaved ? (mine ? st.owLogin.password : null) : a.password;
      if(pass == null) throw "Enter the password of your Open WebUI account.";
      const r = owCall({port: a.port, method: "POST", path: "/api/v1/auths/signin", token: null, body: {email: a.email, password: pass}});
      const ok = r.status === 200;
      if(ok && a.remember === true) st.owLogin = {port: a.port, email: a.email, password: pass};
      else if(a.remember === false || (fromSaved && !ok)) st.owLogin = null;
      return Object.assign(r, {saved: fromSaved});
    },
    webui_login_saved: () => st.owLogin ? {port: st.owLogin.port, email: st.owLogin.email} : null,
    // VastDeck's Open WebUI on this PC (localchat.rs): st.lw, as status answers it.
    local_webui: a => {
      const L = st.lw = st.lw || {installed: false, running: false, version: null, port: 3000, data: "/home/me/open-webui", hasData: false, wsl: null};
      L.place = L.place || "here"; L.windows = !!L.windows;
      L.here = L.here || {installed: L.installed, hasData: L.hasData, data: L.data};
      L.wslSide = L.windows ? (L.wslSide || {installed: false, hasData: false, data: "/home/me/open-webui (WSL2)"}) : null;
      const cur = () => L.place === "wsl" ? L.wslSide : L.here;
      // The top-level fields are the side in use, as localchat.rs gives them.
      if(L.place === "here"){ L.here.installed = L.installed; L.here.hasData = L.hasData; }
      st.lwCalls = (st.lwCalls || []).concat([a.action]);
      if(a.action === "install"){ (a.target === "wsl" ? L.wslSide : a.target === "here" ? L.here : cur()).installed = true; }
      else if(a.action === "import_wsl"){ if(!L.wsl) throw "No Open WebUI is running in WSL2 right now. Start it there, then try again."; cur().hasData = true; }
      else if(a.action === "start"){ if(!cur().installed) throw "Open WebUI is not installed on this PC yet. Press Set it up first."; L.running = true; L.version = "0.14.0"; L.shared = !!a.lan; L.lanIp = a.lan ? "192.168.1.20" : null; }
      else if(a.action === "stop"){ L.running = false; L.version = null; }
      else if(a.action === "place_wsl" || a.action === "place_windows") L.place = a.action === "place_wsl" ? "wsl" : "here";
      else if(a.action === "to_wsl" || a.action === "to_windows"){
        const to = a.action === "to_wsl" ? "wsl" : "here", dst = to === "wsl" ? L.wslSide : L.here;
        if(!dst.installed) throw "Open WebUI is not installed there yet: set it up there first.";
        if(dst.hasData) throw "It already holds an Open WebUI with its chats, so nothing was copied over it.";
        L.running = false; dst.hasData = cur().hasData; L.place = to; st.lwMoved = (st.lwMoved || []).concat([to]);
      }
      L.installed = cur().installed; L.hasData = cur().hasData; L.data = cur().data;
      return JSON.parse(JSON.stringify(L));
    },
    wsl_model_tunnel: a => { st.wslTunnel = (st.wslTunnel || []).concat([a]); return a.action === "start" ? {port: 11434} : null; },
    hf_key: a => {
      if(a.action === "save"){ if(!/^hf_[A-Za-z0-9_]{17,}$/.test(a.token || "")) throw "That is not a Hugging Face token: it starts with hf_."; st.hfToken = a.token; return {has: true, hint: a.token.slice(-4), name: "me"}; }
      if(a.action === "remove"){ st.hfToken = null; return {has: false, hint: null}; }
      return st.hfToken ? {has: true, hint: st.hfToken.slice(-4)} : {has: false, hint: null};
    },
    webui_chats_backup: a => { st.backedUp = a; return {path: "/home/me/Downloads/OpenWebUI-chats-20261212-061500.json", count: 2}; },
    // How the window is drawn (drawing.rs): st.draw is what the program answers (its
    // way, choices, renderer...); st.drawNext maps a mode to the next start's way.
    drawing_report: a => { if(!st.draw) throw "no such command: drawing_report"; st.drawAsked = a.renderer; return JSON.parse(JSON.stringify(st.draw)); },
    drawing_set: a => {
      if(!st.draw) throw "no such command: drawing_set";
      if(!(st.draw.choices || []).includes(a.mode)) throw "That way of drawing is not offered here.";
      const d = Object.assign({}, st.draw, {mode: a.mode, failed: [], next: (st.drawNext || {})[a.mode] || a.mode});
      delete d.fellBack; delete d.renderer; st.draw = Object.assign({}, st.draw, {mode: a.mode, failed: []}); return d;
    },
    // Context compaction (basics.rs): the chat settings read and written back whole here.
    webui_compaction: a => {
      const g = owCall({port: a.port, method: "GET", path: "/api/v1/chats/config", token: a.token});
      if(g.status === 401 || g.status === 403) throw "Context compaction is set with an admin account in Open WebUI.";
      const c = Object.assign({}, g.body), cap = Math.max(c.CONTEXT_COMPACTION_TOKEN_CAP || 80000, a.threshold);
      Object.assign(c, {ENABLE_CONTEXT_COMPACTION: !!a.on, CONTEXT_COMPACTION_MODEL: a.model, CONTEXT_COMPACTION_RETENTION_PERCENTAGE: a.keep, CONTEXT_COMPACTION_TOKEN_CAP: cap});
      const w = owCall({port: a.port, method: "POST", path: "/api/v1/chats/config", token: a.token, body: c});
      if(w.status !== 200) throw "Open WebUI refused the compaction settings (" + w.status + ").";
      return {on: !!a.on, cap};
    },
    // Search keys (search.rs): st.sk = {engine: {key}}; st.skBad makes the check fail.
    search_status: () => skStatus(),
    search_set_key: a => {
      const k = String(a.key || "").trim(), sk = st.sk = st.sk || {};
      if(!SK_FIELD[a.engine]) throw "VastDeck does not know the search engine “" + a.engine + "”.";
      if(k && a.engine === "searxng" && !/^https?:\/\/\S{4,}$/.test(k)) throw "That is not the address of a SearXNG: it starts with http:// or https://, like https://search.example.com/search.";
      if(k && a.engine !== "searxng" && !/^\S{8,300}$/.test(k)) throw "That is not a " + SK_NAME[a.engine] + " key: paste it whole, without spaces.";
      if(k) sk[a.engine] = {key: k}; else delete sk[a.engine];
      return skStatus();
    },
    search_check: a => {
      if(!((st.sk || {})[a.engine] || {}).key) throw "Save a " + SK_NAME[a.engine] + " key first.";
      if(st.skBad) throw SK_NAME[a.engine] + " does not take this key (401): check it, and that it is still active.";
      return {ok: true, results: 1};
    },
    webui_search: a => {
      const k = ((st.sk || {})[a.engine] || {}).key; if(!k) return {set: false};
      const w = owCall({port: a.port, method: "POST", path: "/api/v1/retrieval/config/update", token: a.token, body: {web: {[SK_FIELD[a.engine]]: k}}});
      if(w.status === 401 || w.status === 403) throw "Setting the search key needs an admin account in Open WebUI.";
      return {set: true};
    },
    // GitHub (github.rs): st.gh = {token}; st.ghCheck replaces the check's answer.
    github_status: () => ghStatus(),
    github_set_token: a => {
      const t = String(a.token || "").trim(); st.gh = st.gh || {};
      if(t && !(/^(github_pat_|ghp_|gho_|ghu_)[A-Za-z0-9_]+$/.test(t) && t.length <= 255)) throw "That is not a GitHub token: a fine-grained one starts with github_pat_, a classic one with ghp_.";
      if(t) st.gh.token = t; else delete st.gh.token;
      return ghStatus();
    },
    // Signing in with a code (ghapp.rs): st.ghApprove / st.ghDeny say what happens on
    // GitHub's page; st.gh.signin is the kept sign-in.
    github_signin_start: a => {
      if(!/^Iv[0-9A-Za-z.]{4,38}$/.test(a.client || "")) throw "Sign-in with a code is not set up in this VastDeck yet (its GitHub App has no client ID). Paste a token instead.";
      if(st.ghFlowOff) throw "Sign-in with a code is switched off for VastDeck's GitHub App (Enable Device Flow, in the App's settings on GitHub).";
      st.gh = st.gh || {}; st.gh.device = {client: a.client, n: (st.gh.n = (st.gh.n || 0) + 1)};
      return {code: "WDJB-MJHT", url: "https://github.com/login/device", expires: 900};
    },
    github_signin_wait: () => new Promise((res, rej) => {
      const g = st.gh = st.gh || {}; if(!g.device) return rej("No sign-in is waiting. Press Sign in to GitHub.");
      const mine = g.device.n, t0 = performance.now();
      const look = () => {
        if(!g.device || g.device.n !== mine) return rej("Sign-in cancelled.");
        if(st.ghDeny){ delete g.device; return rej("The sign-in was cancelled on GitHub."); }
        if(st.ghApprove){ const now = Math.floor(Date.now() / 1000);
          g.signin = {login: "octo-me", name: "Octo Me", until: now + 28800, ends: now + 15897600}; delete g.device; return res(ghStatus()); }
        if(performance.now() - t0 > 5000){ delete g.device; return rej("The code ran out before it was entered. Press Sign in to GitHub for a new one."); }
        realST(look, 20);
      };
      realST(look, 20);
    }),
    github_signin_cancel: () => { delete (st.gh || {}).device; return ghStatus(); },
    github_renew: () => { const g = st.gh || {}; if(!g.signin) throw "Nobody is signed in to GitHub here.";
      g.renews = (g.renews || 0) + 1; g.signin.until = Math.floor(Date.now() / 1000) + 28800 + g.renews; return ghStatus(); },
    github_signout: () => { delete (st.gh || {}).signin; return ghStatus(); },
    github_check: a => {
      const g = st.gh || {}, t = g.token;
      if(!g.signin && !t) throw "Sign in to GitHub or paste a token first.";
      if(st.ghRevoked) throw "GitHub does not accept this token: it was revoked, it has expired, or it was pasted wrong.";
      const mcp = {ok: true, server: "github-mcp-server", version: "1.0.4", tools: a.readonly ? 38 : 91};
      if(g.signin) return {login: "octo-me", name: "Octo Me", kind: "signin", expires: null, scopes: [], writes: [], mcp, signin: ghStatus().signin,
                           installs: st.ghInstalls === undefined ? [{account: "octo-me", all: false, count: 2, repos: ["octo-me/one", "octo-me/two"]}] : st.ghInstalls};
      return Object.assign({login: "octo-me", name: "Octo Me", kind: ghKind(t), expires: "2027-03-01 00:00:00 UTC", scopes: [], writes: [], mcp}, st.ghCheck || {});
    },
    // Add-ons (addons.rs): st.ow.addons = {filter: {on, keep, old, version}, limit}; st.ow.tools holds
    // the connections. st.adFail makes the filter fail; st.reva = {tools} is a Ghidra with ReVa.
    webui_addons: a => {
      const g = owCall({port: a.port, method: "GET", path: "/api/v1/configs/connectors", token: a.token});
      if(g.status === 401 || g.status === 403) throw "Adding a filter needs an admin account in Open WebUI.";
      const ad = (st.ow.addons = st.ow.addons || {limit: 100000}), had = ad.filter;
      let filter = null, filterError = null;
      if(st.adFail) filterError = "Open WebUI refused the filter (400: boom).";
      else if(a.trim){ filter = !had ? "created" : !had.on ? "on" : "same"; ad.filter = {on: true, keep: a.keep, old: a.old}; }
      else{ filter = had && had.on ? "off" : "absent"; if(had) had.on = false; }
      const changed = a.limit > 0 && ad.limit !== a.limit; if(changed) ad.limit = a.limit;
      return {filter, filterError, limit: changed ? a.limit : null, limitError: null};
    },
    webui_ghidra: a => {
      if(a.on && a.gport === a.port) throw "Ghidra's port cannot be " + a.port + ": that is Open WebUI's. In Ghidra, set ReVa's Server Port to another one (Edit > Tool Options > ReVa Server Options) and type it here.";
      const path = "/api/v1/configs/connectors", g = owCall({port: a.port, method: "GET", path, token: a.token});
      if(g.status === 401 || g.status === 403) throw "Adding Ghidra needs an admin account in Open WebUI.";
      const all = g.body.TOOL_SERVER_CONNECTIONS, list = all.filter(c => (c.info || {}).id !== "vastdeck-ghidra"), tool = "server:mcp:vastdeck-ghidra";
      const url = "http://127.0.0.1:" + a.gport + "/mcp/message";
      if(!a.on && list.length === all.length) return {on: false, changed: false, tool};
      if(a.on && all.some(c => (c.info || {}).id === "vastdeck-ghidra" && c.url === url)) return {on: true, changed: false, tool};
      if(a.on) list.push({url, path: "", type: "mcp", auth_type: "none", key: "", headers: null, config: {enable: true}, info: {id: "vastdeck-ghidra", name: "Ghidra", description: "Set by VastDeck."}});
      owCall({port: a.port, method: "POST", path, token: a.token, body: {TOOL_SERVER_CONNECTIONS: list}});
      return {on: !!a.on, changed: true, tool};
    },
    ghidra_check: a => new Promise((res, rej) => realST(() => {
      if(st.reva && (st.reva.port || 8080) === a.gport) return res({ok: true, server: "ReVa", version: "7.3.2", tools: st.reva.tools});
      if(a.gport === 3000) return rej("Port 3000 answers, but not as ReVa does (404). Another program may use that port (Open WebUI often uses 8080): set ReVa's Server Port in Ghidra to a free one and type it here.");
      rej("Nothing answers on port " + a.gport + " of this device. Open Ghidra with a project, switch the ReVa plugins on (File > Configure, in the project window and in the Code Browser), and check ReVa's Server Port.");
    }, 20)),
    webui_github: a => {
      const kept = st.gh || {}, relay = !st.relayOff, has = !!(kept.signin || kept.token);
      if(a.on && !has) throw "Sign in to GitHub or paste a token first (Keys for the chat, in Presets).";
      const gh = a.on ? (relay ? "vdr_test_key" : kept.token) : null;
      if(a.on && !gh) throw "On the phone, GitHub's tools in the chat need a pasted token (Keys for the chat, in Presets).";
      const path = "/api/v1/configs/connectors", g = owCall({port: a.port, method: "GET", path, token: a.token});
      if(g.status === 401 || g.status === 403) throw "Adding GitHub needs an admin account in Open WebUI.";
      const list = g.body.TOOL_SERVER_CONNECTIONS.filter(c => (c.info || {}).id !== "vastdeck-github");
      if(!gh && list.length === g.body.TOOL_SERVER_CONNECTIONS.length) return {on: false, changed: false, tool: "server:mcp:vastdeck-github"};
      if(gh){
        // The desktop: VastDeck's relay with its own key; the relay adds the token and these choices.
        const headers = {}; if(a.readonly) headers["X-MCP-Readonly"] = "true"; if(a.toolsets.length) headers["X-MCP-Toolsets"] = a.toolsets.join(",");
        if(relay) st.ghRelay = {readonly: !!a.readonly, toolsets: a.toolsets.slice()};
        list.push({url: relay ? "http://127.0.0.1:47216/mcp" : "https://api.githubcopilot.com/mcp/", path: "", type: "mcp", auth_type: "bearer", key: gh,
                   headers: relay || !Object.keys(headers).length ? null : headers, config: {enable: true}, info: {id: "vastdeck-github", name: "GitHub", description: "Set by VastDeck."}});
      }
      const w = owCall({port: a.port, method: "POST", path, token: a.token, body: {TOOL_SERVER_CONNECTIONS: list}});
      if(w.status !== 200) throw "Open WebUI refused the tool servers (" + w.status + ").";
      return {on: !!a.on, changed: true, relay: !!(gh && relay), tool: "server:mcp:vastdeck-github"};
    },
    // The terminal for the chat (terminal.rs): st.term = {place, versions: {wsl, windows,
    // local}, distro, running: {port, place}, startDir, autostart, chat, added, addedPort,
    // key}. st.termFail makes Set up fail with that text; st.termPortBusy moves the port.
    terminal_status: () => termStatus(),
    terminal_settings: a => {
      const t = tm(), d = String(a.startDir || "").trim();
      if(!(d === "" || d === "~" || (/^~\/[A-Za-z0-9._\/-]{1,200}$/.test(d) && d.slice(2).split("/").every(x => x && x !== "." && x !== ".."))))
        throw "The folder to start in is ~ or a folder in it, like ~/projects.";
      if(a.place != null && (st.os || "windows") === "windows"){ if(!["wsl", "windows"].includes(a.place)) throw "The terminal runs in WSL2 or in Windows."; t.place = a.place; }
      const dWas = termStatus().distro;
      if(a.distro != null && st.os === "android") t.distro = a.distro;
      Object.assign(t, {startDir: d, autostart: !!a.autostart, chat: !!a.chat});
      if(t.running && (t.running.place !== termStatus().place || termStatus().distro !== dWas)) delete t.running;
      return termStatus();
    },
    terminal_install: () => new Promise((res, rej) => realST(() => {
      if(st.termFail) return rej(st.termFail);
      const t = tm(), s = termStatus();
      if(s.place === "termux"){ t.versions = Object.assign({}, t.versions); t.versions.termux = Object.assign({}, t.versions.termux, {[s.distro]: "0.19.1"});
        t.termux = Object.assign({installed: true, distros: ["ubuntu"]}, t.termux, {allowed: true}); }
      else{ t.versions = Object.assign({}, t.versions, {[s.place]: "0.19.1"}); if(s.place === "wsl") t.distro = "Ubuntu"; }
      t.installs = (t.installs || 0) + 1;
      res({version: "0.19.1", out: "== Installing Open Terminal ==\nResolved 41 packages in 1.2s\nInstalled 2 executables: open-terminal, owui", status: termStatus()});
    }, 30)),
    terminal_start: () => termStart(),
    // Tools for the terminal (devtools.rs): st.tools = {<place>: {<pack>: true}} is what is
    // there. st.toolsMissing = packages that will not install (their pack stays absent),
    // st.toolsSudo makes apt ask for a password, st.toolsNeed says the manager is missing.
    terminal_tools: a => new Promise((res, rej) => realST(() => {
      const s = termStatus(), mgr = s.place === "windows" ? "winget" : st.os === "macos" ? "Homebrew" : "apt";
      const all = [["build", "Compilers and build tools", "build", 1, 0, "git, make, cmake, pkg-config and a C/C++ compiler", ["cmake"]],
                   ["python", "Python", "build", 1, 0, "python3, pip, venv and pipx", ["python3"]], ["node", "Node.js", "build", 1, 0, "node and npm", ["nodejs"]],
                   ["cli", "Everyday tools", "build", 1, 0, "curl, wget, unzip, jq, ripgrep, tree", ["jq"]], ["java", "Java (JDK)", "build", 0, 0, "a JDK", ["default-jdk-headless"]],
                   ["rust", "Rust", "build", 0, 0, "rustc and cargo (Windows: rustup)", ["rustc"]], ["go", "Go", "build", 0, 0, "the Go compiler and tools", ["golang-go"]],
                   ["opencode", "OpenCode", "agent", 1, 0, "the open-source coding agent for the terminal", ["opencode"]],
                   ["re-core", "Disassemble and debug", "re", 1, 0, "radare2, binutils, gdb", ["radare2"]], ["re-firmware", "Firmware and packers", "re", 1, 0, "binwalk and UPX", ["binwalk"]],
                   ["re-android", "Android apps", "re", 1, 0, "apktool, jadx and adb", ["apktool", "jadx"]], ["re-python", "Python reversing libraries", "re", 1, 0, "capstone, pwntools and more", ["pwntools"]],
                   ["ghidra", "Ghidra", "re", 0, 1, "the NSA's reverse engineering suite", ["ghidra"]],
                   ["ghidra-mcp", "Ghidra bridge (ReVa)", "re", 0, 0, "the ReVa extension for Ghidra", ["ghidra-mcp"]]]
        .filter(p => mgr === "winget" ? !["re-core", "re-firmware", "re-android"].includes(p[0]) : mgr === "Homebrew" ? p[0] !== "java" : true);
      const tl = (st.tools = st.tools || {}), have = (tl[s.place] = tl[s.place] || {});
      const ocs = (st.opencode = st.opencode || {});
      const listed = () => ({packs: all.map(p => ({id: p[0], name: p[1], group: p[2], rec: !!p[3], big: !!p[4], about: p[5], have: !!have[p[0]]})), manager: mgr, place: s.place,
        opencode: {plugins: [["@tarquinen/opencode-dcp", "Dynamic context pruning", true], ["opencode-pty", "Background terminals", false], ["oh-my-opencode", "oh-my-opencode", false]]
          .map(p => ({id: p[0], name: p[1], about: "about " + p[1], on: ocs.plugins ? ocs.plugins.includes(p[0]) : p[2]})), model: (ocs.model || {})[s.place] || null}});
      st.toolCalls = (st.toolCalls || []).concat([[a.action, (a.ids || []).slice()]]);
      if(a.action === "list") return res(listed());
      if(a.action === "update") a = Object.assign({}, a, {action: "install", update: true});
      if(a.action === "install" && !(a.ids || []).length) return rej("Tick at least one pack.");
      if(st.toolsNeed) return rej("The tools are installed with " + mgr + ", which is not there: it needs " + st.toolsNeed + ".");
      let missing = [], ok = [], restarted = false;
      if(a.action === "install"){
        if(st.toolsSudo) return rej("Installing needs your password for sudo, which VastDeck cannot type. Run this in your own terminal, then press Check:\nsudo apt-get install -y " + a.ids.map(i => all.find(p => p[0] === i)[6].join(" ")).join(" "));
        a.ids.forEach(i => { const p = all.find(x => x[0] === i), bad = p[6].filter(x => (st.toolsMissing || []).includes(x)); missing = missing.concat(bad); ok.push(i); if(!bad.length){ if(!have[i] && tm().running) restarted = true; have[i] = true; } });
        if(restarted) tm().starts = (tm().starts || 0) + 1;
      }
      res(Object.assign(listed(), {ok, missing, notes: [], restarted, status: termStatus()}));
    }, 30)),
    terminal_stop: () => { delete tm().running; return termStatus(); },
    // OpenCode's config (devtools.rs): st.opencode = {plugins, model: {<place>: id}, calls}.
    // st.ocConfig answers another outcome than "new"; st.ocReach: the model answers.
    terminal_opencode: a => new Promise((res, rej) => realST(() => {
      const s = termStatus(), o = (st.opencode = st.opencode || {}), how = st.ocConfig || (o.calls ? "merged" : "new");
      if(!/^[A-Za-z0-9._:\/@-]{1,200}$/.test(a.model || "")) return rej("Choose a model on the Deck first.");
      o.calls = (o.calls || []).concat([a]); o.plugins = a.plugins.slice();
      if(how === "new" || how === "merged") o.model = Object.assign({}, o.model, {[s.place]: a.model});
      // WSL2: VastDeck listens on Windows' address there (st.wslShared: a mirrored network, 127.0.0.1 works).
      const host = s.place === "wsl" && !st.wslShared ? "172.25.208.1" : "127.0.0.1";
      res({config: how, reach: !!st.ocReach, place: s.place, model: a.model, port: a.port, host, bridge: host !== "127.0.0.1"});
    }, 20)),
    webui_terminal: a => {
      const t = tm(), place = termStatus().place;
      const names = {wsl: "This PC (WSL2)", windows: "This PC (Windows)", local: st.os === "macos" ? "This Mac" : "This computer", termux: "This phone (" + (termStatus().distro || "").replace(/^./, c => c.toUpperCase()) + " in Termux)"};
      let path = "/api/v1/configs/machines", name = "MACHINE_CONNECTIONS", g = owCall({port: a.port, method: "GET", path, token: a.token});
      if(g.status === 404){ path = "/api/v1/configs/terminal_servers"; name = "TERMINAL_SERVER_CONNECTIONS"; g = owCall({port: a.port, method: "GET", path, token: a.token}); }
      if(g.status === 401 || g.status === 403) throw "Adding the terminal needs an admin account in Open WebUI.";
      if(g.status === 404){ if(a.on) throw "This Open WebUI has no Open Terminal support. Update Open WebUI."; t.added = false; t.addedPort = null; return {on: false, changed: false}; }
      // Started only once Open WebUI can take it.
      if(a.on && !(t.running && t.running.place === place)) termStart();
      const had = (g.body[name] || []), list = had.filter(c => c.id !== "vastdeck-terminal"), mine = had.find(c => c.id === "vastdeck-terminal");
      const conn = a.on ? {id: "vastdeck-terminal", name: names[place], enabled: true, url: "http://127.0.0.1:" + t.running.port, path: "/openapi.json", key: t.key, auth_type: "bearer"} : null;
      const changed = conn ? JSON.stringify(mine) !== JSON.stringify(conn) : !!mine;
      if(conn) list.push(conn);
      if(changed){ const w = owCall({port: a.port, method: "POST", path, token: a.token, body: {[name]: list}}); if(w.status !== 200) throw "Open WebUI refused the machines (" + w.status + ")."; }
      t.added = !!a.on; t.addedPort = a.on ? t.running.port : null; t.addedIn = a.on ? place : null;
      return {on: !!a.on, changed, name: names[place], port: a.on ? t.running.port : null};
    },
    // Presets files: st.presetFiles is the Downloads folder.
    presets_save: a => {
      let d; try{ d = JSON.parse(a.text); }catch(e){ throw "These are not VastDeck presets."; }
      if(!d || d.format !== "vastdeck-presets") throw "These are not VastDeck presets.";
      const fs = st.presetFiles = st.presetFiles || [], name = "VastDeck-presets-20261211-0900" + String(fs.length).padStart(2, "0") + ".json";
      fs.push({name, text: a.text}); return "C:/Users/me/Downloads/" + name;
    },
    cloudflared_status: () => ({installed: !!st.cfdInstalled, usable: !!st.cfdInstalled, source: st.cfdInstalled ? "vastdeck" : "none", version: st.cfdInstalled ? "2026.12.0" : null, pinned: "2026.12.0", supported: true}),
    cloudflared_install: () => { st.cfdInstalled = true; st.cfdInstalls = (st.cfdInstalls || 0) + 1; return {installed: true, usable: true}; },
    cf_status: () => cfStatus(),
    cf_set_token: a => { if(a.token === "bad") throw "Cloudflare did not accept the token: Invalid API Token (1000). The token was not kept.";
      cf().token = a.token; return {zones: CF_ZONES}; },
    cf_forget_token: () => { delete cf().token; return cfStatus(); },
    cf_zones: () => { if(!cf().token) throw "Save a Cloudflare API token first."; return {zones: CF_ZONES}; },
    cf_setup: a => { if(!cf().token) throw "Save a Cloudflare API token first.";
      const z = CF_ZONES.find(x => x.id === a.zoneId); if(!z) throw "Pick one of your domains.";
      const host = a.name.toLowerCase() + "." + z.name;
      if(st.cfTaken === host) throw host + " is already in use in Cloudflare (a A record pointing at 192.0.2.1). Pick another name, or delete that record in Cloudflare first.";
      cf().web = {hostname: host, zone: z.name, port: a.port}; return cfStatus(); },
    cf_remove: () => { cf().run = null; cf().web = null; return cfStatus(); },
    cf_check_chat: () => summary(st.chatCheck || {stop: [], note: []}),
    cf_start: a => {
      if(a.mode === "own" && !cf().web) throw "Set up your web address first.";
      if(a.mode === "quick"){ const bad = (a.emails || "").split(/[\s,;]+/).filter(Boolean).find(e => !/^[^@\s]+@[^@\s]+\.[a-z]+$/i.test(e)); if(bad) throw bad + " is not an email address."; }
      const r = cf().run, same = !!r && r.mode === a.mode && r.port === a.port && r.emails === a.emails;
      if(!same){ cf().run = {mode: a.mode, port: a.port, emails: a.emails, polls: 0}; st.cfStarts = (st.cfStarts || 0) + 1; }
      return {started: !same, run: runStatus()};
    },
    cf_stop: () => { if(cf().run) st.cfStops = (st.cfStops || 0) + 1; cf().run = null; return {active: false}; },
    // Backups: st.backups is the Downloads folder. The fake keeps a backup's passphrase
    // in the clear; the real program locks the keys with it (backup.rs).
    backup_words: a => { st.wordsAsked = (st.wordsAsked || 0) + (a.action === "new" ? 1 : 0);
      if(a.action === "new") return {words: PHRASES[(st.wordsAsked - 1) % PHRASES.length].split(" ")};
      if(a.action === "list") return WL.slice();
      return readWords(a.text); },
    backup_save: a => {
      if(a.words){ const r = readWords(a.passphrase); if(!r.ok) throw r.problem; }
      else if(a.passphrase && a.passphrase.length < 8) throw "Use a passphrase of at least 8 characters, or none to leave the keys and tokens out.";
      const bs = st.backups = st.backups || [], made = new Date(Date.UTC(2026, 11, 10, 14, 39, bs.length)).toISOString().replace(/\.\d+Z$/, "Z");
      const doc = {format: "vastdeck-backup", version: 1, made, app: "0.1.0", from: {os: st.os || "windows", arch: "x86_64", edition: st.edition || "Full"}, settings: a.settings};
      if(a.passphrase) doc.secrets = {pass: a.passphrase};
      if(a.passphrase && a.words) doc.lock = {kind: "words", count: 12};
      const name = "VastDeck-backup-20261210-1439" + String(bs.length).padStart(2, "0") + ".json";
      bs.push({name, path: "C:/Users/me/Downloads/" + name, text: JSON.stringify(doc, null, 2)});
      return {path: "C:/Users/me/Downloads/" + name, name, secrets: !!a.passphrase};
    },
    backup_list: () => (st.backups || []).map(b => ({name: b.name, path: b.path, info: bkInfo(JSON.parse(b.text))})).reverse(),
    backup_read: a => {
      const text = a.path ? ((st.backups || []).find(b => b.path === a.path) || {}).text : a.text;
      if(!text) throw "Choose a backup first.";
      return {info: bkInfo(bkParse(text)), text};
    },
    backup_restore: a => {
      const doc = bkParse(a.text), restored = ["settings"];
      if(doc.secrets && a.passphrase){
        let pass = a.passphrase;
        if(doc.lock && doc.lock.kind === "words"){ const r = readWords(pass); if(!r.ok) throw r.problem; pass = r.words.join(" "); }
        if(pass !== doc.secrets.pass) throw "The passphrase does not open this backup's keys and tokens.";
        restored.push("Vast API key", "SSH key");
      }
      st.restores = (st.restores || 0) + 1;
      const settings = {};
      Object.keys(doc.settings).filter(k => k !== "vd.lan").forEach(k => settings[k] = doc.settings[k]);
      return {settings, restored, keysLeft: !!doc.secrets && !a.passphrase};
    },
    app_info: () => ({name: "VastDeck", version: "0.1.0-canary-test", edition: st.edition || "Full", os: st.os || "windows"}),
    // What the program finds (st.specs overrides): a 4-thread, 8 GB Windows PC.
    detect_specs: () => Object.assign({cores: 4, ram_gb: 8, os: "windows", arch: "x86_64"}, st.specs || {}),
    log_get: () => [], log_config: () => null, log_clear: () => null, log_save: () => "C:/x.txt",
    settings_status: () => ({has_key: st.hasKey, key_hint: "abcd", portable: true, data_dir: "x"}),
    settings_set_key: a => { st.hasKey = !!a.key; return null; },
    ssh_status: () => ({ssh: "ssh", keygen: "ssh-keygen", key_exists: true, pubkey: "ssh-ed25519 AAAAKEY vastdeck"}),
    ensure_key: () => "ssh-ed25519 AAAAKEY vastdeck",
    install_ssh: () => "ok",
    vast_user: () => { if(st.userError) throw st.userError; return {credit: st.credit}; },
    vast_instances: () => { if(st.listError) throw st.listError; return st.instances.map(summary); },
    vast_instance: a => {
      const i = st.instances.find(x => x.id === a.id); if(!i) return null;
      if(st.nullFirst && st.nullFirst[a.id] > 0){ st.nullFirst[a.id]--; return null; }   // not listed yet
      const seq = st.statusSeq[a.id]; if(seq && seq.length){ Object.assign(i, seq.shift()); }
      return summary(i);
    },
    // "strict" = the search still carries a speed or reliability wish
    vast_search: a => { st.filters.push(a.filter); if(st.searchError){ throw st.searchError; }
      return ((a.filter.minDown > 0 || a.filter.minReliability > 0) ? st.offersStrict : st.offersLoose).map(summary).map(o => rentPrice(o, a.filter)).filter(Boolean); },
    vast_gpu_names: () => st.gpuNames.slice(),
    vast_gpu_speeds: a => { st.speedAsked = (st.speedAsked || []).concat([a.names.length]); return summary(st.gpuSpeeds || {}); },
    vast_gpu_infos: a => { st.infoAsked = (st.infoAsked || []).concat([a.names]); return a.names.map(n => st.gpuInfo[n]).filter(Boolean); },
    // like the real search: scores travel with the hits, and "score" puts the rated ones first
    model_search: a => { st.searches.push(a); if(a.sort === "score" && st.scoreError) throw st.scoreError;
      const list = st.modelHits.filter(h => !!h.uncensored === !!a.abliterated).map(summary);
      const key = {likes: "likes", score: a.abliterated ? "ugi" : "natint"}[a.sort] || "downloads", n = (h, k) => typeof h[k] === "number" ? h[k] : -1;
      return list.sort((x, y) => n(y, key) - n(x, key) || n(y, "downloads") - n(x, "downloads")); },
    model_check: a => { const c = (st.modelChecks || {})[a.repo + ":" + a.tag]; if(!c) throw "Ollama cannot pull this file from Hugging Face: This tag is a sharded GGUF."; return summary(c); },
    model_files: a => { const r = st.modelFiles[a.repo]; if(!r) throw "There is no model named " + a.repo + " on Hugging Face."; return summary(r); },
    ollama_lookup: a => { const g = st.ollamaLib[a.name]; if(!g) throw '"' + a.name + '" was not found in the Ollama library.'; return {name: a.name, size_gb: g}; },
    // The firewall rule for the shared chat port: `fwRule` is the port it is for (0 = no rule),
    // `firewall` lists the times Windows would have asked for permission.
    lan_rule_remove: () => { if(!st.fwRule) return false; st.firewall.push("remove");
      if(st.shareDenied) throw 'The Windows Firewall rule "VastDeck-chat-LAN" is still there (the permission prompt was declined).'; st.fwRule = 0; return true; },
    vast_templates: a => { st.tplAsked = (st.tplAsked || []).concat([a.which]); const r = (st.templates || {})[a.which === "hash" ? "hash:" + a.hash : a.which];
      if(!r) throw a.which === "mine" ? "Your own templates need your Vast API key." : "Vast.ai answered 500: busy"; return summary(r); },
    vast_create: a => {
      if(st.createError){ const e = st.createError; st.createError = null; if(st.createLands){ st.instances.push({id: st.nextId, label: a.label, status: "loading", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.61, start: Date.now()/1000, addrs: []}); } throw e; }
      const id = st.nextId++;
      st.instances.push({id, label: a.label, status: "", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.61, start: Date.now()/1000, addrs: []});
      return id;
    },
    vast_template_save: a => { st.tplSaved = (st.tplSaved || []).concat([a.template]); return {id: 4242 + st.tplSaved.length, hash: "abcdefabcdefabcdefabcdefabcdef0" + st.tplSaved.length}; },
    vast_template_delete: a => { st.tplDeleted = (st.tplDeleted || []).concat([a.id]); return null; },
    ssh_probe: a => { st.probed = (st.probed || []).concat([a]); if(st.probeFail) throw "no answer (connection refused)"; return "SSH-2.0-OpenSSH_9.6"; },
    vast_update_onstart: a => { st.onstarts = (st.onstarts || []).concat([a]); if(st.repairError) throw st.repairError; return null; },
    vast_set_state: a => { const i = st.instances.find(x => x.id === a.id); if(i){ i.intended = a.state; if(a.state === "stopped") i.status = "exited";
      // statuses reported after a start request (background polls before it must not use them up)
      if(a.state === "running" && st.startSeq && st.startSeq[a.id]){ st.statusSeq[a.id] = st.startSeq[a.id]; delete st.startSeq[a.id]; } } return null; },
    vast_destroy: a => { st.instances = st.instances.filter(x => x.id !== a.id); return null; },
    // A reserved rental's prepayment: st.prepayError fails it, else Vast's figures.
    vast_prepay: a => { if(st.prepayError) throw st.prepayError; st.credit -= a.amount;
      st.deposits = st.deposits || {}; const d = st.deposits[a.id] || {refundable: 0, discount: 0, months: 0};
      st.deposits[a.id] = {refundable: d.refundable + a.amount, discount: d.discount, months: 2.98}; return {months: 2.98, discount: 0.3}; },
    // A reserved instance's deposit (st.deposits by id), restarting in place, and its log.
    vast_deposit: a => (st.deposits || {})[a.id] || null,
    vast_restart: a => { const i = st.instances.find(x => x.id === a.id); if(!i) throw "Vast.ai answered 404: no such instance";
      st.restarts = (st.restarts || []).concat([[a.id, !!a.fresh]]); return null; },
    vast_logs: a => { st.logReads = (st.logReads || []).concat([a.daemon ? "daemon" : "container"]); if(st.logsError) throw st.logsError;
      if(a.daemon) return st.daemonText || "Pulling image ghcr.io/open-webui/open-webui:ollama\nStarting container";
      return (st.logText || "Starting Ollama...\nOllama is listening on 127.0.0.1:11434") + "\n(tail " + a.tail + ")"; },
    vast_add_key: () => "added", vast_attach_key: () => null,
    ssh_forget: () => null,
    ssh_test: a => { const k = a.host + ":" + a.port, f = st.sshFail[k];
      if(f && f.length){ throw f.shift(); } if(f === "always") throw "ssh: connect to host " + a.host + " port " + a.port + ": Connection timed out"; return "Linux 6.8.0"; },
    remote_run: a => {
      st.scripts[a.id] = a.script;
      if(a.id === "prep"){
        if(st.prepHang){ st.hung = a.id; return null; }
        const lines = st.prepLines || ["== Disk ==", "overlay 50G 9G 41G 18% /", "VASTDECK_OLLAMA_PORT=11434", "== Downloading the model (large; progress below) ==",
          {line: "pulling abc 10%", replace: true}, {line: "pulling abc 90%", replace: true}, {line: "success", replace: true},
          "VASTDECK_GPU=full", "VASTDECK_CHAT_PORT=8080", "VASTDECK_READY"];
        realST(() => { lines.forEach(l => emit("vd-out", typeof l === "string" ? {id: a.id, line: l, replace: false, err: false} : Object.assign({id: a.id, err: true}, l)));
          emit("vd-done", {id: a.id, code: st.prepCodeSeq && st.prepCodeSeq.length ? st.prepCodeSeq.shift() : st.prepCode}); }, 5);
      } else if(a.id === "models"){
        // the models script: disk, the models Ollama has and the loaded ones
        const m = st.remoteModels || {disk: "500000000000 50000000000 450000000000 /root/.ollama/models", tags: [], ps: []};
        realST(() => { ["VASTDECK_VRAM=" + (m.vram || 32607), "VASTDECK_DISK=" + m.disk, "VASTDECK_TAGS=" + (m.down ? "" : JSON.stringify({models: m.tags})), "VASTDECK_PS=" + (m.down ? "" : JSON.stringify({models: m.ps}))]
          .forEach(l => emit("vd-out", {id: a.id, line: l, replace: false, err: false})); emit("vd-done", {id: a.id, code: 0}); }, 5);
      } else if(a.id === "rm"){
        const gone = [...a.script.matchAll(/ollama rm "([^"]+)"/g)].map(x => x[1]), n = gone.join(", ");
        if(st.remoteModels){ const free = st.remoteModels.tags.filter(x => gone.includes(x.name)).reduce((t, x) => t + x.size, 0);
          st.remoteModels.tags = st.remoteModels.tags.filter(x => !gone.includes(x.name));
          const f = st.remoteModels.disk.split(" "); st.remoteModels.disk = [f[0], +f[1] - free, +f[2] + free].concat(f.slice(3)).join(" "); }
        realST(() => { emit("vd-out", {id: a.id, line: "deleted '" + n + "'", replace: false, err: false}); emit("vd-done", {id: a.id, code: 0}); }, 5);
      } else if(a.id === "guard"){
        // The idle guard's script answers what it set on the instance (st.guardFail: the SSH run fails).
        st.guardRuns = (st.guardRuns || []).concat([a.script]);
        const said = (/echo "(VASTDECK_GUARD=[^"]*)"/.exec(a.script) || [])[1];
        realST(() => { if(said && !st.guardFail) emit("vd-out", {id: a.id, line: said, replace: false, err: false}); emit("vd-done", {id: a.id, code: st.guardFail ? 255 : 0}); }, 5);
        if(st.guardFail) throw "The SSH connection to the instance was lost.";
      } else realST(() => { emit("vd-out", {id: a.id, line: "out of " + a.id, replace: false, err: false}); emit("vd-done", {id: a.id, code: 0}); }, 5);
      return null;
    },
    remote_cancel: a => { if(st.hung === a.id){ st.hung = null; realST(() => emit("vd-done", {id: a.id, code: -1}), 2); return true; } return false; },
    tunnel_start: a => { if(st.tunnelError){ throw st.tunnelError; } st.tunnelUp = true; st.tunnelArgs = a;
      let shared = false, note = null; const port = st.tunnelPorts.local_chat;
      if(a.lan){
        if(st.fwRule === port) shared = true;
        else { st.firewall.push("add " + port);
          if(st.shareDenied) note = "Windows did not add the firewall rule for port " + port + " (the permission prompt was declined)."; else { st.fwRule = port; shared = true; } }
      }
      return Object.assign({shared, lan_ip: shared ? "192.168.1.23" : null, share_note: note}, st.tunnelPorts); },
    tunnel_stop: () => { st.tunnelUp = false; return null; },
    tunnel_status: () => st.tunnelUp,
    local_http_ready: () => (++st.httpAsked > st.httpReadyAfter),
    open_url: a => { st.opened.push(a.url); return null; },
    close_guard: a => { st.guard = a.active; return null; },
    app_quit: () => { st.quit++; return null; },
  };
  window.__TAURI__ = {
    core: { invoke: (cmd, args) => new Promise((res, rej) => {
      st.calls.push([cmd, args || {}]);
      realST(() => { try{ if(!H[cmd]) return rej("no such command: " + cmd); res(H[cmd](args || {})); }catch(e){ rej(e); } }, 1);
    }) },
    event: { listen: (ev, f) => { (listeners[ev] = listeners[ev] || []).push(f); return Promise.resolve(() => {}); } }
  };
})();
