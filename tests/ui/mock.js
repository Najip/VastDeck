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
  const H = {
    app_info: () => ({name: "VastDeck", version: "0.1.0-canary-test", edition: st.edition || "Full", os: st.os || "windows"}),
    detect_specs: () => ({cores: 4, ram_gb: 8, recommend_lite: true, reason: ""}),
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
      return ((a.filter.minDown > 0 || a.filter.minReliability > 0) ? st.offersStrict : st.offersLoose).map(summary); },
    vast_gpu_names: () => st.gpuNames.slice(),
    vast_gpu_info: a => st.gpuInfo[a.name] || null,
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
    vast_create: a => {
      if(st.createError){ const e = st.createError; st.createError = null; if(st.createLands){ st.instances.push({id: st.nextId, label: a.label, status: "loading", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.61, start: Date.now()/1000, addrs: []}); } throw e; }
      const id = st.nextId++;
      st.instances.push({id, label: a.label, status: "", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.61, start: Date.now()/1000, addrs: []});
      return id;
    },
    vast_set_state: a => { const i = st.instances.find(x => x.id === a.id); if(i){ i.intended = a.state; if(a.state === "stopped") i.status = "exited";
      // statuses reported after a start request (background polls before it must not use them up)
      if(a.state === "running" && st.startSeq && st.startSeq[a.id]){ st.statusSeq[a.id] = st.startSeq[a.id]; delete st.startSeq[a.id]; } } return null; },
    vast_destroy: a => { st.instances = st.instances.filter(x => x.id !== a.id); return null; },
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
          emit("vd-done", {id: a.id, code: st.prepCode}); }, 5);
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
