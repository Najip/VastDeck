// VastDeck presets.
//
// Everything a person may want to change is a named preset here instead of a value
// fixed in the code:
//   prompt   - system prompts
//   chat     - how the chat (Open WebUI) runs the model: prompt, context, Think, tools
//   admin    - chat-wide settings: sign-ups, memories, web search, the OpenAI connection
//   memories - lists of memories for the chat
//   rental   - what VastDeck rents with: image, model-server settings, a kept Deck choice
//   gpu      - per GPU type: KV cache, precision, memory use, largest context
// Built-in presets come from CAT.presets (which mirrors catalog.json). A person's
// changes to a built-in one are kept apart from it ("edits"), so a new app or catalog
// never overwrites them, and Reset to default simply forgets them. Presets never hold
// keys or tokens: such text is refused when typed and dropped when a file is loaded.
//
// The chat presets go only to the chat on this device: the rented machine provides
// the GPU, and the work (chats, memories, settings) stays here.
//
// Loaded before app.js. Nothing here runs until app.js has defined its helpers and
// calls psInit() from init(); render() reads presets through psState().

const PS_KEY = "vd.presets";
const PS_KINDS = ["prompt", "chat", "admin", "github", "memories", "rental"];
// GitHub's toolsets (github.rs TOOLSETS) and the tool id Open WebUI gives its server.
const GH_SETS = [["context", "Who you are"], ["repos", "Repositories"], ["issues", "Issues"], ["pull_requests", "Pull requests"],
                 ["actions", "Actions (CI runs)"], ["code_security", "Code security"], ["discussions", "Discussions"], ["gists", "Gists"],
                 ["notifications", "Notifications"], ["orgs", "Organizations"], ["users", "Users"], ["projects", "Projects"]];
const GH_TOOL = "server:mcp:vastdeck-github";
const GHIDRA_TOOL = "server:mcp:vastdeck-ghidra";
// A presets file is read here and saved by the program; the Android module's page
// hands it over as one argument, so it stays small (as PRESETS_MAX in basics.rs).
const PS_MAX_FILE = 64 * 1024;
// Presets travel in backups, which stay under 64 KB (backup.rs): they get most of
// that, and the rest is left for the other settings.
const PS_BUDGET = 40 * 1024;
const PS_FULL = "your presets would go over 40 KB, the most a backup can carry. Shorten or delete some first";
// Web search engines (search.rs ENGINES, plus DuckDuckGo). Google PSE is left out:
// Google ends its Custom Search JSON API on 1 January 2027.
const PS_ENGINES = [["duckduckgo", "DuckDuckGo (no key)"], ["brave", "Brave Search"], ["tavily", "Tavily"], ["kagi", "Kagi"],
                    ["serper", "Serper"], ["serpapi", "SerpApi"], ["exa", "Exa"], ["searxng", "SearXNG (your own)"]];
// Where each engine gives its key (SearXNG: its documentation, for running one).
const SK_GET = {brave: "https://api-dashboard.search.brave.com/app/keys", tavily: "https://app.tavily.com", kagi: "https://kagi.com/settings/api",
                serper: "https://serper.dev", serpapi: "https://serpapi.com/manage-api-key", exa: "https://dashboard.exa.ai", searxng: "https://docs.searxng.org"};
// Settings VastDeck sets itself on every rental; "More model-server settings" may not.
const PS_ENV_MANAGED = {OLLAMA_KV_CACHE_TYPE: "GPU tuning", OLLAMA_CONTEXT_LENGTH: "the plan's context",
                        OLLAMA_FLASH_ATTENTION: "the Flash attention box", OLLAMA_KEEP_ALIVE: "the Keep the model loaded field"};
const PS_SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/;

let PS = null;   // the state; psState() loads it
const psEmpty = () => ({v: 1, own: {prompt: [], chat: [], admin: [], github: [], memories: [], rental: []},
                        edits: {prompt: {}, chat: {}, admin: {}, github: {}, memories: {}, rental: {}}, use: {}, gpu: {}});

// ---------------------------------------------------------------- checking values
const psOk = v => ({ok: true, v});
const psNo = (why, secret) => ({ok: false, why, secret: !!secret});
const psSecret = s => typeof s === "string" && SECRET.test(s);
function psStr(v, max, empty){
  if(typeof v !== "string") return psNo("must be text");
  if(psSecret(v)) return psNo("that looks like a key or token, and presets never hold one", true);
  if(v.length > max) return psNo("too long (" + max + " characters at most)");
  if(!empty && !v.trim()) return psNo("cannot be empty");
  return psOk(v);
}
const psBool = v => typeof v === "boolean" ? psOk(v) : psNo("must be on or off");
function psInt(v, lo, hi, zeroOk){
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if(typeof n !== "number" || !Number.isInteger(n)) return psNo("must be a whole number");
  if(zeroOk && n === 0) return psOk(0);
  return n >= lo && n <= hi ? psOk(n) : psNo("must be from " + lo + " to " + hi);
}
const psEnum = (v, list) => list.includes(v) ? psOk(v) : psNo("is not one of the choices");
// GitHub's toolsets: known names only, kept in GitHub's order.
function psSets(v){
  if(!Array.isArray(v) || !v.every(x => GH_SETS.some(s => s[0] === x))) return psNo("is not a list of GitHub's toolsets");
  return psOk(GH_SETS.map(s => s[0]).filter(k => v.includes(k)));
}
// "KEY=value" lines for the model server. Keys VastDeck sets itself, and keys named
// like a secret, are refused: a key or token never goes on the rented machine.
function psEnv(text){
  const vars = {}, bad = [];
  String(text || "").split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim(); if(!l || l.startsWith("#")) return;
    const m = /^([A-Za-z_][A-Za-z0-9_]{0,63})=(.*)$/.exec(l);
    if(!m){ bad.push("line " + (i + 1) + " is not KEY=value"); return; }
    const k = m[1].toUpperCase(), v = m[2].trim();
    if(PS_ENV_MANAGED[k]) bad.push(k + " is set by " + PS_ENV_MANAGED[k]);
    else if(PS_SECRET_NAME.test(k)) bad.push(k + " looks like a key or password, and those never go on the rented machine");
    else if(v.length > 500) bad.push(k + " is too long");
    else vars[k] = v;
  });
  return {vars, bad};
}
function psDeck(v){
  if(v === null) return psOk(null);
  if(!v || typeof v !== "object" || typeof v.gpu !== "string" || v.gpu.length > 60 || !v.opt || typeof v.opt !== "object") return psNo("is not a Deck choice");
  const o = {};
  for(const k of Object.keys(OPT0)){
    if(!(k in v.opt)) continue;
    const x = v.opt[k];
    if(k === "more"){
      if(!x || typeof x !== "object") continue;
      o.more = {};
      Object.keys(x).slice(0, 40).forEach(mk => { const mv = x[mk];
        if(/^[A-Za-z0-9_]{1,40}$/.test(mk) && (typeof mv === "boolean" || (typeof mv === "number" && isFinite(mv)) || (typeof mv === "string" && mv.length <= 40))) o.more[mk] = mv; });
    }else if((typeof x === "number" && isFinite(x)) || typeof x === "boolean" || (typeof x === "string" && x.length <= 40)) o[k] = x;
  }
  return psOk({gpu: v.gpu, opt: o});
}
// One validator per field and kind.
const PS_SPEC = {
  prompt:   {text: v => psStr(v, 20000, true)},
  chat:     {shown: v => psStr(v, 60, true), prompt: v => psStr(v, 40, false), promptUnc: v => psStr(v, 40, true), ctx: v => psInt(v, 2048, 10485760, true),
             calling: v => psEnum(v, ["native", "legacy"]), think: psBool, web: psBool, memory: psBool, tools: psBool, webOn: psBool,
             compact: psBool, compactAt: v => psInt(v, 50, 90), keep: v => psInt(v, 10, 50),
             compactModel: v => typeof v === "string" && /^[A-Za-z0-9._:\/@+-]{0,200}$/.test(v) ? psOk(v) : psNo("is not a model id"),
             onModel: v => psEnum(v, ["ask", "new", "switch"])},
  admin:    {signup: psBool, memories: psBool, openai: psBool, ollama: psBool, web: psBool, engine: v => psEnum(v, PS_ENGINES.map(e => e[0])),
             results: v => psInt(v, 1, 10), concurrent: v => psInt(v, 1, 5)},
  github:   {on: psBool, readonly: psBool, toolsets: psSets},
  memories: {text: v => psStr(v, 20000, true)},
  rental:   {image: v => { const r = psStr(v, 200, false); return !r.ok ? r : /^[A-Za-z0-9][A-Za-z0-9._\-\/:@]*$/.test(v.trim()) ? psOk(v.trim()) : psNo("is not a container image name (like ollama/ollama:latest)"); },
             keep: v => typeof v === "string" && /^-?\d{1,6}[smh]?$/.test(v.trim()) ? psOk(v.trim()) : psNo("must be like -1 (always), 30m or 24h"),
             flash: psBool,
             env: v => { const r = psStr(v, 4000, true); if(!r.ok) return r; const e = psEnv(v); return e.bad.length ? psNo(e.bad[0]) : psOk(v); },
             deck: psDeck}
};
function psValid(kind, k, v){
  if(k === "name") return psStr(v, 60, false);
  const f = PS_SPEC[kind] && PS_SPEC[kind][k];
  return f ? f(v) : psNo("is not a setting of this preset");
}
const PS_GPU_SPEC = {kv: v => psEnum(v, ["q4_0", "q8_0", "f16"]), prec: v => psEnum(v, ["fp4", "fp8", "bf16"]),
                     mem: v => typeof v === "number" && v >= 0.5 && v <= 0.98 ? psOk(Math.round(v * 100) / 100) : psNo("must be from 50 to 98%"),
                     maxCtx: v => psInt(v, 2048, 10485760)};
function psCleanGpu(t){
  if(!t || typeof t !== "object") return null;
  const o = {};
  for(const k of Object.keys(PS_GPU_SPEC)) if(k in t){ const r = PS_GPU_SPEC[k](t[k]); if(r.ok) o[k] = r.v; }
  return Object.keys(o).length ? o : null;
}
// A stored or loaded preset, checked field by field. A field that fails falls back
// to the default; a preset holding a key or token is dropped whole.
function psCleanItem(kind, p, full){
  if(!p || typeof p !== "object") return {why: "a preset that is not one"};
  const item = {};
  if(full){
    if(typeof p.id !== "string" || !/^[A-Za-z0-9_\-]{1,40}$/.test(p.id)) return {why: "a preset without a usable id"};
    item.id = p.id;
  }
  const label = typeof p.name === "string" && !psSecret(p.name) ? "“" + p.name.slice(0, 60) + "”" : "a preset";
  if("name" in p){
    const n = psValid(kind, "name", p.name);
    if(!n.ok) return {why: label + " (" + n.why + ")", secret: n.secret};
    item.name = n.v;
  }else if(full) return {why: "a preset without a name"};
  for(const k of Object.keys(PS_SPEC[kind])){
    if(!(k in p)) continue;
    const r = psValid(kind, k, p[k]);
    if(r.ok) item[k] = r.v; else if(r.secret) return {why: label + " held a key or token", secret: true};
  }
  return {item};
}
function psClean(raw){
  const out = psEmpty(), dropped = [];
  if(!raw || typeof raw !== "object") return {state: out, dropped};
  for(const kind of PS_KINDS){
    const own = raw.own && Array.isArray(raw.own[kind]) ? raw.own[kind] : [];
    own.slice(0, 60).forEach(p => { const c = psCleanItem(kind, p, true);
      if(c.item && !psBuiltin(kind, c.item.id)) out.own[kind].push(c.item); else if(!c.item) dropped.push(c.why); });
    const ed = raw.edits && raw.edits[kind];
    if(ed && typeof ed === "object") Object.keys(ed).forEach(id => {
      if(!psBuiltin(kind, id)) return;
      const c = psCleanItem(kind, ed[id], false);
      if(c.item){ if(Object.keys(c.item).length) out.edits[kind][id] = c.item; } else dropped.push(c.why);
    });
    const u = raw.use && raw.use[kind];
    if(typeof u === "string" && /^[A-Za-z0-9_\-]{1,40}$/.test(u)) out.use[kind] = u;
  }
  if(raw.gpu && typeof raw.gpu === "object") Object.keys(raw.gpu).slice(0, 100).forEach(key => {
    if(!/^[A-Za-z0-9_.\-]{1,60}$/.test(key)) return;
    const t = psCleanGpu(raw.gpu[key]); if(t) out.gpu[key] = t;
  });
  return {state: out, dropped};
}

// ---------------------------------------------------------------- the presets
function psState(){
  if(!PS) PS = psClean(store.get(PS_KEY, null)).state;
  return PS;
}
const psBytes = s => new TextEncoder().encode(s).length;
// Keeps the presets, unless they grew past the budget: then the change is undone
// (the presets go back to what is stored) and the caller says why.
function psSave(){
  if(psBytes(JSON.stringify(psState())) > PS_BUDGET){ PS = null; psState(); return false; }
  store.set(PS_KEY, PS);
  return true;
}
const psBuiltins = kind => (CAT.presets && CAT.presets[kind]) || [];
const psBuiltin = (kind, id) => psBuiltins(kind).find(p => p.id === id) || null;
// The defaults a person's own preset starts from: the first built-in one.
function psDefaults(kind){ const b = Object.assign({}, psBuiltins(kind)[0] || {}); delete b.id; delete b.name; return b; }
function psList(kind){
  const S = psState();
  return psBuiltins(kind).map(b => { const e = S.edits[kind][b.id];
      return Object.assign({}, b, e || {}, {builtin: true, edited: !!e && Object.keys(e).length > 0}); })
    .concat(S.own[kind].map(p => Object.assign({}, psDefaults(kind), p, {builtin: false, edited: false})));
}
function psGet(kind, id){ const l = psList(kind); return l.find(p => p.id === id) || l[0]; }
const psUsed = kind => psGet(kind, psState().use[kind]);
// Changes one field of a preset: a built-in one keeps the change apart from it.
function psSet(kind, id, k, v){
  const r = psValid(kind, k, v);
  if(!r.ok) return r;
  const S = psState(), b = psBuiltin(kind, id);
  if(b){
    const e = Object.assign({}, S.edits[kind][id] || {});
    if(JSON.stringify(b[k]) === JSON.stringify(r.v)) delete e[k]; else e[k] = r.v;
    if(Object.keys(e).length) S.edits[kind][id] = e; else delete S.edits[kind][id];
  }else{
    const p = S.own[kind].find(x => x.id === id);
    if(!p) return psNo("that preset is gone");
    p[k] = r.v;
  }
  return psSave() ? r : psNo(PS_FULL);
}
const psNewId = () => "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function psUniqueName(kind, base){
  const names = new Set(psList(kind).map(p => p.name));
  if(!names.has(base)) return base;
  for(let n = 2; ; n++) if(!names.has(base + " " + n)) return base + " " + n;
}
function psAdd(kind, from, name){
  const p = Object.assign({}, from); delete p.builtin; delete p.edited;
  p.id = psNewId(); p.name = psUniqueName(kind, name.slice(0, 60));
  if(psState().own[kind].length >= 60) return null;
  psState().own[kind].push(p);
  return psSave() ? p.id : null;
}
function psDelete(kind, id){
  const S = psState();
  S.own[kind] = S.own[kind].filter(p => p.id !== id);
  if(S.use[kind] === id) delete S.use[kind];
  psSave();
}
function psReset(kind, id){ delete psState().edits[kind][id]; psSave(); }
function psUse(kind, id){ psState().use[kind] = id; psSave(); }

