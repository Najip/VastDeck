// VastDeck cloud sync: the settings a backup holds, kept in step between devices
// through a cloud drive (src-tauri/src/cloud.rs). Google Drive comes first; the
// other providers are shown as coming soon.
//
// The cloud holds one file. `vd.sync` (this device only, never in backups) remembers
// the cloud's version and a fingerprint of the settings at the last sync, so a sync
// tells who changed since: this device (its settings go to the cloud), the cloud
// (its settings are taken, and the page starts again, as after a restore), or both
// (the person chooses). Keys and tokens go only with "Sync keys too": locked with the
// sync code before they leave the device (cloud.rs). The code is typed on the other
// device, or scanned there: its QR code holds a link to VastDeck on that device
// itself (127.0.0.1), which waits for it, so no server is involved.
//
// Loaded before app.js; nothing here runs until init() calls syncInit().

const SYNC_KEY = "vd.sync";
const SYNC_EVERY = 60 * 1000;   // how often this device's settings are compared
const SYNC_PEEK = 10;           // every 10th time (10 minutes) the cloud is asked too
let syncSt = null, syncBusy = false, syncTicks = 0, syncConflict = null, syncNewer = null;
let syncAsking = false, syncCodeShown = false;   // asking for a code; the code shown

const syncMem = () => Object.assign({auto: true, base: "", hash: "", adopt: false, at: "", dir: ""}, store.get(SYNC_KEY, {}));
function syncRemember(patch){ store.set(SYNC_KEY, Object.assign(syncMem(), patch)); }
function syncNote(text, cls){ note("sync-msg", text, cls); }

