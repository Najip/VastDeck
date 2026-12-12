// Runs the VastDeck window inside the KernelSU WebUI on Android.
//
// There is no Tauri there. The root manager (KernelSU, APatch, or a WebUI app such
// as WebUI X) gives the page a `ksu` object that runs shell commands as root. This
// file plays Tauri's part (window.__TAURI__): every call goes to the module's own
// program, bin/vastdeck-cli (src-tauri/src/cli.rs), so app.js runs unchanged.
// On the desktop there is no `ksu`, and this file does nothing.
//
// ksu.spawn is used for every call: ksu.exec would freeze the page until the call
// ends, and some calls (renting, the tunnel) take a minute. Command lines never
// contain `exit`, and arguments travel as base64 JSON, so nothing needs quoting.
(() => {
  if (typeof ksu === "undefined" || window.__TAURI__) return;
  const CLI = "/data/adb/modules/vastdeck/bin/vastdeck-cli";
  let seq = 0;
  const listeners = {};
  const emit = (ev, payload) => (listeners[ev] || []).forEach(f => { try { f({payload}); } catch (e) { /* a listener's own problem */ } });
  const b64 = obj => btoa(unescape(encodeURIComponent(JSON.stringify(obj || {}))));

  // One command line as root. Lines of output go to onLine as they come; the
  // promise gives the exit code.
  function sh(cmdline, onLine) {
    return new Promise(resolve => {
      const name = "vdks" + Date.now() + "_" + (seq++);
      if (typeof ksu.spawn === "function") {
        window[name] = {
          stdout: {emit: (ev, data) => { if (ev === "data") onLine(String(data)); }},
          stderr: {emit: () => {}},
          // 'exit' comes first; the 'error' that follows a non-zero code is not needed.
          emit: (ev, code) => { if (ev === "exit") { delete window[name]; resolve(Number(code) || 0); } }
        };
        ksu.spawn(cmdline, "[]", "{}", name);
      } else {
        // Managers without spawn: exec (the page waits while it runs).
        window[name] = (code, out) => {
          delete window[name];
          String(out || "").split("\n").forEach(l => { if (l) onLine(l); });
          resolve(Number(code) || 0);
        };
        ksu.exec(cmdline, "{}", name);
      }
    });
  }

  // One step: the program answers with one line, {"ok": ...} or {"err": "..."}.
  async function call(cmd, args) {
    let last = "";
    await sh(CLI + " call " + cmd + " " + b64(args), l => { if (l.trim()) last = l; });
    let r;
    try { r = JSON.parse(last); } catch (e) { throw "VastDeck's program did not answer (" + (last || "no output") + ")."; }
    if ("err" in r) throw r.err;
    return r.ok;
  }

  // An instance script: its output streams back as the same events the desktop
  // app sends (vd-out lines, then vd-done with the exit code).
  function remoteRun(args) {
    return new Promise((resolve, reject) => {
      let started = false;
      sh(CLI + " run " + b64(args), line => {
        let m;
        try { m = JSON.parse(line); } catch (e) { return; }
        if (m.started) { started = true; resolve(null); }
        else if (m.err && !started) reject(m.err);
        else if (m.ev) emit(m.ev, m.p);
      }).then(code => { if (!started) reject("The script did not start (exit " + code + ")."); });
    });
  }

  // The log is a file: read it at the start, then new lines while the Log tab is open.
  let logNext = 0;
  async function logGet() {
    const r = await call("log_since", {from: 0});
    logNext = r.next;
    return r.lines;
  }
  setInterval(async () => {
    const tab = document.getElementById("tab-log");
    if (!tab || tab.hidden) return;
    try {
      const r = await call("log_since", {from: logNext});
      logNext = r.next;
      r.lines.forEach(l => emit("vd-log", l));
    } catch (e) { /* try again on the next round */ }
  }, 3000);

  window.__TAURI__ = {
    core: {
      invoke: (cmd, args) => cmd === "remote_run" ? remoteRun(args) : cmd === "log_get" ? logGet() : call(cmd, args)
    },
    event: {
      listen: (ev, f) => { (listeners[ev] = listeners[ev] || []).push(f); return Promise.resolve(() => {}); }
    }
  };
})();