// VastDeck's logo (64 px), the picture of the chat models VastDeck sets in Open WebUI.
// Open WebUI's own logo and name stay where they are.
const VD_LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAJjUlEQVR42uWbXWwc1RXHf+fOzK6dD5SIpqFpIWlCTKBJoSovrSAf4jEUCVWOxANUqlCrUvUBqU99sSy1lWikIvpAVQnRELVCwg+8gPpSmm+bfJEADYFCA8GBlip2Ykpie3fuPX24M97Z2dm1s7uO1M1Iox3f8czc/zn3nv/5uFcoOIaG1AwPiwNgm4YPf48dzrHTwH2qrBfHSgAUJPuba4PcdVFbwf26/y1oy36vrk24JMI5dRwOhVc/GGXfgQMSN2DKHJJvGBzUYGRELMDDT+tjOJ7AcW8QEjgLxKC6MNBNgS5QUNciCBSMQBD4X2uxRjiB8uxzv5a9eWyFAhh8SYORXWIf/JVuivr4fRCxXWOwFVDFCoiAWSzNzyeEQs3n7qM4ERQliCIvkLjC/mqFn7zwW3k3LwTJg3/oKd0RRrxoAlZXr2IRRBTTqbY7Blok7Hnuq8MJaLmPQB2fVas88vxu2ZcVggEYUjUp+KDEy6qsrl4lFiEQri946RL4ZEoYEYLZaWJ1rI5CXv7Rk7pjZETs0JAaAEmNw86ndGMpYlSUL9kKTiQz1K8jeLoEPt/mHC6KMKJcnJ3hu3t+J+8PDamRoSE1+8GsXMprYZmtiebDXgKfmRJxuY+wWuXgmqU8ADgBeOg3+lipjxcqV7BGCHoNfF0fFNvXT1Cd5gd/eFr2yuCQlirLGAsDvmUrKGAaPtIj4AVQxUUR4mJO3bKc75jZpWwVuMdWoJfBZ+6ZuArAPZ9OsdWI48EwxKji6GHw2X6J4sIQI8KDRgz3OwuJk9Pz4FFQRdSCcdwfYlmP80PjRgCfXBtnQYX1ocCKOt++98H7xxREWWGKgoKeBp8TRNjyI1307bsFnm6BT67Dph9eoASbtYn6ZklOzQuHeSK8Fm11wukw8gwXLNUmL1GXua45G3Pgs9cL0jyAqwlMM/c169BkcgDtJFwaRkBb4BXCYM7F9FyaQTt3ndx3moSfTcCnAjWSjBypy/bUSVKSUNbaDrJNQNgueAFmq7DhNvjp931HRHLzNP2gQGzhmT/Bvy5CKSzojEC1Al9ZBT971AtWaXxfKvgggOf+DO+fg/6yF247GaaQnKG6FsNSjuDDT6Aaw9pbmPfYMgDnP4X+CKzW251A4EoFNm+E29bM/67xT+H8BShFbYDPvMdIK4PWAjzq58+VGfjLqG+yNpnzuTNtv3sAoiDpcM64uWQ6bR6of6boXQB/PQBXr0Bgknddi+Yz1wZtg1KSX6ewpAzH34GJKT8s0+GcPU3gfwfWwqqVEFdr81uS+R3HcPMKGPh6/TPZE/w3Ll2GU29Df18tQduuL2I64Xmc1+jEZTh8uuZhFaWeVWHZEti0DiqJALLvr1Rg4zpYvrTGJvkjfffYCZiYhCj0fWjbEUunQCdOjqo3agff8MCMKbSDc53/5qaan5A3wFsGmgtR1b+7UoUjR7390Q7Ai2anQMHcWKgxUQflkjduJ88mnXXFTABw1wZYsdwP+dT+WAs3LYU7b6//3yIBnv47jH/iv6navubnRkBDHNCGMUm5fd/x5gBEfIdvXgEbbvVD3iQp58osrPsqrF6VgJLmAjw01sRoX0v8odliSsYIthvYOOe5+MwH8M9x31nnmmvx7jvqh6+1cNfGmq3IH875d354Hs6+B33l5PkOS2qSUV5nJSo8j8/Mwt+ONefuVItb7oClS8AlVNdXgm8MzM/9B0f9NwLTeeQ5vx9wjUPKqR8Fx9+GyanEGGrxNLhlFaxbA9WqtwVrvgzrbk06ZIqN36XLcPJNT7vOdq55tJUf0I5UHZQCmLwMR96Y35pvHvBAqlXYtNFTWrP/Bxg7DpcuJbFHp5XkjNJNN5MZqlAO4dDJ1pQIsGWTpzKDF0aRwOaorwJjRz3d5n2EtsroWl9R7lomZ44SP4HTTSgxHeLrvgarbobly+CODcXskQrkrTM16qOIrtvQPHNGsEvga4E7GIUDx5pTonMQhnD7Wli7xhvEIvpL/z7yei4kbhd8gSDCpn5Am2kstdDXB2f+AR9d8Jp2rtG4pdPg8y8ySUqpF5IxcH4czrzrDaza7qwhyGII26nZz5fDCwz89yocOOoF0OB9JcLYcmcmoSHFtuLwKMxMJzGC6x54yTlxXQM/NwrKcOxNmPq8mBLBD/2bljcKIDV+U1Nw8lTi+Gh3NV/vCnc5e6vqKXFiEkZbUCK0DpyOHoeJiSSD5LoHPlMprhVDu7kyI/2NQjh8zHN9M0osGvnG+GdGj0IULQL4TFqvwTR1K2/vnHdxz4/DWy2ixCKGAHj7Hfh43FOfa8L9nWi+LhhqsPwdaL7uOqGtA2OtDV1h1HfEa16aGeg2wef7aBatXIU3hv19cOY9+KhFlJiP+s6Pw9mznk4LLX8H4PP3zaLV6rQ2n2em4dDrLPg4csQ/Uxj1dQt83gguVqEydYxOnPKUmEaERZZfJKG+N/wzzi2e5huM4KItSyFJnE7C6yda2wERT32Tk/6ZfODSTc3PGcF5P9JpiTo5S6H36aenvVW31mvYuloNYHoaxsZqofGigM/38dFf+AHZ9RcXtKnzEWAUNQpJxHP/xMX6gudiga8LhrgO4FNa/Pd/GnP5maWthOHig6+vDl8n8Nl6YsuOuXnWCHRJ89SNgOu1LEUzDKC5uj+LP+eL7ofXE3xHObxugC/olzGOy6nLeiOBF78I47JRwznjPS53o4BXxYW+rH7OoBwKfClab5hhL2iyDOeQMfCKreDQWoa4l8EnfoeJYxyOV8wXZQ6inI5Kc3tsehe8X9ThSp6KT5dnOGhGhqWi8ExgfJzS45pHBA0EMcozwyNSkWTzkLlwldeiMltnp4mN1BZP9Qx4H3HG/SXC6iwHSx/zANtxBmB4WGILj7uYi1FE6JKp0EvgneJKAaG1XIwDHh9OdpSa4WFxQ0Nq9uyW92PLLhGmShFGlbjluoH/kzmfar4cYIww5Sy7du/xO8aGh6Vm89LNhD98UneUyrxohNWVGSzpbtEurgxfSJmtE/c243Y7BO2PCNTy2Yzlkd17Zd9Lgxrsym6cBBgZETs4qMHzT8u+6Qrb4yr7+/oJSlGyhkCxqglLFCw4lBZt+YRL0yX6TQKWVouj8+CTPtok8DJLSgSxZX88w/bde/2u0V1FW2eLNk//+Of6mBGeUMe9QUCgNlmcoN3d9NytJIwRn0fMbp4W5dlf/nGBm6cp2D6/bZuGm77NDrXsDIT7nLJeYOVi7gduewoIlwycc47DgfDq6Ifzb5//H/GSNQIWQSNxAAAAAElFTkSuQmCC";
// ---------------------------------------------------------------- used by app.js
// The GPU as VastDeck runs the model on it: the catalog's tuning, with this
// person's changes for that GPU type on top.
function gpuTuned(g){
  const t = g && psState().gpu[g.key];
  return t ? Object.assign({}, g, {opt: Object.assign({}, g.opt, t), tuned: true}) : g;
}
const rentalNow = () => psUsed("rental");
// open-webui's own image, the old default, gets no SSH on Vast any more (see
// docker/Dockerfile): a preset that still names it rents VastDeck's build instead.
const OLD_IMAGE = "ghcr.io/open-webui/open-webui:ollama";
const fixImage = i => (i || "").trim() === OLD_IMAGE ? CAT.image : i;
const rentalImage = () => fixImage(rentalNow().image) || CAT.image;
// What the model server on the instance is started with. Open WebUI is named
// VastDeck: it shows itself as "VastDeck (Open WebUI)", keeping its own name and logo
// beside ours. A template's own WEBUI_NAME wins.
function rentalEnv(p){
  const r = rentalNow();
  // This PC's public key, for the onstart's SSH repair (app.js, sshRepair). Public, so safe in the environment.
  const pk = pubkeyB64() ? {VASTDECK_PUBKEY_B64: pubkeyB64()} : {};
  return Object.assign({WEBUI_NAME: "VastDeck"}, pk, psEnv(r.env).vars, {OLLAMA_FLASH_ATTENTION: r.flash === false ? "0" : "1", OLLAMA_KV_CACHE_TYPE: p.g.opt.kv,
                                           OLLAMA_KEEP_ALIVE: r.keep || "-1", OLLAMA_CONTEXT_LENGTH: String(p.ctx)});
}
// Added to the Deck's "Looking for" line when a rental template other than the
// built-in default is in use.
function rentalLabel(){
  const r = rentalNow(), first = psBuiltins("rental")[0];
  return r && first && r.id === first.id && !r.edited ? "" : " Rental template: " + r.name + ".";
}