// The settings as one canonical text: keys in order, the followed instance by its
// id and address only (its status changes all the time), and what belongs to one
// device left out (as backup.rs does). Its fingerprint tells whether they changed.
function syncCanon(v){
  if(Array.isArray(v)) return "[" + v.map(syncCanon).join(",") + "]";
  if(v && typeof v === "object") return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + syncCanon(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
// An empty list or object counts as nothing, and so does an instance not followed:
// the page writes those itself, and they must not look like a change.
function syncHash(settings){
  const o = {};
  for(const k of BK_KEYS){
    let v = settings[k];
    if(v == null || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length)) continue;
    if(k === "vd.conn" && typeof v === "object"){ if(!v.id && !v.host) continue; v = {id: v.id || null, host: v.host || "", port: v.port || 0}; }
    if(k === "vd.web" && typeof v === "object") v = Object.assign({}, v, {on: false});
    o[k] = v;
  }
  const s = syncCanon(o);
  let h = 0x811c9dc5;   // FNV-1a
  for(let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0") + "-" + s.length;
}
// The keys count too when they sync: a fingerprint of them comes from the program.
const syncKeysPart = () => syncSt && syncSt.keys && syncSt.keysHash ? "+" + syncSt.keysHash : "";
const syncLocal = () => syncHash(pageSettings()) + syncKeysPart();
const syncWhen = iso => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"}); };

function syncRender(){
  const st = syncSt, m = syncMem(), on = !!(st && st.connected);
  $("sync-setup").hidden = on; $("sync-on").hidden = !on;
  if(st && st.clientId && !$("sync-cid").value) $("sync-cid").value = st.clientId;
  $("sync-csec").placeholder = st && st.hasClient ? "Client secret (saved; paste to change it)" : "Client secret";
  $("sync-auto").checked = m.auto !== false;
  dot("dot-sync", !on ? "" : syncConflict || syncNewer ? "wait" : "ok");
  $("txt-sync").textContent = !on ? "" : "Google Drive" + (st.account ? " · " + st.account : "") + (st.keys ? " · keys too" : "") +
    (m.at ? " · last sync " + syncWhen(m.at) + (m.dir ? ", " + m.dir : "") : " · not synced yet");
  $("sync-keys").checked = !!(st && st.keys) || syncAsking;
  $("sync-code").hidden = !(on && st.keys);
  $("sync-code-in").hidden = !(on && syncAsking);
  $("btn-sync-scan").hidden = dev() !== "phone";
  $("sync-code-why").textContent = "The cloud holds keys locked with a sync code. Type the code from your other device (Show there)" +
    (dev() === "phone" ? ", or press Scan with this phone and point its camera at the QR code there." : ".");
  if(!(on && st.keys)){ syncCodeShown = false; $("sync-qr").hidden = true; $("sync-qr").innerHTML = ""; $("sync-code-txt").textContent = "•••••-•••••-•••••-•••••-•••••"; $("btn-sync-code-show").textContent = "Show"; }
  $("sync-conflict").hidden = !syncConflict;
  if(syncConflict) $("sync-conflict-txt").textContent = "This PC and the cloud both have changes since the last sync. The cloud's settings were " +
    bkMade(syncConflict.info || {}) + ". Which do you keep? The other ones are replaced.";
  $("btn-sync-take").hidden = !syncNewer;
  if(dev() !== "PC") deviceWordsIn($("sync"));
}
// "this PC" in texts made after the page started (deviceWords does the static ones).
function deviceWordsIn(node){
  const d = dev(), fix = t => t.replace(/\bthis PC\b/g, "this " + d).replace(/\bThis PC\b/g, "This " + d);
  const walk = n => { if(n.nodeType === 3) n.nodeValue = fix(n.nodeValue); else n.childNodes.forEach(walk); };
  walk(node);
}

// Takes the cloud's settings: in they go, and the page starts again (as a restore).
function syncTake(r){
  if(tunnelUp || conn.wantTunnel){
    syncNewer = r;
    syncNote("Newer settings are in the cloud (" + bkMade(r.info || {}) + "). Close the tunnel first (card 5), then press Use the cloud's settings: they can change the instance VastDeck follows.", "warn");
    return false;
  }
  const settings = r.settings && typeof r.settings === "object" ? r.settings : {};
  // `adopt`: the fingerprint is taken at the next sync, after the new page has written
  // its own defaults, so those do not count as a change made here.
  try{ localStorage.setItem(SYNC_KEY, JSON.stringify(Object.assign(syncMem(), {base: String(r.version), hash: "", adopt: true, at: new Date().toISOString(), dir: "from the cloud"}))); }catch(e){}
  restoring = true;
  for(const k of BK_KEYS){
    try{ if(k in settings) localStorage.setItem(k, JSON.stringify(settings[k])); else localStorage.removeItem(k); }catch(e){}
  }
  const pay = {settings, report: {sync: true, line: bkMade(r.info || {}), keys: r.keys || null}};
  try{ history.replaceState(null, "", location.href.split("#")[0] + "#vd-restore=" + encodeURIComponent(JSON.stringify(pay))); }catch(e){}
  location.reload();
  return true;
}
function syncPut(r, hash){
  syncRemember({base: String(r.version), hash, adopt: false, at: new Date().toISOString(), dir: "to the cloud"});
  syncConflict = null; syncNewer = null;
}

// One sync. mode "auto" (the timer) never starts the page again by itself: newer
// settings in the cloud wait for a press. "start" and "manual" take them at once.
async function syncNow(mode){
  if(!inApp || !syncSt || !syncSt.connected || syncBusy || restoring) return;
  if(busy && mode !== "manual") return;
  syncBusy = true; $("btn-sync-now").disabled = true;
  try{
    // Nothing chosen on this device yet (a new page only writes its log setting and
    // an empty instance): looked at before the page's own settings are written below.
    const fresh = syncHash(Object.assign(pageSettings(), {"vd.log": null})) === syncHash({});
    savePick(); store.set("vd.conn", conn);
    try{ syncSt = await inv("cloud_status"); }catch(e){}
    if(!syncSt || !syncSt.connected) return;
    const m = syncMem(), settings = pageSettings(), hash = syncHash(settings) + syncKeysPart();
    if(m.adopt){ syncRemember({hash, adopt: false}); m.hash = hash; }
    const changed = hash !== m.hash;
    if(!m.base || changed){
      // This device changed (or never synced): its settings go up, unless the cloud
      // changed too.
      const r = await inv("cloud_push", {settings, base: m.base, force: false});
      if(r.conflict && !m.base && fresh && mode !== "auto"){
        // A device with nothing set yet: the cloud's settings, without asking.
        syncTake(await inv("cloud_pull"));
        return;
      }
      if(r.conflict){
        syncConflict = r; syncNote("");
        if(mode === "auto") act("Cloud sync: this " + dev() + " and the cloud both changed. Choose which to keep (card 2, Sync with the cloud).", "step");
      }else{ syncPut(r, hash); syncNote(""); }
      return;
    }
    const p = await inv("cloud_peek");
    if(!p.exists){
      // The cloud file is gone (deleted in Drive): put it back.
      const r = await inv("cloud_push", {settings, base: "", force: true});
      syncPut(r, hash); syncNote("");
      return;
    }
    if(String(p.version) === m.base){
      // The timer clears what an earlier sync said, but not why a code is being asked for.
      if(mode === "manual") syncNote("Everything is in step with the cloud."); else if(!syncAsking) syncNote("");
      syncNewer = null; return;
    }
    // Only the cloud changed.
    if(mode === "auto"){ syncNewer = p; syncNote("Newer settings are in the cloud (" + bkMade(p.info || {}) + ").", ""); return; }
    const r = await inv("cloud_pull");
    syncTake(r);
  }catch(e){
    syncNote(msg(e), "warn");
    if(/disconnected|Connect again/.test(msg(e))){ try{ syncSt = await inv("cloud_status"); }catch(x){} }
  }finally{
    syncBusy = false; $("btn-sync-now").disabled = false; syncRender();
  }
}
async function syncKeep(mine){
  if(syncBusy) return;
  syncBusy = true;
  try{
    if(mine){
      const settings = pageSettings(), r = await inv("cloud_push", {settings, base: "", force: true});
      syncPut(r, syncHash(settings) + syncKeysPart()); syncNote("This " + dev() + "'s settings are in the cloud now.");
    }else{
      const r = await inv("cloud_pull");
      syncBusy = false;
      syncTake(r);
    }
  }catch(e){ syncNote(msg(e), "warn"); }
  finally{ syncBusy = false; syncRender(); }
}
async function syncConnect(){
  if(!inApp){ syncNote("Cloud sync works inside the VastDeck app.", "warn"); return; }
  if(syncBusy) return;
  const cid = $("sync-cid").value.trim(), sec = $("sync-csec").value.trim(), saved = !!(syncSt && syncSt.hasClient && cid === syncSt.clientId);
  if(!saved || sec){
    if(!/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(cid)){ syncNote("That is not a Google client ID: it ends in .apps.googleusercontent.com (step 5 below).", "warn"); return; }
    if(!sec){ syncNote("Paste the client's secret too (step 5 below).", "warn"); return; }
  }
  syncBusy = true; $("btn-sync-connect").disabled = true;
  syncNote("Allow access in the browser window that opened. VastDeck waits for it up to 3 minutes…");
  try{
    syncSt = await inv("gdrive_connect", {clientId: saved && !sec ? "" : cid, clientSecret: saved && !sec ? "" : sec});
    $("sync-csec").value = "";
    syncRemember({base: "", hash: "", adopt: false, at: "", dir: ""});
    syncConflict = null; syncNewer = null;
    act("Google Drive connected" + (syncSt.account ? " (" + syncSt.account + ")" : "") + ": settings sync is on.", "good");
    syncNote("");
    syncBusy = false;
    await syncNow("manual");
  }catch(e){ syncNote(msg(e), "warn"); }
  finally{ syncBusy = false; $("btn-sync-connect").disabled = false; syncRender(); }
}
async function syncDisconnect(){
  if(syncBusy) return;
  try{
    syncSt = await inv("gdrive_disconnect");
    syncRemember({base: "", hash: "", adopt: false, at: "", dir: ""});
    syncConflict = null; syncNewer = null;
    syncNote("Disconnected. The settings in the cloud stay there until you delete them in Google Drive (Settings → Manage apps).");
    act("Google Drive disconnected: settings are no longer synced.", "dim");
  }catch(e){ syncNote(msg(e), "warn"); }
  syncRender();
}

// ---------------------------------------------------------------- the keys and the sync code
// Turning keys on: with keys already in the cloud and no code here, the code is asked
// for (typed, or scanned on a phone); otherwise this device's code is used, or a new
// one is made, and the keys go up at the next sync.
// A device that turns keys on (or gets the code) takes the keys in the cloud first,
// opened with its code, so its own do not go over them. When its settings had not
// changed since the last sync, the keys it took do not count as a change of its own.
async function syncJoinKeys(){
  const m = syncMem(), before = syncHash(pageSettings());
  const r = await inv("cloud_take_keys");
  if(r.wrong){
    // The program turned keys sync off again and forgot the code (cloud.rs), leaving
    // the cloud's keys as they are.
    syncSt = await inv("cloud_status");
    syncAsking = true;
    syncNote("That code does not open the keys in the cloud: they were locked with another code. Check it on your other device (Show), then type or scan it again.", "warn");
    return false;
  }
  syncSt = await inv("cloud_status");
  if(r.restored && r.restored.length){
    act("Took the keys from the cloud: " + r.restored.join(", ") + ".", "good");
    if(m.base && before === m.hash.split("+")[0]) syncRemember({hash: before + syncKeysPart()});
  }
  return true;
}
// Syncs, then says `text` unless the sync had something to say itself.
async function syncThenSay(text){
  await syncNow("manual");
  if(!syncConflict && !$("sync-msg").textContent) syncNote(text);
}
async function syncKeysToggle(){
  const want = $("sync-keys").checked;
  if(syncBusy){ syncRender(); return; }
  try{
    if(!want && syncAsking && !syncSt.keys){ syncAsking = false; syncNote(""); syncRender(); return; }   // stopped asking: nothing changes
    if(!want){
      syncAsking = false;
      syncSt = await inv("cloud_keys", {on: false, code: ""});
      syncNote(""); syncRender();
      await syncThenSay("Keys sync is off on this " + dev() + ": the keys are out of the cloud. Turn it off on your other devices too, or their next change puts theirs back.");
      return;
    }
    if(!syncSt.hasCode){
      const p = await inv("cloud_peek");
      if(p.exists && p.info && p.info.secrets){ syncAsking = true; syncNote(""); syncRender(); $("in-sync-code").focus(); return; }
    }
    syncSt = await inv("cloud_keys", {on: true, code: ""});
    syncAsking = false;
    if(!(await syncJoinKeys())){ syncRender(); return; }
    syncNote(""); syncRender();
    await syncThenSay("Keys sync is on: the keys are in the cloud, locked with this " + dev() + "'s sync code. Show the code to set up your other devices.");
  }catch(e){ syncNote(msg(e), "warn"); syncRender(); }
}
async function syncCodeUse(code){
  try{
    syncSt = await inv("cloud_keys", {on: true, code});
    syncAsking = false; $("in-sync-code").value = "";
    if(code !== "new" && !(await syncJoinKeys())){ syncRender(); return; }
    syncNote(""); syncRender();
    await syncThenSay(code === "new" ? "The keys are locked with a new sync code now: your other devices need it (Show)." : "This " + dev() + " has the sync code.");
  }catch(e){ syncNote(msg(e), "warn"); }
}
async function syncScan(){
  const b = $("btn-sync-scan");
  if(b.disabled) return;
  b.disabled = true;
  syncNote("Point this phone's camera at the QR code on your other device, and open the link it shows. VastDeck waits for it up to 3 minutes…");
  try{
    syncSt = await inv("cloud_pair_wait");
    syncAsking = false;
    act("Sync code taken from the scan: keys sync is on.", "good");
    if(!(await syncJoinKeys())){ syncRender(); return; }
    syncRender(); await syncNow("manual");
  }catch(e){ syncNote(msg(e), "warn"); }
  finally{ b.disabled = false; }
}
async function syncCodeShow(){
  if(syncCodeShown){
    syncCodeShown = false; $("sync-qr").hidden = true; $("sync-qr").innerHTML = "";
    $("sync-code-txt").textContent = "•••••-•••••-•••••-•••••-•••••"; $("btn-sync-code-show").textContent = "Show"; return;
  }
  try{
    const c = await inv("cloud_code");
    $("sync-code-txt").textContent = c.code;
    const box = $("sync-qr"); box.innerHTML = "";
    if(typeof qrcode === "function"){
      // The link for a phone's camera: it opens VastDeck on that phone (127.0.0.1).
      const q = qrcode(0, "M"); q.addData(c.link); q.make();
      box.innerHTML = q.createSvgTag({cellSize: 4, margin: 3, scalable: true});
      box.hidden = false;
    }
    syncCodeShown = true; $("btn-sync-code-show").textContent = "Hide";
  }catch(e){ syncNote(msg(e), "warn"); }
}

// Wires the card; syncStart() (at the end of init) then talks to the program.
function syncInit(){
  $("btn-sync-connect").onclick = syncConnect;
  $("btn-sync-now").onclick = () => syncNow("manual");
  $("btn-sync-off").onclick = syncDisconnect;
  $("btn-sync-mine").onclick = () => syncKeep(true);
  $("btn-sync-theirs").onclick = () => syncKeep(false);
  $("btn-sync-take").onclick = () => { if(syncNewer){ syncNewer = null; syncNow("manual"); } };
  $("sync-auto").onchange = () => { syncRemember({auto: $("sync-auto").checked}); syncRender(); };
  $("sync-cid").addEventListener("input", () => tookSecret($("sync-cid"), "sync-msg"));
  $("sync-keys").onchange = syncKeysToggle;
  $("btn-sync-code-show").onclick = syncCodeShow;
  $("btn-sync-code-copy").onclick = async () => { try{ const c = await inv("cloud_code"); copy(c.code); toast("Sync code copied."); }catch(e){ syncNote(msg(e), "warn"); } };
  $("btn-sync-code-use").onclick = () => syncCodeUse($("in-sync-code").value);
  $("in-sync-code").addEventListener("keydown", e => { if(e.key === "Enter") syncCodeUse($("in-sync-code").value); });
  $("btn-sync-scan").onclick = syncScan;
  // A new code locks the keys anew: other devices then need the new code. Lost, the
  // cloud's keys are replaced with this device's, locked with a new code.
  confirmClick($("btn-sync-code-new"), "Click again: your other devices then need the new code", () => syncCodeUse("new"));
  confirmClick($("btn-sync-code-lost"), () => "Click again: the keys in the cloud are replaced with this " + dev() + "'s", () => syncCodeUse("new"));
  syncRender();
}
async function syncStart(){
  try{ syncSt = await inv("cloud_status"); }catch(e){ syncSt = null; }
  syncRender();
  if(syncSt && syncSt.connected && syncMem().auto !== false) await syncNow("start");
  setInterval(() => {
    if(!syncSt || !syncSt.connected || syncMem().auto === false || syncConflict) return;
    syncTicks++;
    const m = syncMem();
    if(!m.base || syncLocal() !== m.hash || syncTicks % SYNC_PEEK === 0) syncNow("auto");
  }, SYNC_EVERY);
}