// ---------------------------------------------------------------- prompts that fit the model
// A prompt names the model and what it runs on through placeholders, filled in for
// the model and GPU the Deck uses when the presets are applied. {date} becomes Open
// WebUI's own {{CURRENT_DATE}}, so each chat gets its day; Open WebUI's other
// {{VARIABLES}} ({{USER_NAME}} and the like) pass through for it to fill.
const PS_FILL = ["model", "kind", "build", "gpu", "vram", "context", "date"];
function psFillValues(ctx){
  const p = plan;
  return {model: p.m.name, kind: modelKind(p.m) === "abl" ? "uncensored" : "regular",
          build: p.build || (p.s === "vllm" ? String(p.prec).toUpperCase() : "GGUF"),
          gpu: p.n + "× " + p.g.name, vram: p.vram > 0 ? p.vram + " GB" : "unknown", context: kOf(ctx) + " tokens", date: "{{CURRENT_DATE}}"};
}
// {tools}: how to use each tool pack that is installed where the terminal runs (the
// catalog's toolGuides, in the order of the packs), for the reverse engineering prompt.
// Ghidra's bridge is named only when the chat gets it (Add-ons).
function psToolsText(){
  const guides = CAT.toolGuides || {}, packs = toolsSt && Array.isArray(toolsSt.packs) ? toolsSt.packs : [];
  const have = packs.filter(p => p.have && guides[p.id] && (p.id !== "ghidra-mcp" || adGet().ghidra));
  if(!have.length) return guides.none || "No tool packs are installed yet.";
  const where = toolsSt.place === "windows" ? guides.windows : guides.unix;
  return (where ? where + "\n\n" : "") + have.map(p => "### " + p.name + "\n" + guides[p.id]).join("\n\n");
}
function psFill(text, ctx){
  const v = psFillValues(ctx);
  return String(text || "").replace(/\{(model|kind|build|gpu|vram|context|date)\}/g, (_, k) => v[k]).replace(/\{tools\}/g, () => psToolsText());
}
// The prompt a chat preset uses for the Deck's model: its own for uncensored models
// when it names one.
function psPromptFor(c){
  const unc = modelKind(plan.m) === "abl" && c.promptUnc && psList("prompt").some(p => p.id === c.promptUnc);
  return {p: psGet("prompt", unc ? c.promptUnc : c.prompt), unc: modelKind(plan.m) === "abl"};
}
const psCtxOf = c => c.ctx > 0 ? c.ctx : plan.ctx;
// Where a chat is compacted: its share of the chat model's context, in tokens.
const psCompactAt = c => Math.round(psCtxOf(c) * (c.compactAt || 75) / 100);
// Who sums up: the chat model itself, or a model Open WebUI listed at the last Apply
// (kept per device in vd.webui.models), or the one chosen before, even if not listed.
function psCompactModels(p){
  const seen = store.get("vd.webui.models", []), list = Array.isArray(seen) ? seen.filter(m => typeof m === "string").slice(0, 300) : [];
  const out = [["", "The chat model itself (recommended)"], [HELPER_ID, "The helper model (Options in step 1: Helper model)"]].concat(list.filter(m => m !== HELPER_ID).map(m => [m, m]));
  if(p && p.compactModel && p.compactModel !== HELPER_ID && !list.includes(p.compactModel)) out.push([p.compactModel, p.compactModel + " (not listed by Open WebUI at the last Apply)"]);
  return out;
}
// The chat model preset for the Deck's model now: its prompt, context and compaction.
function psChatNow(c){
  const u = psPromptFor(c), num = psCtxOf(c);
  return "For the Deck's model now (" + plan.m.name + ", " + (u.unc ? "uncensored" : "regular") + "): the prompt “" + u.p.name + "”, with " + kOf(num) + " context" +
    (c.compact !== false ? ", compacting at " + kOf(psCompactAt(c)) + "." : ".") +
    (c.compact !== false && c.compactModel === HELPER_ID ? (helperNow() ? " The helper model (" + helperNow().name.replace(/ \(.*/, "") + ") sums up, with up to " + kOf(helperCtx()) + " of context" +
      (helperCtx() < psCompactAt(c) ? ": less than a chat holds at that point, so its summary is cut short. Choose Llama 3.2 3B as the helper, or compact earlier." : ".")
      : " No helper model is chosen (Options in step 1), so the chat model sums up.") :
     c.compact !== false && c.compactModel ? " " + c.compactModel + " then gets the whole chat up to that point in one message: its context must hold about " + kOf(psCompactAt(c)) + ", or Open WebUI's summary comes out cut short." : "");
}

// ---------------------------------------------------------------- the Presets tab
const PS_UI = {
  chat: {title: "Chat model", use: true, item: "chat model preset",
    help: "How the chat on this PC (Open WebUI) runs the model. Send it there with Apply presets.",
    fields: [{k: "shown", type: "text", label: "Name shown in the chat", max: 60},
             {k: "prompt", type: "select", label: "System prompt", options: () => psList("prompt").map(p => [p.id, p.name])},
             {k: "promptUnc", type: "select", label: "For uncensored models", options: () => [["", "The same prompt"]].concat(psList("prompt").map(p => [p.id, p.name]))},
             {k: "ctx", type: "select", label: "Context", num: true, options: () => [[0, "Auto (from the plan)"]].concat(CTX_STEPS.slice().reverse().map(c => [c, kOf(c)]))},
             {k: "calling", type: "select", label: "Tool calling", options: () => [["native", "Native"], ["legacy", "Legacy (older models)"]]},
             {k: "think", type: "check", label: "Think before answering (slower)"},
             {k: "web", type: "check", label: "May search the web"},
             {k: "memory", type: "check", label: "May use memory"},
             {k: "tools", type: "check", label: "May use built-in tools"},
             {k: "webOn", type: "check", label: "Web search on in new chats"},
             {k: "compact", type: "check", label: "Compact long chats: when a chat nears the context, Open WebUI sums up its oldest part"},
             {k: "compactAt", type: "select", label: "Compact at", num: true,
              options: () => [[60, "60% of the context"], [70, "70% of the context"], [75, "75% (recommended)"], [80, "80% of the context"], [85, "85% of the context"], [90, "90% of the context"]]},
             {k: "keep", type: "select", label: "Then keep, as it was", num: true,
              options: () => [[20, "20% of it"], [30, "30% of it"], [40, "40% (usual)"], [50, "50% of it"]]},
             {k: "compactModel", type: "select", label: "Summed up by", options: p => psCompactModels(p)},
             {k: "onModel", type: "select", label: "When the Deck's model changes",
              options: () => [["ask", "Ask me at Apply (recommended)"], ["new", "Make a new chat model for it"], ["switch", "Switch this chat model to it"]]}]},
  prompt: {title: "System prompts", use: false, item: "prompt",
    help: "What the chat model is told before every conversation. The Chat model preset chooses which one it uses.",
    fields: [{k: "text", type: "area", label: "Prompt", rows: 9}]},
  admin: {title: "Chat settings", use: true, item: "chat settings preset",
    help: "Settings for the whole chat on this PC. A search engine's key is kept under Keys for the chat, never in a preset.",
    fields: [{k: "signup", type: "check", label: "Let other people sign up"},
             {k: "memories", type: "check", label: "Memories on"},
             {k: "openai", type: "check", label: "Keep the OpenAI connection on"},
             {k: "ollama", type: "check", label: "Reach the model through VastDeck's tunnel (no key)"},
             {k: "web", type: "check", label: "Web search on"},
             {k: "engine", type: "select", label: "Search engine", options: () => PS_ENGINES},
             {k: "results", type: "num", label: "Results per search", min: 1, max: 10},
             {k: "concurrent", type: "num", label: "Searches at once", min: 1, max: 5}]},
  github: {title: "GitHub tools", use: true, item: "GitHub preset",
    help: "GitHub's own tools for the chat on this PC, reached with your GitHub token (Keys for the chat). Read only, the chat can look at your repositories, issues and runs but not change them.",
    fields: [{k: "on", type: "check", label: "Give the chat GitHub's tools"},
             {k: "readonly", type: "check", label: "Read only (the chat cannot change anything on GitHub)"},
             {k: "toolsets", type: "checks", label: "What the chat may reach (none ticked: GitHub's usual set)", options: () => GH_SETS}]},
  memories: {title: "Memories", use: true, item: "memory list",
    help: "Facts the chat keeps about you. Applying adds the ones it does not have yet, and never adds one twice.",
    fields: [{k: "text", type: "area", label: "One memory per line (lines starting with # are skipped)", rows: 8}]},
  rental: {title: "Rental template", use: true, item: "rental template",
    help: "What VastDeck rents with: the container image and the model server's settings. It can also keep a Deck choice (GPU, count, disk, filters) to load later.",
    fields: [{k: "image", type: "text", label: "Container image", max: 200, wide: true},
             {k: "keep", type: "text", label: "Keep the model loaded (-1 = always)", max: 12},
             {k: "flash", type: "check", label: "Flash attention"},
             {k: "env", type: "area", label: "More model-server settings, one KEY=value per line", rows: 3}]}
};
const psShown = {};   // which preset each card shows
function psNote(kind, text, warn){ const n = $("ps-" + kind + "-note"); if(n){ n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); } }
function psTag(kind, p){
  const bits = [];
  if(PS_UI[kind].use) bits.push(psUsed(kind).id === p.id ? "In use" : "Not in use");
  bits.push(p.builtin ? (p.edited ? "built-in, changed" : "built-in") : "yours");
  return bits.join(" · ");
}
function psField(kind, p, f){
  const id = "ps-" + kind + "-f-" + f.k, w = el("div", "psf" + (f.type === "check" ? " chk2" : ""));
  let input;
  if(f.type === "checks"){
    // Several choices at once: the value is the list of the ticked ones.
    w.appendChild(el("div", "lbl", f.label));
    input = el("div", "pschecks");
    const have = new Set(Array.isArray(p[f.k]) ? p[f.k] : []);
    f.options().forEach(([v, t]) => { const l = el("label"), c = el("input"); c.type = "checkbox"; c.value = v; c.checked = have.has(v);
      l.appendChild(c); l.appendChild(document.createTextNode(" " + t)); input.appendChild(l); });
    w.appendChild(input);
  }else if(f.type === "check"){
    input = el("input"); input.type = "checkbox"; input.checked = !!p[f.k];
    const lab = el("label"); lab.appendChild(input); lab.appendChild(document.createTextNode(" " + f.label)); w.appendChild(lab);
  }else{
    const lab = el("label", "lbl", f.label); lab.htmlFor = id; w.appendChild(lab);
    if(f.type === "area"){ input = el("textarea"); input.rows = f.rows || 4; input.value = p[f.k] || ""; input.spellcheck = false; }
    else if(f.type === "select"){
      input = el("select");
      f.options(p).forEach(([v, t]) => { const o = el("option", null, t); o.value = String(v); input.appendChild(o); });
      input.value = String(p[f.k]);
      if(input.selectedIndex < 0 && input.options.length) input.selectedIndex = 0;
    }else{
      input = el("input"); input.type = f.type === "num" ? "number" : "text";
      if(f.type === "num"){ input.min = f.min; input.max = f.max; }
      if(f.max && f.type === "text") input.maxLength = f.max;
      input.value = p[f.k] == null ? "" : String(p[f.k]); input.spellcheck = false; input.autocomplete = "off";
    }
    w.appendChild(input);
  }
  input.id = id;
  const read = () => f.type === "checks" ? [...input.querySelectorAll("input:checked")].map(c => c.value)
    : f.type === "check" ? input.checked : f.type === "num" ? (input.value.trim() === "" ? NaN : Number(input.value))
    : f.type === "select" && f.num ? Number(input.value) : input.value;
  const commit = () => {
    const r = psSet(kind, p.id, f.k, read());
    if(!r.ok){
      if(r.secret){ input.value = ""; psSet(kind, p.id, f.k, ""); }
      psNote(kind, f.label + ": " + r.why + (r.secret ? ". The field was cleared." : ". Not saved."), true);
      return;
    }
    psNote(kind, "");
    $("ps-" + kind + "-tag").textContent = psTag(kind, psGet(kind, p.id));
    psButtons(kind, psGet(kind, p.id));
    if(kind === "rental") render();
    if(kind === "prompt" && f.k === "text") psRenderCard("chat");
    if(kind === "chat" && ["prompt", "promptUnc", "ctx", "compact", "compactAt", "compactModel"].includes(f.k)){
      const w = $("ps-chat-now"); if(w) w.textContent = psChatNow(psGet("chat", p.id));
    }
  };
  input.addEventListener(["check", "checks", "select"].includes(f.type) ? "change" : "input", commit);
  return w;
}
function psButtons(kind, p){
  const u = $("ps-" + kind + "-use"); if(u) u.disabled = psUsed(kind).id === p.id;
  $("ps-" + kind + "-del").disabled = p.builtin;
  $("ps-" + kind + "-reset").disabled = !(p.builtin && p.edited);
}
function psRenderCard(kind){
  const box = $("ps-" + kind); if(!box) return;
  const ui = PS_UI[kind], list = psList(kind);
  if(!list.some(p => p.id === psShown[kind])) psShown[kind] = (PS_UI[kind].use ? psUsed(kind) : list[0]).id;
  const p = psGet(kind, psShown[kind]);
  box.innerHTML = "";
  box.appendChild(el("h2", null, ui.title));
  box.appendChild(el("p", "hint top", ui.help));
  const top = el("div", "pstop"), sel = el("select"); sel.id = "ps-" + kind + "-sel";
  list.forEach(x => { const o = el("option", null, x.name); o.value = x.id; sel.appendChild(o); });
  sel.value = p.id;
  sel.onchange = () => { psShown[kind] = sel.value; psRenderCard(kind); };
  top.appendChild(sel);
  const tag = el("span", "pstag", psTag(kind, p)); tag.id = "ps-" + kind + "-tag"; top.appendChild(tag);
  box.appendChild(top);
  const btns = el("div", "btns");
  const cur = () => psGet(kind, p.id);   // the preset as it is now (its fields change without a new card)
  const b = (suffix, text, fn) => { const x = el("button", "btn sm", text); x.type = "button"; x.id = "ps-" + kind + "-" + suffix; x.onclick = fn; btns.appendChild(x); return x; };
  if(ui.use) b("use", "Use this", () => { psUse(kind, p.id); psRenderCard(kind); if(kind === "rental") render(); toast("“" + cur().name + "” is now the " + ui.item + " in use."); });
  const added = id => {
    if(!id){ psNote(kind, "Not added: " + (psState().own[kind].length >= 60 ? "60 of your own is the most" : PS_FULL) + ".", true); return; }
    psShown[kind] = id; psRenderCard(kind); if(kind === "prompt") psRenderCard("chat");
  };
  b("new", "New", () => { const fresh = psDefaults(kind); if("text" in fresh) fresh.text = ""; added(psAdd(kind, fresh, "New " + ui.item)); });
  b("dup", "Copy", () => { const c = cur(); added(psAdd(kind, c, c.name + " (copy)")); });
  const del = b("del", "Delete", () => {});
  confirmClick(del, "Click again to delete", () => { psDelete(kind, p.id); psShown[kind] = null; psRenderCard(kind);
    if(kind === "prompt") psRenderCard("chat"); if(kind === "rental") render(); });
  b("reset", "Reset to default", () => { psReset(kind, p.id); psRenderCard(kind); if(kind === "prompt") psRenderCard("chat"); if(kind === "rental") render(); toast("“" + cur().name + "” is back to its default."); });
  box.appendChild(btns);
  // The name, then the preset's own fields.
  const nw = el("div", "psf"), nl = el("label", "lbl", "Name"), ni = el("input");
  ni.type = "text"; ni.id = "ps-" + kind + "-name"; ni.maxLength = 60; ni.value = p.name; ni.autocomplete = "off"; nl.htmlFor = ni.id;
  ni.addEventListener("input", () => {
    const r = psSet(kind, p.id, "name", ni.value);
    if(!r.ok){ if(r.secret) ni.value = ""; psNote(kind, "Name: " + r.why + (r.secret ? ". The field was cleared." : ". Not saved."), true); return; }
    psNote(kind, ""); const o = sel.querySelector('option[value="' + p.id + '"]'); if(o) o.textContent = r.v;
    if(kind === "prompt") psRenderCard("chat");
  });
  nw.appendChild(nl); nw.appendChild(ni); box.appendChild(nw);
  // In their order: short fields side by side, text boxes, check boxes and long
  // fields across the whole card.
  let grid = null;
  ui.fields.forEach(f => {
    if(f.wide || ["area", "check", "checks"].includes(f.type)){ grid = null; box.appendChild(psField(kind, p, f)); return; }
    if(!grid) grid = box.appendChild(el("div", "psgrid"));
    grid.appendChild(psField(kind, p, f));
  });
  if(kind === "prompt"){
    box.appendChild(el("p", "hint", "Placeholders, filled in for the Deck's model when applied: " + PS_FILL.map(k => "{" + k + "}").join(" ") +
      ". Open WebUI's own {{USER_NAME}} and the like work too."));
    const d = el("details", "more"), sm = el("summary", null, "Preview for the Deck's model (" + plan.m.name + ")"), pre = el("div", "ps-prev");
    pre.id = "ps-prompt-preview"; pre.textContent = psFill(p.text, psCtxOf(psUsed("chat")));
    d.append(sm, pre); box.appendChild(d);
    $("ps-prompt-f-text").addEventListener("input", () => { pre.textContent = psFill($("ps-prompt-f-text").value, psCtxOf(psUsed("chat"))); });
  }
  if(kind === "chat"){
    const w = el("p", "hint");
    w.id = "ps-chat-now";
    w.textContent = psChatNow(p);
    box.appendChild(w);
  }
  if(kind === "rental"){
    const bx = el("div", "btns"), keep = el("button", "btn sm", "Keep the Deck choice here"), load = el("button", "btn sm", "Load it into the Deck");
    keep.type = load.type = "button"; keep.id = "ps-rental-take"; load.id = "ps-rental-load";
    keep.onclick = () => {
      const r = psSet("rental", p.id, "deck", {gpu: pick.gpu, opt: JSON.parse(JSON.stringify(opt))});
      psRenderCard("rental");
      if(r.ok) toast("The Deck's GPU and options are kept in “" + cur().name + "”."); else psNote("rental", "Not kept: " + r.why + ".", true);
    };
    load.disabled = !p.deck;
    load.onclick = () => { if(psDeckLoad(cur())) toast("Loaded “" + cur().name + "” into the Deck."); };
    bx.appendChild(keep); bx.appendChild(load); box.appendChild(bx);
    const d = el("p", "hint", psDeckText(p.deck)); d.id = "ps-rental-deck"; box.appendChild(d);
  }
  const note = el("p", "hint"); note.id = "ps-" + kind + "-note"; box.appendChild(note);
  psButtons(kind, p);
}
function psDeckText(d){
  if(!d) return "No Deck choice kept in this template.";
  const g = allGpus().find(x => x.key === d.gpu), o = d.opt || {};
  return "Keeps: " + (o.count || 1) + "× " + (g ? g.name : d.gpu) + ", disk " + (o.disk > 0 ? o.disk + " GB" : "Auto") +
    (o.maxDph > 0 ? ", up to $" + Number(o.maxDph).toFixed(2) + "/hr" : "") + (o.region && o.region !== "any" && REGIONS[o.region] ? ", " + REGIONS[o.region].name : "") + ".";
}
// Puts a template's kept Deck choice back on the Deck.
function psDeckLoad(p){
  const d = p && p.deck; if(!d) return false;
  if(allGpus().some(g => g.key === d.gpu)) pick.gpu = d.gpu;
  for(const k of Object.keys(opt)) delete opt[k];
  Object.assign(opt, OPT0, d.opt, {more: Object.assign({}, d.opt.more || {})});
  savePick(); clearOffers(); render();
  return true;
}

// GPU tuning: one entry per GPU type, shown for the Deck's GPU unless another is picked.
let psGpuKey = null;
function psRenderGpu(){
  const box = $("ps-gpu"); if(!box) return;
  const gpus = allGpus();
  if(!gpus.some(g => g.key === psGpuKey)) psGpuKey = (gpus.find(g => g.key === pick.gpu) || gpus[0]).key;
  const base = gpus.find(g => g.key === psGpuKey), g = gpuTuned(base), t = psState().gpu[psGpuKey];
  box.innerHTML = "";
  box.appendChild(el("h2", null, "GPU tuning"));
  box.appendChild(el("p", "hint top", "How VastDeck runs the model on each GPU type. The plan on the Deck uses it at once."));
  const top = el("div", "pstop"), sel = el("select"); sel.id = "ps-gpu-sel";
  gpus.forEach(x => { const o = el("option", null, x.name); o.value = x.key; sel.appendChild(o); });
  sel.value = psGpuKey; sel.onchange = () => { psGpuKey = sel.value; psRenderGpu(); };
  top.appendChild(sel); const tag = el("span", "pstag", t ? "changed" : "default"); tag.id = "ps-gpu-tag"; top.appendChild(tag);
  box.appendChild(top);
  const grid = el("div", "psgrid");
  const field = (k, label, options, toVal) => {
    const w = el("div", "psf"), lab = el("label", "lbl", label), s = el("select"); s.id = "ps-gpu-f-" + k; lab.htmlFor = s.id;
    options.forEach(([v, txt]) => { const o = el("option", null, txt); o.value = String(v); s.appendChild(o); });
    s.value = String(g.opt[k]);
    s.onchange = () => {
      const r = PS_GPU_SPEC[k](toVal(s.value));
      if(!r.ok){ psNote("gpu", label + ": " + r.why + ".", true); return; }
      const S = psState(), cur = Object.assign({}, S.gpu[psGpuKey] || {});
      if(base.opt[k] === r.v) delete cur[k]; else cur[k] = r.v;
      if(Object.keys(cur).length) S.gpu[psGpuKey] = cur; else delete S.gpu[psGpuKey];
      const saved = psSave(); psRenderGpu(); render();
      if(!saved) psNote("gpu", "Not saved: " + PS_FULL + ".", true);
    };
    w.appendChild(lab); w.appendChild(s); grid.appendChild(w);
  };
  field("kv", "KV cache", [["q4_0", "q4_0 (smallest)"], ["q8_0", "q8_0"], ["f16", "f16 (most exact)"]], v => v);
  field("prec", "Precision (vLLM)", [["fp4", "FP4 (Blackwell)"], ["fp8", "FP8"], ["bf16", "BF16"]], v => v);
  const mems = [0.80, 0.85, 0.88, 0.90, 0.92, 0.95];
  if(!mems.includes(g.opt.mem)) mems.push(g.opt.mem);
  field("mem", "GPU memory use (vLLM)", mems.sort((a, b) => a - b).map(m => [m, Math.round(m * 100) + "%"]), v => Number(v));
  const ctxs = CTX_STEPS.slice().reverse(); if(!ctxs.includes(g.opt.maxCtx)) ctxs.push(g.opt.maxCtx);
  field("maxCtx", "Largest context", ctxs.sort((a, b) => a - b).map(c => [c, kOf(c)]), v => Number(v));
  box.appendChild(grid);
  const bx = el("div", "btns"), rs = el("button", "btn sm", "Reset to default"); rs.type = "button"; rs.id = "ps-gpu-reset"; rs.disabled = !t;
  rs.onclick = () => { delete psState().gpu[psGpuKey]; psSave(); psRenderGpu(); render(); toast(base.name + " is back to its default tuning."); };
  bx.appendChild(rs); box.appendChild(bx);
  const o = base.opt;
  const note = el("p", "hint", "Default for " + base.name + ": KV cache " + o.kv + ", " + String(o.prec).toUpperCase() + ", " + Math.round(o.mem * 100) + "% memory, up to " + kOf(o.maxCtx) + " context.");
  note.id = "ps-gpu-note"; box.appendChild(note);
}
function psRenderAll(){ ["chat", "prompt", "admin", "github", "memories", "rental"].forEach(psRenderCard); adRender(); psRenderGpu(); ghLoad(); skLoad(); termLoad(); psOwuiHow(); owFind(); }

// ---------------------------------------------------------------- finding Open WebUI on this device
// Its port is looked for, so it need not be known: the port in the field first, then
// the usual ones (3000 as VastDeck's guide starts it, 8080 Open WebUI's own, and the
// next of each). The one that answers /api/config as Open WebUI is filled in. Never
// the tunnel's chat port: that is the Open WebUI on the rented machine.
const OW_PORTS = [3000, 8080, 3001, 8081];
let owFinding = false, owFoundAt = 0;
function owNote(text, warn){ const n = $("txt-ow-found"); n.textContent = text || ""; n.hidden = !text; n.className = "hint" + (warn ? " warn" : ""); }
async function owProbe(port){
  try{ const r = await inv("webui_call", {port, method: "GET", path: "/api/config", token: null, body: null});
       return r.status === 200 && r.body && r.body.name === "Open WebUI" ? {port, version: r.body.version || ""} : null; }
  catch(e){ return null; }
}
// `only`: check just the port typed in the field.
async function owFind(only){
  if(!inApp || owFinding || psApplying || (!only && Date.now() - owFoundAt < 30000)) return;
  owFinding = true;
  try{
    const typed = parseInt($("ps-ow-port").value, 10) || 0, far = tunnelUp && conn.liveChat ? conn.liveChat : 0;
    const tries = [...new Set([typed, ...(only ? [] : OW_PORTS)])].filter(p => p > 0 && p < 65536 && p !== far);
    let hit = null;
    for(const p of tries){ hit = await owProbe(p); if(hit) break; }
    owFoundAt = Date.now();
    const v = hit && hit.version ? " " + hit.version : "";
    if(hit && hit.port !== typed && document.activeElement !== $("ps-ow-port")){
      $("ps-ow-port").value = String(hit.port); store.set("vd.webui", Object.assign({}, store.get("vd.webui", {}), {port: hit.port}));
      owNote("Open WebUI" + v + " answers on port " + hit.port + " of this PC: filled in.");
    }
    else if(hit) owNote("Open WebUI" + v + " answers on port " + hit.port + " of this PC.");
    else if(typed && typed === far) owNote("Port " + typed + " is the chat on the rented machine. Presets go to an Open WebUI on this PC.", true);
    else owNote(only ? "No Open WebUI answers on port " + typed + " of this PC." : "No Open WebUI found on this PC (ports " + tries.join(", ") + " tried). Start it, or enter its port.", true);
  }finally{ owFinding = false; }
}

// ---------------------------------------------------------------- save and load presets
function psIoNote(text, warn){ const n = $("ps-io-note"); n.textContent = text; n.className = "hint" + (warn ? " warn" : ""); }
function psExportText(){
  const S = psState();
  return JSON.stringify({format: "vastdeck-presets", version: 1, made: new Date().toISOString(), app: $("edtag").textContent || "VastDeck",
                         presets: {own: S.own, edits: S.edits, use: S.use, gpu: S.gpu}}, null, 1);
}
async function psExport(){
  const text = psExportText();
  if(!inApp){ copy(text); psIoNote("Copied the presets to the clipboard. Saving them as a file works inside the app."); return; }
  try{ const path = await inv("presets_save", {text}); psIoNote("Saved to " + path + "."); }
  catch(e){ psIoNote(msg(e), true); }
}
// Adds a presets file's presets: ones with the same id are replaced.
function psImportText(text){
  let d; try{ d = JSON.parse(text); }catch(e){ throw "That file is not a VastDeck presets file."; }
  if(!d || d.format !== "vastdeck-presets" || !d.presets || typeof d.presets !== "object") throw "That file is not a VastDeck presets file.";
  const {state, dropped} = psClean(d.presets), S = psState();
  let n = 0;
  for(const kind of PS_KINDS){
    state.own[kind].forEach(p => { const i = S.own[kind].findIndex(x => x.id === p.id); if(i >= 0) S.own[kind][i] = p; else S.own[kind].push(p); n++; });
    Object.keys(state.edits[kind]).forEach(id => { S.edits[kind][id] = state.edits[kind][id]; n++; });
    if(state.use[kind]) S.use[kind] = state.use[kind];
  }
  Object.keys(state.gpu).forEach(k => { S.gpu[k] = state.gpu[k]; n++; });
  if(!psSave()) throw "Nothing was loaded: with that file, " + PS_FULL + ".";
  psRenderAll(); render();
  return {n, dropped};
}
function psImportFile(file){
  if(!file) return;
  if(file.size > PS_MAX_FILE){ psIoNote("That file is not a VastDeck presets file (it is over 64 KB).", true); return; }
  const rd = new FileReader();
  rd.onload = () => {
    try{
      const r = psImportText(String(rd.result || ""));
      psIoNote("Loaded " + r.n + " preset" + (r.n === 1 ? "" : "s") + " from " + file.name + "." +
               (r.dropped.length ? " Skipped " + r.dropped.length + ": " + r.dropped.slice(0, 3).join("; ") + "." : ""), r.dropped.length > 0);
    }catch(e){ psIoNote(msg(e), true); }
  };
  rd.onerror = () => psIoNote("Could not read " + file.name + ".", true);
  rd.readAsText(file);
}

// ---------------------------------------------------------------- applying to the chat on this device
const psSlug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "chat";
const psLines = text => [...new Set(String(text || "").split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#")))];
// A short name for a model, for a chat model of its own: "Huihui-Qwen3.8-27B-abliterated · Q4_K_M" → "Qwen3.8-27B Q4_K_M".
function psModelShort(name){
  const n = String(name || "model").replace(/\s*·\s*/g, " ").replace(/^(huihui|unsloth|bartowski|mradermacher)[-_ ]/i, "")
    .replace(/[-_ ](abliterated|uncensored|instruct|gguf)\b/ig, "").replace(/\s+/g, " ").trim();
  return n.length > 28 ? n.slice(0, 27) + "…" : n;
}
// Asks in the Apply box: a new chat model for the new model, or the same one switched.
// Nobody answering within two minutes: a new one (nothing is overwritten).
function psAskModel(shown, from, to, out){
  return new Promise(done => {
    const row = el("div", "btns");
    const line = el("div", "step", "The Deck now runs " + to + ", but “" + shown + "” in Open WebUI is made from " + from + ". Which?");
    const b1 = el("button", "btn sm", "New chat model for it"), b2 = el("button", "btn sm", "Switch “" + shown + "” to it");
    let t = null;
    const pick = v => { clearTimeout(t); b1.disabled = b2.disabled = true; done(v); };
    b1.type = b2.type = "button"; b1.onclick = () => pick("new"); b2.onclick = () => pick("switch");
    row.append(b1, b2); out.append(line, row); row.scrollIntoView({block: "nearest"});
    t = setTimeout(() => pick("new"), 120000);
  });
}
// After a rental (launchChain): when the model or the tunnel's port changed since the
// last Apply, card 6 asks for Apply presets again (Apply itself asks what to do with a
// chat model made for another model). Nothing is applied by itself.
async function psAskApply(){
  if(!inApp) return;
  const w = store.get("vd.webui", {}), port = parseInt(w.port, 10) || 0, last = store.get("vd.webui.applied", {});
  if(!port || (tunnelUp && conn.liveChat === port)) return;
  if(last.port === port && last.model === plan.id && last.api === (conn.liveApi || 11434)) return;
  psReapply(true);
  act("New rental: press Apply presets (card 6) so the chat on this PC uses " + plan.m.name + " on it.", "step");
}
// The request in card 6, with Apply presets made to stand out; cleared once applied.
function psReapply(on){
  const n = $("ps-reapply"); if(!n) return;
  n.hidden = !on;
  if(on) n.textContent = "New rental: press Apply presets so the chat on this PC uses " + plan.m.name + " on it.";
  $("btn-ps-apply").classList.toggle("primary", !!on);
}

let psApplying = false;
async function psApply(){
  if(psApplying) return;
  const out = $("ps-ow-out"), passEl = $("ps-ow-pass");
  out.innerHTML = "";
  const say = (t, cls) => appendLine(out, t, cls);
  try{
    if(!inApp) throw "Applying presets works inside the VastDeck app.";
    const port = parseInt($("ps-ow-port").value, 10) || 0, email = $("ps-ow-email").value.trim(), pass = passEl.value;
    if(!(port > 0 && port < 65536)) throw "Enter the port of the chat on this PC (Open WebUI usually uses 8080).";
    // The tunnel's chat is Open WebUI on the rented machine: presets never go there.
    if(tunnelUp && conn.liveChat && port === conn.liveChat)
      throw "Port " + port + " is the chat on the rented machine, reached through the tunnel. Presets go only to the chat on this PC, so your work stays here.";
    if(!email || (!pass && !($("ps-ow-save").checked && owSavedFor(port, email)))) throw "Enter the email and password of your Open WebUI account on this PC.";
    psApplying = true; $("btn-ps-apply").disabled = true;
    store.set("vd.webui", {port, email});
    const call = (method, path, body, token) => inv("webui_call", {port, method, path, token: token || null, body: body === undefined ? null : body});
    say("Looking for Open WebUI on port " + port + " of this PC…", "step");
    const cfg = await call("GET", "/api/config");
    if(cfg.status !== 200 || !cfg.body || cfg.body.name !== "Open WebUI") throw "No Open WebUI answers on port " + port + " of this PC. Start it, or enter the port it uses.";
    say("Found Open WebUI" + (cfg.body.version ? " " + cfg.body.version : "") + ".", "good");
    // One in WSL2 cannot reach the model on Windows' 127.0.0.1 (see localchat.rs).
    const lw = await lwLoad();
    if(lw && lw.wsl && lw.wsl.port === port)
      say("This Open WebUI runs in WSL2: from there it cannot reach the model or VastDeck's tools on Windows. Under Open WebUI on this PC (below), bring it over to this PC, then apply to that one.", "err");
    const si = await owSignin(port, email, pass);
    passEl.value = "";
    const tok = si.body.token, admin = si.body.role === "admin";
    say("Signed in as " + (si.body.name || email) + (admin ? " (admin)." : "."), "good");
    let fails = 0, owIds = [];
    const step = async (name, fn) => { try{ await fn(); }catch(e){ fails++; say(name + ": " + String(msg(e)).replace(/\.+$/, "") + ".", "err"); } };
    const why = r => r.status + (r.body && r.body.detail ? ": " + String(r.body.detail).slice(0, 120) : "");

    // 1. Settings for the whole chat (admins only).
    const a = psUsed("admin");
    if(!admin) say("Chat settings (" + a.name + ") skipped: they need an admin account.", "dim");
    else await step("Chat settings", async () => {
      const g = await call("GET", "/api/v1/auths/admin/config", undefined, tok);
      if(g.status !== 200 || !g.body || typeof g.body !== "object") throw "could not read them (" + why(g) + ")";
      // The whole object goes back: only these two fields change.
      const p = await call("POST", "/api/v1/auths/admin/config", Object.assign({}, g.body, {ENABLE_SIGNUP: !!a.signup, ENABLE_MEMORIES: !!a.memories}), tok);
      if(p.status !== 200) throw "Open WebUI refused them (" + why(p) + ")";
      const web = a.web ? {ENABLE_WEB_SEARCH: true, WEB_SEARCH_ENGINE: a.engine, WEB_SEARCH_RESULT_COUNT: a.results, WEB_SEARCH_CONCURRENT_REQUESTS: a.concurrent}
                        : {ENABLE_WEB_SEARCH: false};
      const w = await call("POST", "/api/v1/retrieval/config/update", {web}, tok);
      if(w.status !== 200) throw "web search was not changed (" + why(w) + ")";
      const o = await call("GET", "/openai/config", undefined, tok);
      if(o.status === 200 && o.body && typeof o.body.ENABLE_OPENAI_API === "boolean" && o.body.ENABLE_OPENAI_API !== !!a.openai){
        const u = await call("POST", "/openai/config/update", Object.assign({}, o.body, {ENABLE_OPENAI_API: !!a.openai}), tok);
        if(u.status !== 200) throw "the OpenAI connection was not changed (" + why(u) + ")";
      }
      // The model reached through the tunnel: the port the tunnel gives this PC for
      // the model API, with no key (the tunnel is the access control). Other Ollama
      // connections stay as they are; "localhost" for the same port is the same one.
      let want = "http://127.0.0.1:" + (conn.liveApi || 11434);
      // VastDeck's Open WebUI in WSL2: the model through the tunnel inside WSL2.
      if(lwSt && lwSt.place === "wsl" && port === lwSt.port){
        const wp = tunnelUp ? await lwWslTunnel() : 0;
        want = "http://127.0.0.1:" + (wp || store.get("vd.lwwslapi", 11434));
        say("This Open WebUI runs in WSL2: GitHub's tools, the terminal and Ghidra need it on Windows (card 6, Runs in).", "dim");
      }
      if(a.ollama){
        const g = await call("GET", "/ollama/config", undefined, tok);
        if(g.status !== 200 || !g.body || typeof g.body !== "object") throw "could not read the Ollama connection (" + why(g) + ")";
        const urls = Array.isArray(g.body.OLLAMA_BASE_URLS) ? g.body.OLLAMA_BASE_URLS.slice() : [];
        const cfgs = Object.assign({}, g.body.OLLAMA_API_CONFIGS || {});
        const same = u => String(u).trim().replace(/\/+$/, "").replace("://localhost:", "://127.0.0.1:") === want;
        let i = urls.findIndex(same);
        if(i < 0){ urls.push(want); i = urls.length - 1; }
        const old = cfgs[String(i)] || {}, now = Object.assign({}, old, {enable: true, auth_type: "none"});
        delete now.key;
        if(urls[i] !== want || g.body.ENABLE_OLLAMA_API !== true || JSON.stringify(old) !== JSON.stringify(now)){
          urls[i] = want; cfgs[String(i)] = now;
          const u = await call("POST", "/ollama/config/update", {ENABLE_OLLAMA_API: true, OLLAMA_BASE_URLS: urls, OLLAMA_API_CONFIGS: cfgs}, tok);
          if(u.status !== 200) throw "the Ollama connection was not changed (" + why(u) + ")";
        }
      }
      say("Chat settings “" + a.name + "”: sign-ups " + (a.signup ? "open" : "closed") + ", memories " + (a.memories ? "on" : "off") +
          ", web search " + (a.web ? "on" : "off") + ", OpenAI connection " + (a.openai ? "on" : "off") +
          (a.ollama ? ", the model at " + want : "") + ".", "good");
      // The engine's key goes from the program to Open WebUI, never through the page.
      if(a.web && a.engine !== "duckduckgo"){
        const name = (PS_ENGINES.find(e => e[0] === a.engine) || [, a.engine])[1];
        const k = await inv("webui_search", {port, token: tok, engine: a.engine});
        say(k.set ? "Web search with " + name + ": its key went from VastDeck to Open WebUI." :
            "Web search uses " + name + ", but VastDeck has no key for it: add it under Keys for the chat, then apply again.", k.set ? "good" : "dim");
      }
    });

    // 2. Memories: only the ones the chat does not have yet.
    const mm = psUsed("memories"), lines = psLines(mm.text);
    if(!lines.length) say("Memories: the list in use (" + mm.name + ") is empty, so nothing to add.", "dim");
    else await step("Memories", async () => {
      const g = await call("GET", "/api/v1/memories/", undefined, tok);
      if(g.status !== 200 || !Array.isArray(g.body)) throw "could not read the memories there (" + why(g) + "). Memories may be switched off in the chat settings";
      const have = new Set(g.body.map(m => String((m && m.content) || "").trim()));
      let added = 0, had = 0;
      for(const l of lines){
        if(have.has(l)){ had++; continue; }
        const r = await call("POST", "/api/v1/memories/add", {content: l}, tok);
        if(r.status !== 200) throw "adding one failed (" + why(r) + ") after " + added + " were added";
        have.add(l); added++;
      }
      say("Memories “" + mm.name + "”: " + added + " added, " + had + " already there.", "good");
    });

    // 3. GitHub's tools (admins only): Open WebUI reaches GitHub's tool server with the
    // token the program keeps; the page never has it. Off, or with no token, they are
    // taken out. ghOn: whether the chat model gets them (null: left as they are).
    const gh = psUsed("github");
    let ghOn = null;
    if(!admin) say("GitHub tools (" + gh.name + ") skipped: they need an admin account.", "dim");
    else await step("GitHub tools", async () => {
      const s = await inv("github_status"), on = !!gh.on && !!(s.signin || s.hasToken);
      const r = await inv("webui_github", {port, token: tok, on, toolsets: gh.toolsets || [], readonly: gh.readonly !== false});
      ghOn = on;
      if(on) say("GitHub tools “" + gh.name + "”" + (r && r.relay ? " (through VastDeck on this PC)" : "") + ": " + (gh.readonly !== false ? "read only" : "read and write") + ", " +
                 (gh.toolsets && gh.toolsets.length ? gh.toolsets.map(k => { const t = (GH_SETS.find(x => x[0] === k) || [, k])[1]; return t[0].toLowerCase() + t.slice(1); }).join(", ") : "GitHub's usual set") + ".", "good");
      else say((gh.on ? "GitHub tools: VastDeck has no GitHub sign-in or token (Keys for the chat), so the chat has none" : "GitHub tools off") +
               (r && r.changed ? "; the ones set before were taken out." : "."), "dim");
    });

    // The terminal on this PC (terminal.rs, admins only): the program starts it when it
    // is not running and adds it to Open WebUI's machines with its key; turned off, it
    // takes VastDeck's out. Nothing is asked of Open WebUI while it was never added.
    let ts = null;
    try{ ts = await inv("terminal_status"); }catch(e){}
    if(ts && (ts.chat || ts.added)){
      if(!admin){ if(ts.chat) say("Terminal skipped: it needs an admin account.", "dim"); }
      else await step("Terminal", async () => {
        if(ts.chat && !ts.running) say("Starting the terminal in " + termWhere(ts) + "…", "step");
        const r = await inv("webui_terminal", {port, token: tok, on: !!ts.chat});
        if(ts.chat) say("Terminal “" + r.name + "” added. In a chat, pick it in the chat box's machine menu.", "good");
        else if(r.changed) say("Terminal off: the one VastDeck added was taken out.", "dim");
      });
      termLoad();
    }

    // Add-ons (addons.rs, admins only): the trim filter and the limit for one tool result,
    // and Ghidra's bridge. ghidraOn: whether the chat model gets Ghidra (null: as it is).
    const ad = adUsed();
    let ghidraOn = null;
    if(!admin) say("Add-ons skipped: they need an admin account.", "dim");
    else{
      await step("Add-ons", async () => {
        const r = await inv("webui_addons", {port, token: tok, trim: !!ad.trim, keep: ad.keep, old: ad.old, limit: ad.limit});
        if(r.filterError) throw r.filterError;
        if(ad.trim) say("Trim old tool output " + (r.filter === "created" ? "added" : r.filter === "updated" ? "updated" : "on") + ": " + (ad.keep === 1 ? "the newest tool result stays" : "the " + ad.keep + " newest tool results stay") +
                        " whole, older ones are cut to " + ad.old.toLocaleString("en-US") + " characters" + (ad.auto ? " (sized for the " + kOf(psCtxOf(psUsed("chat"))) + " context)" : "") + ".", "good");
        else say(r.filter === "off" ? "Trim old tool output off: VastDeck's filter was switched off." : "Trim old tool output off.", "dim");
        if(r.limitError) throw r.limitError;
        if(r.limit) say("One tool result is cut at " + r.limit.toLocaleString("en-US") + " characters now.", "good");
      });
      await step("Ghidra", async () => {
        const r = await inv("webui_ghidra", {port, token: tok, on: !!ad.ghidra, gport: ad.gport});
        ghidraOn = !!ad.ghidra;
        if(ad.ghidra) say("Ghidra added: the chat reaches ReVa on port " + ad.gport + " while Ghidra is open with a project.", "good");
        else if(r.changed) say("Ghidra off: the one VastDeck added was taken out.", "dim");
      });
      // A small banner that says what this is: VastDeck, powered by Open WebUI. It can be
      // closed; banners set by hand stay. Its time is kept, so a closed one stays closed.
      await step("Banner", async () => {
        const got = await call("GET", "/api/v1/configs/banners", undefined, tok);
        if(got.status !== 200 || !Array.isArray(got.body)) throw "Open WebUI did not give its banners (" + why(got) + ")";
        const was = got.body.find(x => x && x.id === "vastdeck");
        const ours = {id: "vastdeck", type: "info", title: "", dismissible: true, timestamp: was && was.timestamp || Math.floor(Date.now() / 1000),
                      content: "**VastDeck**, powered by [Open WebUI](https://openwebui.com)."};
        if(was && was.content === ours.content && was.dismissible) { say("Banner: VastDeck, powered by Open WebUI (already there).", "dim"); return; }
        const r = await call("POST", "/api/v1/configs/banners", {banners: got.body.filter(x => x && x.id !== "vastdeck").concat([ours])}, tok);
        if(r.status !== 200) throw "Open WebUI refused it (" + why(r) + ")";
        say("Banner added: VastDeck, powered by Open WebUI. It can be closed in the chat.", "good");
      });
      // Titles, tags and follow-up suggestions: by the helper model when one is on the
      // instance (Options in step 1), else by the chat model (Open WebUI's "Current model").
      await step("Titles and tags", async () => {
        const h = helperNow(), ready = h && /^(gpu|cpu)$/.test(conn.helper || ""), want = ready ? HELPER_ID : "";
        const got = await call("GET", "/api/v1/tasks/config", undefined, tok);
        if(got.status !== 200 || !got.body || typeof got.body !== "object") throw "Open WebUI did not give its task settings (" + why(got) + ")";
        if((got.body.TASK_MODEL || "") === want && (got.body.TASK_MODEL_EXTERNAL || "") === want){ say("Titles and tags: by " + (want ? "the helper model" : "the chat model") + " (already set).", "dim"); return; }
        const r = await call("POST", "/api/v1/tasks/config/update", Object.assign({}, got.body, {TASK_MODEL: want, TASK_MODEL_EXTERNAL: want}), tok);
        if(r.status !== 200) throw "Open WebUI refused it (" + why(r) + ")";
        say(want ? "Titles, tags and follow-up suggestions now come from the helper model (" + h.key + (conn.helper === "cpu" ? ", on the CPU" : ", on the GPU") + ")."
                 : "Titles, tags and follow-up suggestions come from the chat model itself" + (h ? " until the helper model is on the instance (press Prepare)" : "") + ".", want ? "good" : "dim");
      });
    }
    // The tool packs installed, for a prompt that names them ({tools}).
    if(inApp && !toolsBusy){ try{ toolsSt = await inv("terminal_tools", {action: "list", ids: []}); }catch(e){} }

    // 4. The chat model: VastDeck's own model entry, based on the model the Deck loads.
    const c = psUsed("chat"), pu = psPromptFor(c), pr = pu.p, want = plan.id;
    await step("Chat model", async () => {
      const ms = await call("GET", "/api/models", undefined, tok);
      const ids = ms.status === 200 && ms.body && Array.isArray(ms.body.data) ? ms.body.data.map(m => m && m.id).filter(m => typeof m === "string") : [];
      // Kept for the "Summed up by" choice of the chat model preset (this device only).
      if(ms.status === 200){ owIds = ids; store.set("vd.webui.models", ids.slice(0, 300)); psRenderCard("chat"); }
      const seen = ids.find(i => sameModel(i, want));
      const base = seen || (want.includes(":") ? want : want + ":latest");
      if(!seen) say("Open WebUI does not list " + want + " right now (it sees the model while the tunnel is open). The chat model is set anyway and works once the model is there.", "dim");
      let shown = (c.shown || c.name).trim(), id = "vd-" + psSlug(shown);
      // The Deck runs another model than this chat model is made from: a chat model
      // of its own (named after the model, so older chats keep theirs), or this one
      // switched to it, as the preset says or as asked here.
      const was = await call("GET", "/api/v1/models/model?id=" + encodeURIComponent(id), undefined, tok);
      const wasBase = was.status === 200 && was.body && was.body.id === id ? String(was.body.base_model_id || "") : "";
      if(wasBase && !sameModel(wasBase, want)){
        let how = c.onModel || "ask";
        if(how === "ask") how = await psAskModel(shown, wasBase, want, out);
        if(how === "new"){
          shown = (shown + " · " + psModelShort(plan.m.name)).slice(0, 60); id = "vd-" + psSlug(shown);
          say("The Deck's model changed: a new chat model “" + shown + "” for it; “" + (c.shown || c.name).trim() + "” stays on " + wasBase + " for older chats.", "dim");
        }else say("The Deck's model changed: “" + shown + "” switches from " + wasBase + " to it.", "dim");
      }
      const form = {id, base_model_id: base, name: shown, is_active: true,
        meta: {description: "Set by VastDeck from the preset “" + c.name + "”.", profile_image_url: VD_LOGO,
               capabilities: {web_search: !!c.web, memory: !!c.memory, builtin_tools: !!c.tools},
               defaultFeatureIds: c.webOn ? ["web_search"] : []},
        params: {system: psFill(pr.text || "", psCtxOf(c)), num_ctx: psCtxOf(c), think: !!c.think, function_calling: c.calling || "native"}};
      // Open WebUI compacts this model's chats at its own threshold (with compaction on).
      if(c.compact !== false) form.params.compact_token_threshold = psCompactAt(c);
      const ex = id === "vd-" + psSlug((c.shown || c.name).trim()) ? was : await call("GET", "/api/v1/models/model?id=" + encodeURIComponent(id), undefined, tok);
      const there = ex.status === 200 && ex.body && ex.body.id === id;
      // Its tools: the ones added by hand in Open WebUI stay; GitHub's only when set
      // just now (Open WebUI refuses a model whose tool server is gone).
      const om = there && ex.body.meta || {}, tools = (Array.isArray(om.toolIds) ? om.toolIds : []).filter(x => x !== GH_TOOL && (ghidraOn === null || x !== GHIDRA_TOOL));
      if(ghOn) tools.push(GH_TOOL);
      if(ghidraOn) tools.push(GHIDRA_TOOL);
      let r;
      if(there){
        // Keep what was changed by hand in Open WebUI; replace what the preset sets.
        const old = ex.body;
        form.params = Object.assign({}, old.params || {}, form.params);
        if(c.compact === false) delete form.params.compact_token_threshold;
        form.meta = Object.assign({}, om, form.meta, {capabilities: Object.assign({}, om.capabilities || {}, form.meta.capabilities)});
        // A picture chosen by hand in Open WebUI stays: Open WebUI keeps an uploaded one as
        // a data: picture. Any address (its default favicon, or one of an Open WebUI that
        // ran elsewhere before, such as WSL2's on another port) gets the logo again.
        if(/^data:image\//.test(om.profile_image_url || "") && om.profile_image_url !== VD_LOGO) form.meta.profile_image_url = om.profile_image_url;
        if(tools.length || om.toolIds) form.meta.toolIds = tools;
        r = await call("POST", "/api/v1/models/model/update", form, tok);
      }else{
        if(tools.length) form.meta.toolIds = tools;
        r = await call("POST", "/api/v1/models/create", form, tok);
      }
      if(r.status !== 200) throw "Open WebUI refused it (" + why(r) + ")" + (!admin && [401, 403].includes(r.status) ? ". Adding models may need an admin account" : "");
      say("Chat model “" + shown + "” " + (there ? "updated" : "created") + ": " + base + ", " + kOf(form.params.num_ctx) + " context, prompt “" + pr.name + "”" +
          (pu.unc ? " (the model is uncensored)" : "") + ", filled in for " + plan.n + "× " + plan.g.name + (ghOn ? ", with GitHub's tools" : "") + (ghidraOn ? ", with Ghidra" : "") + ".", "good");
    });
    // 5. Context compaction for the whole chat (admins only), from the program: the chat
    // settings hold other things, keys among them, that never come to the page.
    if(!admin) say("Context compaction skipped: it is set with an admin account.", "dim");
    else await step("Context compaction", async () => {
      const on = c.compact !== false, thr = psCompactAt(c), keep = c.keep || 40;
      // The helper sums up only once it is on the instance; till then the chat model does.
      const helperOff = c.compactModel === HELPER_ID && !(helperNow() && /^(gpu|cpu)$/.test(conn.helper || ""));
      const by = helperOff ? "" : c.compactModel || "";
      await inv("webui_compaction", {port, token: tok, on, model: by, threshold: thr, keep});
      if(!on){ say("Context compaction off.", "dim"); return; }
      say("Context compaction on: chats compact at " + kOf(thr) + " of " + kOf(psCtxOf(c)) + ", keeping " + keep + "% as it was, summed up by " + (by === HELPER_ID ? "the helper model" : by || "the chat model itself") + ".", "good");
      if(helperOff) say("The helper model is not on the instance yet (choose it under Options in step 1, then Prepare), so the chat model sums up for now.", "dim");
      if(by && !owIds.includes(by)) say("Open WebUI does not list " + by + " right now, so each chat's own model sums up until it does.", "dim");
    });
    say(fails ? "Done, with " + fails + " problem" + (fails === 1 ? "" : "s") + " above." : "Done. The chat on this PC uses these presets now.", fails ? "err" : "good");
    store.set("vd.webui.applied", {port, model: plan.id, api: conn.liveApi || 11434});
    if(!fails) psReapply(false);
  }catch(e){ say(msg(e), "err"); }
  finally{ psApplying = false; $("btn-ps-apply").disabled = false; passEl.value = ""; }
}

// ---------------------------------------------------------------- keys for the chat
// GitHub: a sign-in with a code (VastDeck's GitHub App, ghapp.rs) or a pasted token,
// both kept by the program. The page only learns who signed in and when the sign-in
// renews and ends, or a pasted token's kind and last 4 characters.
let ghSt = null, ghWaiting = false, ghLeftTimer = null;
const GH_APP = () => CAT.github || {};
function ghNote(text, warn){ const n = $("gh-note"); n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); }
const ghTime = s => new Date(s * 1000).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"});
const ghDay = s => new Date(s * 1000).toLocaleDateString(undefined, {dateStyle: "medium"});
function ghRender(){
  const s = ghSt || {hasToken: false}, si = s.signin, app = !!GH_APP().clientId;
  const tok = s.hasToken ? "a " + (s.kind === "fine-grained" ? "fine-grained token" : s.kind === "classic" ? "classic token" : "token") + " ending in " + s.hint : "";
  $("txt-gh").textContent = si ? "Signed in as " + (si.login || "?") + (si.name ? " (" + si.name + ")" : "") + ". VastDeck renews the sign-in by itself" +
      (si.until ? " (next by " + ghTime(si.until) + ")" : "") + (si.ends ? " until " + ghDay(si.ends) : "") + "; after that, sign in again." :
    s.hasToken ? "Not signed in: the chat uses the pasted token, " + tok + "." : "Not signed in to GitHub.";
  $("txt-gh-token").textContent = s.hasToken ? "Saved: " + tok + "." + (si ? " The sign-in comes first while there is one." : "") : "No token pasted.";
  $("btn-gh-signin").hidden = !!si || !app;
  $("btn-gh-signin").disabled = ghWaiting;
  $("btn-gh-repos").hidden = !app;
  $("btn-gh-renew").hidden = $("btn-gh-signout").hidden = !si;
  $("btn-gh-check").disabled = !(si || s.hasToken);
  $("btn-gh-remove").disabled = !s.hasToken;
  $("in-gh-token").placeholder = s.hasToken ? "Paste a new token to replace it" : "github_pat_… or ghp_…";
}
async function ghLoad(){ if(inApp){ try{ ghSt = await inv("github_status"); }catch(e){} } ghRender(); }
// Sign in with a code, as `gh auth login` does: the code shows here, GitHub's page
// opens in the browser, and VastDeck waits until the code is entered there.
async function ghSignin(){
  if(!inApp){ ghNote("Keys work inside the VastDeck app.", true); return; }
  if(ghWaiting) return;
  const client = GH_APP().clientId;
  if(!client){ ghNote("Sign-in with a code is not set up in this VastDeck. Paste a token instead.", true); return; }
  ghWaiting = true; ghRender(); ghNote(""); $("gh-out").innerHTML = "";
  try{
    const d = await inv("github_signin_start", {client});
    $("gh-code-txt").textContent = d.code; $("gh-code").hidden = false;
    $("btn-gh-code-open").onclick = () => inv("open_url", {url: d.url}).catch(() => window.open(d.url, "_blank"));
    const end = Date.now() + (d.expires || 900) * 1000;
    const left = () => { const m = Math.max(0, Math.ceil((end - Date.now()) / 60000));
      $("gh-code-left").textContent = "Waiting for you on GitHub… the code works for " + m + " more minute" + (m === 1 ? "" : "s") + "."; };
    left(); clearInterval(ghLeftTimer); ghLeftTimer = setInterval(left, 20000);
    inv("open_url", {url: d.url}).catch(() => window.open(d.url, "_blank"));
    ghSt = await inv("github_signin_wait");
    const si = ghSt.signin || {};
    act("Signed in to GitHub as " + (si.login || "?") + ".", "good");
    ghNote("Signed in. Choose repositories picks what the chat may reach; Apply presets gives the chat GitHub's tools.");
  }catch(e){ ghNote(msg(e), !/cancelled\.$/.test(msg(e)) || /on GitHub/.test(msg(e))); }
  finally{ ghWaiting = false; clearInterval(ghLeftTimer); $("gh-code").hidden = true; ghRender(); }
}
async function ghRenew(){
  try{ ghSt = await inv("github_renew"); ghRender(); ghNote("Renewed" + (ghSt.signin && ghSt.signin.until ? ": good until " + ghTime(ghSt.signin.until) + ", then renewed again by itself." : ".")); }
  catch(e){ ghNote(msg(e), true); await ghLoad(); }
}
async function ghSignout(){
  try{
    ghSt = await inv("github_signout"); ghRender(); $("gh-out").innerHTML = "";
    ghNote("Signed out on this PC. To take VastDeck's access away on GitHub too: Settings → Applications → Authorized GitHub Apps.");
  }catch(e){ ghNote(msg(e), true); }
}
async function ghSave(){
  if(!inApp){ ghNote("Keys work inside the VastDeck app.", true); return; }
  const v = $("in-gh-token").value.trim();
  if(!v){ ghNote("Paste the token first.", true); return; }
  try{
    ghSt = await inv("github_set_token", {token: v});
    $("in-gh-token").value = ""; ghRender();
    ghNote("Saved. Check shows what it can reach; Apply presets gives the chat GitHub's tools.");
  }catch(e){ ghNote(msg(e), true); }
}
async function ghRemove(){
  try{
    ghSt = await inv("github_set_token", {token: ""}); ghRender(); $("gh-out").innerHTML = "";
    ghNote("Removed from VastDeck. Apply presets to take GitHub's tools out of the chat too.");
  }catch(e){ ghNote(msg(e), true); }
}
// Whose sign-in or token it is, until when, what it may change, where VastDeck's
// GitHub App is installed, and whether GitHub's tool server answers with the GitHub
// preset in use.
async function ghCheck(){
  const b = $("btn-gh-check"), out = $("gh-out"), say = (t, c) => appendLine(out, t, c);
  if(b.disabled) return;
  b.disabled = true; out.innerHTML = ""; ghNote("");
  const g = psUsed("github"), ro = g.readonly !== false;
  say("Asking GitHub…", "step");
  try{
    const r = await inv("github_check", {toolsets: g.toolsets || [], readonly: ro});
    if(r.kind === "signin"){
      say("GitHub knows this sign-in: it is " + r.login + "'s" + (r.name ? " (" + r.name + ")" : "") + ".", "good");
      if(r.signin && r.signin.ends) say("Signed in with VastDeck's GitHub App, renewed by itself until " + ghDay(r.signin.ends) + ".", "dim");
      const ins = r.installs;
      if(!Array.isArray(ins)) say("Could not read where VastDeck's GitHub App is installed.", "dim");
      else if(!ins.length) say("VastDeck's GitHub App is not installed on any of your repositories yet: press Choose repositories, pick them, and press Install.", "err");
      else ins.forEach(i => say("Installed on " + i.account + ": " + (i.all ? "all repositories" : (i.count || 0) + " repositor" + (i.count === 1 ? "y" : "ies") +
                                (i.repos && i.repos.length ? " (" + i.repos.slice(0, 8).join(", ") + (i.count > 8 ? ", …" : "") + ")" : "")) + ".", "good"));
    }else{
      say("GitHub knows this token: it is " + r.login + "'s" + (r.name ? " (" + r.name + ")" : "") + ".", "good");
      const kind = r.kind === "fine-grained" ? "Fine-grained token" : r.kind === "classic" ? "Classic token" : "Token";
      say(kind + (r.expires ? ", ends on " + String(r.expires).slice(0, 10) : ", with no end date") + ".", r.expires ? "" : "dim");
      if(r.kind === "classic"){
        const w = r.writes || [];
        say(!(r.scopes || []).length ? "No scopes: it reaches public things only." :
            "Scopes: " + r.scopes.join(", ") + "." + (w.length ? " It can change things (" + w.join(", ") + ")" + (ro ? "; Read only keeps the chat from doing so." : ", and so can the chat: Read only is off.") : " It can only read."),
            w.length && !ro ? "err" : "dim");
      }else say("What it reaches is what was chosen on GitHub when it was made (its repositories and permissions).", "dim");
    }
    const m = r.mcp || {};
    if(m.ok) say("GitHub's tool server answers" + (m.tools != null ? " with " + m.tools + " tools" : "") + " for “" + g.name + "” (" + (ro ? "read only" : "read and write") + "). Apply presets to give them to the chat.", "good");
    else say(m.error || "GitHub's tool server did not answer.", "err");
  }catch(e){ say(msg(e), "err"); }
  finally{ b.disabled = false; ghLoad(); }
}

// Search engines' keys (search.rs): kept by the program; the page sees which engines
// have one and its last 4 characters (a SearXNG's host).
let skSt = {}, skShown = null;
const SK_KEYED = () => PS_ENGINES.filter(e => e[0] !== "duckduckgo");
const skName = id => (PS_ENGINES.find(e => e[0] === id) || [, id])[1];
function skNote(text, warn){ const n = $("sk-note"); n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); }
function skRender(){
  const sel = $("sel-sk");
  if(!sel.options.length) SK_KEYED().forEach(([v, t]) => { const o = el("option", null, t); o.value = v; sel.appendChild(o); });
  // The engine of the Chat settings in use, the first time.
  if(!skShown){ const e = psUsed("admin").engine; skShown = SK_KEYED().some(x => x[0] === e) ? e : "brave"; }
  sel.value = skShown;
  const id = skShown, has = skSt[id], url = id === "searxng";
  $("in-sk-key").type = url ? "text" : "password";
  $("in-sk-key").placeholder = url ? "https://search.example.com/search" : has ? "Paste a new key to replace it" : skName(id) + " API key";
  $("txt-sk").textContent = (has ? (url ? "Saved: your SearXNG at " + has.hint + "." : "Saved: a " + skName(id) + " key ending in " + has.hint + ".") :
    url ? "No SearXNG address saved." : "No " + skName(id) + " key saved.") +
    (Object.keys(skSt).length ? " Keys here: " + SK_KEYED().filter(e => skSt[e[0]]).map(e => e[1]).join(", ") + "." : "");
  $("btn-sk-check").disabled = $("btn-sk-remove").disabled = !has;
  $("btn-sk-get").textContent = url ? "How to run one" : "Get a key";
}
async function skLoad(){ if(inApp){ try{ skSt = await inv("search_status"); }catch(e){} } skRender(); }
async function skSave(){
  if(!inApp){ skNote("Keys work inside the VastDeck app.", true); return; }
  const v = $("in-sk-key").value.trim();
  if(!v){ skNote(skShown === "searxng" ? "Type the address first." : "Paste the key first.", true); return; }
  try{
    skSt = await inv("search_set_key", {engine: skShown, key: v});
    $("in-sk-key").value = ""; skRender();
    skNote("Saved. Check tries one search with it; Apply presets gives it to the chat when " + skName(skShown) + " is the engine in Chat settings.");
  }catch(e){ skNote(msg(e), true); }
}
async function skRemove(){
  try{ skSt = await inv("search_set_key", {engine: skShown, key: ""}); skRender(); skNote("Removed from VastDeck. Open WebUI keeps its copy until you change it there or apply another engine's key."); }
  catch(e){ skNote(msg(e), true); }
}
async function skCheck(){
  const b = $("btn-sk-check");
  if(b.disabled) return;
  b.disabled = true; skNote("Asking " + skName(skShown) + "…");
  try{
    const r = await inv("search_check", {engine: skShown});
    skNote(skName(skShown) + " takes it" + (r.results != null ? ": " + r.results + " result" + (r.results === 1 ? "" : "s") + " for a test search" : "") + ".");
  }catch(e){ skNote(msg(e), true); }
  finally{ skRender(); }
}

// ---------------------------------------------------------------- terminal for the chat
// Open WebUI's Open Terminal on this PC (terminal.rs): the program installs it, runs it
// on 127.0.0.1 and keeps its key; on Windows in WSL2 or in Windows itself. The page
// asks nothing of WSL2 by itself: it shows what the program noted at Set up. On a
// phone (the Android module, termux.rs) it runs in a Linux distribution inside Termux,
// which Termux itself runs when the module asks it to.
let termSt = null, termBusy = false;
const termDirOk = d => d === "" || d === "~" || (/^~\/[A-Za-z0-9._\/-]{1,200}$/.test(d) && d.slice(2).split("/").every(x => x && x !== "." && x !== ".."));
const capFirst1 = t => t ? t[0].toUpperCase() + t.slice(1) : t;
const termWhere = s => s.place === "termux" ? capFirst1(s.distro || "Linux") + " in Termux" :
  s.place === "windows" ? "Windows" : s.place === "wsl" ? "WSL2" + (s.distro ? " (" + s.distro + ")" : "") : "your account";
function termNote(text, warn){ const n = $("term-note"); n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); }
async function termLoad(){ if(inApp){ try{ termSt = await inv("terminal_status"); }catch(e){} } termRender(); if($("term-tools") && $("term-tools").open && !toolsBusy) toolsLoad(); }
function termRender(){
  const card = $("ps-term"); if(!card) return;
  const s = termSt, phone = !!s && s.place === "termux", off = !inApp || !s || termBusy || (phone && !s.termux);
  // Where it runs: WSL2 or Windows on a Windows PC; on a phone, which distribution (when there are several).
  const sel = $("sel-term-where"), choices = !s ? [] : phone ? (s.distros.length > 1 ? s.distros.map(d => [d, capFirst1(d)]) : []) :
    s.places.map(p => [p, p === "wsl" ? "WSL2" : "Windows"]);
  if(sel.dataset.have !== JSON.stringify(choices)){
    sel.dataset.have = JSON.stringify(choices); sel.innerHTML = "";
    choices.forEach(([v, t]) => { const o = el("option", null, t); o.value = v; sel.appendChild(o); });
  }
  $("term-where-f").hidden = !choices.length;
  $("lbl-term-auto").textContent = phone ? "Start it when the phone starts" : "Start it with VastDeck";
  const how = $("term-how"); how.textContent = "";
  if(phone) how.append(!s.termux ? "It needs Termux (the F-Droid or GitHub build): install it and open it once." :
    "Termux runs it in " + capFirst1(s.distro) + " (proot-distro) as its own user, never as root, when VastDeck asks it to." +
    (s.allowed ? "" : " For that, Set up turns on allow-external-apps in Termux's settings."));
  else if(s && !s.places.length) how.append("It runs in your own account, with the tools of your login shell" + (os === "macos" ? " (Homebrew's too)." : "."));
  else if(s && s.places.length){
    if(s.place === "windows") how.append("In Windows its commands run in cmd; the model is told to use ", el("span", "nw", "powershell -Command"), " for PowerShell.");
    else how.append("In WSL2 it has your Linux distribution's tools, as your Linux user.");
  }
  how.hidden = !how.textContent;
  if(s){
    if(choices.length) sel.value = phone ? s.distro : s.place === "windows" ? "windows" : "wsl";
    if(document.activeElement !== $("in-term-dir")) $("in-term-dir").value = s.startDir;
    $("chk-term-chat").checked = s.chat; $("chk-term-auto").checked = s.autostart;
  }
  ["sel-term-where", "in-term-dir", "chk-term-chat", "chk-term-auto", "btn-term-setup", "btn-term-start", "btn-term-stop"].forEach(id => $(id).disabled = off);
  $("txt-term").textContent = !inApp ? "The terminal works inside the VastDeck app." : !s ? "" :
    s.running ? "Open Terminal" + (s.version ? " " + s.version : "") + " runs in " + termWhere(s) + ", on port " + s.port + "." :
    s.version ? "Open Terminal " + s.version + " is set up in " + termWhere(s) + ", not running." : "Not set up in " + termWhere(s) + " yet.";
  $("btn-term-setup").textContent = s && s.version ? "Update" : "Set up";
  $("btn-term-start").hidden = !s || s.running || !s.version;
  $("btn-term-stop").hidden = !s || !s.running;
}
// ---------------------------------------------------------------- add-ons for the chat
// Kept on this device (vd.addons): the trim filter with its numbers, Open WebUI's limit
// for one tool result, and Ghidra's bridge with ReVa's port. Apply sets them (addons.rs).
// With `auto` the three numbers follow the chat's context (the chat preset's own, else
// the Deck's, which follows the GPU): a small context gets tight cuts, a large one room.
const AD_DEF = {trim: true, auto: true, keep: 2, old: 1500, limit: 20000, ghidra: false, gport: 8080};
function adGet(){ const a = store.get("vd.addons", {}); return Object.assign({}, AD_DEF, a && typeof a === "object" ? a : {}); }
const adNice = v => { const p = Math.pow(10, Math.floor(Math.log10(v)) - 1); return Math.round(v / p) * p; };
// The numbers for a context of `ctx` tokens (about 4 characters each): one tool result
// may take about 15% of it, an old one about 1%, and fewer results stay whole when it is small.
function adFor(ctx){
  const chars = Math.max(4096, ctx || 32768) * 4;
  return {keep: ctx <= 16384 ? 1 : ctx <= 65536 ? 2 : ctx <= 131072 ? 4 : 8,
          old: Math.max(300, Math.min(10000, adNice(chars * 0.01))),
          limit: Math.max(2000, Math.min(100000, adNice(chars * 0.15)))};
}
// The add-ons as Apply sets them: the numbers chosen by hand, or the ones for the context.
function adUsed(){ const a = adGet(); return a.auto ? Object.assign(a, adFor(psCtxOf(psUsed("chat")))) : a; }
function adNote(text, warn){ const n = $("ad-note"); n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); }
function adRender(){
  const a = adGet();
  $("opt-ad-trim").checked = !!a.trim; $("opt-ad-ghidra").checked = !!a.ghidra;
  $("sel-ad-keep").value = String(a.keep); $("sel-ad-old").value = String(a.old); $("sel-ad-limit").value = String(a.limit);
  $("sel-ad-keep").disabled = $("sel-ad-old").disabled = !a.trim;
  $("in-ad-gport").value = String(a.gport);
  $("opt-ad-auto").checked = !!a.auto; $("ad-nums").hidden = !!a.auto; $("ad-limit-how").hidden = !!a.auto;
  // Before the Deck has its first plan there is no context to size for yet.
  const ctx = plan ? psCtxOf(psUsed("chat")) : 0, u = adFor(ctx), n = x => x.toLocaleString("en-US");
  $("ad-auto-how").textContent = !plan ? "" : a.auto ?
    "For the " + kOf(ctx) + " context the chat gets (" + plan.n + "× " + plan.g.name + "): " + (a.trim ? "the " + (u.keep === 1 ? "newest tool result stays" : u.keep + " newest tool results stay") +
      " whole, older ones are cut to " + n(u.old) + " characters, and " : "") + "one tool result is cut at " + n(u.limit) + " characters (about " + kOf(Math.round(u.limit / 4)) +
      " tokens). A smaller context, as on a smaller GPU, gets tighter cuts, so tool work overflows it less." :
    "Off: the numbers below are used whatever the context is.";
  $("ad-limit-how").textContent = a.limit > 0 ? "A tool result longer than " + a.limit.toLocaleString("en-US") + " characters (about " + kOf(Math.round(a.limit / 4)) +
    " tokens) is cut by Open WebUI itself, which saves the whole result as a file for the model to read in parts. As it comes, Open WebUI allows 100,000." :
    "Open WebUI's own limit for one tool result is left as it is (100,000 characters as it comes).";
  $("btn-ad-gcheck").disabled = !inApp;
}
function adSave(){
  const gp = parseInt($("in-ad-gport").value, 10);
  store.set("vd.addons", {trim: $("opt-ad-trim").checked, auto: $("opt-ad-auto").checked, keep: parseInt($("sel-ad-keep").value, 10) || 2, old: parseInt($("sel-ad-old").value, 10) || 1500,
    limit: parseInt($("sel-ad-limit").value, 10) || 0, ghidra: $("opt-ad-ghidra").checked, gport: gp >= 1 && gp <= 65535 ? gp : 8080});
  adRender();
}
async function adCheck(){
  if(!inApp) return;
  adSave(); const a = adGet(), b = $("btn-ad-gcheck");
  b.disabled = true; adNote("Asking Ghidra on port " + a.gport + "…");
  try{
    const r = await inv("ghidra_check", {gport: a.gport});
    adNote("ReVa answers in Ghidra on port " + a.gport + (r.tools != null ? " with " + r.tools + " tools" : "") + ". Tick the box and apply presets to give them to the chat.");
  }catch(e){ adNote(msg(e), true); }
  finally{ b.disabled = false; }
}

// Tools for programming and reverse engineering, installed where the terminal runs.
let toolsSt = null, toolsTicked = null, toolsBusy = false;
const TOOLS_WITH = {apt: "apt", Homebrew: "Homebrew", winget: "winget"};
const toolsWhere = () => termSt ? termWhere(termSt) : "this PC";
async function toolsLoad(){
  if(!inApp) { toolsRender(); return; }
  try{ toolsSt = await inv("terminal_tools", {action: "list", ids: []}); }catch(e){ toolsSt = null; }
  // At first: the recommended packs that are not there yet.
  if(toolsSt && (!toolsTicked || toolsTicked.place !== toolsSt.place)) toolsTicked = {place: toolsSt.place, ids: toolsSt.packs.filter(p => p.rec && !p.have).map(p => p.id)};
  toolsRender();
}
function toolsRender(){
  const box = $("tools-list"); if(!box) return;
  const s = toolsSt, phone = !!termSt && termSt.place === "termux", off = !inApp || !s || toolsBusy || termBusy || (phone && !termSt.termux);
  $("tools-how").textContent = !inApp ? "The tools are installed from inside the VastDeck app." : !s ? "" :
    "Installed in " + toolsWhere() + " with " + (TOOLS_WITH[s.manager] || s.manager) + ", so the chat's model can build and take programs apart there. " +
    (s.place === "wsl" ? "VastDeck runs apt as WSL2's root, so no password is asked. " : s.place === "windows" ? "Windows may ask you to allow an installer. More reverse engineering tools are offered in WSL2. " :
     s.place === "local" && s.manager === "apt" ? "apt needs sudo without a password here; otherwise VastDeck gives you the command to run. " : "") +
    "The model is told which packs are there.";
  box.innerHTML = "";
  if(s) [["build", "Programming"], ["agent", "Coding agent"], ["re", "Reverse engineering"]].forEach(([g, title]) => {
    const packs = s.packs.filter(p => p.group === g); if(!packs.length) return;
    box.appendChild(el("div", "tools-g", title));
    packs.forEach(p => {
      const row = el("label", "tool"), c = el("input"); c.type = "checkbox"; c.dataset.pack = p.id;
      c.checked = toolsTicked.ids.includes(p.id); c.disabled = off;
      c.onchange = () => { toolsTicked.ids = toolsTicked.ids.filter(i => i !== p.id).concat(c.checked ? [p.id] : []); toolsRender(); };
      row.append(c, el("span", null, p.name), el("span", "tl-st" + (p.have ? " have" : ""), p.have ? "installed" : p.big ? "large" : p.rec ? "recommended" : ""), el("small", null, p.about));
      box.appendChild(row);
    });
  });
  const n = s ? toolsTicked.ids.length : 0;
  $("btn-tools-install").textContent = toolsBusy ? "Working…" : n ? "Install ticked (" + n + ")" : "Install ticked";
  $("btn-tools-install").disabled = off || !n;
  // Updating is for packs that are there: the ticked ones among them.
  const up = s ? s.packs.filter(p => p.have && toolsTicked.ids.includes(p.id)).length : 0;
  $("btn-tools-update").textContent = up ? "Update ticked (" + up + ")" : "Update ticked";
  $("btn-tools-update").disabled = off || !up;
  $("btn-tools-check").disabled = off; $("btn-tools-rec").disabled = off;
  $("btn-tools-inst").disabled = off || !(s && s.packs.some(p => p.have)); $("btn-tools-none").disabled = off || !n;
  ocRender(off);
}
// OpenCode, once its pack is there: which model it uses (the Deck's, through the tunnel) and its add-ons.
let ocOn = null;
const ocPort = () => parseInt(conn.liveApi, 10) || 11434;
function ocNote(text, warn){ const n = $("oc-note"); n.textContent = text || ""; n.className = "hint" + (warn ? " warn" : ""); }
function ocRender(off){
  const s = toolsSt, oc = s && s.opencode, have = !!s && s.packs.some(p => p.id === "opencode" && p.have);
  $("oc-box").hidden = !have || !oc; if(!have || !oc) return;
  if(!ocOn || ocOn.place !== s.place) ocOn = {place: s.place, ids: oc.plugins.filter(p => p.on).map(p => p.id)};
  const how = $("oc-how"); how.textContent = "";
  how.append("OpenCode in " + toolsWhere() + " uses the Deck's model (" + plan.id + ", context " + (plan.ctx / 1024) + "K) through VastDeck's tunnel, at ",
    el("span", "nw", "http://127.0.0.1:" + ocPort() + "/v1"), ". Open a terminal there and run ", el("span", "nw", "opencode"), " in a project folder; the chat's model can start it too, with ",
    el("span", "nw", "opencode run"), "." + (oc.model && oc.model !== plan.id ? " It is still set to " + oc.model + ": press the button to change it." : ""));
  const box = $("oc-plugins"); box.innerHTML = "";
  oc.plugins.forEach(p => {
    const row = el("label", "tool"), c = el("input"); c.type = "checkbox"; c.dataset.plugin = p.id; c.checked = ocOn.ids.includes(p.id); c.disabled = off;
    c.onchange = () => { ocOn.ids = ocOn.ids.filter(i => i !== p.id).concat(c.checked ? [p.id] : []); };
    row.append(c, el("span", null, p.name), el("span", "tl-st", "add-on"), el("small", null, p.about));
    box.appendChild(row);
  });
  $("btn-oc-apply").disabled = off;
}
async function ocApply(){
  if(toolsBusy || !inApp || !toolsSt) return;
  toolsBusy = true; toolsRender(); ocNote("Writing OpenCode's config in " + toolsWhere() + "…");
  try{
    // In the order of the list, whatever order they were ticked in.
    const plugins = toolsSt.opencode.plugins.map(p => p.id).filter(i => ocOn.ids.includes(i));
    const r = await inv("terminal_opencode", {port: ocPort(), model: plan.id, context: plan.ctx, plugins});
    if(r.config === "new" || r.config === "merged") toolsSt.opencode.model = r.model;
    toolsSt.opencode.plugins.forEach(p => p.on = plugins.includes(p.id));
    const done = r.config === "new" ? "OpenCode in " + toolsWhere() + " now uses " + r.model + "." :
      r.config === "merged" ? "OpenCode in " + toolsWhere() + " now uses " + r.model + "; the rest of your config is as it was." :
      r.config === "unreadable" ? "Your opencode.json could not be read (it may have comments), so VastDeck left it alone." :
      "You have an opencode.json already, and adding to it needs python3 there: install the Python pack, then press again.";
    const ok = r.config === "new" || r.config === "merged";
    // WSL2 has its own network: VastDeck listens on Windows' address there and passes it on.
    const via = ok && r.bridge ? " WSL2 reaches the model at " + r.host + ":" + r.port + ", which VastDeck passes on to the tunnel while it is open." : "";
    const reach = !ok || r.reach ? "" : r.bridge ?
      " The model does not answer there yet: open the tunnel on the Deck. If it still does not, Windows' firewall may be in the way (allow the rule VastDeck-WSL when asked)." :
      " The model does not answer on port " + r.port + " yet: open the tunnel on the Deck and it will.";
    ocNote(done + via + reach, !ok || !!reach);
  }catch(e){ ocNote(msg(e), true); }
  finally{ toolsBusy = false; toolsRender(); }
}
// install: true (the ticked packs), "update" (the ticked packs that are there) or false (only look).
async function toolsRun(install){
  if(toolsBusy || !inApp || !toolsSt) return;
  const out = $("tools-out"); out.innerHTML = "";
  const update = install === "update";
  const say = (t, cls) => appendLine(out, t, cls),
        ids = update ? toolsSt.packs.filter(p => p.have && toolsTicked.ids.includes(p.id)).map(p => p.id) : install ? toolsTicked.ids.slice() : [];
  const name = id => (toolsSt.packs.find(p => p.id === id) || {name: id}).name;
  toolsBusy = true; toolsRender();
  try{
    say(install ? (update ? "Updating in " : "Installing in ") + toolsWhere() + ": " + ids.map(name).join(", ") + ". This can take a while; keep VastDeck open…" : "Looking in " + toolsWhere() + "…", "step");
    const r = await inv("terminal_tools", {action: update ? "update" : install ? "install" : "check", ids});
    toolsSt = r; if(r.status) termSt = r.status;
    const have = r.packs.filter(p => p.have).map(p => p.name);
    if(install){
      const done = ids.filter(i => (r.packs.find(p => p.id === i) || {}).have), not = ids.filter(i => !done.includes(i));
      if(done.length) say((update ? "Up to date now: " : "Installed: ") + done.map(name).join(", ") + ".", "good");
      if(not.length) say("Not complete: " + not.map(name).join(", ") + ".", "err");
      // What is there is no longer ticked; what failed stays ticked to try again.
      toolsTicked.ids = toolsTicked.ids.filter(i => !done.includes(i));
    }
    if((r.missing || []).length) say("Could not be installed with " + r.manager + ": " + r.missing.join(", ") + ".", install ? "err" : "dim");
    (r.notes || []).forEach(t => say(t, "dim"));
    say(have.length ? "There now: " + have.join(", ") + "." : "None of the packs is there yet.", "dim");
    if(r.restarted) say("Open Terminal was started again, so the chat's model is told what is there.", "dim");
  }catch(e){ String(msg(e)).split("\n").forEach((l, i) => say(l, i ? "dim" : "err")); }
  finally{ toolsBusy = false; toolsRender(); termRender(); }
}
// The choices, as the program keeps them; `more` replaces some.
const termArgs = more => Object.assign({[termSt && termSt.place === "termux" ? "distro" : "place"]: $("sel-term-where").value || null, startDir: $("in-term-dir").value.trim(),
                                        autostart: $("chk-term-auto").checked, chat: $("chk-term-chat").checked}, more || {});
async function termSave(){
  if(!inApp || !termSt) return;
  const a = termArgs();
  if(!termDirOk(a.startDir)){ termNote("Start in is ~ or a folder in it, like ~/projects.", true); return; }
  const was = termSt;
  try{
    termSt = await inv("terminal_settings", a);
    termNote(was.running && !termSt.running ? "It stopped, as it ran in " + termWhere({place: was.runningIn, distro: was.distro}) + ": press Start." :
             a.startDir !== was.startDir && termSt.running ? "The new folder counts from its next start: press Stop, then Start." :
             a.chat && !was.chat ? "Press Apply presets to give it to the chat." : "");
  }catch(e){ termNote(msg(e), true); }
  termRender();
  if($("term-tools").open && !toolsBusy) toolsLoad();
}
async function termRun(kind){
  if(termBusy || !inApp || !termSt) return;
  const out = $("term-out"); out.innerHTML = ""; termNote("");
  const say = (t, cls) => appendLine(out, t, cls), where = termWhere(termSt);
  termBusy = true; termRender();
  try{
    if(kind === "setup"){
      say((termSt.version ? "Updating" : "Installing") + " Open Terminal in " + where + " with uv (" + (termSt.place === "termux" ? "on a phone this can take a quarter of an hour" : "a few minutes the first time") + ")…", "step");
      const r = await inv("terminal_install");
      String(r.out || "").split("\n").filter(Boolean).slice(-4).forEach(l => say(l, "dim"));
      termSt = r.status || termSt;
      say("Open Terminal " + r.version + " is set up in " + termWhere(termSt) + ".", "good");
      // Setting it up is asking for it in the chat.
      if(!termSt.chat) termSt = await inv("terminal_settings", termArgs({chat: true}));
    }
    if(kind === "stop"){ termSt = await inv("terminal_stop"); say("Stopped.", "dim"); }
    else{
      say("Starting it in " + termWhere(termSt) + "…", "step");
      termSt = await inv("terminal_start");
      say("It runs on port " + termSt.port + " of this PC.", "good");
      const inChat = termSt.added && termSt.addedPort === termSt.port && termSt.addedIn === termSt.place;
      termNote(inChat ? "The chat on this PC has it: pick it in a chat's machine menu." :
               "Press Apply presets to give it to the chat" + (!termSt.added ? "." : termSt.addedIn !== termSt.place ? " again: it moved to " + termWhere(termSt) + "." : " again: its port changed."));
    }
  }catch(e){ say(msg(e), "err"); }
  finally{ termBusy = false; await termLoad(); }
}

// "No Open WebUI on this PC yet?": installing it with uv (no Docker, no WSL) and
// starting it from its own folder on port 3000, per system. Not on a phone.
function psOwuiHow(){
  const box = $("ps-owui-steps"); if(!box) return;
  $("ps-owui-how").hidden = dev() === "phone";
  $("ps-apply").querySelectorAll("#btn-lw-setup, #btn-lw-import, #btn-lw-start, #btn-lw-stop").forEach(b => { if(dev() === "phone") b.hidden = true; });
  if(box.dataset.os === os) return;
  box.dataset.os = os; box.innerHTML = "";
  const win = os === "windows";
  const steps = [
    ["Install uv, which fetches the right Python and Open WebUI for you" + (win ? ", then open a new PowerShell window:" : ":"),
     win ? "winget install --id=astral-sh.uv -e" : "curl -LsSf https://astral.sh/uv/install.sh | sh"],
    ["Install Open WebUI (a few minutes the first time), then open a new " + (win ? "PowerShell window" : "terminal") + ":",
     "uv tool install --python 3.11 open-webui\nuv tool update-shell"],
    ["Start it from its own folder, and leave the window open while you chat. Your chats and settings stay in that folder:",
     win ? '$dir = "$HOME\\open-webui"\nNew-Item -ItemType Directory -Force $dir | Out-Null\nSet-Location $dir\n$env:DATA_DIR = $dir\nopen-webui serve --host 127.0.0.1 --port 3000'
         : "mkdir -p ~/open-webui && cd ~/open-webui\nDATA_DIR=~/open-webui open-webui serve --host 127.0.0.1 --port 3000"],
  ];
  steps.forEach(([words, cmd], i) => {
    box.appendChild(el("p", "hint", (i + 1) + ". " + words));
    const row = el("div", "owui-cmd"), pre = el("pre", null, cmd), b = el("button", "btn sm", "Copy");
    b.type = "button"; b.onclick = () => { copy(cmd); toast("Copied."); };
    row.append(pre, b); box.appendChild(row);
  });
  box.appendChild(el("p", "hint", "4. Open http://localhost:3000 and make your account there: the first one becomes the admin. Then use port 3000 above and press Apply presets."));
}

// ---------------------------------------------------------------- signing in, and the saved password
// The program signs in (basics.rs, webui_signin) and keeps the password only when
// Save password is ticked; the page learns which login is saved, never its password.
let owSaved = null;
const owSavedFor = (port, email) => !!(owSaved && owSaved.port === port && owSaved.email === email);
async function owSavedLoad(){
  if(!inApp) return;
  try{ owSaved = await inv("webui_login_saved"); }catch(e){ owSaved = null; }
  owSavedShow();
}
function owSavedShow(){
  const port = parseInt($("ps-ow-port").value, 10) || 0, here = owSavedFor(port, $("ps-ow-email").value.trim());
  $("ps-ow-save").checked = here;
  $("ps-ow-pass").placeholder = here ? "Saved: leave empty to use it" : "";
}
async function owSignin(port, email, pass){
  const remember = $("ps-ow-save").checked, had = owSavedFor(port, email);
  const si = await inv("webui_signin", {port, email, password: pass, remember});
  if(si.status !== 200 || !si.body || !si.body.token){
    if(si.saved) await owSavedLoad();
    throw [400, 401, 403].includes(si.status) ? (si.saved ? "Open WebUI no longer takes the saved password, so it was forgotten. Enter it again." : "Open WebUI did not accept that email or password.")
      : "Signing in failed (" + si.status + ").";
  }
  await owSavedLoad();
  if(remember && !had) appendLine($("ps-ow-out"), "Password saved on this PC (not recommended: anyone using this account can read it). Untick Save password to forget it.", "dim");
  if(!remember && had) appendLine($("ps-ow-out"), "The saved password was forgotten.", "dim");
  return si;
}

// ---------------------------------------------------------------- the Hugging Face token
// Kept by the program (models.rs, hf_key); the page shows its last 4 characters.
async function hfRender(st){
  if(!st && inApp){ try{ st = await inv("hf_key", {action: "status"}); }catch(e){} }
  st = st || {has: false};
  $("txt-hf").textContent = st.has ? "Saved: a token ending in " + st.hint + (st.name ? ", of " + st.name : "") + ". Gated models work with it." : "No Hugging Face token saved.";
  $("btn-hf-remove").disabled = !st.has;
}
async function hfSave(){
  const v = $("in-hf-token").value.trim(); $("in-hf-token").value = "";
  if(!v) return;
  if(!inApp){ $("txt-hf").textContent = "Saving a token works inside the VastDeck app."; return; }
  try{ hfRender(await inv("hf_key", {action: "save", token: v})); toast("Hugging Face token saved."); }
  catch(e){ $("txt-hf").textContent = msg(e); }
}

// ---------------------------------------------------------------- Open WebUI on this PC
// VastDeck's own Open WebUI (localchat.rs): installed with uv, run on port 3000 of
// this PC, its data in ~/open-webui. One found in WSL2 cannot reach the model or
// VastDeck's tools on Windows, so its data can be brought over.
let lwSt = null, lwBusy = false, lwTo = "";
const LW_PLACES = [{key: "here", name: "Windows"}, {key: "wsl", name: "WSL2"}];
const lwWhere = s => s && s.place === "wsl" ? "in WSL2" : "on this PC";
function lwRender(){
  const s = lwSt, box = $("lw-status"); if(!box) return;
  const wsl = s && s.wsl, inWsl = !!(s && s.place === "wsl");
  box.className = "hint" + (wsl && !(s && s.installed) ? " warn" : "");
  box.textContent = !s ? "Not checked yet." :
    (s.running ? "Running " + lwWhere(s) + ": http://localhost:" + s.port + (s.version ? " (Open WebUI " + s.version + ")" : "") + "." +
       (s.shared ? " Shared with your local network" + (s.lanIp ? ": other devices open http://" + s.lanIp + ":" + s.port : "") + "." : "") + " Its data: " + s.data + "." :
     s.installed ? "Installed " + lwWhere(s) + ", not running. Its data: " + s.data + "." : "Not installed " + lwWhere(s) + ".") +
    (inWsl ? " In WSL2 it reaches the model through a second tunnel VastDeck opens there; GitHub's tools, the terminal and Ghidra need it on Windows." : "") +
    (wsl ? " Another Open WebUI runs in WSL2 (port " + wsl.port + "): from there it cannot reach the model or VastDeck's tools on Windows." +
           (s.hasData || inWsl ? "" : " Bring over its chats, account and settings to the one on this PC (the copy in WSL2 stays as it is).") : "");
  $("btn-lw-setup").textContent = s && s.installed ? "Update it" : "Set it up " + (inWsl ? "in WSL2" : "on this PC");
  $("btn-lw-import").hidden = !(wsl && !inWsl && !(s && s.hasData));
  $("btn-lw-start").hidden = !(s && s.installed && !s.running);
  $("btn-lw-stop").hidden = !(s && s.running);   // Open chat on this PC opens it
  // Windows: where it runs, Windows itself or WSL2, and moving it with its data.
  $("lw-place-w").hidden = !(s && s.windows) || dev() === "phone";
  if(s && s.windows){
    seg("seg-lwplace", LW_PLACES, lwTo || s.place, lwPick);
    const to = LW_PLACES.find(p => p.key === lwTo);
    $("btn-lw-move").hidden = !to;
    if(to) $("btn-lw-move").textContent = "Move it to " + to.name + (s.hasData ? " (copies the chats)" : "");
  }
  $("lw-lan").disabled = inWsl;
  $("lw-lan-w").title = inWsl ? "Sharing with the local network needs Open WebUI on Windows: WSL2's network is behind Windows'." : $("lw-lan-w").dataset.title || $("lw-lan-w").title;
  ["btn-lw-setup", "btn-lw-import", "btn-lw-start", "btn-lw-stop", "btn-lw-move"].forEach(id => { $(id).disabled = lwBusy; });
}
// Choosing the other side: with nothing there yet it is just where Set it up
// installs; with chats it is a move, asked for with Move it.
async function lwPick(k){
  if(!lwSt || lwBusy) return;
  if(k === lwSt.place){ lwTo = ""; lwRender(); return; }
  if(!lwSt.hasData && !lwSt.running){
    $("lw-out").innerHTML = "";
    const s = await lwRun("place_" + (k === "wsl" ? "wsl" : "windows"), "Open WebUI goes " + (k === "wsl" ? "in WSL2" : "on Windows") + " from now on.");
    if(s) appendLine($("lw-out"), s.installed ? "It is installed there: Start it." : "Next: Set it up " + (k === "wsl" ? "in WSL2" : "on this PC") + ".", "dim");
    return;
  }
  lwTo = k; lwRender();
}
async function lwMove(){
  const to = lwTo; if(!to || !lwSt) return;
  const name = to === "wsl" ? "WSL2" : "Windows", other = to === "wsl" ? lwSt.wslSide : lwSt.here;
  if(!(other && other.installed)){
    const i = await lwRun("install", "Installing Open WebUI in " + name + " first, with uv (a few minutes the first time)…", {target: to});
    if(!i) return;
  }
  const s = await lwRun(to === "wsl" ? "to_wsl" : "to_windows", "Stopping it and copying its chats, account and settings to " + name + "…");
  if(!s) return;
  lwTo = "";
  appendLine($("lw-out"), "It runs in " + name + " now (the copy it came from stays as it was). Sign in with the same email and password.", "good");
  if(await lwStart()) appendLine($("lw-out"), "Press Apply presets once more: the model is reached another way " + (to === "wsl" ? "in WSL2" : "on Windows") + ".", "dim");
}
// Open WebUI in WSL2 reaches the model through a tunnel inside WSL2 (localchat.rs),
// opened with the one on Windows. Its port there, or 0.
async function lwWslTunnel(){
  const s = lwSt || await lwLoad();
  if(!(s && s.place === "wsl") || !conn.host || !inApp) return 0;
  try{
    const r = await inv("wsl_model_tunnel", {action: "start", host: conn.host, port: conn.port, ollamaPort: parseInt(conn.ollamaPort, 10) || 11434});
    store.set("vd.lwwslapi", r.port);
    act("The model is also reachable inside WSL2, for Open WebUI there (127.0.0.1:" + r.port + " in WSL2).", "dim");
    return r.port;
  }catch(e){ act("The tunnel inside WSL2 for Open WebUI there did not open: " + msg(e), "err"); return 0; }
}
async function lwLoad(){
  if(!inApp || lwBusy) return lwSt;
  try{ lwSt = await inv("local_webui", {action: "status"}); }catch(e){}
  lwRender();
  return lwSt;
}
// Runs one action; `say` lines go to the box under the buttons. `more`: other arguments.
async function lwRun(action, words, more){
  if(!inApp){ appendLine($("lw-out"), "This works inside the VastDeck app.", "err"); return null; }
  if(lwBusy) return null;
  lwBusy = true; lwRender();
  const out = $("lw-out");
  appendLine(out, words, "step");
  try{
    lwSt = await inv("local_webui", Object.assign({action, lan: action === "start" ? $("lw-lan").checked && lwSt.place !== "wsl" : null, target: null}, more || {}));
    return lwSt;
  }catch(e){ appendLine(out, msg(e), "err"); return null; }
  finally{ lwBusy = false; lwRender(); }
}
// The port presets go to becomes VastDeck's Open WebUI.
function lwUsePort(){
  $("ps-ow-port").value = String(lwSt.port);
  store.set("vd.webui", Object.assign({}, store.get("vd.webui", {}), {port: lwSt.port}));
  owFoundAt = 0; owFind(true);
}
async function lwSetup(){
  const s = await lwRun("install", (lwSt && lwSt.installed ? "Updating" : "Installing") + " Open WebUI " + lwWhere(lwSt) + " with uv (a few minutes the first time)…");
  if(!s) return;
  appendLine($("lw-out"), "Open WebUI is installed " + lwWhere(s) + ".", "good");
  if(s.wsl && !s.hasData && s.place !== "wsl"){ appendLine($("lw-out"), "Next: Bring over my chats from WSL2, then Start it.", "dim"); return; }
  await lwStart();
}
async function lwImport(){
  // Bringing over needs Open WebUI on this PC first: installed here when it is not.
  if(!(lwSt && lwSt.installed)){
    const i = await lwRun("install", "Open WebUI is not on this PC yet: installing it with uv first (a few minutes the first time)…");
    if(!i || !i.installed) return;
    appendLine($("lw-out"), "Open WebUI is installed on this PC.", "good");
  }
  const s = await lwRun("import_wsl", "Copying the chats, account and settings of the Open WebUI in WSL2 to this PC…");
  if(!s) return;
  appendLine($("lw-out"), "Copied to " + s.data + ". Sign in there with the same email and password as in WSL2.", "good");
  await lwStart();
}
async function lwStart(){
  const s = await lwRun("start", "Starting Open WebUI " + lwWhere(lwSt) + " (its first start takes a minute or two)…");
  if(!s) return null;
  appendLine($("lw-out"), "Open WebUI runs at http://localhost:" + s.port + ". Presets now go there: sign in below and press Apply presets." +
    (s.hasData ? "" : " The first account you make there becomes its admin."), "good");
  lwUsePort();
  return s;
}
// The chat on this PC, started when it is not running (Open chat on this PC). False
// when there is none: VastDeck's is not installed and nothing answers on the port
// presets go to.
async function lwEnsure(){
  const s = await lwLoad();
  if(s && s.running) return "http://localhost:" + s.port;
  if(s && s.installed){ const r = await lwStart(); if(r) return "http://localhost:" + r.port; }
  const w = store.get("vd.webui", {}), p = parseInt(w.port, 10) || 0;
  if(p && !(tunnelUp && conn.liveChat === p) && await owProbe(p)) return "http://localhost:" + p;
  return "";
}
// Every chat of the Open WebUI presets go to, as a file in Downloads (localchat.rs).
async function psBackupChats(){
  const out = $("ps-ow-out"), passEl = $("ps-ow-pass"), say = (t, c) => appendLine(out, t, c);
  out.innerHTML = "";
  try{
    if(!inApp) throw "Backing up chats works inside the VastDeck app.";
    const port = parseInt($("ps-ow-port").value, 10) || 0, email = $("ps-ow-email").value.trim(), pass = passEl.value;
    if(!email || (!pass && !($("ps-ow-save").checked && owSavedFor(port, email)))) throw "Enter the email and password of your Open WebUI account above, then press Back up my chats.";
    say("Signing in to Open WebUI on port " + port + "…", "step");
    const si = await owSignin(port, email, pass);
    passEl.value = "";
    const r = await inv("webui_chats_backup", {port, token: si.body.token});
    say(r.count + " chat" + (r.count === 1 ? "" : "s") + " saved to " + r.path + ". Open WebUI takes the file back under Settings > Chats > Import.", "good");
  }catch(e){ say(msg(e), "err"); passEl.value = ""; }
}

// ---------------------------------------------------------------- start
function psInit(){
  psState();
  const w = store.get("vd.webui", {});
  if(w && w.port > 0) $("ps-ow-port").value = String(w.port);
  if(w && typeof w.email === "string") $("ps-ow-email").value = w.email;
  $("ps-ow-email").addEventListener("input", () => tookSecret($("ps-ow-email"), "ps-ow-note"));
  $("ps-ow-port").addEventListener("change", () => owFind(true));
  $("btn-ps-apply").onclick = psApply;
  $("btn-ps-backup").onclick = psBackupChats;
  $("btn-hf-save").onclick = hfSave;
  $("in-hf-token").addEventListener("keydown", e => { if(e.key === "Enter") hfSave(); });
  confirmClick($("btn-hf-remove"), "Click again to remove it", async () => { try{ hfRender(await inv("hf_key", {action: "remove"})); }catch(e){ $("txt-hf").textContent = msg(e); } });
  $("btn-hf-get").onclick = () => { const u = "https://huggingface.co/settings/tokens/new?tokenType=read"; inv("open_url", {url: u}).catch(() => window.open(u, "_blank")); };
  hfRender();
  ["ps-ow-port", "ps-ow-email"].forEach(id => $(id).addEventListener("input", owSavedShow));
  owSavedLoad();
  // Each button starts the box under them afresh; the steps it chains add to it.
  const lwFresh = fn => () => { $("lw-out").innerHTML = ""; return fn(); };
  $("btn-lw-setup").onclick = lwFresh(lwSetup);
  $("btn-lw-import").onclick = lwFresh(lwImport);
  $("btn-lw-start").onclick = lwFresh(lwStart);
  confirmClick($("btn-lw-stop"), "Click again: the chat stops", async () => { await lwRun("stop", "Stopping Open WebUI on this PC…"); });
  $("btn-lw-chat").onclick = () => $("btn-i-local").click();
  // Sharing with the local network: kept per device; a running chat is started again to listen that way.
  $("lw-lan").checked = !!store.get("vd.lwlan", false);
  $("lw-lan-w").hidden = dev() === "phone";
  $("btn-lw-move").onclick = () => { $("lw-out").innerHTML = ""; lwMove(); };
  $("lw-lan-w").dataset.title = $("lw-lan-w").title;
  $("lw-lan").onchange = () => { store.set("vd.lwlan", $("lw-lan").checked); if(lwSt && lwSt.running){ $("lw-out").innerHTML = ""; lwStart(); } };
  lwLoad();
  $("ps-ow-pass").addEventListener("keydown", e => { if(e.key === "Enter") psApply(); });
  $("btn-ps-export").onclick = psExport;
  $("btn-ps-import").onclick = () => $("ps-file").click();
  $("ps-file").onchange = e => { psImportFile(e.target.files && e.target.files[0]); e.target.value = ""; };
  $("btn-gh-save").onclick = ghSave;
  $("in-gh-token").addEventListener("keydown", e => { if(e.key === "Enter") ghSave(); });
  $("btn-gh-check").onclick = ghCheck;
  confirmClick($("btn-gh-remove"), "Click again to remove it", ghRemove);
  $("btn-gh-signin").onclick = ghSignin;
  // Installing VastDeck's GitHub App is where the repositories are chosen.
  $("btn-gh-repos").onclick = () => { const u = GH_APP().app + "/installations/new"; inv("open_url", {url: u}).catch(() => window.open(u, "_blank")); };
  $("btn-gh-code-copy").onclick = () => { copy($("gh-code-txt").textContent); toast("Code copied."); };
  $("btn-gh-code-cancel").onclick = () => inv("github_signin_cancel").catch(() => {});
  $("btn-gh-renew").onclick = ghRenew;
  confirmClick($("btn-gh-signout"), "Click again to sign out", ghSignout);
  $("sel-sk").onchange = () => { skShown = $("sel-sk").value; $("in-sk-key").value = ""; skNote(""); skRender(); };
  $("btn-sk-save").onclick = skSave;
  $("in-sk-key").addEventListener("keydown", e => { if(e.key === "Enter") skSave(); });
  $("btn-sk-check").onclick = skCheck;
  confirmClick($("btn-sk-remove"), "Click again to remove it", skRemove);
  $("btn-sk-get").onclick = () => { const u = SK_GET[skShown]; if(u) inv("open_url", {url: u}).catch(() => window.open(u, "_blank")); };
  $("btn-term-setup").onclick = () => termRun("setup");
  $("btn-term-start").onclick = () => termRun("start");
  $("btn-term-stop").onclick = () => termRun("stop");
  $("term-tools").addEventListener("toggle", () => { if($("term-tools").open) toolsLoad(); });
  $("btn-tools-install").onclick = () => toolsRun(true);
  $("btn-tools-check").onclick = () => toolsRun(false);
  $("btn-tools-update").onclick = () => toolsRun("update");
  $("btn-tools-inst").onclick = () => { if(toolsSt){ toolsTicked.ids = toolsSt.packs.filter(p => p.have).map(p => p.id); toolsRender(); } };
  $("btn-tools-none").onclick = () => { if(toolsSt){ toolsTicked.ids = []; toolsRender(); } };
  $("btn-oc-apply").onclick = ocApply;
  ["opt-ad-trim", "opt-ad-auto", "opt-ad-ghidra", "sel-ad-keep", "sel-ad-old", "sel-ad-limit", "in-ad-gport"].forEach(i => $(i).addEventListener("change", () => { adSave(); adNote(""); }));
  $("btn-ad-gcheck").onclick = adCheck;
  adRender();
  $("btn-tools-rec").onclick = () => { if(toolsSt){ toolsTicked.ids = toolsSt.packs.filter(p => p.rec && !p.have).map(p => p.id); toolsRender(); } };
  ["sel-term-where", "in-term-dir", "chk-term-chat", "chk-term-auto"].forEach(id => $(id).addEventListener("change", termSave));
  $("in-term-dir").addEventListener("keydown", e => { if(e.key === "Enter") $("in-term-dir").blur(); });
}
