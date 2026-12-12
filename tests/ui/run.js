// Headless run of the VastDeck window against a fake backend (mock.js): no Vast
// account, no SSH and no money involved. It walks the Connect workflow through its
// main paths (rent, resume, cancel, destroy, tunnel reconnect, quit dialog, errors).
//
//   npm i -g playwright && npx playwright install chromium   (once)
//   NODE_PATH=$(npm root -g) node tests/ui/run.js
//
// It also writes the generated instance scripts to the temp folder, where
// tests/ui/instance-script.sh can run them against stand-in tools.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs = require('fs'), os = require('os'), path = require('path');
const URL = 'file://' + path.resolve(__dirname, '../../src/index.html');
const OUT = path.join(os.tmpdir(), 'vastdeck-ui-test'); fs.mkdirSync(OUT, {recursive: true});
const mock = fs.readFileSync(__dirname + '/mock.js', 'utf8');
let failed = 0;
const ok = (c, m) => { if(c) console.log('   ok  ' + m); else { failed++; console.log('   FAIL ' + m); } };

async function open(browser, scen, storage, ctxOpts){
  const ctx = await browser.newContext(Object.assign({ viewport: {width: 1040, height: 900} }, ctxOpts || {}));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push('console: ' + m.text()); });
  if(scen !== null){
    await page.addInitScript(`window.__SCEN = ${JSON.stringify(scen || {})};` +
      (storage ? `try{ if(!sessionStorage.getItem('seeded')){ sessionStorage.setItem('seeded','1'); ${Object.entries(storage).map(([k,v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(JSON.stringify(v))});`).join('')} } }catch(e){}` : ''));
    await page.addInitScript(mock);
  }
  await page.goto(URL);
  await page.waitForTimeout(150);
  // An action on an element by its id first shows the tab it is on, as a person would
  // (the chat on this PC is on the Deck, its presets on the Presets tab).
  const showTab = sel => typeof sel === 'string' && sel.startsWith('#') ? page.evaluate(q => {
    const e = document.querySelector(q), tab = e && e.closest('section[id^="tab-"]');
    if(tab && tab.hidden){ const b = document.querySelector('.tabs button[data-tab="' + tab.id.slice(4) + '"]'); if(b) b.click(); }
  }, sel).catch(() => {}) : Promise.resolve();
  for(const m of ['fill', 'click', 'check', 'uncheck', 'selectOption', 'press']){
    const orig = page[m].bind(page);
    page[m] = async (sel, ...rest) => { await showTab(sel); return orig(sel, ...rest); };
  }
  return { page, errors, ctx,
    fake: () => page.evaluate(() => { const f = Object.assign({}, window.__FAKE); delete f.emit; return JSON.parse(JSON.stringify(f)); }),
    activity: () => page.evaluate(() => [...document.querySelectorAll('#activity > div')].map(d => d.textContent)),
    conn: () => page.evaluate(() => JSON.parse(localStorage.getItem('vd.conn') || '{}')),
    idle: async (ms = 6000) => { await page.waitForFunction(() => document.getElementById('btn-cancel').hidden, null, {timeout: ms}); },
    text: id => page.evaluate(i => document.getElementById(i).textContent, id),
  };
}
const waitTextIn = (t, id, re, ms = 8000) => t.page.waitForFunction(([i, src]) => new RegExp(src).test(document.getElementById(i).innerText), [id, re.source], {timeout: ms}).then(() => true, () => false);
const dbl = (page, sel) => page.evaluate(q => { const b = document.querySelector(q), tab = b.closest('section[id^="tab-"]');
  if(tab && tab.hidden) document.querySelector('.tabs button[data-tab="' + tab.id.slice(4) + '"]').click();
  b.click(); const armed = b.textContent; b.click(); return armed; }, sel);
const calls = (f, name) => f.calls.filter(c => c[0] === name);
const has = (lines, re) => lines.some(l => re.test(l));
const addrs = [{host: "203.0.113.9", port: 40123, kind: "direct"}, {host: "ssh4.vast.ai", port: 12345, kind: "relay"}];
const offer = {id: 555, gpu_name: "RTX PRO 6000", num_gpus: 1, dph_total: 1.412, geolocation: "Sweden, SE", inet_down: 900, reliability: 0.995, disk_space: 200, direct_port_count: 10};

(async () => {
  const browser = await chromium.launch();

  console.log('A. fresh rent -> full chain');
  {
    const t = await open(browser, { offersStrict: [offer, Object.assign({}, offer, {id: 556, dph_total: 1.6})],
      statusSeq: {9001: [{status: "loading", msg: "pulling image"}, {status: "loading", msg: "pulling image"}, {status: "running", msg: "ok", addrs}]},
      sshFail: {"203.0.113.9:40123": ["ssh: connect to host 203.0.113.9 port 40123: Connection timed out", "ssh: connect to host 203.0.113.9 port 40123: Connection timed out"],
                "ssh4.vast.ai:12345": ["root@ssh4.vast.ai: Permission denied (publickey)."]},
      tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 2 });
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    ok((await t.page.locator('#offers .offer').count()) === 2, 'two offers listed');
    ok((await t.page.locator('#offers .offer').first().innerText()).includes('Best match'), 'first offer tagged Best match');
    ok(/model in about \d+ min/.test(await t.page.locator('#offers .offer small').first().innerText()), 'download estimate shown');
    await t.idle();
    ok((await dbl(t.page, '#offers .offer button')).includes('billing starts'), 'rent needs a second click');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000});
    await t.idle();
    const f = await t.fake(), a = await t.activity(), c = await t.conn();
    ok(calls(f, 'vast_create').length === 1, 'rented exactly once');
    ok(await t.page.evaluate(() => [...document.querySelectorAll('#activity > div')].every(d => getComputedStyle(d).display === 'block' && d.getBoundingClientRect().width > 200)), 'every Activity line is a plain full-width line');
    const cr = calls(f, 'vast_create')[0][1];
    ok(/installing OpenSSH/.test(cr.onstart) && /sshd_config\.d\/vastdeck\.conf/.test(cr.onstart) && /start\.sh/.test(cr.onstart) &&
       (!cr.env.VASTDECK_PUBKEY_B64 || /^ssh-/.test(Buffer.from(cr.env.VASTDECK_PUBKEY_B64, 'base64').toString())), 'the onstart makes sure SSH works first (installs OpenSSH when missing), with this PC\'s key');
    ok(cr.label === 'vastdeck' && cr.env.OLLAMA_CONTEXT_LENGTH === '131072' && cr.disk === 50, 'create args: label/context/disk = ' + cr.label + '/' + cr.env.OLLAMA_CONTEXT_LENGTH + '/' + cr.disk);
    ok(c.id === 9001 && c.host === 'ssh4.vast.ai' && c.port === 12345, 'settled on the relay address after direct failed');
    ok(calls(f, 'vast_attach_key').length >= 2, 'key attached (after start + after "Permission denied")');
    ok(f.opened[0] === 'http://localhost:8081', 'browser opened on the port the tunnel really got: ' + f.opened[0]);
    ok(has(a, /Port 8080 is in use on this PC, so the chat uses 8081/), 'busy local port explained');
    ok(has(a, /^success$/) && !has(a, /VASTDECK_/), 'progress line kept, marker lines hidden');
    ok(f.httpAsked >= 3, 'waited for the chat UI before opening the browser');
    ok(f.guard === true, 'close guard on while billing');
    ok(f.tunnelArgs.host === 'ssh4.vast.ai' && f.tunnelArgs.localApiPort === 11434, 'tunnel args ok');
    ok((await t.text('i-tunnel')).includes('8081'), 'tunnel row shows live port');
    ok((await t.text('i-credit')).includes('h at this rate'), 'credit runway shown: ' + await t.text('i-credit'));
    fs.writeFileSync(path.join(OUT, 'prep.sh'), f.scripts.prep);
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    // health check + command box
    await t.page.click('#btn-i-health'); await t.idle();
    ok(!!(await t.fake()).scripts.health, 'health script ran');
    fs.writeFileSync(path.join(OUT, 'health.sh'), (await t.fake()).scripts.health);
    // stop -> start label
    const stop = t.page.locator('#btn-i-stop');
    ok((await dbl(t.page, '#btn-i-stop')) === 'Click again to stop', 'stop asks for a second click'); await t.page.waitForTimeout(100); await t.idle();
    ok((await stop.innerText()) === 'Start instance', 'stop button became Start: ' + await stop.innerText());
    ok((await t.fake()).guard === false, 'close guard off when stopped');
    ok((await t.fake()).tunnelUp === false, 'tunnel closed on stop');
    await t.ctx.close();
  }

  console.log('B. resume a stopped instance');
  {
    const inst = {id: 77, label: "vastdeck", status: "exited", intended: "stopped", msg: "", gpu: "H100 SXM", dph: 1.7, start: 1765000000, addrs};
    const t = await open(browser, { instances: [inst], startSeq: {77: [{status: "exited"}, {status: "loading", intended: "running"}, {status: "running"}]} },
      {'vd.conn': {id: 77, host: "ssh4.vast.ai", port: 12345, status: "running — stale", dph: 1.7, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForTimeout(100);
    ok((await t.text('btn-i-stop')) === 'Start instance', 'start-up sync noticed it is stopped');
    const sshBtns = ['btn-mdl-check', 'btn-i-health', 'btn-i-prep', 'btn-i-update', 'btn-cmd', 'btn-i-tunnel', 'btn-i-chat'];
    ok(await t.page.evaluate(ids => ids.every(id => document.getElementById(id).disabled), sshBtns), 'while it is stopped, the SSH buttons (models Refresh too) are greyed out');
    ok(/not running/.test(await t.text('mdl-list')) && /Start it first/.test(await t.page.evaluate(() => document.getElementById('btn-mdl-check').title)), 'and the models section says why');
    await t.page.click('#btn-launch');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    const f = await t.fake(), a = await t.activity();
    ok(calls(f, 'vast_set_state').some(c => c[1].state === 'running'), 'asked Vast to start it');
    ok(calls(f, 'vast_create').length === 0 && calls(f, 'vast_search').length === 0, 'did not rent or search again');
    ok(has(a, /is stopped\. Starting it/), 'activity explains the resume');
    ok(f.opened[0] === 'http://localhost:8080', 'chat opened');
    ok(await t.page.evaluate(ids => ids.every(id => !document.getElementById(id).disabled), sshBtns) && !/not running/.test(await t.text('mdl-list')), 'running again: they work again');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // its GPU is never free: the wait shows its clock, ends after 10 minutes and
    // leaves the instance stopped, so it cannot start (and bill) later unseen
    const inst = {id: 78, label: "vastdeck", status: "exited", intended: "stopped", msg: "", gpu: "H100 SXM", dph: 1.7, start: 1765000000, addrs};
    const t = await open(browser, { instances: [inst], startSeq: {78: [{status: "scheduling", intended: "running"}]} });
    await t.page.waitForTimeout(100);
    await dbl(t.page, '#btn-i-stop');
    await t.page.waitForFunction(() => /Waiting for instance #78 to start: \d+:\d\d of 10:00 · status scheduling/.test(document.getElementById('activity').textContent), null, {timeout: 8000});
    ok(true, 'the wait shows the time so far and the 10-minute limit');
    await t.page.waitForFunction(() => /did not start in 10 minutes/.test(document.getElementById('activity').textContent), null, {timeout: 20000}); await t.idle();
    const f = await t.fake(), a = await t.activity();
    ok(has(a, /waits up to 10 minutes/) && has(a, /Still waiting for its GPU/), 'it says how long it waits, and why it is slow');
    const states = calls(f, 'vast_set_state').map(c => c[1].state).join();
    ok(states === 'running,stopped' && (await t.text('btn-i-stop')) === 'Start instance', 'given up: asked Vast to keep it stopped (' + states + ')');
    ok(has(a, /keep instance #78 stopped/), 'and says so');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('C. followed instance was destroyed elsewhere -> offers; no-offers fallback');
  {
    const t = await open(browser, { instances: [], offersStrict: [], offersLoose: [offer] },
      {'vd.conn': {id: 42, host: "ssh1.vast.ai", port: 1111, status: "running", wantTunnel: true, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForTimeout(100);
    ok((await t.conn()).id === null, 'stale instance cleared at start');
    ok(calls(await t.fake(), 'tunnel_start').length === 0, 'no tunnel attempt to a destroyed instance');
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    ok(!(await t.page.locator('#offers .offer').first().innerText()).includes('Best match'), 'relaxed search result is not tagged Best match');
    ok(await t.page.locator('#txt-offers').isVisible(), 'relaxed-search note visible');
    // changing the Deck choice clears the offers
    await t.page.locator('#seg-gpu button').first().click();
    ok((await t.page.locator('#offers .offer').count()) === 0, 'offers cleared when the Deck choice changes');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('D. cancel a hanging download, then destroy while busy');
  {
    const inst = {id: 88, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    const t = await open(browser, { instances: [inst], prepHang: true });
    await t.page.waitForTimeout(100);
    ok((await t.conn()).id === 88, 'instance rented earlier was adopted at start');
    await t.page.click('#btn-launch');
    await t.page.waitForFunction(() => window.__FAKE.hung === 'prep', null, {timeout: 5000});
    ok(await t.page.locator('#btn-cancel').isVisible(), 'Cancel button visible while busy');
    await t.page.click('#btn-i-prep');
    ok((await t.page.locator('#toast').innerText()).includes('Still working on'), 'second action refused while busy');
    await t.page.click('#btn-cancel'); await t.idle();
    ok(has(await t.activity(), /Provision & launch cancelled/), 'job reported as cancelled');
    ok(calls(await t.fake(), 'remote_cancel').length === 1, 'remote script was stopped');
    // start again, then Destroy pre-empts it
    await t.page.evaluate(() => { window.__FAKE.prepHang = true; });
    await t.page.click('#btn-launch');
    await t.page.waitForFunction(() => window.__FAKE.hung === 'prep', null, {timeout: 5000});
    await dbl(t.page, '#btn-i-destroy');
    await t.page.waitForFunction(() => window.__FAKE.instances.length === 0, null, {timeout: 5000}); await t.idle();
    ok((await t.conn()).id === null, 'destroyed while a step was running');
    ok((await t.fake()).guard === false, 'close guard off after destroy');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('E. tunnel drops -> reconnects by itself; quit dialog');
  {
    const inst = {id: 90, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    const t = await open(browser, { instances: [inst], tunnelUp: false },
      {'vd.conn': {id: 90, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", sshOk: "ssh4.vast.ai:12345", wantTunnel: true, liveChat: 8080, liveApi: 11434, dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForFunction(() => window.__FAKE.tunnelUp === true, null, {timeout: 5000});
    ok(has(await t.activity(), /Tunnel is back/), 'tunnel reopened at start without a click');
    await t.page.evaluate(() => { window.__FAKE.tunnelUp = false; });
    await t.page.waitForFunction(() => window.__FAKE.calls.filter(c => c[0] === 'tunnel_start').length >= 2, null, {timeout: 5000});
    ok(true, 'dropped tunnel reopened again');
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    ok(await t.page.locator('#quit').isVisible(), 'quit dialog shown');
    ok((await t.text('quit-txt')).includes('#90'), 'dialog names the instance');
    await t.page.click('#quit-stay'); ok(!(await t.page.locator('#quit').isVisible()), 'Back to VastDeck hides it');
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    await t.page.click('#quit-destroy');
    await t.page.waitForFunction(() => window.__FAKE.quit === 1, null, {timeout: 5000});
    const f = await t.fake();
    ok(f.instances.length === 0 && f.quit === 1, 'destroyed, then quit');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('E2. closing: remember the choice (destroy asked twice), card 5 changes it, a reserved one is still asked about');
  {
    const inst = id => ({id, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]});
    const cn = id => ({'vd.conn': {id, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", sshOk: "ssh4.vast.ai:12345", dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    let t = await open(browser, {instances: [inst(92)]}, cn(92));
    await t.page.waitForTimeout(150);
    ok(await t.page.inputValue('#sel-onquit') === 'ask', 'card 5: closing asks, as it comes');
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    await t.page.check('#quit-remember');
    await t.page.click('#quit-destroy');
    ok(await t.text('quit-destroy') === 'Sure? Destroy now and every time' && /every time you close it/.test(await t.text('quit-err')) && (await t.fake()).quit === 0 &&
       (await t.fake()).instances.length === 1, 'Destroy with the tick on asks once more, nothing done yet');
    await t.page.uncheck('#quit-remember');
    ok(await t.text('quit-destroy') === 'Destroy it and quit', 'untick: back to a plain Destroy');
    await t.page.check('#quit-remember');
    await t.page.click('#quit-stop');
    await t.page.waitForFunction(() => window.__FAKE.quit === 1, null, {timeout: 5000});
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.onquit'))) === 'stop', 'Stop with the tick on: remembered at once (nothing is lost by stopping)');
    await t.ctx.close();
    // Next start: the remembered choice is done without asking; card 5 shows it.
    t = await open(browser, {instances: [inst(93)]}, Object.assign(cn(93), {'vd.onquit': 'stop'}));
    await t.page.waitForTimeout(150);
    ok(await t.page.inputValue('#sel-onquit') === 'stop', 'card 5 shows the remembered choice');
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    await t.page.waitForFunction(() => window.__FAKE.quit === 1, null, {timeout: 5000});
    ok(calls(await t.fake(), 'vast_set_state').some(c => c[1].id === 93 && c[1].state === 'stopped') && /Doing what you chose to be remembered: stop them/.test(await t.text('quit-err')),
       'closing again: stopped and quit without asking');
    await t.page.selectOption('#sel-onquit', 'ask');
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.onquit'))) === 'ask', 'card 5 sets it back to asking');
    await t.ctx.close();
    // Destroy remembered, after the second confirmation; a reserved instance is still asked about.
    t = await open(browser, {instances: [inst(94)]}, cn(94));
    await t.page.waitForTimeout(150);
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    await t.page.check('#quit-remember'); await t.page.click('#quit-destroy'); await t.page.click('#quit-destroy');
    await t.page.waitForFunction(() => window.__FAKE.quit === 1, null, {timeout: 5000});
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.onquit'))) === 'destroy' && (await t.fake()).instances.length === 0, 'confirmed: destroyed, and remembered');
    await t.ctx.close();
    t = await open(browser, {instances: [inst(95)]}, Object.assign(cn(95), {'vd.onquit': 'destroy'}));
    await t.page.waitForTimeout(150);
    await t.page.evaluate(() => { reservedSet(95, {months: 1, until: Date.now() / 1000 + 86400 * 20}); window.__FAKE.emit('vd-close-asked', null); });
    await t.page.waitForTimeout(300);
    ok((await t.fake()).quit === 0 && (await t.fake()).instances.length === 1 && /reserved/.test(await t.text('quit-txt')), 'a reserved instance: asked, not destroyed by the remembered choice');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('F. pasted SSH line; SSH line parser');
  {
    const inst = {id: 91, label: "", status: "running", intended: "running", msg: "", gpu: "H200", dph: 3.4, start: 1765000000, addrs: [{host: "ssh7.vast.ai", port: 30022, kind: "relay"}]};
    const t = await open(browser, { instances: [inst], hasKey: true });
    const P = s => t.page.evaluate(x => parseSshLine(x), s);
    ok(JSON.stringify(await P('ssh -p 12345 root@ssh4.vast.ai -L 8080:localhost:8080')) === '{"host":"ssh4.vast.ai","port":12345}', 'vast style line');
    ok(JSON.stringify(await P('ssh root@203.0.113.5 -p 40001')) === '{"host":"203.0.113.5","port":40001}', 'port after host');
    ok(JSON.stringify(await P('root@ssh9.vast.ai:22022')) === '{"host":"ssh9.vast.ai","port":22022}', 'host:port form');
    ok((await P('ssh -p 99999 root@x.vast.ai')) === null && (await P('hello world')) === null, 'rubbish rejected');
    ok((await t.conn()).id == null, 'unlabelled instance is not adopted by itself');
    ok(await t.page.locator('#acct-wrap').isVisible(), 'other instance on the account is listed');
    await t.page.fill('#in-line', 'ssh -p 30022 root@ssh7.vast.ai -L 8080:localhost:8080');
    await t.page.waitForFunction(() => (JSON.parse(localStorage.getItem('vd.conn') || '{}')).id === 91, null, {timeout: 5000});
    ok(true, 'pasted address linked to its instance on the account');
    ok((await t.fake()).guard === true, 'close guard on for the linked instance');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('G0. new instance not listed by Vast for the first checks');
  {
    const t = await open(browser, { offersStrict: [offer], nullFirst: {9001: 3}, statusSeq: {9001: [{status: "running", addrs: [addrs[1]]}]} });
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok((await t.conn()).id === 9001 && (await t.fake()).guard === true, 'kept following the instance through the gap');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('G. rent answer lost on a bad connection');
  {
    const t = await open(browser, { offersStrict: [offer], createError: "Could not reach Vast.ai: operation timed out", createLands: true,
      statusSeq: {9001: [{status: "running", addrs: [addrs[1]]}]} });
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok((await t.conn()).id === 9001, 'instance found on the account and followed');
    ok(has(await t.activity(), /answer was lost/), 'explained in activity');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('H. errors: zero credit; prep failure; no API key');
  {
    let t = await open(browser, { offersStrict: [offer], credit: 0 });
    await t.page.click('#btn-launch'); await t.page.waitForTimeout(300); await t.idle();
    ok(has(await t.activity(), /credit is \$0\.00/), 'zero credit stops before searching');
    ok(calls(await t.fake(), 'vast_search').length === 0, 'no search with zero credit');
    await t.ctx.close();
    const inst = {id: 95, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    t = await open(browser, { instances: [inst], prepCode: 4 });
    await t.page.click('#btn-launch'); await t.page.waitForTimeout(400); await t.idle();
    ok(has(await t.activity(), /The model download failed\./), 'download failure is named');
    ok((await t.fake()).opened.length === 0 && (await t.fake()).tunnelUp === false, 'no tunnel/browser after a failed prepare');
    await t.page.click('#btn-offers'); await t.page.waitForTimeout(200); await t.idle();
    ok(calls(await t.fake(), 'vast_search').length >= 1 && !has(await t.activity(), /already have instance/), 'Find offers searches while an instance is there');
    await t.ctx.close();
    t = await open(browser, { hasKey: false });
    await t.page.click('#btn-launch'); await t.page.waitForTimeout(300); await t.idle();
    ok(has(await t.activity(), /Save your Vast API key first/), 'missing API key explained');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('I. chat UI missing; auto-open switched off');
  {
    const inst = {id: 96, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    let t = await open(browser, { instances: [inst], prepLines: ["VASTDECK_OLLAMA_PORT=11434", "VASTDECK_GPU=partial", "VASTDECK_CHAT_PORT=none", "VASTDECK_READY"] });
    await t.page.click('#btn-launch'); await t.page.waitForFunction(() => window.__FAKE.tunnelUp, null, {timeout: 5000}); await t.idle();
    let a = await t.activity();
    ok(has(a, /no chat UI was found/) && (await t.fake()).opened.length === 0, 'no browser when there is no chat UI');
    ok(has(a, /does not fit completely in this GPU/), 'partial GPU fit warning shown');
    await t.ctx.close();
    t = await open(browser, { instances: [inst] }, {'vd.autochat': false});
    await t.page.click('#btn-launch'); await t.page.waitForFunction(() => window.__FAKE.tunnelUp, null, {timeout: 5000}); await t.idle();
    ok((await t.fake()).opened.length === 0 && has(await t.activity(), /press Open chat/), 'auto-open off: browser not opened');
    await t.page.click('#btn-i-chat'); await t.page.waitForFunction(() => window.__FAKE.opened.length === 1, null, {timeout: 5000});
    ok(true, 'Open chat button opens it');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('J. outside the app (plain browser)');
  {
    // A Windows browser: the fixes must still not guess the system from it.
    const t = await open(browser, null, null, {userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0'});
    ok((await t.page.locator('#seg-model button').count()) === 2 && (await t.page.locator('#sum .pill2').count()) === 5, 'Deck renders the chooser and summary');
    await t.page.click('[data-tab="log"]');
    const general = await t.page.locator('#fixes').innerText();
    ok((await t.page.locator('#fixes .fix').count()) >= 10 && !/Install OpenSSH/.test(general), 'with no app to ask, the general fixes, nothing guessed from the browser');
    await t.page.click('[data-tab="deck"]');
    await t.page.click('#btn-launch');
    ok((await t.page.locator('#toast').innerText()).includes('inside the VastDeck app'), 'explains it needs the app');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('K. API key save paths; Start button; instance destroyed while the app is open');
  {
    let t = await open(browser, { hasKey: false, listError: "Vast.ai answered 401: Invalid user key (check the API key)" });
    await t.page.fill('#in-api', 'badkey'); await t.page.click('#btn-api-save'); await t.page.waitForTimeout(200); await t.idle();
    ok(has(await t.activity(), /did not accept that key, so it was not kept/) && (await t.fake()).hasKey === false, 'refused key is removed');
    await t.page.evaluate(() => { window.__FAKE.listError = "Could not reach Vast.ai: dns error"; });
    await t.page.fill('#in-api', 'goodkey'); await t.page.click('#btn-api-save'); await t.page.waitForTimeout(200); await t.idle();
    ok(has(await t.activity(), /key was saved, but it could not be checked/) && (await t.fake()).hasKey === true, 'key kept when only the network failed');
    await t.page.evaluate(() => { window.__FAKE.listError = null; });
    await t.page.fill('#in-api', 'goodkey'); await t.page.click('#btn-api-save'); await t.page.waitForTimeout(200); await t.idle();
    ok(has(await t.activity(), /API key works\. 0 instance/) && (await t.text('txt-api')).includes('credit $12.50'), 'good key: checked, credit shown');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    const inst = {id: 60, label: "vastdeck", status: "exited", intended: "stopped", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    t = await open(browser, { instances: [inst], startSeq: {60: [{status: "loading", intended: "running"}, {status: "running"}]} });
    await t.page.waitForTimeout(100);
    ok((await dbl(t.page, '#btn-i-stop')) === 'Click again: billing resumes', 'Start asks for a second click and says billing resumes');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok((await t.text('btn-i-stop')) === 'Stop instance' && (await t.fake()).guard === true, 'started: button back to Stop, close guard on');
    // destroyed in the Vast console while the app is open: the minute tick notices
    await t.page.evaluate(() => { window.__FAKE.instances = []; });
    await t.page.waitForFunction(() => (JSON.parse(localStorage.getItem('vd.conn') || '{}')).id === null, null, {timeout: 8000});
    ok(has(await t.activity(), /no longer on your Vast account/) || has(await t.activity(), /is gone/), 'noticed the instance is gone');
    await t.page.waitForFunction(() => window.__FAKE.guard === false, null, {timeout: 3000}).catch(() => {});
    ok((await t.fake()).guard === false, 'close guard off again');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('L. model search: Abliterated / Regular, sizes, typed Ollama name, pasted address, secret guard');
  {
    const hits = [
      {id: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", downloads: 4601973, likes: 2751, created: "2026-08-16", uncensored: true},
      {id: "SC117/Qwen4-35B-A3B-abliterated-UD-GGUF", downloads: 2935089, likes: 657, created: "2026-12-04", uncensored: true, pullable: "no"},
      {id: "unsloth/Qwen3.8-27B-GGUF", downloads: 9000000, likes: 4000, created: "2026-08-10", uncensored: false},
      {id: "me/Qwen3-8B-abliterated-draft-GGUF", downloads: 10, likes: 0, created: "2026-12-01", uncensored: true, draft: true},
      {id: "me/Qwen3-14B-abliterated-GGUF", downloads: 2, likes: 0, created: "2026-12-12", createdAt: new Date(Date.now() - 20 * 60000).toISOString(), uncensored: true}];
    const files = {"huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF": {repo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", ctx: 262144, files: [
      {file: "Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", quant: "Q4_K_M", tag: "Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", size_gb: 16.6},
      {file: "Huihui-Qwen3.8-27B-abliterated-IQ2.gguf", quant: "IQ2", tag: "Huihui-Qwen3.8-27B-abliterated-IQ2.gguf", size_gb: 7.9},
      {file: "Huihui-Qwen3.8-27B-abliterated-BF16.gguf", quant: "BF16", tag: "Huihui-Qwen3.8-27B-abliterated-BF16.gguf", size_gb: 120.5},
      {file: "Huihui-Qwen3.8-27B-abliterated-extra.gguf", quant: "", tag: "Huihui-Qwen3.8-27B-abliterated-extra.gguf", size_gb: 0.9}]}};
    // what Hugging Face confirms Ollama would get: the model plus its image projector
    const checks = {"huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf":
      {ollama: "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", size_gb: 17.5},
      "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-extra.gguf":
      {ollama: "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-extra.gguf", size_gb: 0.9}};
    const t = await open(browser, { modelHits: hits, modelFiles: files, modelChecks: checks, ollamaLib: {"llama3.3:70b": 42.5}, offersStrict: [offer],
      statusSeq: {9001: [{status: "running", addrs: [addrs[1]]}]} });
    ok((await t.page.locator('#seg-kind button[aria-pressed="true"]').innerText()) === 'Abliterated', 'search starts on Abliterated');
    await t.page.fill('#in-model', 'qwen'); await t.page.click('#btn-model-search');
    await t.page.waitForSelector('#model-results .offer');
    let rows = await t.page.locator('#model-results .offer b').allInnerTexts();
    ok(rows.length === 3 && rows[0].includes('Ollama library') && rows[1] === hits[0].id, 'abliterated results (plus the typed-name row): ' + rows.join(' | '));
    const off = t.page.locator('#model-results .offer.off');
    const parted = t.page.locator('#model-results .offer', {hasText: 'SC117/'});
    ok((await off.count()) === 0 && /in parts: VastDeck joins them on the instance/.test(await parted.innerText()) && (await parted.locator('button').count()) === 1, 'an upload in parts can be chosen: VastDeck joins them on the instance');
    ok(/2 abliterated model\(s\).*that Ollama can pull.* 2 more are drafts or unfinished uploads, hidden/.test(await t.text('txt-model')) && !/cannot be pulled/.test(await t.text('txt-model')), 'the count says how many are usable, and how many are hidden: ' + await t.text('txt-model'));
    // Show drafts…: listed, with the reason; a new repository may still be uploading.
    await t.page.check('#opt-showdraft');
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer')].some(r => /may still be uploading/.test(r.textContent)));
    const extra = await t.page.locator('#model-results .offer').allInnerTexts();
    ok(extra.some(x => /draft-GGUF/.test(x) && /named as a draft, test or revision/.test(x)) && extra.some(x => /14B/.test(x) && /added 2\d minutes ago: it may still be uploading/.test(x)),
       'shown when asked, each with its reason');
    await t.page.fill('#in-model', 'qwen'); await t.page.click('#btn-model-search');
    await t.page.waitForSelector('#model-results .offer');
    ok((await t.fake()).searches[0].abliterated === true && (await t.fake()).searches[0].query === 'qwen', 'search sent with the abliterated filter');
    await t.page.locator('#seg-kind button', {hasText: 'Regular'}).click();
    await t.page.waitForFunction(() => window.__FAKE.searches.length === 4);
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('unsloth/')));
    ok((await t.fake()).searches[3].abliterated === false, 'toggle re-runs the search as Regular');
    await t.page.locator('#seg-kind button', {hasText: 'Abliterated'}).click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('huihui-ai/')));
    await t.page.locator('#model-results .offer', {hasText: 'huihui-ai/'}).locator('button').click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('Q4_K_M')));
    const sizes = await t.page.locator('#model-results .offer').allInnerTexts();
    ok(sizes.some(x => /Q4_K_M · 16.6 GB/.test(x) && /fits 1× RTX PRO 6000 \(96 GB\) with up to \d+K context/.test(x)), 'size row says it fits the chosen GPU');
    ok(sizes.some(x => /BF16 · 120.5 GB/.test(x) && /too big for 1× RTX PRO 6000/.test(x) && !/Use/.test(x)), 'oversized file is marked too big and cannot be chosen');
    // a file Hugging Face will not hand to Ollama is refused with the reason, and nothing is added
    await t.page.locator('#model-results .offer', {hasText: 'IQ2 ·'}).locator('button').click();
    await t.page.waitForFunction(() => /Ollama cannot pull this file/.test(document.getElementById('txt-model').textContent));
    ok((await t.page.locator('#seg-model button').count()) === 2, 'a file Ollama cannot pull is not added');
    // a file far too small for a 27B model is a side file: listed last, marked, no button
    const sideRow = await t.page.evaluate(() => { const rs = [...document.querySelectorAll('#model-results .offer')], r = rs.find(x => /extra\.gguf/.test(x.textContent));
      return r && {last: rs[rs.length - 1] === r, side: r.classList.contains('side'), btn: !!r.querySelector('button'), text: r.querySelector('small').textContent}; });
    ok(sideRow && sideRow.last && sideRow.side && !sideRow.btn && /a side file \(draft or vision part\), not the model itself$/.test(sideRow.text) &&
       (await t.page.locator('#seg-model button').count()) === 2, 'a 0.9 GB file of a 27B model is a side file: listed last, cannot be chosen: ' + JSON.stringify(sideRow));
    await t.page.locator('#model-results .offer', {hasText: 'Q4_K_M'}).locator('button').click();
    await t.page.waitForFunction(() => document.querySelectorAll('#seg-model button').length === 3);
    ok((await t.page.locator('#seg-model button[aria-pressed="true"]').innerText()).includes('Huihui-Qwen3.8-27B-abliterated · Q4_K_M'), 'chosen model became a selected chip');
    ok((await t.text('sum')).includes('17.5 GB') && (await t.text('sum')).includes('131,072') && await t.page.locator('#o-ctx option').first().innerText() === 'Auto (128K)',
       'summary uses the confirmed size, and Auto takes the context this GPU holds (128K of the model\'s 256K on 96 GB): ' + await t.text('sum'));
    // Auto follows the GPU: a 32 GB card gets less.
    await t.page.locator('#seg-gpu button', {hasText: 'RTX 5090'}).first().click();
    ok(await t.page.locator('#o-ctx option').first().innerText() === 'Auto (64K)', 'on an RTX 5090, Auto is 64K');
    await t.page.locator('#seg-gpu button', {hasText: 'RTX PRO 6000'}).first().click();
    // rent with it
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    let f = await t.fake();
    ok(/^\{\nMODEL="hf\.co\/huihui-ai\/Huihui-Qwen3\.8-27B-abliterated-GGUF:Huihui-Qwen3\.8-27B-abliterated-Q4_K_M\.gguf"; NEED=18;/.test(f.scripts.prep), 'instance script pulls exactly that Hugging Face file');
    ok(calls(f, 'vast_create')[0][1].env.OLLAMA_CONTEXT_LENGTH === '131072' && calls(f, 'vast_create')[0][1].disk === 40, 'rented with its context and disk');
    fs.writeFileSync(path.join(OUT, 'prep-hf.sh'), f.scripts.prep);
    await dbl(t.page, '#btn-i-destroy'); await t.page.waitForFunction(() => window.__FAKE.instances.length === 0); await t.idle();
    // typed Ollama name
    await t.page.fill('#in-model', 'llama3.3:70b'); await t.page.press('#in-model', 'Enter');
    await t.page.waitForSelector('#model-results .offer');
    await t.page.locator('#model-results .offer', {hasText: 'Ollama library'}).locator('button').click();
    await t.page.waitForFunction(() => document.querySelector('#seg-model button[aria-pressed="true"]').textContent.includes('llama3.3:70b'));
    ok((await t.text('sum')).includes('42.5 GB'), 'Ollama library model added with its size');
    await t.page.fill('#in-model', 'nope:1b'); await t.page.press('#in-model', 'Enter'); await t.page.waitForSelector('#model-results .offer');
    await t.page.locator('#model-results .offer', {hasText: 'Ollama library'}).locator('button').click();
    await t.page.waitForFunction(() => /not found in the Ollama library/.test(document.getElementById('txt-model').textContent));
    ok(true, 'unknown Ollama name is reported');
    // pasted address goes straight to the files; a pasted token is refused
    await t.page.fill('#in-model', 'https://huggingface.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF'); await t.page.press('#in-model', 'Enter');
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('BF16')));
    ok(true, 'pasted Hugging Face address opens its files');
    await t.page.fill('#in-model', 'hf_abcdefghijklmnopqrstuvwxyz012345');
    ok((await t.page.inputValue('#in-model')) === '' && /looks like a key or token/.test(await t.text('txt-model')), 'pasted token is cleared from the search box');
    // removing a chip
    const before = await t.page.locator('#seg-model button').count();
    await t.page.locator('#seg-model button .x').first().click();
    ok((await t.page.locator('#seg-model button').count()) === before - 1, 'x removes a custom model');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('M. options: GPU count, disk, context, build, price, region, sort; other GPUs');
  {
    const t = await open(browser, { offersStrict: [Object.assign({}, offer, {num_gpus: 2, vram_gb: 32, gpu_name: "RTX 5090", datacenter: true, down_cost: 0.02})], offersLoose: [offer],
      gpuNames: ["A100 PCIE", "A100 SXM4", "CMP 170HX", "GB10", "H100 NVL", "H100 PCIE", "H100 SXM", "RTX 4060 laptop", "RTX 4080S", "RTX 4090", "RTX 5090", "RTX A6000"],
      gpuInfo: {"RTX 4090": {name: "RTX 4090", vram_gb: 24, min_dph: 0.281}, "RTX 4080S": {name: "RTX 4080S", vram_gb: 16, min_dph: 0.184}},
      gpuSpeeds: {"H100 SXM": {offers: 4, mem_bw: 2880, dlperf: 300, dph: 1.9, vram_gb: 80}, "A100 PCIE": {offers: 16, mem_bw: 1571, dlperf: 98, dph: 0.34, vram_gb: 40},
                  "RTX 5090": {offers: 5, mem_bw: 1455, dlperf: 199, dph: 0.47, vram_gb: 32}, "RTX 4090": {offers: 82, mem_bw: 879, dlperf: 97, dph: 0.31, vram_gb: 24},
                  "RTX A6000": {offers: 5, mem_bw: 651, dlperf: 55, dph: 0.40, vram_gb: 48}} });
    // build: Qwen3.8 on a 5090 stays on Q4, on an H100 it moves to Q8
    await t.page.locator('#seg-model button', {hasText: 'Qwen3.8-27B'}).click();
    await t.page.locator('#seg-gpu button', {hasText: 'RTX 5090'}).click();
    ok((await t.text('sum')).includes('Q4 · 17.7 GB') && (await t.text('sum')).includes('65,536'), '5090 profile: Q4 build, 64K context');
    await t.page.locator('#seg-gpu button', {hasText: 'H100'}).click();
    ok((await t.text('sum')).includes('Q8 · 30 GB'), 'H100 profile: Q8 build');
    await t.page.selectOption('#o-build', 'q4');
    ok((await t.text('sum')).includes('Q4 · 17.7 GB'), 'Model build option overrides it');
    await t.page.selectOption('#o-build', 'auto');
    await t.page.locator('#seg-gpu button', {hasText: 'RTX 5090'}).click();
    // a model that does not fit one card cannot be chosen there; chosen for a bigger GPU, it warns; two cards fix it
    ok((await t.page.locator('#seg-model button', {hasText: 'Qwen4-35B-A3B'}).getAttribute('aria-disabled')) === 'true' &&
       (await t.page.locator('#seg-model button', {hasText: 'Qwen4-35B-A3B'}).getAttribute('title')) === 'Qwen4-35B-A3B (33 GB) is too big for 1× RTX 5090 (32 GB). Press it to see the GPUs that hold it.', 'a model bigger than the GPU is greyed out, and says why');
    await t.page.evaluate(() => setPick('model', 'q4'));
    ok(await t.page.locator('#txt-fit').isVisible() && /larger than the GPU memory/.test(await t.text('txt-fit')) && (await t.page.locator('#seg-model button', {hasText: 'Qwen4-35B-A3B'}).getAttribute('aria-disabled')) === null &&
       await t.page.locator('#btn-fit-gpus').isVisible(), 'warns when the model in use is bigger than the GPU');
    await t.page.selectOption('#o-count', '2');
    ok(!(/larger than/.test(await t.text('txt-fit'))) && (await t.text('sum')).includes('64 GB (2 cards)'), 'two cards: 64 GB, warning gone');
    ok((await t.text('sum')).includes('$1.20–1.80/hr'), 'cost estimate doubles: ' + await t.text('sum'));
    await t.page.fill('#o-disk', '120'); await t.page.dispatchEvent('#o-disk', 'change');
    await t.page.selectOption('#o-ctx', '32768');
    await t.page.fill('#o-max', '2.5'); await t.page.dispatchEvent('#o-max', 'change');
    await t.page.fill('#o-down', '500'); await t.page.dispatchEvent('#o-down', 'change');
    await t.page.selectOption('#o-region', 'eu'); await t.page.selectOption('#o-sort', 'down'); await t.page.check('#o-dc');
    ok(/2× RTX 5090, 120 GB disk, up to \$2\.50\/hr, Europe, Secure Cloud only/.test(await t.text('txt-want')), 'the search line reflects the options: ' + await t.text('txt-want'));
    ok((await t.page.inputValue('#o-disk-r')) !== '0' && (await t.page.inputValue('#o-max-r')) !== '1000', 'typed values move their sliders');
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    let f = await t.fake(), q = f.filters[0];
    ok(q.numGpus === 2 && q.disk === 120 && q.maxDph === 2.5 && q.minDown === 500 && q.minReliability === 98 && q.datacenter === true && q.sort === 'down' && q.direct === true,
       'filter sent to Vast: ' + JSON.stringify({n: q.numGpus, disk: q.disk, max: q.maxDph, down: q.minDown, rel: q.minReliability, dc: q.datacenter, sort: q.sort}));
    ok(q.countries.includes('DE') && q.countries.includes('SE') && !q.countries.includes('US') && JSON.stringify(q.gpuNames) === '["RTX 5090"]', 'region became country codes');
    const row = await t.page.locator('#offers .offer').first().innerText();
    ok(/2× RTX 5090/.test(row) && /Secure Cloud/.test(row) && /64 GB GPU memory/.test(row) && /\$0\.66 for the data/.test(row) && !/Best match/.test(row), 'offer row shows count, memory, data cost: ' + row.replace(/\n/g, ' / '));
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.calls.some(c => c[0] === 'vast_create'), null, {timeout: 8000});
    const cr = calls(await t.fake(), 'vast_create')[0][1];
    ok(cr.disk === 120 && cr.env.OLLAMA_CONTEXT_LENGTH === '32768', 'rented with the typed disk and context');
    await t.page.click('#btn-cancel'); await t.idle();
    await dbl(t.page, '#btn-i-destroy'); await t.page.waitForFunction(() => window.__FAKE.instances.length === 0); await t.idle();
    // typed wishes are not loosened: nothing found stays nothing found
    await t.page.evaluate(() => { window.__FAKE.offersStrict = []; window.__FAKE.filters = []; });
    await t.page.click('#btn-offers'); await t.page.waitForTimeout(200); await t.idle();
    f = await t.fake();
    ok(f.filters.length === 1 && /Loosen them/.test(await t.text('txt-offers')), 'typed filters are never loosened behind your back');
    // reset -> defaults; with defaults an empty result falls back to slower hosts
    await t.page.click('#btn-opt-reset');
    ok((await t.page.inputValue('#o-down')) === '200' && (await t.page.inputValue('#o-disk')) === '' && (await t.page.inputValue('#o-count')) === '1', 'reset restores the defaults');
    await t.page.evaluate(() => { window.__FAKE.filters = []; });
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    f = await t.fake();
    ok(f.filters.length === 2 && f.filters[1].minDown === 0 && f.filters[1].direct === false && /slower internet/.test(await t.text('txt-offers')), 'defaults fall back to any verified host');
    // More filters: a slider and a box for each, the slider's far end is "any"
    const slide = (id, pos) => t.page.evaluate(([i, p]) => { const r = document.getElementById(i); r.value = String(p);
      r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); }, [id, pos]);
    const typeIn = async (id, v) => { await t.page.fill('#' + id, v); await t.page.dispatchEvent('#' + id, 'change'); };
    ok(!(await t.page.locator('#o-more').evaluate(d => d.open)) && (await t.text('o-more-n')) === '', 'More filters start closed, none on');
    await t.page.click('#o-more > summary');
    const grp = n => '#o-more details.sub[data-grp="' + n + '"]';
    ok((await t.page.locator('#o-more details.sub > summary').allTextContents()).map(x => x.trim()).join() === 'Machine,Price,GPU,Host', 'grouped: machine, price, GPU, host');
    ok(await t.page.evaluate(() => [...document.querySelectorAll('#o-more details.sub')].every(d => !d.open)) && (await t.page.locator('#o-more').evaluate(d => d.getBoundingClientRect().height)) < 260,
       'each group starts folded, so More filters opens as four short lines');
    for(const g of ['Machine', 'Price', 'GPU', 'Host']) await t.page.click(grp(g) + ' > summary');
    await typeIn('f-minGpuRam', '24');
    ok((await t.page.inputValue('#f-minGpuRam-r')) !== '0' && (await t.text('o-more-n')) === '(1 on)', 'a typed value moves the slider and counts as on');
    ok((await t.page.locator(grp('GPU') + ' .subn').innerText()) === '(1 on)' && (await t.page.locator(grp('Host') + ' .subn').innerText()) === '', 'and its group counts it too');
    await slide('f-minCuda-r', 500);
    const cuda = parseFloat(await t.page.inputValue('#f-minCuda'));
    ok(cuda > 11.5 && cuda < 12 && Math.round(cuda * 10) === cuda * 10, 'the CUDA slider gives a version in tenths: ' + cuda);
    await slide('f-minUbuntu-r', 3);
    ok((await t.page.inputValue('#f-minUbuntu')) === '22.04', 'the Ubuntu slider steps through releases');
    await typeIn('f-minDriver', 'latest');
    ok((await t.page.inputValue('#f-minDriver')) === '' && /570\.86\.05/.test(await t.page.locator('#toast').innerText()), 'a driver version in the wrong form is refused');
    await typeIn('f-minDriver', '570.86.05');
    await slide('f-maxDownCost-r', 1000);
    ok((await t.page.inputValue('#f-maxDownCost')) === '', 'a cost slider at its far end means any');
    await typeIn('f-maxDownCost', '5');
    await typeIn('f-minCpuGhz', '50');
    ok((await t.page.inputValue('#f-minCpuGhz')) === '' && /CPU clock at least takes 0 to 10 GHz/.test(await t.page.locator('#toast').innerText()), 'a value past what the search takes is refused');
    await typeIn('f-minRam', '8192');
    ok((await t.page.inputValue('#f-minRam-r')) === '1000', 'the box takes values past the slider, which then sits at its end');
    await t.page.check('#f-unverified');
    await slide('o-down-r', 0);
    ok((await t.page.inputValue('#o-down')) === '' && /7 more filters/.test(await t.text('txt-want')), 'a slider at its start means any; the search line counts the filters: ' + await t.text('txt-want'));
    await slide('o-down-r', 600);
    const down = Number(await t.page.inputValue('#o-down'));
    ok(down > 200 && down < 1000 && String(down).replace(/0+$/, '').length <= 2, 'a log slider lands on round numbers: ' + down);
    await t.page.evaluate(() => { window.__FAKE.filters = []; });
    await t.page.click('#btn-offers'); await t.page.waitForTimeout(300); await t.idle();
    q = (await t.fake()).filters[0] || {};
    ok(q.minGpuRam === 24 && q.minCuda === cuda && q.minUbuntu === '22.04' && q.minDriver === '570.86.05' && q.maxDownCost === 5 && q.minRam === 8192 && q.unverified === true && q.minDown === down,
       'the More filters go to the search: ' + JSON.stringify(q));
    ok(!('minCpuGhz' in q) && !('maxUpCost' in q), 'filters left on any are not sent');
    await t.page.selectOption('#o-sort', 'value');
    ok((await t.page.locator('#o-sort option').allTextContents()).includes('Fastest GPU (DLPerf)'), 'GPU speed and value are sort choices too');
    await t.page.click('#btn-opt-reset');
    ok((await t.text('o-more-n')) === '' && (await t.page.inputValue('#f-minGpuRam')) === '' && !(await t.page.isChecked('#f-unverified')) && (await t.page.inputValue('#o-down')) === '200',
       'reset clears the More filters too');
    // other GPU: Vast's types as a tree, one or more types or whole groups
    const rows = () => t.page.evaluate(() => [...document.querySelectorAll('#gpu-tree .gt-row')].map(r => r.textContent.trim()));
    const grpRow = label => t.page.locator('#gpu-tree .gt-row.grp', {has: t.page.locator('.gt-name', {hasText: new RegExp('^' + label + '\\d')})});
    const unfold = async label => { await grpRow(label).locator('.gt-name').click(); };
    await t.page.locator('#seg-gpu .more').click(); await t.page.waitForSelector('#gpu-tree .gt-row');
    ok(JSON.stringify(await rows()) === '["RTX1/5","Datacenter5","DGX1","Other1"]', 'the GPU types come as groups, the chosen RTX 5090 ticked: ' + (await rows()).join(', '));
    ok(await grpRow('RTX').locator('input').evaluate(c => c.indeterminate), 'a group with some of its types chosen shows a part tick');
    await unfold('RTX'); await unfold('RTX 4000 Series');
    ok((await rows()).slice(0, 6).join(',') === 'RTX1/5,RTX 5000 Series1/1,RTX 4000 Series3,RTX 4090,RTX 4080S,RTX 4060 laptop', 'series inside RTX, cards in order: ' + (await rows()).slice(0, 6).join(', '));
    await t.page.fill('#in-gpu-filter', 'h100 n');
    ok(JSON.stringify(await rows()) === '["Datacenter1","H1001","H100 NVL"]', 'the search opens the groups with a match: ' + (await rows()).join(', '));
    await t.page.fill('#in-gpu-filter', ''); await t.page.dispatchEvent('#in-gpu-filter', 'input');
    // tick the RTX 4000 Series, untick the RTX 5090
    await grpRow('RTX 4000 Series').locator('input').check();
    await t.page.locator('#gpu-tree label.gt-row', {hasText: 'RTX 5090'}).count().then(async n => { if(!n) await unfold('RTX 5000 Series'); });
    await t.page.locator('#gpu-tree label.gt-row', {hasText: 'RTX 5090'}).locator('input').uncheck();
    ok((await t.text('txt-gpu-sel')) === '3 GPU types chosen' && (await grpRow('RTX').locator('.gt-n').innerText()) === '3/5', 'a group box ticks all its types: ' + await t.text('txt-gpu-sel'));
    await t.page.click('#btn-gpu-use');
    await t.page.waitForFunction(() => document.querySelector('#seg-gpu button[aria-pressed="true"]').textContent.includes('RTX 4000 Series'));
    let fk = await t.fake();
    ok(JSON.stringify(fk.infoAsked.pop()) === '["RTX 4090","RTX 4080S","RTX 4060 laptop"]', 'one lookup for the three types');
    ok(/16–24 GB/.test(await t.text('sum')) && /\$0\.18\+\/hr/.test(await t.text('sum')), 'planned for the smallest card, priced from the cheapest: ' + await t.text('sum'));
    ok(/Nobody offers RTX 4060 laptop right now; the search still includes it/.test(await t.text('txt-gpu')), 'a type nobody offers now is named, and still searched');
    ok((await t.page.locator('#seg-gpu button[aria-pressed="true"]').getAttribute('title')) === 'RTX 4090, RTX 4080S, RTX 4060 laptop', 'the chip lists its types when hovered');
    await t.page.evaluate(() => { opt.more.minGpuRam = 24; render(); });
    ok(/GPU memory24 GB/.test(await t.text('sum')), 'with Memory per GPU at least 24 GB the plan is for 24 GB: ' + await t.text('sum'));
    await t.page.evaluate(() => { delete opt.more.minGpuRam; render(); });
    await t.page.evaluate(() => { window.__FAKE.filters = []; window.__FAKE.offersStrict = [{id: 1, gpu_name: "RTX 4090", num_gpus: 1, dph_total: 0.3, inet_down: 500, reliability: 0.99}]; });
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    ok(JSON.stringify((await t.fake()).filters[0].gpuNames) === '["RTX 4090","RTX 4080S","RTX 4060 laptop"]', 'the offer search asks for all three');
    // it opens with the current choice; the three H100 types are the built-in H100
    await t.page.locator('#seg-gpu .more').click(); await t.page.waitForSelector('#gpu-tree .gt-row');
    ok((await t.text('txt-gpu-sel')) === '3 GPU types chosen', 'the tree opens with the current choice ticked');
    await t.page.click('#btn-gpu-clear');
    ok((await t.text('txt-gpu-sel')) === 'None chosen' && await t.page.isDisabled('#btn-gpu-use'), 'Clear unticks everything');
    await t.page.fill('#in-gpu-filter', 'h100');
    await grpRow('H100').locator('input').check();
    await t.page.click('#btn-gpu-use');
    await t.page.waitForFunction(() => document.querySelector('#seg-gpu button[aria-pressed="true"]').textContent.trim() === 'H100');
    ok((await t.fake()).infoAsked.length === 1 && /built-in choice/.test(await t.text('txt-gpu')), 'the H100 group is the built-in H100, with its tuned settings');
    // one type alone, as before
    await t.page.locator('#seg-gpu .more').click(); await t.page.click('#btn-gpu-clear');
    await t.page.fill('#in-gpu-filter', '4090');
    await t.page.locator('#gpu-tree label.gt-row', {hasText: 'RTX 4090'}).locator('input').check();
    await t.page.click('#btn-gpu-use');
    await t.page.waitForFunction(() => document.querySelector('#seg-gpu button[aria-pressed="true"]').textContent.includes('RTX 4090'));
    ok((await t.text('sum')).includes('24 GB') && (await t.text('sum')).includes('$0.28+/hr'), 'one type carries its memory and price: ' + await t.text('sum'));
    await t.page.locator('#seg-gpu .more').click(); await t.page.click('#btn-gpu-clear');
    await t.page.fill('#in-gpu-filter', 'A100 P');
    await t.page.locator('#gpu-tree label.gt-row', {hasText: 'A100 PCIE'}).locator('input').check();
    await t.page.click('#btn-gpu-use');
    await t.page.waitForFunction(() => /Nobody offers A100 PCIE/.test(document.getElementById('txt-gpu').textContent));
    ok(true, 'a GPU nobody offers right now is not added');
    // Fastest for AI: one ranked list, by chat speed, DLPerf or speed per $
    const ranked = async () => { await t.page.waitForSelector('#gpu-tree .rk b', {timeout: 5000}).catch(() => {});
      return t.page.evaluate(() => [...document.querySelectorAll('#gpu-tree .rk b')].map(b => b.textContent)); };
    await t.page.locator('#seg-gpu .more').click(); await t.page.locator('#seg-gpu .more').click();   // closed and opened again: the current choice
    await t.page.click('#seg-gview button:has-text("Fastest for AI")');
    await t.page.waitForSelector('#gpu-tree .rk');
    const seps = () => t.page.evaluate(() => [...document.querySelectorAll('#gpu-tree .rk-sep')].map(d => d.textContent));
    const rowOf = n => t.page.locator('#gpu-tree .rk', {has: t.page.locator('b', {hasText: new RegExp('^' + n + '$')})});
    // Best for my model (the default): Qwen4-35B-A3B, 33 GB, Auto context 128K, one card
    let rk = await ranked();
    ok(rk.slice(0, 5).join() === 'H100 SXM,RTX A6000,A100 PCIE,RTX 5090,RTX 4090' && (await seps()).join('|') === 'Would overflow at 128K context|Nobody offers these right now',
       'best for my model: cards that fit the model and its context first, fastest first: ' + rk.slice(0, 5).join(', ') + ' / ' + (await seps()).join(' | '));
    ok(/^≈\d+ tok\/s$/.test(await rowOf('H100 SXM').locator('.rk-nums .on').innerText()) && /fits up to (512K|1M)/.test(await rowOf('H100 SXM').locator('.rk-nums').innerText()), 'with an estimated speed and the longest context that fits: ' + await rowOf('H100 SXM').locator('.rk-nums').innerText());
    ok(/fits only 64K/.test(await rowOf('A100 PCIE').locator('.rk-nums .small').innerText()) && /too small for the model/.test(await rowOf('RTX 4090').locator('.rk-nums').innerText()), 'and what overflows says how far it gets');
    ok(/^Qwen4-35B-A3B \(Q4, 33 GB\), 128K context, 1 card: estimated speed/.test(await t.text('txt-grank')), 'the hint names the model and context: ' + (await t.text('txt-grank')).slice(0, 80));
    await t.page.selectOption('#o-ctx', '32768');
    ok((await ranked()).slice(0, 5).join() === 'H100 SXM,A100 PCIE,RTX A6000,RTX 5090,RTX 4090', 'a shorter Context lets the A100 in, ranked by its speed: ' + (await ranked()).slice(0, 5).join(', '));
    await t.page.selectOption('#o-ctx', '0');
    await t.page.evaluate(() => { pick.model = 'q38'; render(); });
    ok(/^Q4/.test(await rowOf('RTX 4090').locator('.rk-nums').innerText()) && /^Q8/.test(await rowOf('H100 SXM').locator('.rk-nums').innerText()),
       'a model with two builds is estimated with the one Auto takes on each card');
    await t.page.evaluate(() => { pick.model = 'q4'; render(); });
    await t.page.click('#seg-grank button:has-text("Chat speed")');
    rk = await ranked();
    ok(rk.slice(0, 5).join() === 'H100 SXM,A100 PCIE,RTX 5090,RTX 4090,RTX A6000', 'ranked by chat speed (memory speed): ' + rk.slice(0, 5).join(', '));
    ok(rk.slice(5).join() === 'RTX 4080S,RTX 4060 laptop,A100 SXM4,H100 NVL,H100 PCIE,GB10,CMP 170HX' && (await t.page.locator('#gpu-tree .rk-sep').textContent()) === 'Nobody offers these right now',
       'types nobody offers now come last: ' + rk.slice(5).join(', '));
    ok((await rowOf('H100 SXM').locator('.rk-grp').innerText()) === 'Datacenter' && (await rowOf('RTX 4090').locator('.rk-grp').innerText()) === 'RTX 4000 Series', 'each type shows its group');
    ok((await rowOf('H100 SXM').locator('.rk-nums .on').innerText()) === '2880 GB/s' && /DLPerf 300/.test(await rowOf('H100 SXM').locator('.rk-nums').innerText()), 'its numbers, the ranked one in bold');
    ok(await rowOf('RTX 4090').locator('.rk-nums .small').count() === 1 && await rowOf('A100 PCIE').locator('.rk-nums .small').count() === 0, 'a card too small for the model (24 of 33 GB) is marked');
    ok(await rowOf('RTX 4090').locator('input').isChecked(), 'the current choice is ticked here too');
    await t.page.click('#seg-grank button:has-text("DLPerf")');
    ok((await ranked()).slice(0, 5).join() === 'H100 SXM,RTX 5090,A100 PCIE,RTX 4090,RTX A6000', 'by DLPerf: ' + (await ranked()).slice(0, 5).join(', '));
    await t.page.click('#seg-grank button:has-text("Speed per $")');
    ok((await ranked()).slice(0, 5).join() === 'A100 PCIE,RTX 5090,RTX 4090,RTX A6000,H100 SXM', 'by speed per $: ' + (await ranked()).slice(0, 5).join(', '));
    ok(/for each dollar per hour/.test(await t.text('txt-grank')), 'the hint says what is ranked');
    await t.page.fill('#in-gpu-filter', 'rtx');
    ok((await ranked()).join() === 'RTX 5090,RTX 4090,RTX A6000,RTX 4080S,RTX 4060 laptop', 'the search narrows the ranked list');
    await t.page.fill('#in-gpu-filter', '');
    await rowOf('H100 SXM').locator('input').check();
    const asked0 = (await t.fake()).speedAsked.length;
    await t.page.click('#seg-gview button:has-text("Groups")');
    ok((await t.text('txt-gpu-sel')) === '2 GPU types chosen' && (await grpRow('Datacenter').locator('.gt-n').innerText()) === '1/5', 'ticks carry over to the groups');
    await t.page.click('#seg-gview button:has-text("Fastest for AI")');
    const asked = (await t.fake()).speedAsked;
    ok(asked.length === asked0 && asked.every(n => n === 12), 'all 12 types measured at once, and not again on a switch: ' + JSON.stringify(asked));
    await t.page.locator('#seg-gpu .more').click();
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('N. sharing the chat with the local network');
  {
    const inst = {id: 30, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    const t = await open(browser, { instances: [inst] });
    await t.page.waitForTimeout(100);
    ok(!(await t.page.isChecked('#opt-lan')), 'sharing is off by default');
    await t.page.click('#btn-launch'); await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    let f = await t.fake();
    ok(f.tunnelArgs.lan === false && f.firewall.length === 0, 'tunnel is private and the firewall untouched while off');
    await t.page.check('#opt-lan'); await t.page.waitForFunction(() => window.__FAKE.tunnelArgs.lan === true, null, {timeout: 5000}); await t.idle();
    f = await t.fake();
    ok(JSON.stringify(f.firewall) === '["add 8080"]', 'the firewall rule is asked for once, for the chat port only: ' + JSON.stringify(f.firewall));
    ok(has(await t.activity(), /Other devices on your network can open the chat at http:\/\/192\.168\.1\.23:8080/), 'the network address is shown');
    ok((await t.text('i-tunnel')).includes('192.168.1.23:8080') && await t.page.locator('#txt-lan').isVisible(), 'tunnel row and note show it');
    ok(f.tunnelArgs.localApiPort === 11434, 'model API port is not part of the sharing');
    // closing and reopening the tunnel does not ask Windows again: the rule is already there
    await t.page.click('#btn-i-tunnel'); await t.idle(); await t.page.click('#btn-i-tunnel'); await t.idle();
    f = await t.fake();
    ok(f.tunnelUp && f.tunnelArgs.lan === true && f.firewall.length === 1, 'reopening the tunnel shares again without a second permission prompt');
    await t.page.uncheck('#opt-lan'); await t.page.waitForFunction(() => window.__FAKE.tunnelArgs.lan === false, null, {timeout: 5000}); await t.idle();
    f = await t.fake();
    ok(JSON.stringify(f.firewall) === '["add 8080","remove"]' && f.fwRule === 0, 'switching off removes the firewall rule');
    ok(has(await t.activity(), /Firewall rule for the shared chat port is removed/), 'and says so');
    ok(!(await t.text('i-tunnel')).includes('192.168'), 'tunnel row is local-only again');
    // the permission prompt is declined: the tunnel opens for this PC only and says why
    await t.page.evaluate(() => { window.__FAKE.shareDenied = true; });
    await t.page.check('#opt-lan'); await t.page.waitForFunction(() => window.__FAKE.tunnelArgs.lan === true, null, {timeout: 5000}); await t.idle();
    f = await t.fake();
    ok(f.tunnelUp && has(await t.activity(), /The chat is not shared with your network: Windows did not add the firewall rule for port 8080 \(the permission prompt was declined\)\. It still works on this PC/), 'a declined prompt is reported and the tunnel stays usable');
    ok(!(await t.text('i-tunnel')).includes('192.168') && (await t.text('i-tunnel')).includes('localhost:8080'), 'tunnel row shows this PC only');
    ok(await t.page.isChecked('#opt-lan'), 'the switch stays on, so the next try needs no extra click');
    // with the tunnel closed the switch changes nothing until the tunnel opens
    await t.page.evaluate(() => { window.__FAKE.shareDenied = false; });
    await t.page.click('#btn-i-tunnel'); await t.idle();
    await t.page.uncheck('#opt-lan'); await t.idle(); await t.page.check('#opt-lan'); await t.idle();
    f = await t.fake();
    ok(!f.tunnelUp && has(await t.activity(), /will be shared with your network when the tunnel opens/), 'switching on while the tunnel is closed waits for the tunnel');
    ok(f.firewall.filter(x => x === 'remove').length === 1, 'no rule, no removal prompt: ' + JSON.stringify(f.firewall));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('P. things learned from the runbook: tool support, Update Ollama, error tips');
  {
    const inst = {id: 40, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    let t = await open(browser, { instances: [inst], prepLines: ["VASTDECK_OLLAMA_PORT=21434", "VASTDECK_OLLAMA_VERSION=0.11.2", "VASTDECK_TOOLS=no", "VASTDECK_GPU=full", "VASTDECK_CHAT_PORT=8080", "VASTDECK_READY"] });
    await t.page.click('#btn-launch'); await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    let a = await t.activity(), f = await t.fake();
    ok(has(a, /Ollama on the instance \(version 0\.11\.2\) reports no tool support/) && has(a, /press Update Ollama/), 'missing tool support is explained with the version');
    ok(f.tunnelArgs.ollamaPort === 21434 && (await t.page.inputValue('#p-ollama')) === '21434', 'the real Ollama port found on the instance is used for the tunnel');
    ok((await dbl(t.page, '#btn-i-update')) === 'Click again: restarts Ollama', 'Update Ollama asks for a second click');
    await t.page.waitForFunction(() => !!window.__FAKE.scripts.update, null, {timeout: 5000}); await t.idle();
    f = await t.fake();
    ok(/ollama\.com\/install\.sh/.test(f.scripts.update) && /^\{\n/.test(f.scripts.update) && /\} < \/dev\/null\n$/.test(f.scripts.update), 'update script sent, wrapped so it cannot swallow itself');
    fs.writeFileSync(path.join(OUT, 'update.sh'), f.scripts.update);
    ok(has(await t.activity(), /Ollama is updated and running again/), 'update reported');
    await t.page.fill('#in-cmd', 'echo ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    ok((await t.page.inputValue('#in-cmd')) === '' && /looks like a key or token/.test(await t.text('txt-cmd')), 'a token typed into the command box never reaches the instance');
    await t.ctx.close();
    t = await open(browser, { instances: [inst], prepCode: 4, prepLines: ["== Downloading the model (large; progress below) ==", "Error: write /root/.ollama/models/blobs/sha256-abc-partial: no space left on device", "The download failed 3 times."] });
    await t.page.click('#btn-launch'); await t.page.waitForTimeout(400); await t.idle();
    a = await t.activity();
    ok(has(a, /^Tip: The instance's disk is full/) && a.filter(x => /^Tip:/.test(x)).length === 1, 'a full disk gets its fix shown once');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // models and disk on the instance: read when opened or on Refresh, delete one;
    // a download that would not fit is not started, and the list opens
    const inst = {id: 41, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    const G = 1e9, models = [
      {name: "orcarouter/qwen4-35b-a3b-abliterated:latest", size: 33 * G, modified_at: "2026-12-10T08:00:00Z", details: {parameter_size: "35B", quantization_level: "Q4_K_M"}},
      {name: "llama3.3:70b", size: 43 * G, modified_at: "2026-12-01T08:00:00Z", details: {parameter_size: "70B", quantization_level: "Q4_K_M"}}];
    let t = await open(browser, { instances: [inst], remoteModels: {disk: (100 * G) + " " + (78 * G) + " " + (22 * G) + " /workspace/ollama", tags: models.slice(),
      ps: [{name: "orcarouter/qwen4-35b-a3b-abliterated:latest", size: 36 * G, size_vram: 36 * G}, {name: "llama3.3:70b", size: 45 * G, size_vram: 27 * G}]} },
      {'vd.conn': {id: 41, host: "ssh4.vast.ai", port: 12345, sshOk: "ssh4.vast.ai:12345", status: "running", intended: "running", ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForTimeout(150); await t.idle();
    ok(!(await t.fake()).scripts.models, 'nothing is read before the panel is opened');
    await t.page.click('#mdl summary');
    await t.page.waitForSelector('#mdl-list .offer'); await t.idle();
    const rows = await t.page.evaluate(() => [...document.querySelectorAll('#mdl-list .offer')].map(r => r.innerText.replace(/\s+/g, ' ')));
    ok(rows.length === 2 && /chat model/.test(rows[0]) && /33\.0 GB · 35B · Q4_K_M/.test(rows[0]) && /loaded, all in GPU memory/.test(rows[0]), 'the chat model is marked, with its size and that it sits in GPU memory: ' + rows[0]);
    ok(/loaded, 60% in GPU memory, the rest on the CPU \(slow\)/.test(rows[1]), 'a model that overflows to the CPU says so: ' + rows[1]);
    ok(/Disk: 22\.0 GB free of 100 GB \(78% used\), where the models are \(\/workspace\/ollama\)/.test(await t.text('mdl-disk')) && /2 models · 22\.0 GB free/.test(await t.text('mdl-n')), 'disk space, read on demand: ' + await t.text('mdl-disk'));
    const f0 = await t.fake();
    ok(/OLLAMA_HOST="127\.0\.0\.1:11434"/.test(f0.scripts.models) && /api\/tags/.test(f0.scripts.models) && /api\/ps/.test(f0.scripts.models), 'the read asks Ollama itself');
    fs.writeFileSync(path.join(OUT, 'models.sh'), f0.scripts.models);
    ok((await dbl(t.page, '#mdl-list .offer:nth-child(2) button.danger')) === 'Click again: deletes it', 'Delete asks for a second click');
    await t.page.waitForFunction(() => document.querySelectorAll('#mdl-list .offer').length === 1, null, {timeout: 5000}); await t.idle();
    ok(/ollama rm "llama3\.3:70b"/.test((await t.fake()).scripts.rm) && has(await t.activity(), /llama3\.3:70b is deleted/), 'deleted on the instance, and the list read again');
    ok((await t.page.locator('#mdl-list .offer button').count()) === 1 && (await dbl(t.page, '#mdl-list .offer button.danger')) === 'Click again: Prepare downloads it again', 'deleting the chat model warns it would be downloaded again');
    await t.page.waitForFunction(() => document.querySelectorAll('#mdl-list .offer').length === 0, null, {timeout: 5000}); await t.idle();
    ok(/No models yet/.test(await t.text('mdl-list')), 'an empty list says what fills it');
    await t.ctx.close();
    const conn41 = {'vd.conn': {id: 41, host: "ssh4.vast.ai", port: 12345, sshOk: "ssh4.vast.ai:12345", status: "running", intended: "running", ollamaPort: 11434, chatPort: 8080, localChat: 8080}};
    const disk = (size, used) => (size * G) + " " + (used * G) + " " + ((size - used) * G) + " /root/.ollama/models";
    const q38q8 = {name: "huihui_ai/qwen3.8-abliterated:27b-q8_0", size: 30 * G, modified_at: "2026-12-09T08:00:00Z", details: {quantization_level: "Q8_0"}};
    const prep = async (scen) => { const t = await open(browser, Object.assign({instances: [inst]}, scen), conn41); await t.page.waitForTimeout(150); await t.idle(); await t.page.click('#btn-i-prep'); return t; };
    // 1. the chosen model is there already: no question, no download
    t = await prep({remoteModels: {disk: disk(100, 40), tags: [models[0]], ps: []}});
    await t.page.waitForFunction(() => /Instance is prepared/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    ok(has(await t.activity(), /is already on the instance; it is not downloaded again/) && await t.page.locator('#mpick').isHidden(), 'the chosen model already there: no question, no download');
    let f = await t.fake();
    ok(/have\(\)\{ ollama list/.test(f.scripts.prep) && /The model is already on the instance; not downloading it again/.test(f.scripts.prep), 'the instance script skips the download of a model it has');
    fs.writeFileSync(path.join(OUT, 'prep-have.sh'), f.scripts.prep);
    await t.ctx.close();
    // 2. other models there, room to download: use one that is there instead
    t = await prep({remoteModels: {disk: disk(200, 73), tags: [q38q8, models[1]], ps: []}});
    await t.page.waitForSelector('#mpick:not([hidden])', {timeout: 8000});
    ok(/You chose Qwen4-35B-A3B \(Q4\), about 33\.0 GB\. It is not on the instance yet\. Its disk has 127 GB free of 200 GB\. Already there:/.test(await t.text('mpick-txt')), 'the dialog says what was chosen and what is free: ' + await t.text('mpick-txt'));
    ok(/There is room to download it/.test(await t.text('mpick-room')) && (await t.text('mpick-dl')) === 'Download Qwen4-35B-A3B', 'with room: Download, or use one that is there');
    ok(/bigger than this GPU's memory/.test(await t.page.locator('#mpick-list .offer').nth(1).innerText()) && !/bigger than/.test(await t.page.locator('#mpick-list .offer').nth(0).innerText()), 'a model bigger than the GPU memory is marked');
    await t.page.locator('#mpick-list .offer').nth(0).locator('button').click();
    await t.page.waitForFunction(() => /Instance is prepared/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    f = await t.fake();
    ok(/MODEL="huihui_ai\/qwen3\.8-abliterated:27b-q8_0"/.test(f.scripts.prep) && await t.page.evaluate(() => pick.model === 'q38' && opt.build === 'q8'), 'used the Q8 Qwen3.8 that was there: the built-in model, Q8 build');
    await t.ctx.close();
    // 3. no room: tick models to delete (the oldest suggested), then download
    t = await prep({remoteModels: {disk: disk(100, 85), tags: [q38q8, models[1]], ps: []}});
    await t.page.waitForSelector('#mpick:not([hidden])', {timeout: 8000});
    const ticks = () => t.page.evaluate(() => [...document.querySelectorAll('#mpick-list input')].map(c => c.checked).join());
    ok((await ticks()) === 'false,true' && /Deleting the ticked models frees 43\.0 GB: enough room/.test(await t.text('mpick-room')) && (await t.text('mpick-dl')) === 'Delete 1 and download Qwen4-35B-A3B',
       'no room: the oldest model is suggested for deleting: ' + await t.text('mpick-room'));
    await t.page.locator('#mpick-list input').nth(1).uncheck();
    ok(await t.page.isDisabled('#mpick-dl') && /Not enough room: 20\.0 GB more is needed/.test(await t.text('mpick-room')), 'not enough ticked: Download is off');
    await t.page.locator('#mpick-list input').nth(0).check();
    ok(!(await t.page.isDisabled('#mpick-dl')), 'enough ticked again');
    await t.page.click('#mpick-dl');
    await t.page.waitForFunction(() => /Instance is prepared/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    f = await t.fake();
    ok(/ollama rm "huihui_ai\/qwen3\.8-abliterated:27b-q8_0"/.test(f.scripts.rm) && /MODEL="orcarouter\/qwen4-35b-a3b-abliterated"/.test(f.scripts.prep), 'deleted the ticked model, then downloaded the chosen one');
    await t.ctx.close();
    // 4. bigger than the whole disk: no Download; set a bigger disk for next time, or Cancel
    t = await prep({remoteModels: {disk: disk(30, 10), tags: [{name: "llama3.2:3b", size: 2 * G, modified_at: "2026-12-01T08:00:00Z", details: {}}], ps: []}});
    await t.page.waitForSelector('#mpick:not([hidden])', {timeout: 8000});
    ok(/cannot fit on this instance, even with every model deleted: it needs about 35\.0 GB and the disk is 30\.0 GB/.test(await t.text('mpick-room')) && await t.page.locator('#mpick-dl').isHidden(), 'too big for the whole disk: says so, no Download');
    ok((await t.text('mpick-disk')) === 'Set Disk to 40 GB for the next rental', 'and offers a bigger disk for the next rental');
    await t.page.click('#mpick-disk');
    ok(await t.page.evaluate(() => opt.disk === 40) && (await t.text('mpick-disk')) === 'Disk is 40 GB for the next rental', 'Disk is set for the next rental');
    await t.page.click('#mpick-cancel'); await t.page.waitForTimeout(200); await t.idle();
    const a4 = await t.activity();
    ok(has(a4, /Nothing was downloaded\. The instance is still running \(\$0\.60\/hr\): Stop or Destroy it/) && has(a4, /Prepare cancelled/) && !(await t.fake()).scripts.prep, 'Cancel: nothing downloaded, and a reminder that it bills');
    await t.ctx.close();
    // 5. a job cancelled from elsewhere (closing the window: the quit dialog) closes it too
    t = await prep({remoteModels: {disk: disk(200, 73), tags: [models[1]], ps: []}});
    await t.page.waitForSelector('#mpick:not([hidden])', {timeout: 8000});
    ok(await t.page.evaluate(() => getComputedStyle(document.getElementById('quit')).zIndex > getComputedStyle(document.getElementById('mpick')).zIndex), 'the quit dialog shows above it');
    await t.page.evaluate(() => cancelJob()); await t.page.waitForTimeout(400); await t.idle();
    ok(await t.page.locator('#mpick').isHidden() && has(await t.activity(), /Prepare cancelled/), 'a cancelled job closes the dialog');
    await t.ctx.close();
    // 6. Ollama cannot read the model: one update and one more try
    t = await prep({prepCodeSeq: [8, 0], prepLines: ["VASTDECK_OLLAMA_VERSION=0.11.2", "VASTDECK_ARCH=qwen4exp", "VASTDECK_GPU=full", "VASTDECK_CHAT_PORT=8080", "VASTDECK_READY"]});
    await t.page.waitForFunction(() => /Instance is prepared/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    f = await t.fake();
    ok(has(await t.activity(), /Ollama on the instance \(version 0\.11\.2\) cannot read this model: its type “qwen4exp” is new to it\. Updating Ollama and trying again/) && /ollama\.com\/install\.sh/.test(f.scripts.update),
       'a model Ollama cannot read: Ollama is updated and the load tried again');
    ok(/key not found in model/.test(f.scripts.prep) && /exit 8/.test(f.scripts.prep), 'the instance script tells that case apart');
    await t.ctx.close();
    t = await prep({prepCodeSeq: [8, 8], prepLines: ["VASTDECK_ARCH=qwen4exp", "VASTDECK_READY"]});
    await t.page.waitForFunction(() => /Prepare failed/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    ok(has(await t.activity(), /Prepare failed: Even the newest Ollama cannot read orcarouter\/qwen4-35b-a3b-abliterated \(its type “qwen4exp” is unknown to it\)\. This model file does not run in Ollama yet/), 'still unreadable: says to pick another model');
    await t.ctx.close();
    // 7. the models could not be read first: the instance script's own disk check still stops it
    t = await prep({prepCode: 5, prepLines: ["Only 12 GB is free on the instance, and the model needs about 33 GB."],
      remoteModels: {disk: disk(100, 88), tags: [models[1]], ps: [], down: true}});
    await t.page.waitForFunction(() => /Prepare failed/.test(document.getElementById('activity').textContent), null, {timeout: 8000}); await t.idle();
    const a = await t.activity(); f = await t.fake();
    ok(/exit 5; fi/.test(f.scripts.prep) && /Only \$\{FREE\} GB is free/.test(f.scripts.prep), 'the download is not started when it cannot fit');
    ok(has(a, /Prepare failed: The model does not fit on the instance's disk\. Delete models you no longer use/), 'it says why and what to do');
    ok(await t.page.evaluate(() => document.getElementById('mdl').open), 'the list of models opens, to delete some there');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('Q. model search: order of the results and community scores');
  {
    const hits = [
      {id: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", downloads: 4601973, likes: 2751, created: "2026-08-16", uncensored: true},
      {id: "llmfan46/Qwen3.6-35B-A3B-uncensored-heretic-GGUF", downloads: 63879, likes: 310, created: "2026-04-20", uncensored: true, ugi: 50.9, natint: 31.62, rated_as: "llmfan46/Qwen3.6-35B-A3B-uncensored-heretic"},
      {id: "mradermacher/Huihui-Qwen3.5-27B-abliterated-GGUF", downloads: 43982, likes: 4100, created: "2026-03-12", uncensored: true, ugi: 47.19, natint: 23.05, rated_as: "huihui-ai/Huihui-Qwen3.5-27B-abliterated"},
      {id: "bartowski/Qwen_Qwen3.8-27B-GGUF", downloads: 9000000, likes: 4000, created: "2026-08-10", uncensored: false, ugi: 21.5, natint: 41.2},
      {id: "unsloth/Qwen3.5-27B-GGUF", downloads: 9900000, likes: 5000, created: "2026-03-01", uncensored: false}];
    const t = await open(browser, { modelHits: hits });
    const names = () => t.page.evaluate(() => [...document.querySelectorAll('#model-results .offer b')].map(b => b.textContent).filter(x => x.includes('/')));
    const sortTo = async v => { const n = (await t.fake()).searches.length; await t.page.selectOption('#sel-model-sort', v);
      await t.page.waitForFunction(k => window.__FAKE.searches.length > k, n); await t.page.waitForFunction(() => !/Searching/.test(document.getElementById('txt-model').textContent)); };
    ok((await t.page.inputValue('#sel-model-sort')) === 'downloads' && (await t.page.locator('#sel-model-sort option').count()) === 4, 'four orders, most downloaded by default');
    await t.page.fill('#in-model', 'qwen'); await t.page.click('#btn-model-search'); await t.page.waitForSelector('#model-results .offer');
    let n = await names();
    ok(n[0].startsWith('huihui-ai/Huihui-Qwen3.8') && (await t.fake()).searches[0].sort === 'downloads', 'most downloaded first: ' + n.join(' | '));
    const rowOf = id => t.page.locator('#model-results .offer', {hasText: id}).locator('small').innerText();
    ok(/score 50\.9 uncensored, 31\.6 intelligence/.test(await rowOf('llmfan46/')) && !/score|not rated/.test(await rowOf('huihui-ai/Huihui-Qwen3.8')), 'a rated model shows its score in any order; an unrated one shows nothing');
    ok(/2 of 3 have a community score \(UGI Leaderboard/.test(await t.text('txt-model')), 'the note counts the rated ones: ' + await t.text('txt-model'));
    await sortTo('likes'); n = await names();
    ok(n[0].startsWith('mradermacher/') && (await t.fake()).searches.slice(-1)[0].sort === 'likes' && /most liked first/.test(await t.text('txt-model')), 'most liked first: ' + n.join(' | '));
    await sortTo('score'); n = await names();
    ok(n[0].startsWith('llmfan46/') && n[1].startsWith('mradermacher/') && n[2].startsWith('huihui-ai/'), 'best scored first, unrated last: ' + n.join(' | '));
    ok(/not rated/.test(await rowOf('huihui-ai/Huihui-Qwen3.8')) && /best uncensored score first/.test(await t.text('txt-model')), 'unrated models are marked as such');
    // Regular models are ranked by the intelligence score
    await t.page.locator('#seg-kind button', {hasText: 'Regular'}).click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('bartowski/')));
    n = await names();
    ok(n[0].startsWith('bartowski/') && /best intelligence score first/.test(await t.text('txt-model')) && (await t.fake()).searches.slice(-1)[0].sort === 'score', 'regular: best intelligence score first: ' + n.join(' | '));
    // nothing rated: say so instead of pretending
    await t.page.evaluate(() => { window.__FAKE.modelHits = window.__FAKE.modelHits.filter(h => typeof h.ugi !== 'number'); });
    await t.page.click('#btn-model-search'); await t.page.waitForFunction(() => /none of them has a score/.test(document.getElementById('txt-model').textContent));
    ok(/0 of 1 have a community score/.test(await t.text('txt-model')), 'no scores: the list falls back to download order and says so');
    // the score list cannot be loaded: the reason is shown, other orders still work
    await t.page.evaluate(() => { window.__FAKE.scoreError = "The score list (UGI Leaderboard) could not be loaded: Hugging Face answered 503."; });
    await t.page.click('#btn-model-search'); await t.page.waitForFunction(() => /could not be loaded/.test(document.getElementById('txt-model').textContent));
    await sortTo('trending');
    ok((await names()).length === 1 && /trending first/.test(await t.text('txt-model')), 'another order still works when the score list is down');
    // the chosen order is remembered
    await t.page.reload(); await t.page.waitForTimeout(150);
    ok((await t.page.inputValue('#sel-model-sort')) === 'trending', 'the order is remembered');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('R. the chat on the web (Cloudflare): own address, safety checks, quick link');
  {
    const seeded = {"vd.conn": {host: "ssh4.vast.ai", port: 12345, wantTunnel: true, localChat: 8080, liveChat: 8080, chatPort: 8080, ollamaPort: 11434}};
    const t = await open(browser, {tunnelUp: true, cfdInstalled: false}, seeded);
    const act = () => t.activity();
    const waitAct = async (re, ms = 4000) => { const end = Date.now() + ms; while(Date.now() < end){ if(has(await act(), re)) return true; await t.page.waitForTimeout(40); } return false; };
    ok((await t.page.locator('#seg-web button').count()) === 2 && (await t.text('txt-cf')) === 'Cloudflare: no API token saved', 'the card starts with no token and two ways');
    await t.page.click('#btn-cf-make'); await t.page.waitForTimeout(60);
    const opened = (await t.fake()).opened.pop() || '';
    ok(/^https:\/\/dash\.cloudflare\.com\/profile\/api-tokens\?permissionGroupKeys=/.test(opened) && decodeURIComponent(opened).includes('{"key":"dns","type":"edit"}'), 'Create token opens Cloudflare with the permissions filled in');
    // a refused token is not kept, and the field is emptied either way
    await t.page.fill('#in-cf', 'bad'); await t.page.click('#btn-cf-save');
    ok(await waitAct(/did not accept the token/), 'a refused token is reported');
    ok((await t.page.inputValue('#in-cf')) === '' && !(await t.fake()).cf.token, 'and not kept; the field is emptied');
    await t.page.fill('#in-cf', 'cfut_goodtoken1234567890abcd'); await t.page.click('#btn-cf-save');
    ok(await waitAct(/Cloudflare token saved\. It can use example\.com, zeta\.org\./), 'a good token is saved and its domains are listed');
    ok((await t.page.locator('#sel-cf-zone option').count()) === 2 && /zeta\.org \(not active yet\)/.test(await t.page.locator('#sel-cf-zone').innerText()), 'the domain list marks a domain that is not active yet');
    ok(/https:\/\/chat\.example\.com/.test(await t.text('txt-cf-pick')), 'the address is previewed');
    // a name that is taken in Cloudflare is refused, not overwritten
    await t.page.evaluate(() => { window.__FAKE.cfTaken = "chat.example.com"; });
    await t.page.click('#btn-cf-setup');
    ok(await waitAct(/already in use in Cloudflare/), 'a name already used in Cloudflare is refused');
    await t.page.evaluate(() => { window.__FAKE.cfTaken = null; });
    await t.page.click('#btn-cf-setup');
    ok(await waitAct(/https:\/\/chat\.example\.com is set up\./), 'the address is set up');
    const setup = calls(await t.fake(), 'cf_setup').pop()[1];
    ok(setup.port === 8080 && setup.name === 'chat' && setup.zoneId === 'bbbb0000000000000000000000000001', 'for the chat port of the open tunnel');
    ok(!(await t.page.locator('#cf-addr').isHidden()) && (await t.page.locator('#cf-pick').isHidden()), 'the card shows the address and how to remove it');
    // the chat has no account yet: it is not put on the web
    await t.page.evaluate(() => { window.__FAKE.chatCheck = {stop: ["No account exists in the chat yet, and the first account made in it becomes its administrator."], note: []}; });
    await t.page.check('#opt-web');
    ok(await waitAct(/not on the web yet\. No account exists/), 'a chat without its administrator account is held back');
    await t.page.waitForTimeout(300);
    ok(!(await t.fake()).cfStarts && /first account/.test(await t.text('txt-web-warn')), 'nothing is started, and the card says why');
    ok((await act()).filter(l => /not on the web yet/.test(l)).length === 1, 'the reason is said once, not on every check');
    // the account exists now: it goes on by itself at the next check
    await t.page.evaluate(() => { window.__FAKE.chatCheck = {stop: [], note: ["New sign-ups are open in the chat."]}; });
    ok(await waitAct(/The chat is on the web: https:\/\/chat\.example\.com\./, 6000), 'once the account exists, the chat goes on the web by itself');
    const f = await t.fake();
    ok(f.cfdInstalls === 1 && calls(f, 'cf_start').pop()[1].mode === 'own', 'cloudflared was fetched once, then started for the own address');
    ok(/On the web: https:\/\/chat\.example\.com/.test(await t.text('txt-web')) && !(await t.page.locator('#btn-web-open').isDisabled()), 'the card shows it online, with Copy and Open');
    ok(/sign-ups are open/.test(await t.text('txt-web-note')), 'what the chat said is shown as a note');
    await t.page.click('#btn-web-open'); await t.page.waitForTimeout(60);
    ok((await t.fake()).opened.pop() === 'https://chat.example.com', 'Open opens the address');
    await t.page.waitForTimeout(300);
    ok((await t.fake()).cfStarts === 1, 'later checks leave the running tunnel alone');
    // switched off
    await t.page.uncheck('#opt-web');
    ok(await waitAct(/The chat is off the web\./), 'switching it off takes it off the web');
    ok((await t.fake()).cfStops === 1, 'cloudflared is stopped');
    // a quick link, for listed people only
    // The card is drawn again often (each status check); the click goes to the button there now.
    await t.page.evaluate(w => [...document.querySelectorAll('#seg-web button')].find(b => b.textContent === w).click(), "Quick link");
    ok(!(await t.page.locator('#web-quick').isHidden()) && (await t.page.locator('#web-own').isHidden()), 'Quick link shows its own fields');
    await t.page.fill('#in-cf-mail', 'cfut_abcdefghijklmnopqrstuvwxyz'); await t.page.dispatchEvent('#in-cf-mail', 'input');
    ok((await t.page.inputValue('#in-cf-mail')) === '' && /looks like a key or token/.test(await t.text('txt-cf-mail')), 'a token pasted into the email field is cleared');
    await t.page.fill('#in-cf-mail', 'nope'); await t.page.dispatchEvent('#in-cf-mail', 'change');
    await t.page.check('#opt-web');
    ok(await waitAct(/could not go on the web: nope is not an email address/), 'a wrong email address is reported');
    await t.page.waitForTimeout(400);
    ok((await act()).filter(l => /nope is not an email/.test(l)).length === 1, 'once');
    await t.page.fill('#in-cf-mail', 'You@Example.com, friend@example.org'); await t.page.dispatchEvent('#in-cf-mail', 'change');
    ok(await waitAct(/on the web: https:\/\/quiet-river-blue-moon\.trycloudflare\.com \(only You@Example\.com, friend@example\.org can open it/, 6000), 'the quick link comes up, for the listed people');
    ok(calls(await t.fake(), 'cf_start').pop()[1].emails === 'You@Example.com, friend@example.org', 'with their addresses');
    // closing the tunnel takes the chat off the web
    await t.page.click('#btn-i-tunnel');
    ok(await waitAct(/The chat is off the web\./), 'closing the tunnel takes the chat off the web');
    // removing the address deletes it in Cloudflare (two clicks)
    // The card is drawn again often (each status check); the click goes to the button there now.
    await t.page.evaluate(w => [...document.querySelectorAll('#seg-web button')].find(b => b.textContent === w).click(), "Own address");
    await dbl(t.page, '#btn-cf-remove');
    ok(await waitAct(/chat\.example\.com is removed/), 'Remove address, pressed twice, removes it');
    ok(!(await t.page.locator('#cf-pick').isHidden()), 'and the card offers to set one up again');
    const log = (await act()).join('\n');
    ok(!/cfut_goodtoken/.test(log) && !/cfut_goodtoken/.test(await t.page.content()), 'the token appears nowhere on the page');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('S. backup and restore: passphrase checks, the Downloads list, another device\'s file');
  {
    const seed = {'vd.opt': {count: 2, ctx: 65536, build: 'auto', region: 'any', sort: 'price', disk: 0, maxDph: 0, minDown: 0, minRel: 0, more: {minCuda: 12.8}},
                  'vd.pick': {model: 'q4', gpu: '5090', stack: 'ollama', kind: 'abl', sort: 'downloads'}, 'vd.lan': true,
                  'vd.conn': {id: 4242, host: 'ssh4.vast.ai', port: 12345, status: 'exited', intended: 'stopped', addrs: [], ollamaPort: 11434, chatPort: 8080, localChat: 8080, wantTunnel: false}};
    const t = await open(browser, {instances: [{id: 4242, label: 'vastdeck', status: 'exited', intended: 'stopped', msg: '', gpu: 'RTX 5090', dph: 0.61, start: 0, addrs: []}]}, seed);
    const msgTxt = () => t.text('bk-msg');
    await t.page.click('#bk summary');
    await t.page.waitForTimeout(80);
    ok(calls(await t.fake(), 'backup_list').length === 1 && (await t.page.locator('#bk-list .offer').count()) === 0, 'opening the panel looks in Downloads; nothing there yet');
    // As it comes the keys are locked with recovery words; this test types its own passphrase.
    await t.page.waitForFunction(() => document.querySelectorAll('#bk-words li').length === 12);
    ok(await t.page.isDisabled('#btn-bk-save') && await t.page.locator('#bk-obox').isHidden(), 'recovery words first: Back up waits until they are written down');
    await t.page.locator('#seg-bklock button', {hasText: 'My own passphrase'}).click();
    ok(await t.page.locator('#bk-wbox').isHidden() && !(await t.page.locator('#bk-pass2').isHidden()) && !(await t.page.isDisabled('#btn-bk-save')), 'My own passphrase: both fields, Back up on');
    await t.page.fill('#bk-pass', 'short');
    await t.page.click('#btn-bk-save');
    ok(/at least 8 characters/.test(await msgTxt()) && !calls(await t.fake(), 'backup_save').length, 'a short passphrase is refused before anything is saved');
    await t.page.fill('#bk-pass', 'correct horse'); await t.page.dispatchEvent('#bk-pass', 'input'); await t.page.fill('#bk-pass2', 'correct hose');
    await t.page.click('#btn-bk-save');
    ok(/not the same/.test(await msgTxt()) && !calls(await t.fake(), 'backup_save').length, 'two different passphrases are refused');
    await t.page.fill('#bk-pass2', 'correct horse');
    await t.page.click('#btn-bk-save');
    await t.page.waitForFunction(() => /Saved in your Downloads/.test(document.getElementById('bk-msg').textContent), null, {timeout: 3000});
    let f = await t.fake(); const sv = calls(f, 'backup_save')[0][1];
    ok(sv.passphrase === 'correct horse' && sv.settings['vd.opt'].more.minCuda === 12.8 && sv.settings['vd.conn'].id === 4242 && sv.settings['vd.pick'].gpu === '5090', 'the page hands over its settings and the passphrase');
    ok(!('vd.lan' in sv.settings), 'sharing on this network stays with the device');
    ok(/with the keys and tokens locked/.test(await msgTxt()), 'the message says the keys went along, locked: ' + await msgTxt());
    ok((await t.page.inputValue('#bk-pass')) === '' && (await t.page.inputValue('#bk-pass2')) === '', 'the passphrase fields are emptied');
    ok((await t.page.locator('#bk-list .offer').count()) === 1 && /with the keys, locked/.test(await t.page.locator('#bk-list .offer').first().innerText()), 'the new backup is listed');
    await t.page.uncheck('#bk-keys');
    await t.page.click('#btn-bk-save');
    await t.page.waitForFunction(() => document.querySelectorAll('#bk-list .offer').length === 2, null, {timeout: 3000});
    ok(/settings only/.test(await msgTxt()) && calls(await t.fake(), 'backup_save')[1][1].passphrase === '', 'without a passphrase: settings only');
    ok(/settings only/.test(await t.page.locator('#bk-list .offer').first().innerText()), 'newest first in the list');
    // restore the one with the keys: the tunnel must be closed first, the passphrase must fit
    await t.page.locator('#bk-list .offer').nth(1).locator('button').click();
    await t.page.waitForFunction(() => !document.getElementById('bk-chosen').hidden, null, {timeout: 3000});
    ok(/made .* by VastDeck 0\.1\.0 Full on Windows x64/.test(await t.text('bk-info')) && !(await t.page.locator('#bk-open').isHidden()), 'the chosen backup is described, with a passphrase field: ' + await t.text('bk-info'));
    await t.page.evaluate(() => { conn.wantTunnel = true; });
    ok(/Click again/.test(await dbl(t.page, '#btn-bk-restore')), 'Restore needs a second click');
    ok(/Close the tunnel first/.test(await msgTxt()) && !calls(await t.fake(), 'backup_restore').length, 'not while the tunnel is wanted');
    await t.page.evaluate(() => { conn.wantTunnel = false; });
    await t.page.fill('#bk-open', 'wrong horse');
    await dbl(t.page, '#btn-bk-restore');
    await t.page.waitForFunction(() => /passphrase does not open/.test(document.getElementById('bk-msg').textContent), null, {timeout: 3000});
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.conn')).id === 4242), 'a wrong passphrase changes nothing');
    // change something here, then restore: the backup's settings come back
    await t.page.evaluate(() => { localStorage.setItem('vd.autochat', 'false'); });
    await t.page.fill('#bk-open', 'correct horse');
    await Promise.all([t.page.waitForEvent('load'), dbl(t.page, '#btn-bk-restore')]);
    await t.page.waitForTimeout(250);
    const st = await t.page.evaluate(() => Object.fromEntries(['vd.opt', 'vd.conn', 'vd.autochat', 'vd.lan'].map(k => [k, JSON.parse(localStorage.getItem(k))])));
    ok(st['vd.opt'].more.minCuda === 12.8 && st['vd.conn'].id === 4242 && st['vd.autochat'] === null, 'after the reload: the backup\'s settings, and what it did not hold is gone');
    ok(st['vd.lan'] === true, 'this device\'s network sharing is untouched');
    const a1 = await t.activity();
    ok(has(a1, /Restored the backup made .*: settings, Vast API key, SSH key\./), 'Activity says what came back: ' + a1.slice(0, 3).join(' | '));
    // a backup from another device, chosen as a file, restored without its passphrase
    const other = {format: 'vastdeck-backup', version: 1, made: '2026-12-09T08:05:00Z', app: '0.1.0', from: {os: 'android', arch: 'aarch64', edition: 'Android module'},
                   settings: {'vd.pick': {model: 'q8', gpu: 'h200', stack: 'ollama', kind: 'reg', sort: 'downloads'}, 'vd.lan': true}, secrets: {pass: 'phone passphrase'}};
    await t.page.click('#bk summary');
    await t.page.setInputFiles('#bk-file', {name: 'VastDeck-backup-20261209-080500.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(other))});
    await t.page.waitForFunction(() => !document.getElementById('bk-chosen').hidden, null, {timeout: 3000});
    ok(/by VastDeck 0\.1\.0 on Android arm64/.test(await t.text('bk-info')), 'a phone\'s backup, chosen as a file: ' + await t.text('bk-info'));
    await Promise.all([t.page.waitForEvent('load'), dbl(t.page, '#btn-bk-restore')]);
    await t.page.waitForTimeout(250);
    const a2 = await t.activity();
    ok(has(a2, /Restored the backup made .* on Android arm64: settings\./) && has(a2, /keys and tokens stayed out/), 'restored without the passphrase: settings only, and it says so: ' + a2.slice(0, 3).join(' | '));
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.pick')).gpu === 'h200' && localStorage.getItem('vd.opt') === null), 'the phone\'s choice is here now');
    await t.page.click('#bk summary');
    await t.page.setInputFiles('#bk-file', {name: 'notes.json', mimeType: 'application/json', buffer: Buffer.from('{"hello": 1}')});
    await t.page.waitForFunction(() => /not a VastDeck backup/.test(document.getElementById('bk-msg').textContent), null, {timeout: 3000});
    ok(await t.page.locator('#bk-chosen').isHidden(), 'any other file is refused');
    await t.page.setInputFiles('#bk-file', {name: 'big.json', mimeType: 'application/json', buffer: Buffer.alloc(70000, 32)});
    await t.page.waitForTimeout(100);
    ok(/not a VastDeck backup/.test(await msgTxt()) && calls(await t.fake(), 'backup_read').length === 1, 'a file over 64 KB is not even read');
    ok(!/correct horse|phone passphrase/.test((await t.activity()).join('\n')), 'no passphrase in Activity');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('T. presets: built-in and your own, GPU tuning, rental template, files, the chat on this PC');
  const owSeed = () => ({port: 3000,
    users: {'me@example.com': {password: 'pw-123456', role: 'admin', name: 'Me'}, 'kid@example.com': {password: 'kid-pass-1', role: 'user', name: 'Kid'}},
    admin: {ENABLE_SIGNUP: true, ENABLE_MEMORIES: false, ENABLE_API_KEYS: true, DEFAULT_USER_ROLE: 'pending', JWT_EXPIRES_IN: '4w'},
    web: {ENABLE_WEB_SEARCH: false, WEB_SEARCH_ENGINE: ''},
    openai: {ENABLE_OPENAI_API: true, OPENAI_API_BASE_URLS: ['https://api.openai.com/v1'], OPENAI_API_KEYS: [''], OPENAI_API_CONFIGS: {}},
    ollama: {ENABLE_OLLAMA_API: true, OLLAMA_BASE_URLS: ['http://192.168.1.50:11434', 'http://localhost:11434/'], OLLAMA_API_CONFIGS: {'0': {enable: true}, '1': {enable: false, key: 'old-key', prefix_id: ''}}}});
  const psTools = t => ({
    P: () => t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.presets') || 'null')),
    note: k => t.text('ps-' + k + '-note'),
    waitText: (id, re, ms) => t.page.waitForFunction(([i, r]) => new RegExp(r).test(document.getElementById(i).textContent), [id, re.source], {timeout: ms || 4000}).then(() => true, () => false),
    out: () => t.page.evaluate(() => [...document.querySelectorAll('#ps-ow-out > div')].map(d => d.textContent)),
  });
  {
    const t = await open(browser, {offersStrict: [offer]}), {P, note} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(!(await t.page.locator('#tab-presets').isHidden()) && await t.page.locator('#tab-deck').isHidden(), 'the Presets tab opens');
    ok(/In use · built-in/.test(await t.text('ps-chat-tag')) && await t.page.inputValue('#ps-chat-f-shown') === 'VastDeck chat', 'the built-in chat preset is in use');
    ok(await t.page.evaluate(() => BK_KEYS.includes('vd.presets') && !BK_KEYS.includes('vd.webui')), 'backups carry the presets, not the chat sign-in');
    const cat = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../catalog.json'), 'utf8')).presets; delete cat.note;
    ok(JSON.stringify(cat) === JSON.stringify(await t.page.evaluate(() => CAT.presets)), 'catalog.json and the app have the same built-in presets');

    // A change to a built-in preset is kept apart from it; Reset to default forgets it.
    await t.page.fill('#ps-chat-f-shown', 'Qwen here');
    await t.page.check('#ps-chat-f-think');
    let s = await P();
    ok(s.edits.chat.default.shown === 'Qwen here' && s.edits.chat.default.think === true && Object.keys(s.edits.chat.default).length === 2, 'only the changed fields are kept: ' + JSON.stringify(s.edits.chat));
    ok(/built-in, changed/.test(await t.text('ps-chat-tag')) && !(await t.page.locator('#ps-chat-reset').isDisabled()), 'marked as changed, Reset on');
    await t.page.fill('#ps-chat-f-shown', 'VastDeck chat');
    ok(Object.keys((await P()).edits.chat.default).join() === 'think', 'a field set back to the built-in value is not kept');
    await t.page.click('#ps-chat-reset');
    ok(!(await P()).edits.chat.default && !(await t.page.isChecked('#ps-chat-f-think')), 'Reset to default brings the built-in values back');
    ok(await t.page.locator('#ps-chat-del').isDisabled(), 'a built-in preset cannot be deleted');

    // Your own prompt: New, a key typed into it, Copy, Delete.
    await t.page.click('#ps-prompt-new');
    ok(await t.page.inputValue('#ps-prompt-name') === 'New prompt', 'New makes "New prompt"');
    await t.page.fill('#ps-prompt-name', 'My rules');
    await t.page.fill('#ps-prompt-f-text', 'Answer in short steps.');
    s = await P();
    ok(s.own.prompt.length === 1 && s.own.prompt[0].name === 'My rules' && s.own.prompt[0].text === 'Answer in short steps.', 'your own prompt is kept');
    await t.page.fill('#ps-prompt-f-text', 'my token is ghp_abcdefghijklmnop');
    ok(await t.page.inputValue('#ps-prompt-f-text') === '' && /key or token/.test(await note('prompt')) && !JSON.stringify(await P()).includes('ghp_'), 'a key typed into a prompt is cleared, never kept');
    await t.page.fill('#ps-prompt-name', 'sk-abcdefghijklmnopqrst');
    ok(!JSON.stringify(await P()).includes('sk-abc') && await t.page.inputValue('#ps-prompt-name') === '', 'nor in a name');
    await t.page.fill('#ps-prompt-name', 'My rules');
    await t.page.fill('#ps-prompt-f-text', 'Answer in short steps.');
    ok((await t.page.locator('#ps-chat-f-prompt option').allInnerTexts()).includes('My rules'), 'the chat preset can choose it');
    await t.page.click('#ps-prompt-dup');
    ok(await t.page.inputValue('#ps-prompt-name') === 'My rules (copy)' && (await P()).own.prompt.length === 2, 'Copy makes "My rules (copy)"');
    ok(/Click again/.test(await dbl(t.page, '#ps-prompt-del')) && (await P()).own.prompt.length === 1, 'Delete asks for a second click, then deletes');
    // Presets stay small enough for a backup.
    await t.page.click('#ps-prompt-new');
    await t.page.fill('#ps-prompt-f-text', 'x'.repeat(20000));
    await t.page.click('#ps-prompt-dup');
    ok((await P()).own.prompt.length === 3, 'a large copy fits');
    await t.page.click('#ps-prompt-dup');
    ok(/Not added: your presets would go over 40 KB/.test(await note('prompt')) && (await P()).own.prompt.length === 3, 'a copy that would pass 40 KB is refused: ' + await note('prompt'));
    await t.page.fill('#ps-prompt-f-text', 'x'.repeat(20000) + 'y'.repeat(800));
    ok(/Not saved/.test(await note('prompt')) && !JSON.stringify(await P()).includes('yyy'), 'so is a longer text');
    await dbl(t.page, '#ps-prompt-del');
    await t.page.selectOption('#ps-prompt-sel', {label: 'New prompt'});
    await dbl(t.page, '#ps-prompt-del');
    ok((await P()).own.prompt.length === 1, 'the large ones deleted');
    await t.page.reload(); await t.page.waitForTimeout(150);
    await t.page.click('.tabs button[data-tab="presets"]');
    ok((await t.page.locator('#ps-prompt-sel option').allInnerTexts()).includes('My rules'), 'your presets are still there after a restart');

    // GPU tuning changes the plan at once.
    const before = await t.page.evaluate(() => ({kv: plan.g.opt.kv, ctx: plan.ctx, key: pick.gpu}));
    ok(await t.page.inputValue('#ps-gpu-sel') === before.key, 'GPU tuning shows the Deck\'s GPU');
    const kv2 = before.kv === 'f16' ? 'q8_0' : 'f16';
    await t.page.selectOption('#ps-gpu-f-kv', kv2);
    await t.page.selectOption('#ps-gpu-f-maxCtx', '8192');
    const after = await t.page.evaluate(() => ({kv: plan.g.opt.kv, ctx: plan.ctx}));
    s = await P();
    ok(after.kv === kv2 && after.ctx === 8192 && s.gpu[before.key].kv === kv2 && s.gpu[before.key].maxCtx === 8192, 'the plan uses the new tuning: ' + JSON.stringify(after));
    ok(/changed/.test(await t.text('ps-gpu-tag')) && !(await t.page.locator('#ps-gpu-reset').isDisabled()), 'tuning marked as changed');
    await t.page.click('#ps-gpu-reset');
    ok(await t.page.evaluate(b => plan.g.opt.kv === b.kv && plan.ctx === b.ctx, before) && !(await P()).gpu[before.key], 'Reset brings the GPU\'s own tuning back');
    await t.page.selectOption('#ps-gpu-f-kv', kv2);

    // A rental template of your own: image, model-server settings, a kept Deck choice.
    await t.page.click('#ps-rental-new');
    await t.page.fill('#ps-rental-name', 'Pinned image');
    await t.page.fill('#ps-rental-f-image', 'bad image name!');
    ok(/not a container image name/.test(await note('rental')), 'a bad image name is refused');
    await t.page.fill('#ps-rental-f-image', 'ghcr.io/open-webui/open-webui:0.14.0-ollama');
    await t.page.fill('#ps-rental-f-keep', '24h');
    await t.page.uncheck('#ps-rental-f-flash');
    await t.page.fill('#ps-rental-f-env', 'OLLAMA_NUM_PARALLEL=1\nOLLAMA_KV_CACHE_TYPE=f16');
    ok(/OLLAMA_KV_CACHE_TYPE is set by GPU tuning/.test(await note('rental')), 'a setting VastDeck sets itself is refused: ' + await note('rental'));
    await t.page.fill('#ps-rental-f-env', 'HF_TOKEN=abc');
    ok(/HF_TOKEN looks like a key or password/.test(await note('rental')), 'a key never goes on the rented machine');
    await t.page.fill('#ps-rental-f-env', '# one model at a time\nOLLAMA_NUM_PARALLEL=1');
    ok(await note('rental') === '', 'good settings are kept');
    ok(!/Rental template/.test(await t.text('txt-want')), 'the default template is not named on the Deck');
    await t.page.click('#ps-rental-use');
    ok(/Rental template: Pinned image\./.test(await t.text('txt-want')), 'the Deck names the template in use: ' + await t.text('txt-want'));
    await t.page.click('#ps-rental-take');
    ok(/^Keeps: 1× RTX PRO 6000, disk Auto/.test(await t.text('ps-rental-deck')), 'the Deck choice is kept in the template: ' + await t.text('ps-rental-deck'));
    await t.page.evaluate(() => { pick.gpu = 'h200'; opt.count = 2; savePick(); render(); });
    await t.page.click('#ps-rental-load');
    ok(await t.page.evaluate(g => pick.gpu === g && opt.count === 1 && JSON.parse(localStorage.getItem('vd.pick')).gpu === g, before.key), 'Load puts it back on the Deck');
    // Renting uses the template and the tuning.
    await t.page.click('.tabs button[data-tab="deck"]');
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.calls.some(c => c[0] === 'vast_create'), null, {timeout: 8000});
    const cr = calls(await t.fake(), 'vast_create')[0][1];
    ok(cr.image === 'ghcr.io/open-webui/open-webui:0.14.0-ollama' && cr.env.OLLAMA_KEEP_ALIVE === '24h' && cr.env.OLLAMA_FLASH_ATTENTION === '0' && cr.env.OLLAMA_NUM_PARALLEL === '1' && cr.env.OLLAMA_KV_CACHE_TYPE === kv2 && cr.label === 'vastdeck',
       'renting uses the template and the tuning: ' + JSON.stringify({image: cr.image, env: cr.env}));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    const t = await open(browser, {ow: owSeed()}), {P, waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    // Save to a file, load from one.
    await t.page.click('#ps-prompt-new'); await t.page.fill('#ps-prompt-name', 'Mine'); await t.page.fill('#ps-prompt-f-text', 'Be brief.');
    await t.page.click('#btn-ps-export');
    ok(await waitText('ps-io-note', /^Saved to C:\/Users\/me\/Downloads\/VastDeck-presets-/), 'Save writes a file: ' + await t.text('ps-io-note'));
    const saved = JSON.parse(calls(await t.fake(), 'presets_save')[0][1].text);
    ok(saved.format === 'vastdeck-presets' && saved.presets.own.prompt[0].text === 'Be brief.', 'the file holds your presets');
    const file = {format: 'vastdeck-presets', version: 1, presets: {
      own: {prompt: [{id: 'imp1', name: 'Imported', text: 'Cite sources.'}, {id: 'imp2', name: 'Leaky', text: 'key sk-abcdefghijklmnopqrstu'}],
            memories: [{id: 'mem1', name: 'About me', text: '# about me\nI use Windows 10.\nI prefer short answers.\nI use Windows 10.'}]},
      edits: {chat: {default: {think: true, ctx: 32768}}, admin: {private: {web: true, results: 5}}},
      use: {memories: 'mem1'}, gpu: {'5090': {kv: 'q8_0', mem: 2}}}};
    const load = (name, buf) => t.page.setInputFiles('#ps-file', {name, mimeType: 'application/json', buffer: buf});
    await load('friend-presets.json', Buffer.from(JSON.stringify(file)));
    ok(await waitText('ps-io-note', /Loaded 5 presets from friend-presets\.json\. Skipped 1: “Leaky” held a key or token\./), 'Load says what came in and what was left out: ' + await t.text('ps-io-note'));
    let s = await P();
    ok(s.own.prompt.some(p => p.id === 'imp1') && !s.own.prompt.some(p => p.id === 'imp2') && !JSON.stringify(s).includes('sk-abc'), 'a preset holding a key is left out');
    ok(s.edits.chat.default.think === true && s.edits.admin.private.results === 5 && s.use.memories === 'mem1' && s.gpu['5090'].kv === 'q8_0' && !('mem' in s.gpu['5090']), 'the rest came in, bad values left out');
    await load('friend-presets.json', Buffer.from(JSON.stringify(file)));
    await t.page.waitForTimeout(100);
    ok((await P()).own.prompt.filter(p => p.id === 'imp1').length === 1, 'loading the same file again replaces, never doubles');
    await load('notes.json', Buffer.from('{"hello": 1}'));
    ok(await waitText('ps-io-note', /not a VastDeck presets file/), 'any other file is refused');
    await load('big.json', Buffer.alloc(70000, 32));
    ok(await waitText('ps-io-note', /over 64 KB/), 'a file over 64 KB is not read');

    // Apply to Open WebUI on this PC. Its port was found by itself (the field held 3000).
    ok(await waitText('txt-ow-found', /^Open WebUI 0\.14\.0 answers on port 3000 of this PC\.$/), 'Open WebUI found: ' + await t.text('txt-ow-found'));
    await t.page.evaluate(() => { window.__FAKE.owLog = []; });
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = ['llama3:8b', w.includes(':') ? w : w + ':latest']; }, want);
    await t.page.fill('#ps-ow-email', 'me@example.com');
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).join(' | '));
    let f = await t.fake(), o = f.ow;
    ok(JSON.stringify(f.owLog) === JSON.stringify(['GET /api/config', 'POST /api/v1/auths/signin', 'GET /api/v1/auths/admin/config', 'POST /api/v1/auths/admin/config',
      'POST /api/v1/retrieval/config/update', 'GET /openai/config', 'POST /openai/config/update', 'GET /ollama/config', 'POST /ollama/config/update',
      'GET /api/v1/memories/', 'POST /api/v1/memories/add', 'POST /api/v1/memories/add', 'GET /api/v1/configs/connectors',
      'GET /api/v1/configs/connectors', 'GET /api/v1/configs/connectors', 'GET /api/v1/configs/banners', 'POST /api/v1/configs/banners', 'GET /api/v1/tasks/config', 'GET /api/models', 'GET /api/v1/models/model?id=vd-vastdeck-chat', 'POST /api/v1/models/create', 'GET /api/v1/chats/config', 'POST /api/v1/chats/config']), 'the calls, in order: ' + f.owLog.join(', '));
    ok((await out()).some(l => /^GitHub tools: VastDeck has no GitHub sign-in or token \(Keys for the chat\), so the chat has none\.$/.test(l)), 'no GitHub sign-in or token: said, and nothing set');
    ok(calls(f, 'webui_call').every(c => c[1].port === 3000) && calls(f, 'webui_call').filter(c => !['/api/config', '/api/v1/auths/signin'].includes(c[1].path)).every(c => c[1].token === 'tok-0'), 'all to port 3000 (the default), signed in');
    ok(o.admin.ENABLE_SIGNUP === false && o.admin.ENABLE_MEMORIES === true && o.admin.ENABLE_API_KEYS === true && o.admin.JWT_EXPIRES_IN === '4w', 'chat settings: sign-ups off, memories on, the rest kept');
    ok(o.web.ENABLE_WEB_SEARCH === true && o.web.WEB_SEARCH_ENGINE === 'duckduckgo' && o.web.WEB_SEARCH_RESULT_COUNT === 5 && o.web.WEB_SEARCH_CONCURRENT_REQUESTS === 1, 'web search set from the preset');
    ok(o.openai.ENABLE_OPENAI_API === false && o.openai.OPENAI_API_BASE_URLS[0] === 'https://api.openai.com/v1', 'the OpenAI connection off, its addresses kept');
    ok(JSON.stringify(o.ollama.OLLAMA_BASE_URLS) === JSON.stringify(['http://192.168.1.50:11434', 'http://127.0.0.1:11434']) && o.ollama.ENABLE_OLLAMA_API === true &&
       JSON.stringify(o.ollama.OLLAMA_API_CONFIGS) === JSON.stringify({'0': {enable: true}, '1': {enable: true, prefix_id: '', auth_type: 'none'}}),
       'the model through the tunnel: the same connection, on, with no key; the other kept: ' + JSON.stringify(o.ollama));
    ok(o.memories.map(m => m.content).join('|') === 'I use Windows 10.|I prefer short answers.', 'memories added once each, comments skipped');
    const m1 = o.models['vd-vastdeck-chat'];
    ok(m1 && m1.base_model_id === o.list[1] && m1.name === 'VastDeck chat' && m1.params.num_ctx === 32768 && m1.params.think === true && m1.params.function_calling === 'native' &&
       m1.params.system.startsWith("You are Qwen4-35B-A3B, an open-weight language model (uncensored build, Q4) running on 1× RTX PRO 6000 with 96 GB of GPU memory. Your context window is 32K tokens. Today's date is {{CURRENT_DATE}}.\n\nAnswer directly") &&
       m1.meta.capabilities.web_search === true && m1.meta.capabilities.memory === true &&
       m1.meta.defaultFeatureIds.length === 0, 'the chat model is made from the presets: ' + JSON.stringify(m1 && m1.params).slice(0, 160));
    ok(/^data:image\/png;base64,iVBOR/.test(m1.meta.profile_image_url || '') && (o.banners || []).length === 1 && o.banners[0].id === 'vastdeck' && o.banners[0].dismissible === true &&
       /^\*\*VastDeck\*\*, powered by \[Open WebUI\]\(https:\/\/openwebui\.com\)\.$/.test(o.banners[0].content), 'VastDeck logo on its chat model, and a banner: VastDeck, powered by Open WebUI');
    await t.page.evaluate(() => { const F = window.__FAKE; F.ow.banners.unshift({id: 'mine', type: 'warning', content: 'by hand', dismissible: false, timestamp: 5}); F.bannerAt = F.ow.banners[1].timestamp; });
    // A picture address from an Open WebUI that ran elsewhere (WSL2 on 8080) gets the logo back at the next Apply.
    await t.page.evaluate(() => { window.__FAKE.ow.models['vd-vastdeck-chat'].meta.profile_image_url = 'http://localhost:8080/static/favicon.png'; });
    ok(await t.page.inputValue('#ps-ow-pass') === '', 'the password field is emptied');
    const kept = await t.page.evaluate(() => Object.keys(localStorage).map(k => k + '=' + localStorage.getItem(k)).join('\n'));
    ok(!kept.includes('pw-123456') && kept.includes('vd.webui={"port":3000,"email":"me@example.com"}'), 'the password is never kept; the port and email are');
    // Again, after a change by hand in Open WebUI: nothing twice, the hand change kept.
    await t.page.evaluate(() => { const F = window.__FAKE; F.ow.models['vd-vastdeck-chat'].params.temperature = 0.6; F.owLog = []; });
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied again');
    f = await t.fake();
    ok(f.ow.memories.length === 2 && (await out()).some(l => /0 added, 2 already there/.test(l)), 'memories are not added twice');
    ok(/^data:image\/png;base64,iVBOR/.test(f.ow.models['vd-vastdeck-chat'].meta.profile_image_url), 'an old picture address is replaced by the logo');
    ok(f.owLog.includes('POST /api/v1/models/model/update') && !f.owLog.includes('POST /api/v1/models/create') && f.ow.models['vd-vastdeck-chat'].params.temperature === 0.6 &&
       f.ow.models['vd-vastdeck-chat'].params.think === true, 'the chat model is updated; a setting changed by hand in Open WebUI is kept');
    ok(f.ow.banners.length === 2 && f.ow.banners[0].id === 'mine' && f.ow.banners[1].timestamp === f.bannerAt && !f.owLog.includes('POST /api/v1/configs/banners'),
       'the banner is not set twice (a closed one stays closed); one made by hand stays');
    ok(!f.owLog.includes('POST /openai/config/update') && !f.owLog.includes('POST /ollama/config/update'), 'the OpenAI and Ollama connections are left alone when already as wanted');
    // The Deck's model changes: Apply asks, and a new chat model keeps the old one for older chats.
    const before = await t.page.evaluate(() => plan.id), pick0 = await t.page.evaluate(() => pick.model);
    await t.page.evaluate(() => { const k = CAT.models.find(m => m.key !== pick.model && m.ollama).key; setPick('model', k); });
    const after = await t.page.evaluate(() => plan.id);
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Which\?/), 'a different model: Apply asks');
    await t.page.click('#ps-ow-out button:has-text("New chat model for it")');
    ok(await waitText('ps-ow-out', /Done\./), 'applied after the answer');
    f = await t.fake();
    const vdIds = Object.keys(f.ow.models).filter(k => k.startsWith('vd-vastdeck-chat'));
    ok(before !== after && vdIds.length === 2 && f.ow.models['vd-vastdeck-chat'].base_model_id.startsWith(before.split(':')[0]) &&
       vdIds.some(k => k !== 'vd-vastdeck-chat' && f.ow.models[k].base_model_id.startsWith(after.split(':')[0]) && /^VastDeck chat · /.test(f.ow.models[k].name)),
       'a new chat model for the new model; the old one kept: ' + vdIds.join(', '));
    await t.page.evaluate(k => { setPick('model', k); delete window.__FAKE.ow.models[Object.keys(window.__FAKE.ow.models).find(x => x.startsWith('vd-vastdeck-chat-'))]; }, pick0);
    // The helper model: chosen under Options, it adds its download to the disk plan and
    // its part to the preparation; on the instance, Apply makes it Open WebUI's task model.
    const helperPick = v => t.page.evaluate(v => { const e = document.getElementById('o-helper'); e.value = v; e.dispatchEvent(new Event('change')); }, v);
    await helperPick('llama3.2:3b');
    ok(await waitText('txt-disk', /the helper model 2 GB/), 'the helper model is counted on the disk: ' + await t.text('txt-disk'));
    const hs = await t.page.evaluate(() => prepScript(plan));
    ok(hs.includes('HELPER="llama3.2:3b"') && hs.includes('PARAMETER num_ctx 8192') && hs.includes('ollama create vastdeck-helper') && hs.indexOf('Helper model') < hs.indexOf('Looking for the chat UI'),
       'the preparation sets up the helper after the chat model, with a small context');
    ok(!(await t.page.evaluate(() => { opt.helper = ""; const x = prepScript(plan); opt.helper = "llama3.2:3b"; return x; })).includes('vastdeck-helper'), 'no helper chosen: no helper part');
    await t.page.evaluate(() => { conn.helper = 'gpu'; window.__FAKE.owLog = []; });
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied with the helper');
    f = await t.fake();
    ok(f.ow.tasks.TASK_MODEL === 'vastdeck-helper:latest' && f.ow.tasks.TASK_MODEL_EXTERNAL === 'vastdeck-helper:latest' && f.ow.tasks.ENABLE_TITLE_GENERATION === true &&
       (await out()).some(l => /come from the helper model \(llama3\.2:3b, on the GPU\)/.test(l)), 'titles and tags by the helper model; the other task settings kept');
    await helperPick('');
    await t.page.evaluate(() => { conn.helper = ''; });
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied without the helper');
    f = await t.fake();
    ok(f.ow.tasks.TASK_MODEL === '', 'no helper: the chat model does titles again');
    // After a new rental: card 6 asks for Apply presets again, and nothing is applied by itself.
    await t.page.evaluate(() => { localStorage.setItem('vd.webui.applied', JSON.stringify({port: 3000, model: 'other:1b', api: 11434})); window.__FAKE.owLog = []; return psAskApply(); });
    ok(await t.page.isVisible('#ps-reapply') && /^New rental: press Apply presets/.test(await t.text('ps-reapply')) && await t.page.evaluate(() => document.getElementById('btn-ps-apply').classList.contains('primary')) &&
       !(await t.fake()).owLog.length, 'a new rental: asked to apply again, nothing sent');
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && !(await t.page.isVisible('#ps-reapply')) && await t.page.evaluate(() => psAskApply().then(() => document.getElementById('ps-reapply').hidden)), 'applied: the request goes, and is not made again');
    // Open WebUI on this PC: set up by VastDeck, the one in WSL2 brought over, started,
    // and presets pointed at it; then every chat backed up to a file.
    await t.page.evaluate(() => { window.__FAKE.lw = {installed: false, running: false, version: null, port: 3000, data: '/home/me/open-webui', hasData: false, wsl: {port: 8080, data: '/app/backend/data'}};
      lwLoad(); });
    ok(await waitText('lw-status', /Not installed on this PC\. Another Open WebUI runs in WSL2 \(port 8080\): from there it cannot reach the model/), 'the one in WSL2 is found: ' + await t.text('lw-status'));
    ok(await t.page.isVisible('#btn-lw-import') && await t.page.isVisible('#btn-lw-setup') && !(await t.page.isVisible('#btn-lw-start')), 'Set it up and Bring over are offered');
    await t.page.click('#btn-lw-setup');
    ok(await waitText('lw-out', /Next: Bring over my chats from WSL2, then Start it\./), 'installed; bringing over the chats comes next');
    await t.page.fill('#ps-ow-port', '8080');
    await t.page.click('#btn-lw-import');
    ok(await waitText('lw-out', /Open WebUI runs at http:\/\/localhost:3000\. Presets now go there/), 'brought over and started: ' + (await t.page.innerText('#lw-out')).replace(/\n/g, ' | '));
    f = await t.fake();
    ok(JSON.stringify(f.lwCalls.filter(x => x !== 'status')) === JSON.stringify(['install', 'import_wsl', 'start']) && await t.page.inputValue('#ps-ow-port') === '3000' &&
       await t.page.isVisible('#btn-lw-stop') && !(await t.page.isVisible('#btn-lw-import')), 'install, copy, start, in that order; presets go to port 3000 now');
    // Shared with the local network: started again to listen there, and the address said.
    await t.page.check('#lw-lan');
    ok(await waitText('lw-status', /Shared with your local network: other devices open http:\/\/192\.168\.1\.20:3000\./) &&
       (await t.fake()).calls.filter(c => c[0] === 'local_webui' && c[1].action === 'start').pop()[1].lan === true, 'shared with the local network: ' + await t.text('lw-status'));
    await t.page.uncheck('#lw-lan');
    ok(await waitText('lw-status', /^Running on this PC: http:\/\/localhost:3000 \(Open WebUI 0\.14\.0\)\. Its data/), 'unshared again');
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-backup');
    ok(await waitText('ps-ow-out', /2 chats saved to \/home\/me\/Downloads\/OpenWebUI-chats-20261212-061500\.json\./), 'every chat backed up to Downloads');
    f = await t.fake();
    ok(f.backedUp.port === 3000 && /^tok-/.test(f.backedUp.token) && await t.page.inputValue('#ps-ow-pass') === '', 'with a sign-in of its own; the password field emptied');
    // Save password: kept by the program (never on the page), used when the field is
    // left empty, forgotten when unticked.
    await t.page.check('#ps-ow-save');
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && (await out()).some(l => /^Password saved on this PC \(not recommended/.test(l)), 'applied; the password is saved, with the warning');
    f = await t.fake();
    const kept2 = await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'));
    ok(f.owLogin && f.owLogin.password === 'pw-123456' && !kept2.includes('pw-123456') && await t.page.getAttribute('#ps-ow-pass', 'placeholder') === 'Saved: leave empty to use it',
       'kept by the program only; the field says it is saved');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied again with the field left empty: the saved password signed in');
    await t.page.uncheck('#ps-ow-save');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Enter the email and password/), 'untick and empty: asks for the password');
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && (await out()).some(l => /^The saved password was forgotten\.$/.test(l)) && !(await t.fake()).owLogin, 'signing in with it unticked forgets it');
    // Windows: where it runs, Windows or WSL2, and moving it there with its chats.
    await t.page.evaluate(() => { const L = window.__FAKE.lw; L.windows = true; L.running = true; L.place = 'here'; L.wslSide = {installed: false, hasData: false, data: '/home/me/open-webui (WSL2)'}; window.__FAKE.lwCalls = []; lwLoad(); });
    ok(await waitText('lw-status', /^Running on this PC/) && await t.page.isVisible('#lw-place-w') && !(await t.page.isVisible('#btn-lw-move')), 'Runs in: Windows, with WSL2 to choose');
    await t.page.click('#seg-lwplace button:has-text("WSL2")');
    ok(await t.page.isVisible('#btn-lw-move') && /^Move it to WSL2 \(copies the chats\)$/.test(await t.page.innerText('#btn-lw-move')), 'it has chats: choosing WSL2 offers Move it');
    await t.page.click('#btn-lw-move');
    ok(await waitText('lw-out', /Press Apply presets once more/), 'moved: ' + (await t.page.innerText('#lw-out')).replace(/\n/g, ' | '));
    f = await t.fake();
    ok(JSON.stringify(f.lwCalls.filter(x => x !== 'status')) === JSON.stringify(['install', 'to_wsl', 'start']) && f.lw.place === 'wsl' && f.lw.wslSide.hasData &&
       calls(f, 'local_webui').filter(c => c[1].action === 'install').pop()[1].target === 'wsl' && calls(f, 'local_webui').filter(c => c[1].action === 'start').pop()[1].lan === false &&
       await t.page.isDisabled('#lw-lan') && /^Running in WSL2/.test(await t.text('lw-status')), 'installed in WSL2, copied, started there; no sharing from WSL2: ' + JSON.stringify([f.lwCalls, f.lw.place, f.lw.wslSide, await t.page.isDisabled('#lw-lan'), await t.text('lw-status')]));
    // Apply presets: the model inside WSL2, through its own tunnel.
    const wasUp = await t.page.evaluate(() => { const w = window.__FAKE.tunnelUp; window.__FAKE.tunnelUp = true; tunnelUp = true; conn.host = 'ssh4.vast.ai'; conn.port = 12345; return w; });
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && (await out()).some(l => /the model at http:\/\/127\.0\.0\.1:11434\./.test(l)) && (await out()).some(l => /runs in WSL2: GitHub's tools/.test(l)) &&
       ((await t.fake()).wslTunnel || []).some(x => x.action === 'start' && x.host === 'ssh4.vast.ai' && x.port === 12345), 'applied for WSL2: the tunnel inside WSL2 opened, its port used: ' + (await out()).join(' | ') + JSON.stringify((await t.fake()).wslTunnel));
    await t.page.evaluate(w => { window.__FAKE.tunnelUp = w; tunnelUp = !!w; }, wasUp);
    // And back to Windows.
    await t.page.evaluate(() => { const L = window.__FAKE.lw; L.here.hasData = false; window.__FAKE.lwCalls = []; lwTo = ''; lwLoad(); });
    await t.page.waitForTimeout(150);
    await t.page.click('#seg-lwplace button:has-text("Windows")');
    await t.page.click('#btn-lw-move');
    ok(await waitText('lw-out', /It runs in Windows now/) && (await t.fake()).lw.place === 'here', 'moved back to Windows');
    await t.page.evaluate(() => { const L = window.__FAKE.lw; L.windows = false; L.wslSide = null; lwLoad(); });
    // Bringing over before Open WebUI is installed here installs it first.
    await t.page.evaluate(() => { window.__FAKE.lw = {installed: false, running: false, version: null, port: 3000, data: '/home/me/open-webui', hasData: false, wsl: {port: 8080, data: '/app/backend/data'}}; window.__FAKE.lwCalls = []; lwLoad(); });
    await t.page.waitForTimeout(200);
    await t.page.click('#btn-lw-import');
    ok(await waitText('lw-out', /Open WebUI runs at http:\/\/localhost:3000/) &&
       JSON.stringify((await t.fake()).lwCalls.filter(x => x !== 'status')) === JSON.stringify(['install', 'import_wsl', 'start']), 'not installed yet: installed first, then brought over and started');
    // A wrong password stops before anything changes.
    await t.page.evaluate(() => { window.__FAKE.owLog = []; });
    await t.page.fill('#ps-ow-pass', 'wrong');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /did not accept that email or password/) && (await t.fake()).owLog.length === 2, 'a wrong password stops at signing in');
    // An account that is not an admin: the chat-wide settings are skipped.
    await t.page.evaluate(() => { window.__FAKE.owLog = []; });
    await t.page.fill('#ps-ow-email', 'kid@example.com'); await t.page.fill('#ps-ow-pass', 'kid-pass-1');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done/), 'applied with a user account');
    f = await t.fake();
    ok((await out()).some(l => /Chat settings .* skipped: they need an admin account/.test(l)) && !f.owLog.some(l => /admin\/config|retrieval|openai/.test(l)), 'a user account skips the chat-wide settings');
    // Never to the rented machine's chat (the tunnel's port), and only to Open WebUI.
    await t.page.evaluate(() => { window.__FAKE.tunnelUp = true; tunnelUp = true; conn.liveChat = 8081; window.__FAKE.owLog = []; });
    await t.page.fill('#ps-ow-port', '8081'); await t.page.fill('#ps-ow-pass', 'kid-pass-1');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /chat on the rented machine/) && (await t.fake()).owLog.length === 0, 'refused for the tunnel\'s chat port, nothing sent');
    await t.page.evaluate(() => { window.__FAKE.tunnelUp = false; tunnelUp = false; conn.liveChat = 0; });
    await t.page.fill('#ps-ow-port', '9999'); await t.page.fill('#ps-ow-pass', 'x');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Nothing answered on port 9999/), 'nothing on the port: said so');
    await t.page.evaluate(() => { window.__FAKE.ow.name = 'Some other app'; window.__FAKE.owLog = []; });
    await t.page.fill('#ps-ow-port', '3000'); await t.page.fill('#ps-ow-pass', 'x');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /No Open WebUI answers on port 3000/) && (await t.fake()).owLog.every(l => l === 'GET /api/config'), 'another program on the port gets no password');
    ok(!(await t.activity()).join('\n').includes('pw-123456') && !(await out()).join('\n').includes('pw-123456'), 'the password shows nowhere');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    const t = await open(browser, null);
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.click('#btn-ps-export');
    ok(/Copied the presets to the clipboard/.test(await t.text('ps-io-note')), 'outside the app, Save copies the presets');
    await t.page.click('#btn-ps-apply');
    ok(/works inside the VastDeck app/.test(await t.text('ps-ow-out')), 'outside the app, Apply explains');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('U. cloud sync: Google Drive first, the others coming soon; who changed decides');
  const syncTools = t => ({
    C: () => t.page.evaluate(() => JSON.parse(sessionStorage.getItem('fakeCloud') || '{}')),
    mem: () => t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.sync') || '{}')),
    waitText: (id, re, ms) => t.page.waitForFunction(([i, r]) => new RegExp(r).test(document.getElementById(i).textContent), [id, re.source], {timeout: ms || 5000}).then(() => true, () => false),
    waitFor: (fn, arg, ms) => t.page.waitForFunction(fn, arg, {timeout: ms || 5000}).then(() => true, () => false),
    // Another device changes the cloud: its settings, made on another system.
    other: (version, from, change) => t.page.evaluate(([v, fr, ch]) => {
      const F = window.__FAKE, d = JSON.parse(F.cloud.file.text);
      d.from = fr; d.made = '2026-12-11T10:0' + (Number(v) % 10) + ':00Z';
      Object.keys(ch).forEach(k => { d.settings[k] = Object.assign({}, d.settings[k] || {}, ch[k]); });
      F.cloud.file = {version: v, modified: d.made, text: JSON.stringify(d)};
      sessionStorage.setItem('fakeCloud', JSON.stringify(F.cloud));
    }, [version, from, change]),
  });
  const phone = {os: 'android', arch: 'aarch64', edition: 'Android module'}, mac = {os: 'macos', arch: 'aarch64', edition: 'Full'};
  {
    const t = await open(browser, {}), {C, mem, waitText, waitFor, other} = syncTools(t);
    await t.page.click('#sync summary');
    const prov = await t.page.evaluate(() => [...document.querySelectorAll('#sync .seg button')].map(b => (b.disabled ? 'off:' : 'on:') + b.textContent));
    ok(prov[0] === 'on:Google Drive' && prov.length === 4 && prov.slice(1).every(p => /^off:.* · Coming soon$/.test(p)), 'Google Drive first, the others coming soon: ' + prov.join(' | '));
    ok(!(await t.page.locator('#sync-setup').isHidden()) && await t.page.locator('#sync-on').isHidden(), 'not connected yet: the client fields show');
    await t.page.click('#sync-guide summary');
    ok((await t.page.locator('#sync-guide li').count()) === 5 && /drive\.appdata/.test(await t.text('sync-guide')) && /Publish app/.test(await t.text('sync-guide')), 'the 5 steps to make the client are there');
    // Checked here before any call.
    await t.page.fill('#sync-cid', 'not-a-client');
    await t.page.click('#btn-sync-connect');
    ok(/not a Google client ID/.test(await t.text('sync-msg')) && !calls(await t.fake(), 'gdrive_connect').length, 'a wrong client ID is refused here');
    await t.page.fill('#sync-cid', '123-abc.apps.googleusercontent.com');
    await t.page.click('#btn-sync-connect');
    ok(/secret too/.test(await t.text('sync-msg')), 'the secret is asked for');
    await t.page.evaluate(() => { window.__FAKE.cloudDeny = true; });
    await t.page.fill('#sync-csec', 'GOCSPX-test');
    await t.page.click('#btn-sync-connect');
    ok(await waitText('sync-msg', /not allowed in the browser/) && await t.page.locator('#sync-on').isHidden(), 'access refused in the browser: said, not connected');
    await t.page.evaluate(() => { window.__FAKE.cloudDeny = false; });
    await t.page.fill('#sync-csec', 'GOCSPX-test');
    await t.page.click('#btn-sync-connect');
    ok(await waitFor(() => !document.getElementById('sync-on').hidden), 'connected');
    ok(await waitText('txt-sync', /Google Drive · me@gmail\.com · last sync .*, to the cloud/), 'the first sync put this PC\'s settings in the cloud: ' + await t.text('txt-sync'));
    let c = await C();
    ok(c.file && c.file.version === '1' && await t.page.inputValue('#sync-csec') === '' && (await t.fake()).opened.some(u => u.startsWith('https://accounts.google.com/')), 'version 1 in the cloud, the sign-in went through the browser, the secret field emptied');
    const pushed = JSON.parse(c.file.text).settings;
    ok(Object.keys(pushed).every(k => ['vd.pick', 'vd.opt', 'vd.models', 'vd.gpus', 'vd.autochat', 'vd.log', 'vd.web', 'vd.conn', 'vd.presets'].includes(k)), 'only what a backup holds went up: ' + Object.keys(pushed).join(','));
    ok(await t.page.evaluate(() => !BK_KEYS.includes('vd.sync')) && (await mem()).base === '1', 'the sync state stays on this device');
    // A change here goes up by itself; the instance's status changing does not.
    await t.page.evaluate(() => { opt.count = 2; savePick(); render(); });
    ok(await waitFor(() => JSON.parse(sessionStorage.getItem('fakeCloud')).file.version === '2') && JSON.parse((await C()).file.text).settings['vd.opt'].count === 2, 'a change here went to the cloud by itself');
    await t.page.evaluate(() => { conn.status = 'running'; conn.dph = 0.5; saveConn(); });
    await t.page.waitForTimeout(1200);
    ok((await C()).file.version === '2', 'a new status of the instance is not a change to sync');
    // Another device changed the cloud: the timer only says so.
    await other('7', phone, {'vd.pick': {gpu: 'h200'}});
    ok(await waitText('sync-msg', /Newer settings are in the cloud \(made .* on Android arm64\)/, 8000) && !(await t.page.locator('#btn-sync-take').isHidden()), 'newer settings in the cloud: said, not taken by themselves');
    ok(await t.page.evaluate(() => pick.gpu !== 'h200'), 'nothing changed here yet');
    await Promise.all([t.page.waitForEvent('load'), t.page.click('#btn-sync-take')]);
    await t.page.waitForTimeout(300);
    ok(await t.page.evaluate(() => pick.gpu === 'h200' && JSON.parse(localStorage.getItem('vd.sync')).base === '7'), 'taken: the page started again with the cloud\'s settings');
    ok(has(await t.activity(), /Using the settings from the cloud, made .* on Android arm64\./), 'Activity says where they came from');
    await t.page.waitForTimeout(1500);
    ok((await C()).file.version === '7', 'nothing goes back up right after taking them');
    // Both changed: the person chooses.
    await t.page.click('#sync summary');
    await t.page.evaluate(() => { opt.count = 3; savePick(); });
    await other('9', mac, {'vd.pick': {gpu: 'b200'}});
    await t.page.click('#btn-sync-now');
    ok(await waitText('sync-conflict-txt', /both have changes .*made .* on macOS arm64/), 'both changed: asks which to keep');
    ok((await C()).file.version === '9', 'and writes nothing before the answer');
    await t.page.click('#btn-sync-mine');
    ok(await waitFor(() => JSON.parse(sessionStorage.getItem('fakeCloud')).file.version === '10') && await t.page.locator('#sync-conflict').isHidden(), 'Keep this PC\'s: this PC\'s settings are in the cloud now');
    ok(JSON.parse((await C()).file.text).settings['vd.opt'].count === 3 && JSON.parse((await C()).file.text).settings['vd.pick'].gpu === 'h200', 'with this PC\'s choices');
    await t.page.evaluate(() => { opt.count = 4; savePick(); });
    await other('12', mac, {'vd.pick': {gpu: 'b200'}});
    await t.page.click('#btn-sync-now');
    ok(await waitText('sync-conflict-txt', /both have changes/), 'both changed again');
    await Promise.all([t.page.waitForEvent('load'), t.page.click('#btn-sync-theirs')]);
    await t.page.waitForTimeout(300);
    ok(await t.page.evaluate(() => pick.gpu === 'b200' && JSON.parse(localStorage.getItem('vd.sync')).base === '12'), 'Use the cloud\'s: the Mac\'s settings are here now');
    // Never taken while the tunnel is wanted: they could change the followed instance.
    await t.page.click('#sync summary');
    await other('14', phone, {'vd.pick': {gpu: '5090'}});
    await t.page.evaluate(() => { conn.wantTunnel = true; });
    await t.page.click('#btn-sync-now');
    ok(await waitText('sync-msg', /Close the tunnel first/) && await t.page.evaluate(() => pick.gpu === 'b200'), 'not taken while the tunnel is wanted');
    await t.page.evaluate(() => { conn.wantTunnel = false; });
    // Off: changes stay here.
    await t.page.uncheck('#sync-auto');
    await t.page.evaluate(() => { opt.count = 1; savePick(); });
    await t.page.waitForTimeout(1200);
    ok((await C()).file.version === '14' && (await mem()).auto === false, 'with Sync by itself off, nothing goes up');
    await t.page.click('#btn-sync-off');
    ok(await waitFor(() => !document.getElementById('sync-setup').hidden) && !(await t.fake()).cloud.connected && (await mem()).base === '', 'Disconnect: back to the client fields, the sync state cleared');
    ok(await t.page.inputValue('#sync-cid') === '123-abc.apps.googleusercontent.com', 'the client ID stays for the next time');
    ok(!/GOCSPX/.test(await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'))), 'the client secret is never in the page\'s storage');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A second device, already connected, with settings of its own and something in
    // the cloud: the first sync at start asks.
    const cloud = {clientId: '123-abc.apps.googleusercontent.com', connected: true, account: 'me@gmail.com',
                   file: {version: '20', modified: '2026-12-11T10:00:00Z', text: JSON.stringify({format: 'vastdeck-backup', version: 1, made: '2026-12-11T10:00:00Z', app: '0.1.0', from: phone,
                          settings: {'vd.pick': {model: 'q8', gpu: 'h100', stack: 'ollama', kind: 'reg', sort: 'downloads'}}})}};
    const t = await open(browser, {cloud}, {'vd.pick': {model: 'q4', gpu: 'pro6000', stack: 'ollama', kind: 'abl', sort: 'downloads'}}), {waitText} = syncTools(t);
    ok(await waitText('sync-conflict-txt', /both have changes .*on Android arm64/), 'a device that never synced, with settings of its own: asks at start');
    await t.page.click('#sync summary');
    await Promise.all([t.page.waitForEvent('load'), t.page.click('#btn-sync-theirs')]);
    await t.page.waitForTimeout(300);
    ok(await t.page.evaluate(() => pick.gpu === 'h100' && pick.model === 'q8'), 'the phone\'s choice is here');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A new device with nothing set yet takes the cloud's settings without asking.
    const cloud = {clientId: '123-abc.apps.googleusercontent.com', connected: true,
                   file: {version: '30', modified: '2026-12-11T10:00:00Z', text: JSON.stringify({format: 'vastdeck-backup', version: 1, made: '2026-12-11T10:00:00Z', app: '0.1.0', from: mac,
                          settings: {'vd.pick': {model: 'q8', gpu: 'b200', stack: 'ollama', kind: 'abl', sort: 'downloads'}}})}};
    const t = await open(browser, {cloud});
    await t.page.waitForFunction(() => typeof pick !== 'undefined' && pick.gpu === 'b200', null, {timeout: 5000}).catch(() => {});
    ok(await t.page.evaluate(() => pick.gpu === 'b200' && JSON.parse(localStorage.getItem('vd.sync')).base === '30'), 'a new device takes the cloud\'s settings without asking');
    ok(has(await t.activity(), /Using the settings from the cloud, made .* on macOS arm64\./), 'and says so');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    const t = await open(browser, null);
    await t.page.click('#sync summary');
    await t.page.click('#btn-sync-connect');
    ok(/works inside the VastDeck app/.test(await t.text('sync-msg')), 'outside the app, Connect explains');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  // Keys sync: locked with a sync code, typed or scanned on the other device.
  const PC_CODE = 'ABCDE-FGHJK-MNPQR-STVWX-YZ010', DOTS = '•••••-•••••-•••••-•••••-•••••';
  const cloudWithKeys = (lockedWith, extra) => Object.assign({clientId: '123-abc.apps.googleusercontent.com', connected: true, account: 'me@gmail.com',
    file: {version: '40', modified: '2026-12-11T10:00:00Z', text: JSON.stringify({format: 'vastdeck-backup', version: 1, made: '2026-12-11T10:00:00Z', app: '0.1.0', from: {os: 'windows', arch: 'x86_64', edition: 'Full'},
           settings: {'vd.pick': {model: 'q8', gpu: 'b200', stack: 'ollama', kind: 'abl', sort: 'downloads'}}, secrets: {lockedWith, keysVersion: 5}})}}, extra || {});
  const activityHas = (t, re) => t.page.waitForFunction(r => [...document.querySelectorAll('#activity > div')].some(d => new RegExp(r).test(d.textContent)), re.source, {timeout: 6000}).then(() => true, () => false);
  {
    // The PC turns keys sync on: a code is made, and the keys go up locked with it.
    const cloud = {clientId: '123-abc.apps.googleusercontent.com', connected: true, account: 'me@gmail.com'};
    const t = await open(browser, {cloud}, {'vd.pick': {model: 'q4', gpu: 'pro6000', stack: 'ollama', kind: 'abl', sort: 'downloads'}}, {permissions: ['clipboard-read', 'clipboard-write']}), {C, waitFor} = syncTools(t);
    const ver = v => waitFor(x => JSON.parse(sessionStorage.getItem('fakeCloud')).file.version === x, v, 8000);
    ok(await ver('1'), 'the first sync put this PC\'s settings in the cloud');
    await t.page.click('#sync summary');
    ok(!(await t.page.isChecked('#sync-keys')) && await t.page.locator('#sync-code').isHidden() && !JSON.parse((await C()).file.text).secrets, 'keys sync is off at first: no keys in the cloud');
    await t.page.check('#sync-keys');
    ok(await ver('2'), 'turned on: they went up at once');
    let c = await C();
    ok(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){4}$/.test(c.code || '') && JSON.parse(c.file.text).secrets.lockedWith === c.code, 'a sync code was made, and the keys are in the cloud locked with it');
    ok(/ · keys too · /.test(await t.text('txt-sync')) && !(await t.page.locator('#sync-code').isHidden()) && await t.text('sync-code-txt') === DOTS, 'the card says so; the code stays hidden until asked for');
    await t.page.click('#btn-sync-code-show');
    await t.page.waitForTimeout(100);
    ok(await t.text('sync-code-txt') === c.code && await t.page.locator('#sync-qr svg').count() === 1 && await t.text('btn-sync-code-show') === 'Hide',
       'Show: the code and its QR code: ' + [await t.text('sync-code-txt'), c.code, await t.page.locator('#sync-qr svg').count(), await t.text('btn-sync-code-show')].join(' / '));
    ok(await t.page.evaluate(code => { const q = qrcode(0, 'M'); q.addData('http://127.0.0.1:47213/vastdeck-pair?code=' + code); q.make();
         const d = document.createElement('div'); d.innerHTML = q.createSvgTag({cellSize: 4, margin: 3, scalable: true}); return document.getElementById('sync-qr').innerHTML === d.innerHTML; }, c.code),
       'the QR code holds the link to VastDeck on the phone itself, with the code');
    ok(await t.page.evaluate(() => getComputedStyle(document.getElementById('sync-qr')).backgroundColor) === 'rgb(255, 255, 255)', 'dark on white whatever the theme, for cameras');
    await t.page.click('#btn-sync-code-show');
    ok(await t.text('sync-code-txt') === DOTS && await t.page.locator('#sync-qr').isHidden(), 'Hide');
    await t.page.click('#btn-sync-code-copy');
    await t.page.waitForTimeout(150);
    ok(await t.page.evaluate(() => navigator.clipboard.readText()) === c.code && /Sync code copied/.test(await t.text('toast')), 'Copy');
    ok(!(await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'))).includes(c.code.slice(0, 11)), 'the code is never in the page\'s storage');
    // A key changed here (a new Vast API key, say): it goes up by itself.
    await t.page.evaluate(() => { const F = window.__FAKE; F.cloud.keysVersion = 2; sessionStorage.setItem('fakeCloud', JSON.stringify(F.cloud)); });
    ok(await ver('3') && JSON.parse((await C()).file.text).secrets.keysVersion === 2, 'a key changed here: it went up by itself');
    // A new code: the keys are locked again with it.
    const was = c.code;
    ok(await dbl(t.page, '#btn-sync-code-new') === 'Click again: your other devices then need the new code', 'New code asks for a second click');
    ok(await ver('4'), 'and the keys went up again');
    c = await C();
    ok(c.code !== was && JSON.parse(c.file.text).secrets.lockedWith === c.code, 'locked with the new code');
    // Off: the next sync takes them out of the cloud; the code stays for the next time.
    await t.page.uncheck('#sync-keys');
    ok(await ver('5'), 'turned off: synced at once');
    c = await C();
    ok(!JSON.parse(c.file.text).secrets && !!c.code && !c.keys && /other devices too/.test(await t.text('sync-msg')), 'the keys are out of the cloud, the code stays here, and it says other devices put theirs back');
    ok(await t.page.locator('#sync-code').isHidden() && !/keys too/.test(await t.text('txt-sync')), 'the card says keys sync is off');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A phone joins: the cloud holds keys locked with the PC's code; the code is typed.
    const t = await open(browser, {cloud: cloudWithKeys(PC_CODE), os: 'android', edition: 'Android module'}), {C, waitText, waitFor} = syncTools(t);
    await t.page.waitForFunction(() => typeof pick !== 'undefined' && pick.gpu === 'b200', null, {timeout: 5000}).catch(() => {});
    ok(await activityHas(t, /The cloud also holds keys, locked with a sync code\. Turn on Sync keys too/), 'a new phone takes the settings; the keys stay locked, and it says how to take them');
    await t.page.click('#sync summary');
    await t.page.check('#sync-keys');
    ok(await waitFor(() => !document.getElementById('sync-code-in').hidden) && await t.page.isChecked('#sync-keys') && !(await t.page.locator('#btn-sync-scan').isHidden()), 'turned on: it asks for the code; on a phone, Scan is offered');
    ok(await t.page.evaluate(() => { const b = document.getElementById('btn-sync-code-lost'); b.click(); return b.textContent; }) === 'Click again: the keys in the cloud are replaced with this phone\'s', 'on a phone, the words say phone');
    await t.page.waitForTimeout(150);
    let c = await C();
    ok(!c.keys && !c.code, 'nothing changed yet');
    // Unchecked while asking: it stops asking, and nothing changes in the cloud.
    await t.page.uncheck('#sync-keys');
    c = await C();
    ok(await t.page.locator('#sync-code-in').isHidden() && !c.drop && !!JSON.parse(c.file.text).secrets, 'unchecked while asking: back as it was, the cloud\'s keys untouched');
    await t.page.check('#sync-keys');
    await waitFor(() => !document.getElementById('sync-code-in').hidden);
    await t.page.fill('#in-sync-code', 'ABCDE-FGHJK');
    await t.page.click('#btn-sync-code-use');
    ok(await waitText('sync-msg', /That is not a sync code/), 'a short code is refused');
    await t.page.fill('#in-sync-code', 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    await t.page.click('#btn-sync-code-use');
    ok(await waitText('sync-msg', /does not open the keys in the cloud/), 'another code: said');
    await t.page.waitForTimeout(1000);
    ok(/does not open the keys in the cloud/.test(await t.text('sync-msg')), 'and it stays said while the code is asked for (the timer does not clear it)');
    c = await C();
    ok(!c.keys && !c.code && JSON.parse(c.file.text).secrets.lockedWith === PC_CODE && c.file.version === '40' && !(await t.page.locator('#sync-code-in').isHidden()), 'that code forgotten, the cloud\'s keys untouched, still asking');
    // Typed any way: lower case, spaces, l for 1 and o for 0.
    await t.page.fill('#in-sync-code', 'abcde fghjk mnpqr stvwx yz0lo');
    await t.page.press('#in-sync-code', 'Enter');
    ok(await activityHas(t, /Took the keys from the cloud: Vast API key, SSH key\./), 'the code typed any way: the keys taken from the cloud');
    c = await C();
    ok(c.keys && c.code === PC_CODE && c.keysVersion === 5 && await t.page.inputValue('#in-sync-code') === '', 'keys sync on with the PC\'s code; the field emptied');
    ok(await waitFor(() => document.getElementById('sync-code-in').hidden && !document.getElementById('sync-code').hidden), 'the code is offered here now, to set up more devices');
    ok(await waitText('sync-msg', /Everything is in step with the cloud/), 'in step: ' + await t.text('sync-msg'));
    await t.page.waitForTimeout(1500);
    ok((await C()).file.version === '40', 'nothing went back up: the phone\'s keys are the cloud\'s now');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A phone scans the PC's QR code instead: VastDeck on the phone takes the code.
    const t = await open(browser, {cloud: cloudWithKeys(PC_CODE), os: 'android', edition: 'Android module'}), {C, waitText, waitFor} = syncTools(t);
    await t.page.waitForFunction(() => typeof pick !== 'undefined' && pick.gpu === 'b200', null, {timeout: 5000}).catch(() => {});
    await t.page.click('#sync summary');
    await t.page.check('#sync-keys');
    await waitFor(() => !document.getElementById('sync-code-in').hidden);
    await t.page.click('#btn-sync-scan');
    ok(await waitText('sync-msg', /No scan came within 3 minutes/), 'no scan: said');
    await t.page.evaluate(c => { window.__FAKE.scanned = c; }, PC_CODE);
    await t.page.click('#btn-sync-scan');
    ok(await activityHas(t, /Sync code taken from the scan/) && await activityHas(t, /Took the keys from the cloud/), 'scanned: the code taken, and the keys with it');
    const c = await C();
    ok(c.keys && c.code === PC_CODE && (await C()).file.version === '40', 'keys sync on with the PC\'s code, nothing went back up');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // Lost the code: this device's keys replace the cloud's, locked with a new code.
    const t = await open(browser, {cloud: cloudWithKeys('QQQQQ-QQQQQ-QQQQQ-QQQQQ-QQQQQ')}), {C, waitFor} = syncTools(t);
    await t.page.waitForFunction(() => typeof pick !== 'undefined' && pick.gpu === 'b200', null, {timeout: 5000}).catch(() => {});
    await t.page.click('#sync summary');
    await t.page.check('#sync-keys');
    await waitFor(() => !document.getElementById('sync-code-in').hidden);
    ok(await t.page.locator('#btn-sync-scan').isHidden(), 'on a PC, no Scan: the phone scans the PC');
    ok(await dbl(t.page, '#btn-sync-code-lost') === 'Click again: the keys in the cloud are replaced with this PC\'s', 'Lost the code asks for a second click');
    ok(await waitFor(() => JSON.parse(sessionStorage.getItem('fakeCloud')).file.version === '41'), 'and this PC\'s keys went up');
    const c = await C();
    ok(c.keys && /^[0-9A-Z]{5}(-[0-9A-Z]{5}){4}$/.test(c.code || '') && c.code !== 'QQQQQ-QQQQQ-QQQQQ-QQQQQ-QQQQQ' && JSON.parse(c.file.text).secrets.lockedWith === c.code, 'locked with a new code');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // This device's code no longer opens the cloud's keys (the PC made a new code):
    // its keys stay, keys sync goes off, and its next push leaves the cloud's keys be.
    const t = await open(browser, {cloud: cloudWithKeys('QQQQQ-QQQQQ-QQQQQ-QQQQQ-QQQQQ', {keys: true, code: PC_CODE})}), {C, waitFor} = syncTools(t);
    await t.page.waitForFunction(() => typeof pick !== 'undefined' && pick.gpu === 'b200', null, {timeout: 5000}).catch(() => {});
    ok(await activityHas(t, /locked with another sync code, so this PC's keys stayed as they were, and keys sync is off here/), 'said, as an error');
    let c = await C();
    ok(!c.keys && !c.code, 'keys sync is off here, the old code forgotten');
    await t.page.evaluate(() => { opt.count = 2; savePick(); render(); });
    ok(await waitFor(() => JSON.parse(sessionStorage.getItem('fakeCloud')).file.version === '41'), 'a change here still goes up');
    c = await C();
    ok(JSON.parse(c.file.text).settings['vd.opt'].count === 2 && JSON.parse(c.file.text).secrets.lockedWith === 'QQQQQ-QQQQQ-QQQQQ-QQQQQ-QQQQQ', 'and the keys in the cloud stay as the PC locked them');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('V. the GPU recommended for the model; prompts that fit the model and its GPU');
  {
    // With Vast's measurements: any type Vast offers; one not in the list is suggested.
    const t = await open(browser, {
      gpuNames: ["A100 PCIE", "H100 SXM", "RTX 4090", "RTX 5090", "RTX A6000"],
      gpuInfo: {"RTX A6000": {name: "RTX A6000", vram_gb: 48, min_dph: 0.40}, "A100 PCIE": {name: "A100 PCIE", vram_gb: 40, min_dph: 0.34}},
      gpuSpeeds: {"H100 SXM": {offers: 4, mem_bw: 2880, dlperf: 300, dph: 1.9, vram_gb: 80}, "A100 PCIE": {offers: 16, mem_bw: 1571, dlperf: 98, dph: 0.34, vram_gb: 40},
                  "RTX 5090": {offers: 5, mem_bw: 1455, dlperf: 199, dph: 0.47, vram_gb: 32}, "RTX 4090": {offers: 82, mem_bw: 879, dlperf: 97, dph: 0.31, vram_gb: 24},
                  "RTX A6000": {offers: 5, mem_bw: 651, dlperf: 55, dph: 0.40, vram_gb: 48}} });
    const sug = () => t.page.evaluate(() => [...document.querySelectorAll('#seg-gpu .sug')].map(b => b.textContent));
    const recChips = id => t.page.evaluate(i => [...document.querySelectorAll('#' + i + ' button.rec')].map(b => b.textContent.replace(/×$/, '')), id);
    ok(await t.page.waitForFunction(() => document.querySelector('#seg-gpu .sug'), null, {timeout: 5000}).then(() => true, () => false), 'measured in the background');
    ok(JSON.stringify(await sug()) === '["RTX A6000"]' && !(await recChips('seg-gpu')).length,
       'Qwen4-35B-A3B: the 48 GB RTX A6000 holds it with 128K context for the least per answer; not in the list, so it is suggested: ' + JSON.stringify(await sug()));
    ok(/^Recommended for Qwen4-35B-A3B: RTX A6000 \(holds it with 128K context, about \d+ tok\/s, from \$0\.40\/hr right now\)\. Press it to add it to the list\.$/.test(await t.text('txt-gpurec')),
       'and the line under the GPUs says why: ' + await t.text('txt-gpurec'));
    ok(await t.page.evaluate(() => getComputedStyle(document.querySelector('#seg-gpu .sug')).borderTopColor) === 'rgb(61, 220, 151)', 'in the theme\'s green');
    await t.page.click('#seg-gpu .sug');
    ok(await t.page.waitForFunction(() => document.querySelector('#seg-gpu button[aria-pressed="true"]').textContent.replace(/×$/, '') === 'RTX A6000', null, {timeout: 5000}).then(() => true, () => false), 'one press adds it and uses it');
    ok(JSON.stringify(await recChips('seg-gpu')) === '["RTX A6000"]' && !(await sug()).length, 'now it is in the list, marked recommended');
    await t.page.locator('#seg-model button', {hasText: 'Qwen3.8-27B'}).click();
    ok(JSON.stringify(await sug()) === '["A100 PCIE"]' && !(await recChips('seg-gpu')).length,
       'Qwen3.8-27B: on the A6000 it would take the 8-bit build and answer slowly; the A100 holds the 4-bit one with 64K context, cheaply: ' + JSON.stringify(await sug()) + ' / ' + await t.text('txt-gpurec'));
    await t.page.selectOption('#o-count', '2');
    ok(/on 2 cards/.test(await t.text('txt-gpurec')), 'the number of GPUs counts: ' + await t.text('txt-gpurec'));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // Without measurements: the cheapest GPU in the list that holds the model. And
    // prompts that fit the model and its GPU.
    const t = await open(browser, {ow: owSeed()}), {waitText} = psTools(t);
    const recChips = id => t.page.evaluate(i => [...document.querySelectorAll('#' + i + ' button.rec')].map(b => b.textContent.replace(/×$/, '')), id);
    await t.page.waitForTimeout(200);
    ok(JSON.stringify(await recChips('seg-gpu')) === '["RTX PRO 6000"]' && /RTX PRO 6000, the cheapest in the list that holds it with 128K context\.$/.test(await t.text('txt-gpurec')),
       'no measurements: the cheapest in the list that holds Qwen4-35B-A3B with its context: ' + await t.text('txt-gpurec'));
    ok(await t.page.evaluate(() => modelKind(CAT.models[0]) === 'abl' && modelKind(CAT.models[1]) === 'abl' && modelKind({name: 'llama3:8b', ollama: 'llama3:8b'}) === 'reg' &&
       modelKind({name: 'x', ollama: 'x', kind: 'abl'}) === 'abl'), 'uncensored or regular: from how the model was found, else from its names');
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(/Placeholders, filled in for the Deck's model when applied: \{model\} \{kind\} \{build\} \{gpu\} \{vram\} \{context\} \{date\}/.test(await t.text('ps-prompt')), 'the prompt card lists the placeholders');
    await t.page.click('#ps-prompt summary');
    ok((await t.text('ps-prompt-preview')).startsWith("You are Qwen4-35B-A3B, an open-weight language model (uncensored build, Q4) running on 1× RTX PRO 6000 with 96 GB of GPU memory. Your context window is 128K tokens. Today's date is {{CURRENT_DATE}}."),
       'its preview is filled in for the Deck\'s model: ' + (await t.text('ps-prompt-preview')).slice(0, 90));
    await t.page.fill('#ps-prompt-f-text', 'Hi {model} on {gpu}, {kind}.');
    await t.page.click('#ps-prompt-dup');   // a copy keeps the edit; the built-in one is reset below
    await t.page.click('#ps-prompt-sel'); await t.page.selectOption('#ps-prompt-sel', 'neutral'); await t.page.click('#ps-prompt-reset');
    ok(/^For the Deck's model now \(Qwen4-35B-A3B, uncensored\): the prompt “Neutral assistant”, with 128K context, compacting at 96K\.$/.test(await t.text('ps-chat-now')), 'the chat card says which prompt fits the model now, and where chats compact: ' + await t.text('ps-chat-now'));
    await t.page.selectOption('#ps-chat-f-promptUnc', 'careful');
    ok(/the prompt “Careful helper, small context”/.test(await t.text('ps-chat-now')), 'a prompt of its own for uncensored models');
    // Apply: the uncensored model gets the careful prompt, filled in.
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.evaluate(() => { window.__FAKE.ow.list = ['orcarouter/qwen4-35b-a3b-abliterated:latest', 'llama3:8b']; });
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied');
    let sys = (await t.fake()).ow.models['vd-vastdeck-chat'].params.system;
    ok(sys.startsWith('You are Qwen4-35B-A3B, a careful technical assistant running on 1× RTX PRO 6000. Your context window is 128K tokens, so spend it carefully.') && !/\{(model|gpu|context)\}/.test(sys),
       'the uncensored model got the careful prompt, filled in: ' + sys.slice(0, 100));
    ok(/prompt “Careful helper, small context” \(the model is uncensored\), filled in for 1× RTX PRO 6000/.test((await t.page.evaluate(() => document.getElementById('ps-ow-out').textContent))), 'and the report says so');
    // A regular model: the chat preset's main prompt.
    await t.page.evaluate(() => { custom.models.push({key: 'o:llama3:8b', name: 'llama3:8b', custom: true, ollama: 'llama3:8b', vllm: null, sizeGB: {fp4: 4.7}, quant: 'Q4_K_M', defaultCtx: 8192, maxCtx: 0});
                                  pick.model = 'o:llama3:8b'; savePick(); render(); psRenderAll(); });
    ok(/^For the Deck's model now \(llama3:8b, regular\): the prompt “Neutral assistant”, with 8K context, compacting at 6K\.$/.test(await t.text('ps-chat-now')), 'a regular model: the main prompt: ' + await t.text('ps-chat-now'));
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Which\?/), 'another model: asked');
    await t.page.click('#ps-ow-out button:has-text("Switch")');
    ok(await waitText('ps-ow-out', /Done\./) && /switches from .+ to it/.test(await t.text('ps-ow-out')), 'applied again, the same chat model switched');
    sys = (await t.fake()).ow.models['vd-vastdeck-chat'].params.system;
    ok(sys.startsWith('You are llama3:8b, an open-weight language model (regular build, Q4_K_M) running on 1× RTX PRO 6000 with 96 GB of GPU memory. Your context window is 8K tokens.'),
       'filled in for the regular model: ' + sys.slice(0, 110));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('W. GitHub for the chat: the token kept by the program, checked, and GitHub\'s tools in the chat');
  {
    const owSeedW = () => Object.assign(owSeed(), {});
    const t = await open(browser, {ow: owSeedW()}), {P, waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    // The preset: on, read only, five toolsets.
    ok(await t.page.isChecked('#ps-github-f-on') && await t.page.isChecked('#ps-github-f-readonly'), 'GitHub tools: on and read only by default');
    const sets = () => t.page.evaluate(() => [...document.querySelectorAll('#ps-github-f-toolsets input:checked')].map(c => c.value));
    ok(JSON.stringify(await sets()) === '["context","repos","issues","pull_requests","actions"]', 'five toolsets ticked: ' + JSON.stringify(await sets()));
    await t.page.check('#ps-github-f-toolsets input[value="gists"]');
    ok(JSON.stringify(((await P()).edits.github.read || {}).toolsets) === '["context","repos","issues","pull_requests","actions","gists"]', 'a change is kept apart from the built-in preset, in GitHub\'s order');
    await t.page.uncheck('#ps-github-f-toolsets input[value="gists"]');
    ok(!(await P()).edits.github.read, 'back as built in: no change kept');
    // The token: refused when it is not one, saved, shown only by its last 4.
    ok(await t.text('txt-gh') === 'Not signed in to GitHub.' && await t.page.isDisabled('#btn-gh-check'), 'nothing yet: Check waits for a sign-in or a token');
    await t.page.click('#gh-paste summary');
    ok(await t.text('txt-gh-token') === 'No token pasted.' && await t.page.isDisabled('#btn-gh-remove'), 'no token: Remove waits for one');
    await t.page.click('#btn-gh-make');
    await t.page.waitForTimeout(100);
    const made = (await t.fake()).opened.find(u => u.startsWith('https://github.com/settings/personal-access-tokens/new?')) || 'https://x/', mq = new globalThis.URL(made).searchParams;
    ok(mq.get('name') === 'VastDeck' && mq.get('expires_in') === '90' && ['contents', 'issues', 'pull_requests', 'actions'].every(k => mq.get(k) === 'read') && ![...mq.values()].includes('write'),
       'Make a token on GitHub opens its new fine-grained token page in the browser, filled in read-only: ' + made);
    await t.page.fill('#in-gh-token', 'hello');
    await t.page.click('#btn-gh-save');
    ok(await waitText('gh-note', /That is not a GitHub token/), 'something else is refused');
    const tok = 'github_pat_11AAAAAAA0' + 'x'.repeat(60) + 'Wq9Z';
    await t.page.fill('#in-gh-token', tok);
    await t.page.press('#in-gh-token', 'Enter');
    ok(await waitText('txt-gh-token', /^Saved: a fine-grained token ending in Wq9Z\.$/) && await t.page.inputValue('#in-gh-token') === '', 'saved; the field emptied; only its last 4 shown');
    ok(await t.text('txt-gh') === 'Not signed in: the chat uses the pasted token, a fine-grained token ending in Wq9Z.', 'not signed in: the chat uses the pasted token');
    ok(!(await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'))).includes('xxxxxxxx'), 'the token is never in the page\'s storage');
    // Check: whose it is, when it ends, and GitHub's tool server.
    const ghOut = () => t.page.evaluate(() => [...document.querySelectorAll('#gh-out > div')].map(d => d.textContent));
    await t.page.click('#btn-gh-check');
    ok(await waitText('gh-out', /tool server answers with 38 tools for “Read only \(recommended\)” \(read only\)/), 'Check: ' + (await ghOut()).join(' | '));
    ok((await ghOut()).includes("GitHub knows this token: it is octo-me's (Octo Me).") && (await ghOut()).includes('Fine-grained token, ends on 2027-03-01.'), 'whose, and when it ends');
    ok(JSON.stringify(calls(await t.fake(), 'github_check')[0][1]) === JSON.stringify({toolsets: ['context', 'repos', 'issues', 'pull_requests', 'actions'], readonly: true}), 'checked with the preset in use');
    // A classic token that can change things, with Read only off.
    await t.page.evaluate(() => { window.__FAKE.ghCheck = {kind: 'classic', scopes: ['repo', 'workflow', 'read:org'], writes: ['repo', 'workflow'], expires: null}; });
    await t.page.uncheck('#ps-github-f-readonly');
    await t.page.click('#btn-gh-check');
    ok(await waitText('gh-out', /tool server answers with 91 tools .*read and write/), 'read and write: more tools');
    ok((await ghOut()).includes('Scopes: repo, workflow, read:org. It can change things (repo, workflow), and so can the chat: Read only is off.') && (await ghOut()).includes('Classic token, with no end date.'),
       'a classic token: its scopes, and a warning: ' + (await ghOut()).join(' | '));
    await t.page.check('#ps-github-f-readonly');
    await t.page.evaluate(() => { window.__FAKE.ghCheck = null; window.__FAKE.ghRevoked = true; });
    await t.page.click('#btn-gh-check');
    ok(await waitText('gh-out', /GitHub does not accept this token/), 'a revoked token: said');
    await t.page.evaluate(() => { window.__FAKE.ghRevoked = false; });

    // Apply: GitHub's tool server in Open WebUI with the program's token, and the chat model gets it.
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; window.__FAKE.ow.ownTools = ['my-tool']; }, want);
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).join(' | '));
    let f = await t.fake(), gh = (f.ow.tools || []).find(x => x.info.id === 'vastdeck-github');
    ok(gh && gh.type === 'mcp' && gh.url === 'http://127.0.0.1:47216/mcp' && gh.auth_type === 'bearer' && gh.key === 'vdr_test_key' && gh.headers === null && gh.config.enable === true,
       'Open WebUI reaches GitHub\'s tools through VastDeck\'s relay, with the relay\'s key and no GitHub token');
    ok(JSON.stringify(f.ghRelay) === JSON.stringify({readonly: true, toolsets: ['context', 'repos', 'issues', 'pull_requests', 'actions']}), 'the relay asks GitHub for read only and the five toolsets');
    ok(!JSON.stringify(calls(f, 'webui_github')).includes('xxxxxxxx'), 'the page never sent the token: the program put it there');
    ok(JSON.stringify(f.ow.models['vd-vastdeck-chat'].meta.toolIds) === '["server:mcp:vastdeck-github"]' && (await out()).some(l => /, with GitHub's tools\.$/.test(l)), 'the chat model gets GitHub\'s tools');
    ok((await out()).includes('GitHub tools “Read only (recommended)” (through VastDeck on this PC): read only, who you are, repositories, issues, pull requests, actions (CI runs).'), 'and says so: ' + (await out()).join(' | '));
    // A tool added by hand to the chat model stays; Read only off is sent as such.
    await t.page.evaluate(() => { const F = window.__FAKE; F.ow.models['vd-vastdeck-chat'].meta.toolIds = ['my-tool', 'server:mcp:vastdeck-github']; });
    await t.page.uncheck('#ps-github-f-readonly');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied again');
    f = await t.fake(); gh = f.ow.tools.find(x => x.info.id === 'vastdeck-github');
    ok(f.ow.tools.filter(x => x.info.id === 'vastdeck-github').length === 1 && f.ghRelay.readonly === false, 'one GitHub server, now read and write');
    ok(JSON.stringify(f.ow.models['vd-vastdeck-chat'].meta.toolIds) === '["my-tool","server:mcp:vastdeck-github"]', 'the tool added by hand stays');
    // Off: out of Open WebUI and of the chat model (Open WebUI refuses a model whose tool is gone).
    await t.page.uncheck('#ps-github-f-on');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC/), 'applied with GitHub off: ' + (await out()).join(' | '));
    f = await t.fake();
    ok(!f.ow.tools.some(x => x.info.id === 'vastdeck-github') && JSON.stringify(f.ow.models['vd-vastdeck-chat'].meta.toolIds) === '["my-tool"]' && (await out()).includes('GitHub tools off; the ones set before were taken out.'),
       'off: taken out of Open WebUI and of the chat model');
    // The token removed here: the next apply takes GitHub's tools out of the chat too.
    await t.page.check('#ps-github-f-on');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    await waitText('ps-ow-out', /Done\./);
    ok((await t.fake()).ow.tools.some(x => x.info.id === 'vastdeck-github'), 'on again');
    ok(await dbl(t.page, '#btn-gh-remove') === 'Click again to remove it', 'Remove asks for a second click');
    ok(await waitText('txt-gh-token', /^No token pasted\.$/) && /Apply presets to take GitHub's tools out of the chat too/.test(await t.text('gh-note')), 'removed; it says the chat keeps them until the next apply');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && !(await t.fake()).ow.tools.some(x => x.info.id === 'vastdeck-github') &&
       (await out()).includes('GitHub tools: VastDeck has no GitHub sign-in or token (Keys for the chat), so the chat has none; the ones set before were taken out.'), 'the next apply took them out of the chat');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A user account: GitHub's tools need an admin; nothing is sent for them.
    const t = await open(browser, {ow: owSeed(), gh: {token: 'ghp_' + 'a'.repeat(36)}}), {waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await waitText('txt-gh-token', /^Saved: a classic token ending in aaaa\.$/), 'a token saved before is shown by its last 4');
    await t.page.fill('#ps-ow-email', 'kid@example.com'); await t.page.fill('#ps-ow-pass', 'kid-pass-1');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done/), 'applied with a user account');
    ok((await out()).includes('GitHub tools (Read only (recommended)) skipped: they need an admin account.') && !calls(await t.fake(), 'webui_github').length, 'GitHub tools skipped for a user account');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // Signing in with a code, as gh auth login does: VastDeck's GitHub App.
    const t = await open(browser, {ow: owSeed()}, null, {permissions: ['clipboard-read', 'clipboard-write']}), {waitText, out} = psTools(t);
    const ghOut = () => t.page.evaluate(() => [...document.querySelectorAll('#gh-out > div')].map(d => d.textContent));
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await t.text('txt-gh') === 'Not signed in to GitHub.' && !(await t.page.isHidden('#btn-gh-signin')) && await t.page.isHidden('#btn-gh-signout') && await t.page.isHidden('#btn-gh-renew'),
       'not signed in: Sign in to GitHub is offered');
    await t.page.click('#btn-gh-repos');
    await t.page.waitForTimeout(100);
    ok((await t.fake()).opened.includes('https://github.com/apps/vastdeck/installations/new'), 'Choose repositories opens the App\'s install page, where the repositories are picked');
    await t.page.click('#btn-gh-signin');
    ok(await waitText('gh-code-txt', /^WDJB-MJHT$/) && !(await t.page.isHidden('#gh-code')), 'the code shows');
    let f = await t.fake();
    ok(calls(f, 'github_signin_start')[0][1].client === 'Iv23liPfQPM9erhGCGkA' && f.opened.includes('https://github.com/login/device'), 'with VastDeck\'s App; GitHub\'s page opened in the browser');
    ok(/the code works for 15 more minutes\.$/.test(await t.text('gh-code-left')), 'how long the code works: ' + await t.text('gh-code-left'));
    ok(await t.page.isDisabled('#btn-gh-signin'), 'one sign-in at a time');
    await t.page.click('#btn-gh-code-copy');
    await t.page.waitForTimeout(100);
    ok(await t.page.evaluate(() => navigator.clipboard.readText()) === 'WDJB-MJHT', 'Copy puts the code on the clipboard');
    await t.page.click('#btn-gh-code-cancel');
    ok(await waitText('gh-note', /^Sign-in cancelled\.$/) && await t.page.isHidden('#gh-code') && !(await t.page.isDisabled('#btn-gh-signin')), 'Cancel stops waiting');
    await t.page.evaluate(() => { window.__FAKE.ghDeny = true; });
    await t.page.click('#btn-gh-signin');
    ok(await waitText('gh-note', /^The sign-in was cancelled on GitHub\.$/) && /warn/.test(await t.page.getAttribute('#gh-note', 'class')), 'refused on GitHub: said');
    await t.page.evaluate(() => { window.__FAKE.ghDeny = false; window.__FAKE.ghApprove = true; });
    await t.page.click('#btn-gh-signin');
    ok(await waitText('txt-gh', /^Signed in as octo-me \(Octo Me\)\. VastDeck renews the sign-in by itself \(next by .+\) until .+; after that, sign in again\.$/), 'signed in: ' + await t.text('txt-gh'));
    ok(has(await t.activity(), /Signed in to GitHub as octo-me\./) && await t.page.isHidden('#btn-gh-signin') && !(await t.page.isHidden('#btn-gh-renew')) && !(await t.page.isHidden('#btn-gh-signout')),
       'Activity says so; Renew now and Sign out are offered');
    ok(!(await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'))).includes('octo-me'), 'nothing of the sign-in is in the page\'s storage');
    // Check: who, until when, and where the App is installed.
    await t.page.click('#btn-gh-check');
    ok(await waitText('gh-out', /tool server answers with 38 tools/), 'Check: ' + (await ghOut()).join(' | '));
    ok((await ghOut()).includes("GitHub knows this sign-in: it is octo-me's (Octo Me).") && (await ghOut()).includes('Installed on octo-me: 2 repositories (octo-me/one, octo-me/two).'), 'who, and on which repositories');
    await t.page.evaluate(() => { window.__FAKE.ghInstalls = []; });
    await t.page.click('#btn-gh-check');
    ok(await waitText('gh-out', /not installed on any of your repositories yet: press Choose repositories/), 'not installed yet: it says how to choose repositories');
    const before = (await t.fake()).gh.signin.until;
    await t.page.click('#btn-gh-renew');
    ok(await waitText('gh-note', /^Renewed: good until .+, then renewed again by itself\.$/) && (await t.fake()).gh.signin.until > before, 'Renew now');
    // A pasted token as well: the sign-in comes first.
    await t.page.click('#gh-paste summary');
    await t.page.fill('#in-gh-token', 'ghp_' + 'b'.repeat(36)); await t.page.click('#btn-gh-save');
    ok(await waitText('txt-gh-token', /^Saved: a classic token ending in bbbb\. The sign-in comes first while there is one\.$/), 'a pasted token too: the sign-in comes first');
    // Apply: GitHub's tools through VastDeck's relay.
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; }, want);
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).join(' | '));
    f = await t.fake();
    const gh = (f.ow.tools || []).find(x => x.info.id === 'vastdeck-github');
    ok(gh && gh.url === 'http://127.0.0.1:47216/mcp' && gh.key === 'vdr_test_key' && JSON.stringify(f.ow.models['vd-vastdeck-chat'].meta.toolIds) === '["server:mcp:vastdeck-github"]',
       'the chat gets GitHub\'s tools through the relay, signed in');
    // Sign out.
    ok(await dbl(t.page, '#btn-gh-signout') === 'Click again to sign out', 'Sign out asks for a second click');
    ok(await waitText('gh-note', /^Signed out on this PC\. To take VastDeck's access away on GitHub too: Settings → Applications → Authorized GitHub Apps\.$/) &&
       await t.text('txt-gh') === 'Not signed in: the chat uses the pasted token, a classic token ending in bbbb.' && !(await t.page.isHidden('#btn-gh-signin')), 'signed out: the pasted token is used now');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A VastDeck without its GitHub App: no sign-in offered; the pasted token stays.
    const t = await open(browser, {});
    await t.page.evaluate(() => { CAT.github = {}; ghRender(); });
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await t.page.isHidden('#btn-gh-signin') && await t.page.isHidden('#btn-gh-repos'), 'no App: Sign in and Choose repositories are not offered');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    const t = await open(browser, null);
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.click('#gh-paste summary');
    await t.page.fill('#in-gh-token', 'ghp_x'); await t.page.click('#btn-gh-save');
    ok(/work inside the VastDeck app/.test(await t.text('gh-note')), 'outside the app, Save explains');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('X. web search keys: kept by the program, checked, and sent to the chat from there');
  {
    const t = await open(browser, {ow: owSeed()}), {waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    // The keys card is filled once the program has answered.
    await t.page.waitForFunction(() => document.querySelectorAll('#sel-sk option').length > 0 && document.getElementById('txt-sk').textContent, null, {timeout: 4000}).catch(() => {});
    const engines = await t.page.evaluate(() => [...document.querySelectorAll('#sel-sk option')].map(o => o.value));
    ok(JSON.stringify(engines) === '["brave","tavily","kagi","serper","serpapi","exa","searxng"]' && await t.page.inputValue('#sel-sk') === 'brave',
       'the engines that need a key; Brave Search first (Chat settings use DuckDuckGo): ' + engines.join(','));
    ok(await t.text('txt-sk') === 'No Brave Search key saved.' && await t.page.isDisabled('#btn-sk-check') && await t.page.getAttribute('#in-sk-key', 'type') === 'password', 'nothing saved yet');
    await t.page.click('#btn-sk-get');
    await t.page.waitForTimeout(100);
    ok((await t.fake()).opened.includes('https://api-dashboard.search.brave.com/app/keys'), 'Get a key opens Brave\'s API keys page');
    await t.page.fill('#in-sk-key', 'short'); await t.page.click('#btn-sk-save');
    ok(await waitText('sk-note', /That is not a Brave Search key/), 'a key that is not one is refused');
    const key = 'BSAxk29dKq8mZpLwR7tYvN3hJ6cVfG1sW9q';
    await t.page.fill('#in-sk-key', key); await t.page.press('#in-sk-key', 'Enter');
    ok(await waitText('txt-sk', /^Saved: a Brave Search key ending in sW9q\. Keys here: Brave Search\.$/) && await t.page.inputValue('#in-sk-key') === '', 'saved; only its last 4 shown: ' + await t.text('txt-sk'));
    ok(!(await t.page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('\n'))).includes('BSAxk29'), 'the key is never in the page\'s storage');
    await t.page.click('#btn-sk-check');
    ok(await waitText('sk-note', /^Brave Search takes it: 1 result for a test search\.$/), 'Check: one test search');
    await t.page.evaluate(() => { window.__FAKE.skBad = true; });
    await t.page.click('#btn-sk-check');
    ok(await waitText('sk-note', /does not take this key \(401\)/), 'a key the engine refuses: said');
    await t.page.evaluate(() => { window.__FAKE.skBad = false; });
    // SearXNG: an address, shown by its host only.
    await t.page.selectOption('#sel-sk', 'searxng');
    ok(await t.page.getAttribute('#in-sk-key', 'type') === 'text' && await t.text('btn-sk-get') === 'How to run one', 'SearXNG takes an address');
    await t.page.fill('#in-sk-key', 'search.example.com'); await t.page.click('#btn-sk-save');
    ok(await waitText('sk-note', /not the address of a SearXNG/), 'an address without http is refused');
    await t.page.fill('#in-sk-key', 'https://me:pw@search.example.com/search'); await t.page.click('#btn-sk-save');
    ok(await waitText('txt-sk', /^Saved: your SearXNG at search\.example\.com\. Keys here: Brave Search, SearXNG \(your own\)\.$/), 'shown by its host only: ' + await t.text('txt-sk'));
    // Apply with Brave Search in Chat settings: the key goes from the program to Open WebUI.
    await t.page.selectOption('#ps-admin-sel', 'private');
    await t.page.check('#ps-admin-f-web');
    await t.page.selectOption('#ps-admin-f-engine', 'brave');
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; }, want);
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).join(' | '));
    let f = await t.fake();
    ok(f.ow.web.WEB_SEARCH_ENGINE === 'brave' && f.ow.web.BRAVE_SEARCH_API_KEY === key && (await out()).includes('Web search with Brave Search: its key went from VastDeck to Open WebUI.'),
       'Open WebUI searches with Brave Search, with the key from VastDeck');
    ok(JSON.stringify(calls(f, 'webui_search').map(c => Object.keys(c[1]).sort())) === '[["engine","port","token"]]' && !JSON.stringify(calls(f, 'webui_call')).includes('BSAxk29'),
       'the page sent only the engine: the key never went through it');
    // An engine with no key here.
    await t.page.selectOption('#ps-admin-f-engine', 'tavily');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && (await out()).includes('Web search uses Tavily, but VastDeck has no key for it: add it under Keys for the chat, then apply again.'), 'no key for the engine: said');
    // Removed.
    await t.page.selectOption('#sel-sk', 'brave');
    ok(await dbl(t.page, '#btn-sk-remove') === 'Click again to remove it', 'Remove asks for a second click');
    ok(await waitText('txt-sk', /^No Brave Search key saved\. Keys here: SearXNG \(your own\)\.$/), 'removed');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('Y. context compaction: where, how much is kept, and which model sums up');
  {
    const t = await open(browser, {ow: owSeed()}), {P, waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await t.page.isChecked('#ps-chat-f-compact') && await t.page.inputValue('#ps-chat-f-compactAt') === '75' && await t.page.inputValue('#ps-chat-f-keep') === '40' &&
       await t.page.inputValue('#ps-chat-f-compactModel') === '', 'on by default: at 75% of the context, keeping 40%, summed up by the chat model itself');
    const num = await t.page.evaluate(() => psCtxOf(psUsed('chat'))), thr = Math.round(num * 0.75);
    ok((await t.text('ps-chat-now')).includes(', compacting at ' + await t.page.evaluate(n => kOf(n), thr) + '.'), 'the summary line says where: ' + await t.text('ps-chat-now'));
    const want = await t.page.evaluate(() => plan.id), base = want.includes(':') ? want : want + ':latest';
    await t.page.evaluate(b => { window.__FAKE.ow.list = [b, 'qwen3:1.7b']; }, base);
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).join(' | '));
    let f = await t.fake(), cfg = f.ow.chatcfg, m = f.ow.models['vd-vastdeck-chat'];
    ok(m.params.compact_token_threshold === thr, 'the chat model compacts at 75% of its context: ' + m.params.compact_token_threshold + ' of ' + num);
    ok(cfg.ENABLE_CONTEXT_COMPACTION === true && cfg.CONTEXT_COMPACTION_MODEL === '' && cfg.CONTEXT_COMPACTION_RETENTION_PERCENTAGE === 40 && cfg.CONTEXT_COMPACTION_TOKEN_CAP === Math.max(80000, thr),
       'compaction on in Open WebUI, the cap raised to the threshold so it is not cut lower: ' + JSON.stringify(cfg).slice(0, 200));
    ok(cfg.TOOL_SEARCH_DECISIONS_API_KEY === 'sk-owui-secret-1234' && !JSON.stringify(calls(f, 'webui_call')).includes('sk-owui-secret') && !JSON.stringify(calls(f, 'webui_compaction')).includes('sk-owui'),
       'the rest of the chat settings stays as it was; their keys never came to the page');
    ok((await out()).some(l => /^Context compaction on: chats compact at .+ of .+, keeping 40% as it was, summed up by the chat model itself\.$/.test(l)), 'and says so');
    // The models Open WebUI listed are offered to sum up.
    const opts = await t.page.evaluate(() => [...document.querySelectorAll('#ps-chat-f-compactModel option')].map(o => o.value));
    ok(JSON.stringify(opts) === JSON.stringify(['', 'vastdeck-helper:latest', base, 'qwen3:1.7b']), 'the models Open WebUI listed are offered: ' + opts.join(','));
    await t.page.selectOption('#ps-chat-f-compactModel', 'qwen3:1.7b');
    ok(/qwen3:1\.7b then gets the whole chat up to that point in one message: its context must hold about/.test(await t.text('ps-chat-now')), 'another model: what it needs is said');
    await t.page.selectOption('#ps-chat-f-compactAt', '60');
    await t.page.selectOption('#ps-chat-f-keep', '30');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied again');
    f = await t.fake(); cfg = f.ow.chatcfg; m = f.ow.models['vd-vastdeck-chat'];
    ok(cfg.CONTEXT_COMPACTION_MODEL === 'qwen3:1.7b' && cfg.CONTEXT_COMPACTION_RETENTION_PERCENTAGE === 30 && m.params.compact_token_threshold === Math.round(num * 0.6), 'another model, 60% and 30%');
    // A model no longer listed: kept in the preset, and Open WebUI falls back to the chat model.
    await t.page.evaluate(b => { window.__FAKE.ow.list = [b]; }, base);
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./) && (await out()).includes('Open WebUI does not list qwen3:1.7b right now, so each chat\'s own model sums up until it does.'), 'a model not listed: said');
    ok(await t.page.inputValue('#ps-chat-f-compactModel') === 'qwen3:1.7b' && /not listed by Open WebUI at the last Apply/.test(await t.page.evaluate(() => document.querySelector('#ps-chat-f-compactModel').selectedOptions[0].textContent)),
       'still chosen in the preset, marked as not listed');
    // Off.
    await t.page.uncheck('#ps-chat-f-compact');
    ok(!/compacting at/.test(await t.text('ps-chat-now')), 'off: the summary line drops it');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied with compaction off');
    f = await t.fake();
    ok(f.ow.chatcfg.ENABLE_CONTEXT_COMPACTION === false && !('compact_token_threshold' in f.ow.models['vd-vastdeck-chat'].params) && (await out()).includes('Context compaction off.'),
       'off in Open WebUI, and the chat model has no threshold');
    ok((await P()).edits.chat.default.compact === false, 'kept as a change to the built-in preset');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // A user account: the chat model gets its threshold; the whole chat's settings need an admin.
    const t = await open(browser, {ow: owSeed()}), {waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.fill('#ps-ow-email', 'kid@example.com'); await t.page.fill('#ps-ow-pass', 'kid-pass-1');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done/) && (await out()).includes('Context compaction skipped: it is set with an admin account.') && !calls(await t.fake(), 'webui_compaction').length,
       'a user account: compaction settings skipped');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('Z. no Manual tab: fixes and safety rules on the Log tab, the Open WebUI how-to in Presets');
  {
    const t = await open(browser, {os: 'windows'}, {'vd.guide.done': {a1: true}, 'vd.guide.view': 'session', 'vd.guide.pub': 'ssh-ed25519 AAAA x', 'vd.guide.web': 'chat.example.com'},
                         {permissions: ['clipboard-read', 'clipboard-write']});
    await t.page.waitForTimeout(200);
    const tabs = await t.page.evaluate(() => [...document.querySelectorAll('.tabs button')].map(b => b.dataset.tab));
    ok(JSON.stringify(tabs) === '["deck","presets","log"]' && !(await t.page.locator('#tab-manual').count()), 'three tabs: Deck, Presets, Log');
    ok(await t.page.evaluate(() => ['vd.guide.done', 'vd.guide.view', 'vd.guide.pub', 'vd.guide.web'].every(k => localStorage.getItem(k) === null)), 'what the old Manual tab kept is cleared');
    await t.page.click('[data-tab="log"]');
    const fixes = await t.page.locator('#fixes .fix').allInnerTexts();
    ok(fixes.length === 18 && (await t.page.locator('#rules li').count()) === 5, 'the fixes and the safety rules are on the Log tab: ' + fixes.length);
    ok(!/step [A-D]\d|part [A-D]\b|Manual tab/.test(fixes.join('\n')), 'no fix points at the old guide');
    ok(fixes.some(f => /ssh : The term 'ssh' is not recognized/.test(f) && /Press Install OpenSSH on the Deck/.test(f)), 'Windows gets its own fixes');
    await t.page.fill('#in-fix', 'does not support tools');
    const fx = await t.page.locator('#fixes .fix').allInnerTexts();
    ok(fx.length === 1 && /Update Ollama/.test(fx[0]) && /Tool calling: Legacy/.test(fx[0]), 'the search finds a fix, in Deck and Presets words: ' + fx[0]);
    await t.page.fill('#in-fix', 'tmux');
    ok(JSON.stringify(await t.page.locator('#fixes .fix code').allInnerTexts()) === '["touch ~/.no_auto_tmux"]', 'a command in a fix shows as code');
    await t.page.fill('#in-fix', 'nothing like this');
    ok(/No fix listed for that/.test(await t.text('fixes')), 'nothing found: says what to do instead');
    // The Open WebUI how-to, for Windows.
    await t.page.click('[data-tab="presets"]');
    await t.page.click('.tabs button[data-tab="deck"]');
    await t.page.click('#ps-owui-how summary');
    const pres = await t.page.locator('#ps-owui-steps pre').allInnerTexts();
    ok(pres.length === 3 && pres[0] === 'winget install --id=astral-sh.uv -e' && pres[1] === 'uv tool install --python 3.11 open-webui\nuv tool update-shell' &&
       pres[2].startsWith('$dir = "$HOME\\open-webui"') && pres[2].endsWith('open-webui serve --host 127.0.0.1 --port 3000'), 'the Windows commands: ' + JSON.stringify(pres));
    ok(await t.page.inputValue('#ps-ow-port') === '3000' && /port 3000 above/.test(await t.text('ps-owui-steps')), 'it starts on port 3000, which is the port to apply to');
    await t.page.locator('#ps-owui-steps button').nth(1).click();
    await t.page.waitForTimeout(100);
    ok(await t.page.evaluate(() => navigator.clipboard.readText()) === pres[1], 'each block can be copied');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // On a Mac the commands are a Terminal's; a phone gets no how-to.
    const t = await open(browser, {os: 'macos'});
    await t.page.click('[data-tab="presets"]');
    await t.page.click('.tabs button[data-tab="deck"]');
    await t.page.click('#ps-owui-how summary');
    const pres = await t.page.locator('#ps-owui-steps pre').allInnerTexts();
    ok(pres[0] === 'curl -LsSf https://astral.sh/uv/install.sh | sh' && pres[2] === 'mkdir -p ~/open-webui && cd ~/open-webui\nDATA_DIR=~/open-webui open-webui serve --host 127.0.0.1 --port 3000', 'macOS: ' + JSON.stringify(pres));
    await t.ctx.close();
    const ph = await open(browser, {os: 'android', edition: 'Android module'});
    await ph.page.click('[data-tab="presets"]');
    ok(await ph.page.locator('#ps-owui-how').isHidden(), 'a phone gets no Open WebUI how-to');
    ok(ph.errors.length === 0, 'no page errors ' + ph.errors.join(' | '));
    await ph.ctx.close();
  }

  console.log('AB. more than one instance: rent another, list, switch, stop, destroy, close');
  {
    // Following #95 (rented by VastDeck); #70 is someone's other work on the same account.
    const inst = {id: 95, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    const other = {id: 70, label: "training", status: "running", intended: "running", msg: "", gpu: "H100", dph: 2.0, start: 1765000000, addrs: []};
    const t = await open(browser, { instances: [inst, other], offersStrict: [offer], statusSeq: {9001: [{status: "running", msg: "ok", addrs}]} },
      {'vd.conn': {id: 95, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", sshOk: "ssh4.vast.ai:12345", dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForFunction(() => document.querySelectorAll('#acct .offer').length === 1, null, {timeout: 5000});
    ok((await t.fake()).guard === true, 'closing asks while #95 bills');
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    ok(!has(await t.activity(), /already have instance|failed/), 'Find offers works while instances are there');
    ok(/^Instances #95 and #70 keep running and billing next to a new one\. Card 5 lists your instances/.test(await t.text('txt-offers')), 'and says the ones there keep billing: ' + await t.text('txt-offers'));
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok((await t.conn()).id === 9001 && (await t.conn()).label === 'vastdeck', 'the new instance is followed');
    ok(has(await t.activity(), /^Instance #95 keeps running and billing\. It is listed under Also on your Vast account, with Use to switch back to it\./), 'the one before keeps running, and where it is');
    const rows = () => t.page.evaluate(() => [...document.querySelectorAll('#acct .offer')].map(r => r.innerText.replace(/\s+/g, ' ')));
    let r = await rows();
    ok(r.length === 2 && r.every(x => /Use Stop Destroy$/.test(x)) && r.some(x => /^#95 · RTX 5090 running · \$0\.600\/hr, billing · label: vastdeck/.test(x)), 'both others listed, with Use, Stop and Destroy: ' + r.join(' | '));
    ok(/^\$12\.50 · about 3\.9 h at \$3\.210\/hr for 3 running instances$/.test(await t.text('i-credit')), 'the credit counts every running instance: ' + await t.text('i-credit'));
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    ok(/^Instances #9001 and #95 are still running and cost \$1\.210 an hour together\. They keep billing/.test(await t.text('quit-txt')), 'closing names VastDeck\'s instances, not the other work: ' + await t.text('quit-txt'));
    ok(await t.text('quit-destroy') === 'Destroy them and quit' && await t.text('quit-leave') === 'Quit, leave them running', 'and asks about them all');
    await t.page.click('#quit-stay');
    // Stop #95 where it is, during a job on the followed instance.
    await t.page.evaluate(() => { window.__FAKE.prepHang = true; });
    await t.page.click('#btn-i-prep'); await t.page.waitForFunction(() => !document.getElementById('btn-cancel').hidden, null, {timeout: 4000});
    await dbl(t.page, '#acct .offer:first-child .acts button:nth-child(2)');
    await t.page.waitForFunction(() => /exited|stopping/.test(document.querySelector('#acct .offer').innerText), null, {timeout: 4000}).catch(() => {});
    ok(calls(await t.fake(), 'vast_set_state').some(c => c[1].id === 95 && c[1].state === 'stopped') && !calls(await t.fake(), 'vast_set_state').some(c => c[1].id !== 95),
       'Stop acts on #95 only, even while a job runs');
    r = await rows();
    ok(/^#95 .* (stopping|exited) · \$0\.600\/hr · label: vastdeck Use Start Destroy$/.test(r[0]), 'shown stopped, with Start: ' + r[0]);
    await t.page.click('#btn-cancel'); await t.idle();
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    ok(/^Instance #9001 is still running and costs \$0\.610 an hour\./.test(await t.text('quit-txt')) && await t.text('quit-destroy') === 'Destroy it and quit', 'then only #9001 bills');
    await t.page.click('#quit-stay');
    // Destroy the other work's instance from its row.
    await dbl(t.page, '#acct .offer:nth-child(2) .acts button:nth-child(3)');
    await t.page.waitForFunction(() => document.querySelectorAll('#acct .offer').length === 1, null, {timeout: 4000});
    ok(calls(await t.fake(), 'vast_destroy').map(c => c[1].id).join() === '70' && !(await t.fake()).instances.some(i => i.id === 70), 'Destroy takes #70 off the account');
    // Switch back to #95: #9001 keeps running, and is listed.
    await t.page.locator('#acct .offer', {hasText: '#95'}).locator('button', {hasText: 'Use'}).click(); await t.idle();
    ok((await t.conn()).id === 95 && has(await t.activity(), /Now following instance #95\. Instance #9001 keeps running and billing; it is listed under Also on your Vast account\./), 'Use switches; the one before stays listed');
    r = await rows();
    ok(r.length === 1 && /^#9001 · RTX 5090 running · \$0\.610\/hr, billing · label: vastdeck Use Stop Destroy$/.test(r[0]), 'listed: ' + r.join(' | '));
    ok((await t.fake()).guard === true, 'closing still asks: #9001 bills, though the followed #95 is stopped');
    // Closing: "Stop them and quit" stops what bills.
    await t.page.evaluate(() => window.__FAKE.emit('vd-close-asked', null));
    await t.page.click('#quit-stop');
    await t.page.waitForFunction(() => window.__FAKE.quit === 1, null, {timeout: 5000});
    ok(calls(await t.fake(), 'vast_set_state').some(c => c[1].id === 9001 && c[1].state === 'stopped'), 'and quits after stopping #9001');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AC. rental types: on demand, interruptible with a bid, reserved with a prepayment');
  {
    const rentOffer = Object.assign({}, offer, {dph_total: 0.5, discount_max: 0.4});
    let t = await open(browser, { offersStrict: [rentOffer], statusSeq: {9001: [{status: "running", msg: "ok", addrs}]} });
    ok(await t.page.locator('#o-bid-w').isHidden() && await t.page.locator('#o-term-w').isHidden() && await t.page.locator('#txt-rent').isHidden(), 'on demand by default, no bid or term shown');
    // Interruptible, 25% over the lowest bid.
    await t.page.selectOption('#o-rent', 'bid'); await t.page.selectOption('#o-bid', '25');
    ok(await t.page.locator('#o-bid-w').isVisible() && /^Interruptible: you bid for the machine/.test(await t.text('txt-rent')), 'the bid choice and what interruptible means');
    ok(/Interruptible, bidding 25% over the lowest bid\./.test(await t.text('txt-want')), 'card 4 says what is looked for: ' + await t.text('txt-want'));
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    let f = calls(await t.fake(), 'vast_search')[0][1].filter;
    ok(f.rent === 'bid' && f.bid === 25, 'the search asks for bid offers');
    let row = await t.page.locator('#offers .offer').first().innerText();
    ok(/RTX PRO 6000 · bid \$0\.625\/hr/.test(row) && /Interruptible/.test(row) && /lowest bid now \$0\.500\/hr/.test(row), 'the offer shows the bid and the lowest bid: ' + row.replace(/\s+/g, ' '));
    let armed = await dbl(t.page, '#offers .offer button');
    ok(armed === 'Click again: bid $0.625/hr', 'the Rent button names the bid: ' + armed);
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok(calls(await t.fake(), 'vast_create')[0][1].price === 0.625, 'rented with that bid');
    ok((await t.conn()).bid === true && /^\$0\.6\d\d\/hr · interruptible/.test(await t.text('i-cost')), 'shown as interruptible: ' + await t.text('i-cost'));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Reserved for 3 months: rented on demand, then the prepayment.
    t = await open(browser, { offersStrict: [rentOffer, Object.assign({}, offer, {id: 557, dph_total: 0.45, discount_max: 0})], credit: 1000,
      statusSeq: {9001: [{status: "running", msg: "ok", addrs}]} });
    await t.page.selectOption('#o-rent', 'reserved'); await t.page.selectOption('#o-term', '3');
    ok(await t.page.locator('#o-term-w').isVisible() && /^Reserved: VastDeck rents on demand, then prepays 3 months/.test(await t.text('txt-rent')), 'the term choice and what reserved means');
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    f = calls(await t.fake(), 'vast_search')[0][1].filter;
    ok(f.rent === 'reserved' && f.term === 3, 'the search asks for a 3-month reservation');
    ok((await t.page.locator('#offers .offer').count()) === 1, 'a machine without a reserved discount is left out');
    row = (await t.page.locator('#offers .offer').first().innerText()).replace(/\s+/g, ' ');
    ok(/RTX PRO 6000 · \$0\.350\/hr reserved/.test(row) && /about 30% off/.test(row) && /on demand \$0\.500\/hr, prepay about \$766\.50 for 3 months/.test(row), 'the reserved price, the discount and the prepayment: ' + row);
    armed = await dbl(t.page, '#offers .offer button');
    ok(armed === 'Click again: prepays $766.50', 'the Rent button names the prepayment: ' + armed);
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    let fk = await t.fake();
    ok(calls(fk, 'vast_create')[0][1].price == null, 'rented on demand');
    ok(JSON.stringify(calls(fk, 'vast_prepay').map(c => c[1])) === '[{"id":9001,"amount":766.5}]', 'then prepaid once: ' + JSON.stringify(calls(fk, 'vast_prepay')));
    ok(has(await t.activity(), /^Instance #9001 is reserved: \$766\.50 prepaid, for 2\.98 months at 30% off \(Vast's figures\)\./), 'Vast\'s figures reported');
    ok(/· reserved at 30% off/.test(await t.text('i-cost')), 'shown as reserved: ' + await t.text('i-cost'));
    ok(await t.page.evaluate(() => { const b = document.getElementById('btn-i-destroy'); b.click(); const a = b.textContent; b.click(); return a; }) === 'Click again: fee for ending early',
       'Destroy warns of the early-end fee');
    await t.page.waitForTimeout(300); await t.idle();
    ok(calls(await t.fake(), 'vast_destroy').length === 1 && !(await t.page.evaluate(() => localStorage.getItem('vd.reserved') || '')).includes('9001'), 'destroyed, and the reservation record dropped');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Not enough credit: nothing is rented. A prepayment refused: the instance stays on demand.
    t = await open(browser, { offersStrict: [rentOffer], credit: 100 }, {'vd.opt': {rent: 'reserved', term: 1}});
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button'); await t.page.waitForTimeout(300); await t.idle();
    ok(has(await t.activity(), /Your Vast credit \(\$100\.00\) does not cover the prepayment for 1 month \(about \$292\.00\)/) && calls(await t.fake(), 'vast_create').length === 0, 'too little credit: nothing rented');
    await t.ctx.close();
    t = await open(browser, { offersStrict: [rentOffer], credit: 500, prepayError: 'Vast.ai did not take the prepayment: no discount available', statusSeq: {9001: [{status: "running", msg: "ok", addrs}]} },
      {'vd.opt': {rent: 'reserved', term: 1}});
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    ok(has(await t.activity(), /^The prepayment did not go through \(Vast\.ai did not take the prepayment: no discount available\)\. Instance #9001 runs on demand at \$0\.500\/hr/), 'a refused prepayment is explained, and the launch goes on');
    ok(!/reserved/.test(await t.text('i-cost')) && !(await t.page.evaluate(() => localStorage.getItem('vd.reserved') || '')).includes('9001'), 'not shown as reserved');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AD. like Vast\'s search: Options fold to one line, every filter and order, offer details');
  {
    const rich = Object.assign({}, offer, {host_id: 1234, machine_id: 5678, total_flops: 104.8, flops_per_dph: 74.2, compute_cap: 12, driver: "570.86.05", cuda: 12.8,
      pci_gen: 5, gpu_lanes: 16, pcie_bw: 53.2, nvlink_bw: 0, mobo: "ROMED8-2T", cpu_name: "AMD EPYC 7543 32-Core Processor", cpu_cores: 16, cpu_cores_all: 64,
      cpu_ghz: 3.7, cpu_arch: "amd64", avx: true, ram_gb: 128, disk_name: "Samsung SSD 990", disk_bw: 5821, disk_space: 200, inet_up: 820, down_cost: 0.002,
      up_cost: 0.003, dph_base: 1.4, storage_dph: 0.0121, storage_cost: 0.15, discount_max: 0.4, max_days: 120, static_ip: true, gpu_frac: 1, vram_gb: 96, mem_bw: 1792,
      dlperf: 210.5, dlperf_per_dph: 149.1, datacenter: true});
    let t = await open(browser, { offersStrict: [rich] });
    ok(await t.page.locator('#o-box').evaluate(d => d.open) && await t.page.locator('#o-sum').isHidden(), 'Options open at first');
    await t.page.click('#o-box > summary .olab');
    ok(!(await t.page.locator('#o-box').evaluate(d => d.open)) && await t.page.locator('.opts').isHidden(), 'folded');
    const sum = await t.text('o-sum');
    ok(/^1 GPU · context \d+K · \d+ GB disk · on demand · cheapest first · ≥ 200 Mbps · ≥ 98% reliable$/.test(sum), 'one line says what is set: ' + sum);
    // The fold is kept when its toggle event comes, a moment after the click.
    await t.page.waitForFunction(() => localStorage.getItem('vd.optOpen') === 'false', null, {timeout: 8000}).catch(() => {});
    await t.page.reload();
    // Wait for the page to be wired (the orders filled, the summary written) before looking.
    await t.page.waitForFunction(() => document.getElementById('o-sort').options.length > 0 && document.getElementById('o-sum').textContent, null, {timeout: 8000}).catch(() => {});
    ok(!(await t.page.locator('#o-box').evaluate(d => d.open)), 'and stays folded the next time');
    await t.page.click('#o-box > summary .olab');
    ok(await t.page.locator('#o-box').evaluate(d => d.open), 'opens again');
    // The reset link in the header resets without folding.
    await t.page.selectOption('#o-sort', 'flops'); await t.page.click('#btn-opt-reset');
    ok(await t.page.locator('#o-box').evaluate(d => d.open) && await t.page.inputValue('#o-sort') === 'price', 'reset works and leaves it open');
    ok(JSON.stringify(await t.page.locator('#o-sort option').evaluateAll(os => os.map(o => o.value))) ===
       '["price","down","up","reliability","dlperf","value","flops","flopsValue","duration"]', 'every order Vast has');
    // The filters that were missing.
    await t.page.click('#o-more > summary');
    for(const g of ['Machine', 'Price', 'GPU', 'Host']) await t.page.click('#o-more details.sub[data-grp="' + g + '"] > summary');
    await t.page.check('#f-wholeMachine'); await t.page.check('#f-noDisplay'); await t.page.check('#f-avx');
    await t.page.fill('#f-cpuArch', 'aarch64'); await t.page.press('#f-cpuArch', 'Enter');
    await t.page.fill('#f-minComputeCap', '8.9'); await t.page.press('#f-minComputeCap', 'Enter');
    await t.page.fill('#f-minPciGen', '4'); await t.page.press('#f-minPciGen', 'Enter');
    await t.page.fill('#f-maxStorageCost', '0.2'); await t.page.press('#f-maxStorageCost', 'Enter');
    await t.page.fill('#f-cpuArch', 'sparc'); await t.page.press('#f-cpuArch', 'Enter');
    ok((await t.page.locator('#toast').innerText()).includes('amd64 (x86-64) or arm64') && await t.page.inputValue('#f-cpuArch') === 'arm64', 'a CPU architecture is checked; aarch64 means arm64');
    ok((await t.text('o-more-n')) === '(7 on)', 'all counted: ' + await t.text('o-more-n'));
    await t.page.click('#btn-offers'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    const f = calls(await t.fake(), 'vast_search')[0][1].filter;
    ok(f.wholeMachine === true && f.noDisplay === true && f.avx === true && f.cpuArch === 'arm64' && f.minComputeCap === 8.9 && f.minPciGen === 4 && f.maxStorageCost === 0.2,
       'they reach the search: ' + JSON.stringify(f));
    // An offer stays one short row; Details shows what Vast's card shows.
    const det = t.page.locator('#offers .offer details.odet').first();
    ok(!(await det.evaluate(d => d.open)), 'details folded');
    await det.locator('summary').click();
    const kv = (await det.locator('.okv').innerText()).replace(/\t/g, ' ').split('\n').filter(Boolean);
    const want = ['Host', 'host 1234 · machine 5678 · Secure Cloud (datacenter) · static IP · whole machine', 'GPU', 'RTX PRO 6000 · 96 GB each at 1792 GB/s · 104.8 TFLOPS · compute 12.0',
      'PCIe', 'gen 5 · 16 lanes · 53.2 GB/s', 'CPU', 'AMD EPYC 7543 32-Core Processor · 16 of 64 cores · 3.7 GHz · amd64 · AVX', 'Disk', 'Samsung SSD 990 · 5821 MB/s · 200 GB free',
      'Data cost', '$2.00/TB down · $3.00/TB up', 'Price', 'GPU $1.400/hr · disk $0.0121/hr · disk $0.150/GB a month · reserved up to 40% off', 'Rentable', 'for 120 more days'];
    const joined = kv.join(' | ');
    ok(want.every(w => kv.includes(w)), 'the details: ' + joined);
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AE. a reserved rental: reserve the followed instance, prepay more, read its deposit; fix it in place');
  {
    // Following #95, rented on demand at $0.60/hr, on a host that gives up to 40% off.
    const inst = {id: 95, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]], discount_max: 0.4};
    let t = await open(browser, { instances: [inst], credit: 1000 },
      {'vd.conn': {id: 95, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", sshOk: "ssh4.vast.ai:12345", dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForFunction(() => !document.getElementById('rsv').hidden, null, {timeout: 5000});
    ok(await t.page.locator('#i-rsv-row').isHidden() && !(await t.page.locator('#rsv').evaluate(d => d.open)) && !(await t.page.locator('#fix').evaluate(d => d.open)),
       'on demand: no Reserved line; Reserve and Fix are folded lines');
    await t.page.click('#rsv > summary');
    ok(await t.text('btn-rsv') === 'Reserve' && await t.text('txt-rsv') === 'about $350.40', '1 month: the price for that long, less half the host\'s 40%: ' + await t.text('txt-rsv'));
    await t.page.selectOption('#sel-rsv', '3');
    ok(await t.text('txt-rsv') === 'about $919.80', '3 months, less 30%: ' + await t.text('txt-rsv'));
    const armed = await dbl(t.page, '#btn-rsv');
    ok(armed === 'Click again: prepays $919.80', 'the button names the amount: ' + armed);
    await t.page.waitForTimeout(300); await t.idle();
    ok(JSON.stringify(calls(await t.fake(), 'vast_prepay').map(c => c[1])) === '[{"id":95,"amount":919.8}]', 'prepaid once to #95');
    ok(has(await t.activity(), /^Instance #95 is reserved: \$919\.80 prepaid, for 2\.98 months at 30% off \(Vast's figures\)\./), 'Vast\'s figures reported');
    await t.page.waitForFunction(() => !document.getElementById('i-rsv-row').hidden, null, {timeout: 4000}).catch(() => {});
    ok(await t.text('i-rsv') === '$919.80 back if destroyed now · term 3.0 months' && await t.text('rsv-n') === '(reserved)', 'the deposit as Vast reports it: ' + await t.text('i-rsv'));
    ok(await t.text('btn-rsv') === 'Prepay more' && await t.text('txt-rsv') === 'about $1314.00 more', 'more is counted at the price now, no second discount: ' + await t.text('txt-rsv'));
    // Too little credit for more: nothing sent.
    await t.page.evaluate(() => { window.__FAKE.credit = 50; });
    await dbl(t.page, '#btn-rsv'); await t.page.waitForTimeout(300); await t.idle();
    ok(calls(await t.fake(), 'vast_prepay').length === 1 && has(await t.activity(), /Your Vast credit \(\$50\.00\) does not cover \$1314\.00/), 'too little credit: nothing prepaid');
    // Fix in place: the log, then a restart that reconnects.
    await t.page.click('#fix > summary');
    await t.page.click('#btn-fix-log'); await t.idle();
    ok(/^Starting Ollama\.\.\.\nOllama is listening on 127\.0\.0\.1:11434\n\(tail 200\)$/.test(await t.page.locator('#fix-log').innerText()), 'the last 200 lines of its log, without SSH');
    await dbl(t.page, '#btn-fix-restart');
    await t.page.waitForFunction(() => (window.__FAKE.restarts || []).length === 1 && window.__FAKE.tunnelUp, null, {timeout: 8000}).catch(() => {});
    await t.idle(8000);
    ok(JSON.stringify((await t.fake()).restarts) === '[[95,false]]' && has(await t.activity(), /^Instance #95 is restarting\. VastDeck reconnects when it runs again\./), 'restarted in place');
    ok((await t.fake()).tunnelUp === true && (await t.conn()).id === 95, 'and reconnected');
    ok(await t.page.evaluate(() => { const b = document.getElementById('btn-fix-fresh'); b.click(); const a = b.textContent; b.click(); return a; }) === 'Click again: models go', 'Start fresh warns that models go');
    await t.page.waitForFunction(() => (window.__FAKE.restarts || []).length === 2, null, {timeout: 8000}).catch(() => {});
    await t.idle(8000);
    ok(JSON.stringify((await t.fake()).restarts[1]) === '[95,true]' && has(await t.activity(), /is being made fresh from its image\. Its downloaded models are gone/), 'made fresh in place');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
    // An interruptible instance cannot be reserved.
    t = await open(browser, { instances: [Object.assign({}, inst, {bid: true})] },
      {'vd.conn': {id: 95, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", dph: 0.6, bid: true, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForFunction(() => !document.getElementById('rsv').hidden, null, {timeout: 5000});
    ok(await t.page.isDisabled('#btn-rsv') && await t.text('txt-rsv') === 'An interruptible instance cannot be reserved.', 'interruptible: Reserve is off, and says why');
    await t.ctx.close();
  }

  console.log('AF. the Lite advice, per system: a Mac runs Full on less');
  {
    const banner = async scen => {
      const t = await open(browser, scen);
      await t.page.waitForTimeout(400);
      const b = await t.page.locator('#advisory-slot .banner span').first().innerText().catch(() => '');
      const errs = t.errors.length; await t.ctx.close();
      return errs ? 'page errors' : b;
    };
    ok(await banner({os: 'windows', edition: 'Full', specs: {cores: 4, ram_gb: 8, os: 'windows', arch: 'x86_64'}}) ===
       'This PC (4 CPU threads, 8 GB RAM) runs VastDeck Lite more smoothly; Full is made for 6+ CPU threads and 16+ GB RAM.', 'a weak Windows PC: Lite suggested, saying what is low');
    ok(await banner({os: 'windows', edition: 'Full', specs: {cores: 4, ram_gb: 32, os: 'windows', arch: 'x86_64'}}) ===
       'This PC (4 CPU threads) runs VastDeck Lite more smoothly; Full is made for 6+ CPU threads and 16+ GB RAM.', 'plenty of RAM but few threads: only the threads named');
    ok(await banner({os: 'windows', edition: 'Full', specs: {cores: 8, ram_gb: 16, os: 'windows', arch: 'x86_64'}}) === '', 'a Windows PC that meets them: nothing');
    ok(await banner({os: 'linux', edition: 'Full', specs: {cores: 4, ram_gb: 8, os: 'linux', arch: 'x86_64'}}) !== '', 'Linux as Windows');
    ok(await banner({os: 'macos', edition: 'Full', specs: {cores: 8, ram_gb: 8, os: 'macos', arch: 'aarch64'}}) === '', 'an 8 GB Apple silicon Mac: nothing (Full runs well there)');
    ok(await banner({os: 'macos', edition: 'Full', specs: {cores: 2, ram_gb: 8, os: 'macos', arch: 'x86_64'}}) ===
       'This Mac (2 CPU threads) runs VastDeck Lite more smoothly; Full is made for 4+ CPU threads and 8+ GB RAM.', 'a 2-thread Intel Mac: Lite suggested');
    ok(await banner({os: 'windows', edition: 'Lite', specs: {cores: 2, ram_gb: 4, os: 'windows', arch: 'x86_64'}}) === '', 'Lite itself: never');
    const t = await open(browser, {});
    const sc = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../catalog.json'), 'utf8')).specCheck; delete sc.note;
    ok(JSON.stringify(sc) === JSON.stringify(await t.page.evaluate(() => CAT.specCheck)), 'catalog.json and the app have the same thresholds');
    await t.ctx.close();
  }

  console.log('AG. the reservation calculator: hours, the term and the discount, before renting and for the followed instance');
  {
    const kv = async sel => (await t.page.locator(sel + ' .calc-out').innerText()).replace(/\t/g, ' ').split('\n').filter(Boolean).join(' | ');
    const setv = async (sel, v) => { await t.page.fill(sel, String(v)); await t.page.dispatchEvent(sel, 'input'); };
    let t = await open(browser, {});
    ok(await t.page.locator('#calc-opt').isHidden(), 'on demand: no calculator');
    await t.page.selectOption('#o-rent', 'reserved');
    ok(await t.page.locator('#calc-opt').isVisible() && !(await t.page.locator('#calc-opt').evaluate(d => d.open)), 'Reserved: a folded "Work out a reservation"');
    await t.page.click('#calc-opt > summary');
    const f = '#calc-opt-body input';
    ok(Number(await t.page.locator(f).nth(0).inputValue()) > 0 && await t.page.locator(f).nth(1).inputValue() === '40' && await t.page.locator(f).nth(2).inputValue() === '24' &&
       await t.page.locator('#calc-opt-body select').inputValue() === '1', 'starts from the GPU\'s price now, 40%, the term chosen, 24 h a day');
    await setv(f + ' >> nth=0', 0.5); await t.page.selectOption('#calc-opt-body select', '6');
    ok(await kv('#calc-opt-body') === 'Reserved | $0.300/hr, 40% off | Prepay | $1314.00 for 4380 running hours | Lasts | about 6 months, kept running | On demand | $2190.00 for the same hours: reserving saves $876.00',
       'kept running for 6 months: ' + await kv('#calc-opt-body'));
    await setv(f + ' >> nth=2', 8);
    ok(/Lasts \| about 548 days at 8 h a day/.test(await kv('#calc-opt-body')), 'off 16 h a day: the deposit lasts longer: ' + await kv('#calc-opt-body'));
    await t.page.selectOption('#o-term', '3');
    ok(await t.page.locator('#calc-opt-body select').inputValue() === '6' && await t.page.locator(f).nth(0).inputValue() === '0.5', 'what was typed stays when the options change');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
    // Card 5: from the followed instance's price and its host's discount.
    const inst = {id: 95, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]], discount_max: 0.3};
    t = await open(browser, { instances: [inst] },
      {'vd.conn': {id: 95, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "running", sshOk: "ssh4.vast.ai:12345", dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForFunction(() => !document.getElementById('rsv').hidden, null, {timeout: 5000});
    await t.page.click('#rsv > summary'); await t.page.selectOption('#sel-rsv', '3'); await t.page.click('#calc-rsv-w > summary');
    await t.page.waitForTimeout(200);
    ok(await kv('#calc-rsv') === 'Reserved | $0.465/hr, 22.5% off | Prepay | $1018.35 for 2190 running hours | Lasts | about 3 months, kept running | On demand | $1314.00 for the same hours: reserving saves $295.65',
       'from #95: $0.600/hr, up to 30% off: ' + await kv('#calc-rsv'));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AA. how the window is drawn: the way in use, the choice, and the fallback');
  {
    // Windows, Lite: Automatic is DirectX, else the CPU.
    const draw = {os: 'windows', full: false, mode: 'auto', way: 'directx', failed: [], vulkan: true, choices: ['auto', 'vulkan', 'directx', 'cpu'],
                  next: 'directx', auto: ['directx', 'cpu'], renderer: {kind: 'directx', gpu: 'Intel(R) HD Graphics 530'}};
    const t = await open(browser, {os: 'windows', edition: 'Lite', draw, drawNext: {cpu: 'cpu', vulkan: 'vulkan', auto: 'directx', directx: 'directx'}});
    await t.page.waitForFunction(() => !document.getElementById('draw-line').hidden, null, {timeout: 5000}).catch(() => {});
    ok(await t.text('txt-draw') === 'Window: drawn by the GPU through DirectX (Intel(R) HD Graphics 530)', 'the way in use, with the GPU\'s name: ' + await t.text('txt-draw'));
    ok(typeof (await t.fake()).drawAsked === 'string', 'the page told the program which renderer WebGL got');
    const opts = await t.page.evaluate(() => [...document.querySelectorAll('#sel-draw option')].map(o => o.value + '=' + o.textContent));
    ok(JSON.stringify(opts) === JSON.stringify(['auto=Automatic: DirectX, else the CPU', 'vulkan=Vulkan (GPU)', 'directx=DirectX (GPU)', 'cpu=CPU only, no GPU']) &&
       await t.page.inputValue('#sel-draw') === 'auto', 'the choices, Automatic first and in use: ' + opts.join(' | '));
    ok(await t.page.evaluate(() => document.body.classList.contains('light')), 'Lite draws lighter: no fades, no big shadows');
    await t.page.selectOption('#sel-draw', 'cpu');
    ok(await t.page.waitForFunction(() => /^From the next start: the CPU\. Close VastDeck and open it again to use it\.$/.test(document.getElementById('draw-note').textContent), null, {timeout: 4000}).then(() => true, () => false),
       'CPU only: from the next start');
    ok(calls(await t.fake(), 'drawing_set')[0][1].mode === 'cpu' && (await t.fake()).draw.mode === 'cpu', 'and the program keeps it');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // Windows, Full: Automatic tries Vulkan; it did not come up, so DirectX is next.
    const draw = {os: 'windows', full: true, mode: 'auto', way: 'vulkan', failed: ['vulkan'], vulkan: true, choices: ['auto', 'vulkan', 'directx', 'cpu'],
                  next: 'directx', auto: ['vulkan', 'directx', 'cpu'], renderer: {kind: 'cpu', gpu: 'SwiftShader Device (Subzero)'}, fellBack: {from: 'vulkan', next: 'directx'}};
    const t = await open(browser, {os: 'windows', edition: 'Full', draw});
    await t.page.waitForFunction(() => !document.getElementById('draw-line').hidden, null, {timeout: 5000}).catch(() => {});
    ok(await t.text('txt-draw') === 'Window: drawn by the CPU, without the GPU' && await t.page.getAttribute('#dot-draw', 'class') === 'dot wait', 'Vulkan did not come up: the CPU drew instead');
    ok(await t.text('draw-note') === 'Vulkan did not come up on this PC, so VastDeck draws with DirectX from the next start.', 'and the next start falls back: ' + await t.text('draw-note'));
    ok((await t.page.locator('#sel-draw option').first().innerText()) === 'Automatic: Vulkan, else DirectX, else the CPU', 'Full\'s Automatic tries Vulkan first');
    ok(!(await t.page.evaluate(() => document.body.classList.contains('light'))), 'Full draws as usual');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // macOS: the system's own way, nothing to choose; the Android module: nothing shown.
    const draw = {os: 'macos', full: true, mode: 'auto', way: 'gpu', failed: [], vulkan: false, choices: [], next: 'gpu', auto: ['gpu'], renderer: {kind: 'metal', gpu: 'Apple M1'}};
    const t = await open(browser, {os: 'macos', edition: 'Full', draw});
    await t.page.waitForFunction(() => !document.getElementById('draw-line').hidden, null, {timeout: 5000}).catch(() => {});
    ok(await t.text('txt-draw') === 'Window: drawn by the GPU through Metal (Apple M1)' && await t.page.locator('#sel-draw').isHidden(), 'macOS: Metal, no choice');
    await t.ctx.close();
    const ph = await open(browser, {os: 'android', edition: 'Android module'});
    await ph.page.waitForTimeout(300);
    ok(await ph.page.locator('#draw-line').isHidden() && ph.errors.length === 0, 'the Android module shows no drawing line');
    await ph.ctx.close();
  }
  {
    // Linux: WebKit hides the GPU's name, so the line says only the way; another
    // VastDeck window was open, so this one is drawn as it is.
    const draw = {os: 'linux', full: false, mode: 'cpu', way: 'gpu', failed: [], vulkan: false, choices: ['auto', 'cpu'], next: 'cpu', shared: true,
                  auto: ['gpu', 'cpu'], renderer: {kind: 'gpu', gpu: ''}};
    const t = await open(browser, {os: 'linux', edition: 'Lite', draw});
    await t.page.waitForFunction(() => !document.getElementById('draw-line').hidden, null, {timeout: 5000}).catch(() => {});
    ok(await t.text('txt-draw') === 'Window: drawn by the GPU', 'Linux: the way only, no name: ' + await t.text('txt-draw'));
    ok(await t.text('draw-note') === 'Another VastDeck window was open, so this one is drawn the same way. Close both, then open VastDeck to use the CPU.', 'drawn like the other window: ' + await t.text('draw-note'));
    const opts = await t.page.evaluate(() => [...document.querySelectorAll('#sel-draw option')].map(o => o.textContent));
    ok(JSON.stringify(opts) === JSON.stringify(['Automatic: the GPU, else the CPU', 'CPU only, no GPU']) && await t.page.inputValue('#sel-draw') === 'cpu', 'Linux choices: ' + opts.join(' | '));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AI. the alarm when an instance is ready: settings, ringing, and the gentle checks while one starts');
  {
    // The settings: on, Alarm clock, 80%; Test rings briefly; the choices are kept.
    let t = await open(browser, {});
    const rings = () => t.page.evaluate(() => alarmRings.slice());
    ok(await t.page.isChecked('#opt-alarm') && await t.page.inputValue('#sel-alarm') === 'clock' && await t.page.inputValue('#rng-alarm') === '80' &&
       await t.text('txt-alarm-vol') === '80%' && await t.page.locator('#alarm-row').isVisible() && await t.page.locator('#txt-alarm-watch').isHidden(), 'on by default: Alarm clock at 80%');
    const opts = await t.page.evaluate(() => [...document.querySelectorAll('#sel-alarm option')].map(o => o.textContent));
    ok(JSON.stringify(opts) === JSON.stringify(['Alarm clock', 'Siren', 'Digital beeps', 'Klaxon', 'Phone ring', 'Chime']), 'six sounds: ' + opts.join(', '));
    // (Page time runs 200 times faster here, so the bar is read at once.)
    const shown = await t.page.evaluate(() => { document.getElementById('btn-alarm-test').click(); return !document.getElementById('alarm-bar').hidden; });
    ok(shown && (await rings())[0].secs === 4 && /^Alarm test/.test(await t.text('txt-alarm-bar')), 'Test rings for 4 seconds, with the bar on top');
    ok(await t.page.waitForFunction(() => document.getElementById('alarm-bar').hidden, null, {timeout: 3000}).then(() => true, () => false), 'and stops by itself');
    await t.page.selectOption('#sel-alarm', 'siren');
    await t.page.fill('#rng-alarm', '35'); await t.page.dispatchEvent('#rng-alarm', 'input');
    ok(await t.text('txt-alarm-vol') === '35%' && JSON.stringify(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.alarm')))) === '{"on":true,"volume":35,"sound":"siren","ring":60,"when":"reach","chat":true}', 'sound and volume kept');
    await t.page.click('#btn-alarm-test');
    ok((await rings()).pop().sound === 'siren' && (await rings()).pop().volume === 35, 'the test uses them');
    await t.page.keyboard.press('Escape');
    ok(await t.page.locator('#alarm-bar').isHidden(), 'Escape stops it');
    await t.page.uncheck('#opt-alarm');
    ok(await t.page.locator('#alarm-row').isHidden(), 'off: the sound row folds away');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Renting: the followed instance goes from loading to running and the alarm rings.
    t = await open(browser, { offersStrict: [offer],
      statusSeq: {9001: [{status: "loading", msg: "pulling image"}, {status: "loading", msg: "pulling image"}, {status: "running", msg: "ok", addrs}]},
      tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 2 });
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => alarmRings.length > 0, null, {timeout: 8000}).catch(() => {});
    let r = await rings();
    ok(r.length === 1 && r[0].text === 'Instance #9001 can be reached: SSH works.' && r[0].secs === 60, 'rented: rings once, when it can be reached (as it comes): ' + JSON.stringify(r));
    ok(await t.text('txt-alarm-bar') === 'Instance #9001 can be reached: SSH works.', 'the bar says which');
    ok(await t.page.inputValue('#sel-alarm-when') === 'reach', 'Ring when: it can be reached, as it comes');
    await t.page.evaluate(() => { document.getElementById('alarm-bar').hidden = false; });   // it may have run its course already
    await t.page.click('#btn-alarm-stop');
    ok(await t.page.locator('#alarm-bar').isHidden(), 'Stop alarm stops it');
    await t.idle(15000).catch(() => {});
    const chatRing = (await rings()).filter(x => /^The chat is ready: /.test(x.text));
    ok((await rings()).filter(x => !/^The chat is ready: /.test(x.text)).length === 1, 'and once only: health checks and later connections do not ring again');
    ok(chatRing.length === 1 && chatRing[0].secs === 10, 'the chat being ready rings once more, briefly: ' + JSON.stringify(chatRing));
    // Ring when: both. A rental rings when it runs and again when it can be reached.
    await t.ctx.close();
    t = await open(browser, { offersStrict: [offer], statusSeq: {9001: [{status: "loading", msg: "pulling image"}, {status: "running", msg: "ok", addrs}]},
      tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 2 }, {'vd.alarm': {on: true, volume: 80, sound: "clock", ring: 60, when: "both"}});
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => alarmRings.length > 1, null, {timeout: 8000}).catch(() => {});
    r = await rings();
    ok(r.length === 2 && /^Instance #9001 is running: it was loading\. It rings again when it can be reached\.$/.test(r[0].text) && r[1].text === 'Instance #9001 can be reached: SSH works.',
       'Ring when both: when it runs, and again when it can be reached: ' + JSON.stringify(r.map(x => x.text)));
    await t.idle(15000).catch(() => {});
    ok((await rings()).filter(x => !/^The chat is ready: /.test(x.text)).length === 2, 'never more for the same start');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Already running when first read: no alarm.
    const inst = {id: 95, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX 5090", dph: 0.6, start: 1765000000, addrs: [addrs[1]]};
    t = await open(browser, { instances: [inst] },
      {'vd.conn': {id: 95, host: "ssh4.vast.ai", port: 12345, addrs: [addrs[1]], status: "loading", sshOk: "ssh4.vast.ai:12345", dph: 0.6, ollamaPort: 11434, chatPort: 8080, localChat: 8080}});
    await t.page.waitForTimeout(700);
    ok((await rings()).length === 0, 'running when VastDeck opens: no alarm');
    await t.ctx.close();

    // Another instance starting: checked every 20 s (one request for all), rings when it runs, then the checks stop.
    const other = {id: 96, label: "elsewhere", status: "loading", intended: "running", msg: "", gpu: "RTX 4090", dph: 0.4, start: 1765000000, addrs: []};
    t = await open(browser, { instances: [other] });
    await t.page.waitForFunction(() => !document.getElementById('txt-alarm-watch').hidden, null, {timeout: 4000}).catch(() => {});
    ok(await t.text('txt-alarm-watch') === 'Checking #96 every 20 s while it starts.', 'watching: ' + await t.text('txt-alarm-watch'));
    const lists = async () => calls(await t.fake(), 'vast_instances').length;
    let n0 = await lists(); await t.page.waitForTimeout(1000); let n1 = await lists();
    ok(n1 - n0 >= 6 && n1 - n0 <= 12, 'about every 20 s (200 s of page time: ' + (n1 - n0) + ' reads)');
    ok(calls(await t.fake(), 'vast_instance').length === 0, 'one list request each time, never one per instance');
    // Vast says too many requests: the wait doubles, and comes back after an answer.
    await t.page.evaluate(() => { window.__FAKE.listError = 'Vast.ai answered 429: Too many requests (too many requests, wait a few seconds)'; });
    ok(await t.page.waitForFunction(() => /every (40|80|120) s/.test(document.getElementById('txt-alarm-watch').textContent), null, {timeout: 4000}).then(() => true, () => false),
       'refused: checks slow down: ' + await t.text('txt-alarm-watch'));
    await t.page.evaluate(() => { delete window.__FAKE.listError; });
    ok(await t.page.waitForFunction(() => /every 20 s/.test(document.getElementById('txt-alarm-watch').textContent), null, {timeout: 6000}).then(() => true, () => false), 'answered again: back to 20 s');
    await t.page.evaluate(() => { window.__FAKE.instances[0].status = 'running'; });
    await t.page.waitForFunction(() => alarmRings.length > 0, null, {timeout: 4000}).catch(() => {});
    r = await rings();
    ok(r.length === 1 && r[0].text === 'Instance #96 is running: it was loading.', 'another instance: rings when it runs: ' + JSON.stringify(r));
    await t.page.waitForTimeout(100);
    ok(await t.page.locator('#txt-alarm-watch').isHidden(), 'nothing starting: no more checks');
    // One answer without a status for a running instance is a gap, not a restart; stopped and started again does ring.
    await t.page.evaluate(() => { noteStatus(96, 'starting'); noteStatus(96, 'running'); });
    ok((await rings()).length === 1, 'a gap in Vast\'s answer does not ring again');
    await t.page.evaluate(() => { stopAlarm(); noteStatus(96, 'exited'); noteStatus(96, 'running'); });
    ok((await rings()).length === 2 && (await rings())[1].text === 'Instance #96 is running: it was exited.', 'stopped, then running again: rings');
    await t.page.evaluate(() => stopAlarm());
    ok(await t.page.evaluate(() => { const now = Date.now() / 1000; return fmtAge(now - 3 * 3600 - 120) + ' | ' + fmtAge(now - 52 * 3600) + ' | ' + fmtAge(now - 600); }) === '3h 2m | 2d 4h | 10m', 'ages read well: hours, then days');
    n0 = await lists(); await t.page.waitForTimeout(1000); n1 = await lists();
    ok(n1 - n0 <= 4, 'back to the minute refresh (' + (n1 - n0) + ' reads in 200 s of page time)');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Off: no checks and no alarm.
    t = await open(browser, { instances: [Object.assign({}, other)] }, {'vd.alarm': {on: false, volume: 80, sound: 'clock'}});
    await t.page.waitForTimeout(400);
    n0 = await lists(); await t.page.waitForTimeout(800); n1 = await lists();
    ok(await t.page.locator('#txt-alarm-watch').isHidden() && n1 - n0 <= 4, 'off: only the minute refresh (' + (n1 - n0) + ' reads)');
    await t.page.evaluate(() => { window.__FAKE.instances[0].status = 'running'; });
    await t.page.waitForTimeout(800);
    ok((await rings()).length === 0, 'off: it runs, nothing rings');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  console.log('AJ. Open WebUI on this PC is found by itself: its port is filled in');
  {
    // The field holds 3000; Open WebUI answers on 8080.
    let t = await open(browser, {ow: Object.assign(owSeed(), {port: 8080})});
    let {waitText} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await waitText('txt-ow-found', /^Open WebUI 0\.14\.0 answers on port 8080 of this PC: filled in\.$/) && await t.page.inputValue('#ps-ow-port') === '8080' &&
       (await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.webui')))).port === 8080, 'found on 8080 and filled in: ' + await t.text('txt-ow-found'));
    ok(await t.page.locator('label[for="ps-ow-port"]').innerText() === 'Open WebUI port' && /The terminal's own port needs no entry/.test(await t.text('ps-ow-note')), 'the field says whose port it is; the terminal\'s needs none');
    // A port typed by hand is checked alone, and never replaced while it is being typed.
    await t.page.fill('#ps-ow-port', '9999'); await t.page.dispatchEvent('#ps-ow-port', 'change');
    ok(await waitText('txt-ow-found', /^No Open WebUI answers on port 9999 of this PC\.$/) && await t.page.inputValue('#ps-ow-port') === '9999', 'a typed port: checked, and left as typed');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
    // None anywhere: said, with the ports tried.
    t = await open(browser, {});
    ({waitText} = psTools(t));
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await waitText('txt-ow-found', /^No Open WebUI found on this PC \(ports 3000, 8080, 3001, 8081 tried\)\. Start it, or enter its port\.$/), 'none: ' + await t.text('txt-ow-found'));
    await t.ctx.close();
  }

  console.log('AL. add-ons for the chat, the reverse engineering prompt, WSL2 reaching the model, Max context');
  {
    // The add-ons card: the trim filter is on as it comes, Ghidra off.
    let t = await open(browser, {ow: owSeed(), term: {versions: {wsl: "0.19.1"}, distro: "Ubuntu"}, tools: {wsl: {cli: true, "re-core": true, ghidra: true, "ghidra-mcp": true, opencode: true}}}), {waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    // As it comes the numbers are sized for the chat's context, which follows the GPU.
    const sized = async gpu => { await t.page.evaluate(g => { pick.gpu = g; opt.ctx = 0; store.set('vd.pick', pick); render(); psRenderAll(); }, gpu); return [await t.page.evaluate(() => adUsed()), await t.text('ad-auto-how')]; };
    ok(await t.page.isChecked('#opt-ad-trim') && await t.page.isChecked('#opt-ad-auto') && !(await t.page.isChecked('#opt-ad-ghidra')) && await t.page.locator('#ad-nums').isHidden() &&
       await t.page.inputValue('#in-ad-gport') === '8080', 'as it comes: trim on, sized for the context, Ghidra off');
    let [u, how] = await sized('pro6000');
    ok(u.keep === 4 && u.old === 5200 && u.limit === 79000 && /^For the 128K context the chat gets \(1× RTX PRO 6000\): the 4 newest tool results stay whole, older ones are cut to 5,200 characters, and one tool result is cut at 79,000 characters \(about 19K tokens\)\./.test(how),
       'a 128K context: roomy cuts: ' + how);
    [u, how] = await sized('5090');
    ok(u.keep === 2 && u.old === 2600 && u.limit === 39000 && /^For the 64K context the chat gets \(1× RTX 5090\)/.test(how), 'a smaller GPU and context: tighter: ' + JSON.stringify(u));
    ok(JSON.stringify(await t.page.evaluate(() => [8192, 16384, 32768].map(c => adFor(c)))) === JSON.stringify([{keep: 1, old: 330, limit: 4900}, {keep: 1, old: 660, limit: 9800}, {keep: 2, old: 1300, limit: 20000}]),
       'small contexts: one result whole, a few hundred characters for old ones');
    await sized('pro6000');
    // By hand: the numbers show and are used as chosen.
    await t.page.uncheck('#opt-ad-auto');
    ok(await t.page.locator('#ad-nums').isVisible() && await t.page.inputValue('#sel-ad-keep') === '2' && await t.page.inputValue('#sel-ad-old') === '1500' && await t.page.inputValue('#sel-ad-limit') === '20000' &&
       await t.text('ad-auto-how') === 'Off: the numbers below are used whatever the context is.', 'by hand: 2 whole, 1,500 characters, 20,000 per result');
    ok(/^A tool result longer than 20,000 characters \(about 5K tokens\) is cut by Open WebUI itself/.test(await t.text('ad-limit-how')), 'the limit is explained: ' + await t.text('ad-limit-how'));
    // Check Ghidra: nothing there, another program on the port, then ReVa.
    await t.page.click('#btn-ad-gcheck');
    ok(await waitText('ad-note', /^Nothing answers on port 8080 of this device\. Open Ghidra with a project/), 'no Ghidra: ' + await t.text('ad-note'));
    await t.page.fill('#in-ad-gport', '3000'); await t.page.dispatchEvent('#in-ad-gport', 'change');
    await t.page.click('#btn-ad-gcheck');
    ok(await waitText('ad-note', /^Port 3000 answers, but not as ReVa does/), 'another program on the port is told apart');
    await t.page.evaluate(() => { window.__FAKE.reva = {port: 8765, tools: 41}; });
    await t.page.fill('#in-ad-gport', '8765'); await t.page.dispatchEvent('#in-ad-gport', 'change');
    await t.page.click('#btn-ad-gcheck');
    ok(await waitText('ad-note', /^ReVa answers in Ghidra on port 8765 with 41 tools\./), 'ReVa answers: ' + await t.text('ad-note'));
    // Apply with the reverse engineering chat preset and Ghidra on.
    await t.page.check('#opt-ad-ghidra');
    await t.page.selectOption('#sel-ad-keep', '4');
    ok(JSON.stringify(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.addons')))) === JSON.stringify({trim: true, auto: false, keep: 4, old: 1500, limit: 20000, ghidra: true, gport: 8765}), 'the choices are kept on this device');
    await t.page.selectOption('#ps-chat-sel', 'reverse'); await t.page.click('#ps-chat-use');
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; }, want);
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\. The chat on this PC uses these presets now\./), 'applied: ' + (await out()).slice(-8).join(' | '));
    let f = await t.fake(), o = await out();
    ok(o.includes('Trim old tool output added: the 4 newest tool results stay whole, older ones are cut to 1,500 characters.') && o.includes('One tool result is cut at 20,000 characters now.') &&
       JSON.stringify(f.ow.addons) === JSON.stringify({limit: 20000, filter: {on: true, keep: 4, old: 1500}}), 'the filter and the limit are set in Open WebUI');
    const gh = f.ow.tools.find(x => x.info.id === 'vastdeck-ghidra');
    ok(gh && gh.type === 'mcp' && gh.url === 'http://127.0.0.1:8765/mcp/message' && gh.auth_type === 'none' && o.includes('Ghidra added: the chat reaches ReVa on port 8765 while Ghidra is open with a project.'), 'Ghidra is a connection to ReVa on its port');
    const mdl = f.ow.models['vd-vastdeck-re'];
    ok(mdl && mdl.meta.toolIds.includes('server:mcp:vastdeck-ghidra') && o.some(l => /^Chat model “VastDeck RE” created: .*, with Ghidra\.$/.test(l)), 'the chat model gets Ghidra: ' + JSON.stringify(mdl && mdl.meta.toolIds));
    // The prompt names the packs that are installed, each with how to use it, and no others.
    const sys = mdl.params.system;
    ok(sys.includes('You work as a reverse engineer for the user') && sys.includes('## Tools installed on this machine\nThese are installed and ready; do not check for them or install them again. Commands run in a Linux or macOS shell.'), 'the reverse engineering prompt is used');
    ok(['### Everyday tools\ncurl, wget', '### OpenCode\n', '### Disassemble and debug\nradare2, binutils', '### Ghidra\nGhidra without its window: analyzeHeadless', '### Ghidra bridge (ReVa)\nThe Ghidra tools in this chat'].every(x => sys.includes(x)) &&
       !sys.includes('### Android apps') && !sys.includes('### Python reversing libraries') && !sys.includes('{tools}'), 'a section for each installed pack, none for the others');
    ok(sys.indexOf('### Everyday tools') < sys.indexOf('### OpenCode') && sys.indexOf('### OpenCode') < sys.indexOf('### Disassemble and debug'), 'in the order of the packs');
    // Apply again with trim and Ghidra off: both are taken back, and the model loses Ghidra.
    await t.page.uncheck('#opt-ad-trim'); await t.page.uncheck('#opt-ad-ghidra');
    ok(await t.page.isDisabled('#sel-ad-keep') && await t.page.isDisabled('#sel-ad-old'), 'trim off greys its numbers');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    await t.page.waitForFunction(() => [...document.querySelectorAll('#ps-ow-out > div')].filter(d => /^Done\./.test(d.textContent)).length === 1 && /updated/.test(document.getElementById('ps-ow-out').textContent));
    f = await t.fake(); o = await out();
    ok(o.includes("Trim old tool output off: VastDeck's filter was switched off.") && o.includes('Ghidra off: the one VastDeck added was taken out.') && f.ow.addons.filter.on === false &&
       !f.ow.tools.some(x => x.info.id === 'vastdeck-ghidra') && !(f.ow.models['vd-vastdeck-re'].meta.toolIds || []).includes('server:mcp:vastdeck-ghidra'), 'off again: the filter is switched off, Ghidra is taken out of the chat and the model');
    ok(!f.ow.models['vd-vastdeck-re'].params.system.includes('### Ghidra bridge (ReVa)'), 'and the prompt no longer names the bridge');
    // A filter that Open WebUI refuses is a problem that is told; the rest goes on.
    // Sized for the context again: Apply says so and sends those numbers.
    await t.page.check('#opt-ad-trim'); await t.page.check('#opt-ad-auto');
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Trim old tool output on: the 4 newest tool results stay whole, older ones are cut to 5,200 characters \(sized for the 128K context\)\./) &&
       JSON.stringify(calls(await t.fake(), 'webui_addons').pop()[1]).includes('"keep":4,"old":5200,"limit":79000'), 'sized for the context: said and sent');
    await t.page.waitForFunction(() => /^Done/.test((document.querySelector('#ps-ow-out > div:last-child') || {}).textContent || ''));
    await t.page.evaluate(() => { window.__FAKE.adFail = true; });
    await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done, with 1 problem above\./) && (await out()).includes('Add-ons: Open WebUI refused the filter (400: boom).'), 'a refused filter is said, the rest is applied');
    // Someone who is not an admin: skipped.
    await t.page.evaluate(() => { window.__FAKE.adFail = false; });
    await t.page.fill('#ps-ow-email', 'kid@example.com'); await t.page.fill('#ps-ow-pass', 'kid-pass-1'); await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Add-ons skipped: they need an admin account\./), 'not an admin: the add-ons are skipped');
    ok(calls(await t.fake(), 'webui_addons').length === 4 && calls(await t.fake(), 'webui_ghidra').length === 4, 'and nothing was asked for them');

    // OpenCode in WSL2: VastDeck passes the model on at Windows' address there.
    await t.page.click('#term-tools > summary'); await t.page.waitForSelector('#tools-list .tool');
    await t.page.evaluate(() => { window.__FAKE.ocReach = true; });
    await t.page.click('#btn-oc-apply');
    ok(await waitText('oc-note', /now uses/) && (await t.text('oc-note')).endsWith('WSL2 reaches the model at 172.25.208.1:11434, which VastDeck passes on to the tunnel while it is open.') &&
       await t.page.evaluate(() => document.getElementById('oc-note').className) === 'hint', 'WSL2: the address VastDeck listens on is said: ' + await t.text('oc-note'));
    await t.page.evaluate(() => { window.__FAKE.ocReach = false; });
    await t.page.click('#btn-oc-apply');
    ok(await waitText('oc-note', /The model does not answer there yet: open the tunnel on the Deck\. If it still does not, Windows' firewall may be in the way/), 'no answer there: the tunnel, then the firewall');
    await t.page.evaluate(() => { window.__FAKE.wslShared = true; window.__FAKE.ocReach = true; });
    await t.page.click('#btn-oc-apply');
    ok(await waitText('oc-note', /the rest of your config is as it was\.$/), 'a shared (mirrored) network needs no passing on');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // Nothing installed: the prompt says so instead of naming tools.
    t = await open(browser, {});
    ok(await t.page.evaluate(() => psFill('{tools}', 8192)) === 'No tool packs are installed on this machine yet. Say so if a task needs one; they are installed from VastDeck (Presets > Terminal for the chat > Tools).', 'no packs: the prompt says so');
    // Max context: all that the GPU's memory holds; Auto keeps to the usual limits.
    const ctxOpts = () => t.page.locator('#o-ctx option').allInnerTexts();
    const p0 = await t.page.evaluate(() => ({auto: plan.autoCtx, max: plan.maxCtx, known: plan.maxKnown, gpu: plan.g.name, cap: plan.g.opt.maxCtx, a: kOf(plan.autoCtx), m: kOf(plan.maxCtx)}));
    ok((await ctxOpts())[0] === 'Auto (' + p0.a + ')' && (await ctxOpts())[1] === 'Max (' + p0.m + ')' && p0.max >= p0.auto, 'the two first choices: ' + (await ctxOpts()).slice(0, 2).join(', ') + ' on ' + p0.gpu);
    await t.page.selectOption('#o-ctx', '-1');
    ok(await t.page.evaluate(() => plan.ctx === plan.maxCtx && opt.ctx === -1), 'choosing Max uses it');
    const per = await t.page.evaluate(() => CAT.gpus.map(g => { pick.gpu = g.key; const p = computePlan(); return [g.name, p.autoCtx / 1024, p.maxCtx / 1024, p.ctx / 1024]; }));
    ok(per.every(x => x[2] >= x[1] && x[3] === x[2]) && new Set(per.map(x => x[2])).size > 1, 'Max follows the GPU and is never below Auto: ' + per.map(x => x[0] + ' auto ' + x[1] + 'K max ' + x[2] + 'K').join('; '));
    ok(/^Auto: the largest context that fits .* Max: all that fits the GPU's memory, up to /.test(await t.page.getAttribute('#o-ctx', 'title')), 'hovering says how each decides');
    // Sizes the GPU cannot hold are greyed out; one chosen for a bigger GPU is not used.
    const greyed = () => t.page.evaluate(() => [...document.querySelectorAll('#o-ctx option')].filter(o => o.disabled && !o.hidden).map(o => o.textContent));
    await t.page.evaluate(() => { pick.model = 'q38'; pick.gpu = 'b200'; opt.ctx = 262144; render(); });
    ok(JSON.stringify(await greyed()) === JSON.stringify(['512K (more than the model takes)', '1M (more than the model takes)']) && await t.page.evaluate(() => plan.ctx) === 262144,
       'a big GPU: every size up to the model\'s own 256K can be chosen; past it, the model is the reason: ' + (await greyed()).join(', '));
    await t.page.evaluate(() => { pick.gpu = '5090'; render(); });
    const small = await t.page.evaluate(() => ({top: plan.ctxTop, ctx: plan.ctx, chosen: opt.ctx, shown: document.getElementById('o-ctx').value}));
    ok(small.top > 0 && small.top < 262144 && small.ctx === small.top && small.chosen === 262144 && small.shown === '262144' &&
       JSON.stringify(await greyed()) === JSON.stringify([8, 16, 32, 64, 128, 256, 512, 1024].filter(k => k * 1024 > small.top).map(k => (k === 1024 ? '1M' : k + 'K') + ' (does not fit' + (k === 256 ? ': ' + small.top / 1024 + 'K is used)' : ')'))),
       'a smaller GPU: the sizes that do not fit are greyed out, and the one chosen before is replaced by what fits: ' + (await greyed()).join(', '));
    await t.page.evaluate(() => { pick.gpu = 'b200'; render(); });
    ok((await greyed()).length === 2 && await t.page.evaluate(() => plan.ctx) === 262144, 'back on the big GPU the choice counts again');
    // The built-in models carry their own limit from their pages: 256K and 1M.
    ok(JSON.stringify(await t.page.evaluate(() => CAT.models.map(m => [m.key, m.maxCtx]))) === '[["q38",262144],["q4",1048576]]' &&
       JSON.stringify(JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../catalog.json'), 'utf8')).models.map(m => [m.key, m.maxCtx])) === '[["q38",262144],["q4",1048576]]', 'the built-in models\' own limits are in the catalog: 256K and 1M');
    await t.page.evaluate(() => { pick.model = 'q4'; pick.gpu = 'b200'; opt.ctx = -1; render(); });
    ok(await t.page.evaluate(() => plan.ctx === 1048576 && plan.maxKnown) && (await ctxOpts())[1] === 'Max (1M)' && (await greyed()).length === 0 &&
       /up to the model's own limit \(1M, from the model's page\)\./.test(await t.page.getAttribute('#o-ctx', 'title')), 'a 1M model on a big GPU: Max is 1M');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AM. the alarm stops by itself after a chosen time; the idle guard stops or destroys an idle instance');
  {
    const run = (id, util) => ({id, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "H100 SXM", dph: 1.7, start: 1765000000, gpu_util: util, addrs: []});
    let t = await open(browser, {instances: [run(41, 0), run(42, 87), run(43, null)]});
    const has = (re, ms) => t.page.waitForFunction(r => [...document.querySelectorAll('#activity > div')].some(d => new RegExp(r).test(d.textContent)), re.source, {timeout: ms || 15000}).then(() => true, () => false);
    const rings = () => t.page.evaluate(() => alarmRings.slice());
    // How long the alarm rings: a minute as it comes; the choice is kept and used.
    ok(await t.page.inputValue('#sel-alarm-len') === '60' && (await t.page.locator('#sel-alarm-len option').allInnerTexts()).join('|') === '15 seconds|1 minute|5 minutes|15 minutes|never (until I stop it)', 'the alarm stops by itself after a minute, as it comes');
    await t.page.selectOption('#sel-alarm-len', '15');
    ok((await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.alarm')))).ring === 15, 'the choice is kept');
    await t.page.evaluate(() => ringAlarm('Instance #9 is running: it was loading.'));
    ok((await rings()).pop().secs === 15 && await t.page.waitForFunction(() => document.getElementById('alarm-bar').hidden, null, {timeout: 3000}).then(() => true, () => false), 'it rings for 15 seconds and goes away by itself');
    await t.page.selectOption('#sel-alarm-len', '0');
    const n0 = (await rings()).length;
    await t.page.evaluate(() => ringAlarm('Instance #9 is running: it was loading.'));
    await t.page.waitForFunction(n => alarmRings.length >= n + 3, n0, {timeout: 5000}).catch(() => {});
    ok((await rings()).length >= n0 + 3 && await t.page.locator('#alarm-bar').isVisible(), 'never: it keeps ringing, a minute at a time');
    await t.page.click('#btn-alarm-stop');
    await t.page.waitForTimeout(700);
    ok(await t.page.locator('#alarm-bar').isHidden() && (await rings()).length === await t.page.evaluate(() => alarmRings.length), 'until it is stopped');
    await t.page.selectOption('#sel-alarm-len', '60');

    // The idle guard: off as it comes; on, it says what it will do.
    ok(!(await t.page.isChecked('#opt-guard')) && await t.page.locator('#guard-row').isHidden() && await t.text('txt-guard') === 'Off: an instance you forget keeps billing until you stop it.', 'the idle guard is off as it comes');
    await t.page.check('#opt-guard'); await t.page.selectOption('#sel-guard-min', '10');
    ok(/^A running instance whose GPU stays under 5% for 10 minutes is stopped \(its disk still bills a little\)\. VastDeck warns 3 minutes before, and it only watches while it is open\./.test(await t.text('txt-guard')) &&
       JSON.stringify(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.guard')))) === '{"on":true,"action":"stop","minutes":10,"remote":false}', 'on: what it does is said and kept: ' + await t.text('txt-guard'));
    // The idle one is warned about, with the alarm and a way to keep it.
    ok(await has(/^Instance #41 has been idle for 10 minutes\. VastDeck stops it in 3 minutes\. Press Keep it running to keep it\.$/), 'after 10 idle minutes: a warning');
    ok(await t.page.evaluate(() => !document.getElementById('alarm-bar').hidden && !document.getElementById('btn-guard-keep').hidden && alarmRings[alarmRings.length - 1].secs === 180), 'the alarm rings for the 3 minutes, with Keep it running');
    await t.page.evaluate(() => document.getElementById('btn-guard-keep').click());
    ok(await has(/^Instance #41 keeps running\. The idle guard counts again from now\.$/) && await t.page.locator('#alarm-bar').isHidden() && !calls(await t.fake(), 'vast_set_state').length, 'Keep it running: nothing is stopped, the count starts again');
    // Left alone the next time, it is stopped; the busy one and the one Vast says nothing about are not.
    ok(await has(/^Idle guard: instance #41 was idle for 10 minutes and was stopped\. Its disk still bills a little until you destroy it\.$/, 20000), 'left alone: it is stopped');
    let f = await t.fake();
    ok(JSON.stringify(calls(f, 'vast_set_state').map(c => c[1])) === '[{"id":41,"state":"stopped"}]' && !calls(f, 'vast_destroy').length &&
       f.instances.find(i => i.id === 42).status === 'running' && f.instances.find(i => i.id === 43).status === 'running', 'only the idle one; a busy GPU and an unknown reading are left alone');
    ok(await t.page.locator('#alarm-bar').isHidden(), 'the bar is gone');
    // Destroy, after a time typed in; a reading that goes up starts the count again.
    await t.page.selectOption('#sel-guard-act', 'destroy');
    await t.page.selectOption('#sel-guard-min', 'custom');
    await t.page.fill('#in-guard-min', '15'); await t.page.dispatchEvent('#in-guard-min', 'change');
    ok((await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.guard')))).minutes === 15 && /for 15 minutes is destroyed \(billing ends; everything on it is lost\)/.test(await t.text('txt-guard')), 'destroy after 15 minutes, typed in');
    await t.page.evaluate(() => { window.__FAKE.instances.find(i => i.id === 42).gpu_util = 1; });
    await t.page.waitForTimeout(2000);
    await t.page.evaluate(() => { window.__FAKE.instances.find(i => i.id === 42).gpu_util = 60; });
    await t.page.waitForTimeout(1000);
    await t.page.evaluate(() => { window.__FAKE.instances.find(i => i.id === 42).gpu_util = 2; });
    ok(await has(/^Instance #42 has been idle for 15 minutes\. VastDeck destroys it in 3 minutes\./, 20000), 'idle again for the whole time: a warning to destroy');
    ok(await has(/^Idle guard: instance #42 was idle for 15 minutes and was destroyed\. Its billing has stopped\.$/, 10000) && !(await t.fake()).instances.some(i => i.id === 42), 'and it is destroyed');
    // Off: nothing is counted any more.
    await t.page.uncheck('#opt-guard');
    ok(await t.page.evaluate(() => Object.keys(idleSince).length === 0 && !guardWarn) && await t.page.locator('#guard-row').isHidden(), 'off: the counts are dropped');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AN. the GPU guards models and search; the model\'s own context from Ollama; the idle guard on the instance');
  {
    const hit = (id, d) => ({id, downloads: d, likes: 5, created: "2026-11-01", uncensored: true, pullable: "yes"});
    let t = await open(browser, {modelHits: [hit("u/Big-70B-abliterated-GGUF", 900), hit("u/Small-8B-abliterated-GGUF", 500), hit("u/NoSize-abliterated-GGUF", 100)],
      gpuNames: ["H100 SXM", "RTX 3060", "RTX 3090", "RTX 4090"],
      gpuSpeeds: {"H100 SXM": {offers: 4, mem_bw: 2880, dlperf: 300, dph: 1.9, vram_gb: 80}, "RTX 4090": {offers: 9, mem_bw: 1008, dlperf: 80, dph: 0.30, vram_gb: 24},
                  "RTX 3090": {offers: 12, mem_bw: 936, dlperf: 50, dph: 0.18, vram_gb: 24}, "RTX 3060": {offers: 20, mem_bw: 360, dlperf: 15, dph: 0.05, vram_gb: 12}},
      gpuInfo: {"RTX 3090": {name: "RTX 3090", vram_gb: 24, min_dph: 0.18}},
      modelChecks: {"u/Small-8B-abliterated-GGUF:F16": {ollama: "hf.co/u/Small-8B-abliterated-GGUF:F16", size_gb: 16.1}},
      modelFiles: {"u/Small-8B-abliterated-GGUF": {repo: "u/Small-8B-abliterated-GGUF", ctx: 32768, files: [{file: "s.Q8_0.gguf", quant: "Q8_0", tag: "Q8_0", size_gb: 8.5}, {file: "s.Q4_K_M.gguf", quant: "Q4_K_M", tag: "Q4_K_M", size_gb: 4.9}, {file: "s.F16.gguf", quant: "F16", tag: "F16", size_gb: 16.1}]}}});
    // A small GPU of your own, so the limits bite.
    await t.page.evaluate(() => { custom.gpus = [{key: "c:t4", name: "Tesla T4", vram: 16, vast: ["Tesla T4"], cost: "0.10", fp4: false, custom: true, opt: gpuOpt(16)}]; pick.gpu = "c:t4"; savePick(); render(); });
    const chips = () => t.page.evaluate(() => [...document.querySelectorAll('#seg-model button')].map(b => [b.textContent.replace('×', ''), b.getAttribute('aria-disabled') === 'true', b.title, b.getAttribute('aria-pressed')]));
    let c = await chips();
    ok(c.every(x => x[2].endsWith(x[1] ? 'is too big for 1× Tesla T4 (16 GB). Press it to see the GPUs that hold it.' : 'is too big for 1× Tesla T4 (16 GB)')) && c.filter(x => x[1]).length === c.length - 1 && c.find(x => x[3] === 'true')[1] === false, 'models too big for the GPU are greyed out; the one in use stays: ' + c.map(x => x[0] + (x[1] ? ' (off)' : '')).join(', '));
    ok(/larger than the GPU memory/.test(await t.text('txt-fit')), 'the model in use is warned about: ' + await t.text('txt-fit'));
    await t.page.evaluate(() => { pick.gpu = 'b200'; render(); });
    c = await chips();
    ok(c.every(x => !x[1] && !x[2]) && !/larger than the GPU memory/.test(await t.text('txt-fit')), 'a big GPU: every model can be chosen, no warning');
    await t.page.evaluate(() => { pick.gpu = 'c:t4'; render(); });
    // The search: a model too big by its name goes last, greyed out; the rest as before.
    await t.page.fill('#in-model', 'abliterated'); await t.page.click('#btn-model-search');
    await t.page.waitForFunction(() => document.querySelectorAll('#model-results .offer').length === 4);
    const rows = () => t.page.evaluate(() => [...document.querySelectorAll('#model-results .offer')].filter(r => !/in the Ollama library$/.test(r.querySelector('b').textContent)).map(r => [r.querySelector('b').textContent, r.classList.contains('off'), (r.querySelector('button') || {}).textContent || '', r.querySelector('small').textContent]));
    let r = await rows();
    ok(JSON.stringify(r.map(x => x.slice(0, 3))) === JSON.stringify([["u/Small-8B-abliterated-GGUF", false, "Choose size"], ["u/NoSize-abliterated-GGUF", false, "Choose size"], ["u/Big-70B-abliterated-GGUF", true, "Sizes"]]) &&
       / · a 70B model: too big for 1× Tesla T4 \(16 GB\)$/.test(r[2][3]), 'a 70B model goes last, greyed out, on a 16 GB GPU: ' + r.map(x => x[0] + (x[1] ? ' (off)' : '')).join(', '));
    ok(/^2 abliterated model\(s\) on Hugging Face for “abliterated” that Ollama can pull, most downloaded first\. 1 more is too big for 1× Tesla T4 \(16 GB\) and listed last\./.test(await t.text('txt-model')), 'the note counts it: ' + await t.text('txt-model'));
    // Its sizes: the ones the GPU cannot hold cannot be chosen; the others say the context that fits.
    await t.page.locator('#model-results .offer', {hasText: 'u/Small-8B'}).locator('button').click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer button')].some(b => b.textContent === 'Back'));
    r = await rows();
    ok(JSON.stringify(r.slice(1).map(x => [x[0], x[1], x[2]])) === JSON.stringify([["Q8_0 · 8.5 GB", false, "Use"], ["Q4_K_M · 4.9 GB", false, "Use"], ["F16 · 16.1 GB", true, "Fits on…"]]) &&
       /fits 1× Tesla T4 \(16 GB\) with up to \d+K context$/.test(r[1][3]) && /too big for 1× Tesla T4 \(16 GB\)$/.test(r[3][3]), 'sizes that do not fit cannot be chosen and go last: ' + r.slice(1).map(x => x[0] + ': ' + x[3]).join(' | '));
    ok(await t.text('txt-model') === '3 size(s) of u/Small-8B-abliterated-GGUF. 1 cannot be held by 1× Tesla T4 (16 GB); Fits on… shows the GPUs that hold them.', 'and the note says so: ' + await t.text('txt-model'));
    // Fits on…: the setups that hold it, shown before anything changes; one card first.
    await t.page.locator('#model-results .offer', {hasText: 'F16 · 16.1 GB'}).locator('button').click();
    await t.page.waitForFunction(() => document.querySelectorAll('#model-results .fits .offer').length > 0);
    const fits = await t.page.evaluate(() => [...document.querySelectorAll('#model-results .fits .offer')].map(r => [r.querySelector('b').textContent, r.querySelector('small').textContent]));
    ok(fits.length === 2 && fits[0][0] === '1× RTX 3090 (24 GB)' && /^Cheapest · Most context · up to 32K context · about 4\d tok\/s · from \$0\.18\/hr · disk 40 GB$/.test(fits[0][1]) &&
       fits[1][0] === '1× H100 SXM (80 GB)' && /^Fastest · /.test(fits[1][1]),
       'Fits on… lists single cards that hold it (the cheapest, the fastest); nothing changed yet: ' + JSON.stringify(fits));
    ok(/^These GPUs hold it on one card with at least 32K context\./.test(await t.page.locator('#model-results .fits > .hint').innerText()), 'and says so');
    ok(await t.page.evaluate(() => pick.gpu) === 'c:t4', 'the GPU is still the T4');
    await t.page.locator('#model-results .fits .offer', {hasText: '1× RTX 3090'}).locator('button').click();
    await t.page.waitForFunction(() => pick.gpu === 'g:RTX 3090' && document.querySelectorAll('#seg-model button').length === 3);
    ok(await t.page.evaluate(() => plan.n === 1 && plan.m.name.endsWith('· F16') && plan.need === 16.1) && /^Switched to 1× RTX 3090 \(24 GB\)/.test(await t.text('txt-gpu')),
       'Use this: the GPU, the count and the size together: ' + await t.text('txt-gpu'));
    // A greyed-out model chip: pressing it shows the same, at the top of the results.
    await t.page.evaluate(() => { pick.gpu = 'c:t4'; render(); });
    await t.page.evaluate(() => [...document.querySelectorAll('#seg-model button')].find(b => b.textContent.startsWith('Qwen4-35B-A3B')).click());
    await t.page.waitForFunction(() => document.querySelectorAll('#model-results .fits .offer').length > 0);
    ok(/^Qwen4-35B-A3B \(\d+(\.\d+)? GB\) needs more than 1× Tesla T4 \(16 GB\)\. These GPUs hold it on one card/.test(await t.page.locator('#model-results .fits > .hint').innerText()) &&
       await t.page.evaluate(() => pick.model !== 'q4'), 'a greyed-out chip shows the GPUs that hold it, and changes nothing yet');
    await t.page.locator('#model-results .fits .offer').first().locator('button').click();
    await t.page.waitForFunction(() => pick.model === 'q4');
    ok(await t.page.evaluate(() => ctxFit(plan.m, {id: plan.id, label: plan.build, size: plan.need}, plan.g, plan.n) > 0), 'Use this: the model and a GPU that holds it');
    // No single card holds it: split over the fewest cards, said so.
    const multi = await t.page.evaluate(() => { const f = fitsOn({name: 'Huge-400B', custom: true, maxCtx: 0}, {id: 'x', label: 'Q4_K_M', size: 200}); return {single: f.single, picks: f.picks.map(p => [p.o.n, p.o.name, p.labels.join('+')])}; });
    ok(!multi.single && multi.picks.length > 0 && multi.picks.every(p => p[0] > 1) && multi.picks[0][2].startsWith('Fewest cards'), 'too big for any one card: several cards, the fewest first: ' + JSON.stringify(multi));
    // Several cards when they cost much less than one that holds it.
    const cheap2 = await t.page.evaluate(() => { const was = gpuSpeeds['RTX 3060'].mem_bw; gpuSpeeds['RTX 3060'].mem_bw = 1500; gpuSpeeds['RTX 3060'].dph = 0.04;
      const f = fitsOn({name: 'Mid-14B', custom: true, maxCtx: 32768}, {id: 'y', label: 'Q8_0', size: 16.1}); gpuSpeeds['RTX 3060'].mem_bw = was; gpuSpeeds['RTX 3060'].dph = 0.05; return f.picks.map(p => [p.o.n, p.o.name, p.labels.join('+')]); });
    ok(cheap2[0][0] === 1 && cheap2.some(p => p[0] === 2 && p[1] === 'RTX 3060' && p[2] === 'Cheaper on 2 cards'), 'one card first; two cheap cards offered as well when much cheaper: ' + JSON.stringify(cheap2));
    // The disk: what it will hold.
    await t.page.evaluate(() => { pick.model = 'q38'; render(); });
    const need = await t.page.evaluate(() => plan.need);
    ok(await t.page.evaluate(() => plan.autoDisk) === Math.max(40, Math.ceil((need + 15) / 10) * 10) && /^Auto disk \d+ GB: the image about 10 GB, the model [\d.]+ GB, spare 5 GB/.test(await t.text('txt-disk')), 'Auto disk as before: ' + await t.text('txt-disk'));
    await t.page.selectOption('#o-keep', '2'); await t.page.selectOption('#o-files', '50');
    ok(await t.page.evaluate(() => plan.autoDisk) === Math.ceil((10 + need * 2 + 50 + 5) / 10) * 10 && /1 more model of its size [\d.]+ GB, your files 50 GB/.test(await t.text('txt-disk')) &&
       JSON.parse(await t.page.evaluate(() => localStorage.getItem('vd.opt'))).keep === 2, 'Models kept and Your files add room: ' + await t.text('txt-disk'));
    await t.page.evaluate(() => { opt.disk = 30; render(); });
    ok(/^Disk 30 GB, set by hand\. It is less than the \d+ GB recommended/.test(await t.text('txt-disk')) && await t.page.evaluate(() => document.getElementById('txt-disk').classList.contains('warn')), 'a smaller disk set by hand is warned about');
    // Context past 1M (up to 10M): offered only for a model whose own limit goes past 1M.
    const big = () => t.page.evaluate(() => [...document.querySelectorAll('#o-ctx option')].filter(o => Number(o.value) > 1048576).map(o => [o.textContent, o.hidden, o.disabled]));
    await t.page.evaluate(() => { opt.disk = 0; pick.gpu = 'b200'; render(); });
    let bo = await big();
    ok(bo.length === 4 && bo.every(x => x[1]) && await t.page.evaluate(() => kOf(10485760)) === '10M', 'past 1M: 2M, 4M, 8M, 10M, hidden for a model made for less: ' + JSON.stringify(bo));
    await t.page.evaluate(() => { custom.models.push({key: 'h:long', name: 'Long-17B-A3B', custom: true, kind: 'abl', ollama: 'hf.co/u/Long-17B-A3B-GGUF:Q4_K_M', vllm: null, sizeGB: {fp4: 10}, quant: 'Q4_K_M', defaultCtx: 65536, maxCtx: 10485760});
      pick.model = 'h:long'; render(); });
    bo = await big();
    ok(bo.every(x => !x[1]) && bo.some(x => !x[2]) && await t.page.evaluate(() => plan.maxCtx > 1048576 && /^Max \(\d+M\)$/.test(document.querySelector('#o-ctx option[value="-1"]').textContent)),
       'a model made for 10M: the sizes past 1M are shown, Max goes past 1M where the GPU holds it: ' + JSON.stringify(bo) + ' ' + await t.page.evaluate(() => kOf(plan.maxCtx)));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();

    // The model's own context limit, as Ollama reports it when an instance is prepared.
    const addrs = [{host: "ssh4.vast.ai", port: 12345, kind: "relay"}];
    const inst = {id: 41, label: "vastdeck", status: "running", intended: "running", msg: "", gpu: "RTX PRO 6000", dph: 1.41, start: 1765000000, gpu_util: 50, addrs};
    const conn = {id: 41, host: "ssh4.vast.ai", port: 12345, sshOk: "ssh4.vast.ai:12345", status: "running", intended: "running", ollamaPort: 11434, chatPort: 8080};
    t = await open(browser, {instances: [inst]}, {'vd.conn': conn});
    // A model added by its Ollama name: nothing tells its limit yet.
    await t.page.evaluate(() => { custom.models = [{key: "o:mystery:12b", name: "mystery:12b", custom: true, ollama: "mystery:12b", vllm: null, sizeGB: {fp4: 8}, quant: "", defaultCtx: 32768, maxCtx: 0}]; pick.model = "o:mystery:12b"; savePick(); render(); });
    const p0 = await t.page.evaluate(() => ({id: plan.id, max: plan.maxCtx, known: plan.maxKnown, script: prepScript(plan)}));
    ok(!p0.known && p0.max === 262144 && p0.script.includes('echo "VASTDECK_CTX=$MODEL $(ollama show "$MODEL" 2>/dev/null | awk \'/context length/{print $NF; exit}\')"'), 'not known yet: Max goes to 256K, and Prepare asks Ollama for it');
    await t.page.evaluate(id => noteModelCtx(id + ' 40960'), p0.id);
    const p1 = await t.page.evaluate(() => ({max: plan.maxCtx, known: plan.maxKnown, own: plan.ownCtx, opt1: document.querySelector('#o-ctx').options[1].textContent, title: document.getElementById('o-ctx').title,
      off: [...document.querySelectorAll('#o-ctx option')].filter(o => o.disabled && !o.hidden).map(o => o.textContent), kept: JSON.parse(localStorage.getItem('vd.modelctx'))}));
    ok(p1.known && p1.max === 40960 && p1.opt1 === 'Max (40K)' && /up to the model's own limit \(40K, as Ollama reported it\)\./.test(p1.title) && p1.kept[p0.id] === 40960 &&
       JSON.stringify(p1.off) === JSON.stringify(['64K', '128K', '256K', '512K'].map(k => k + ' (more than the model takes)').concat(['1M (does not fit)'])), 'once Ollama said 40,960: Max is 40K, and bigger sizes are greyed out: ' + p1.opt1 + '; ' + p1.off.join(', '));
    await t.page.evaluate(() => noteModelCtx('junk'));
    ok(await t.page.evaluate(() => plan.ownCtx) === 40960, 'an odd answer changes nothing');

    // The idle guard on the instance itself.
    ok(await t.page.locator('#lbl-guard-remote').isHidden(), 'the instance-side choice shows only with the guard on');
    await t.page.check('#opt-guard');
    ok(await t.page.locator('#lbl-guard-remote').isVisible() && !(await t.page.isChecked('#opt-guard-remote')) && await t.page.locator('#txt-guard-remote').isHidden() && !((await t.fake()).guardRuns || []).length, 'off as it comes: nothing is put on the instance');
    ok((await t.page.evaluate(() => guardRemoteScript())).endsWith('echo "VASTDECK_GUARD=off"'), 'and Prepare takes any old one away');
    await t.page.check('#opt-guard-remote');
    await t.page.waitForFunction(() => /It is running there now/.test(document.getElementById('txt-guard-remote').textContent), null, {timeout: 5000}).catch(() => {});
    let f = await t.fake(), gs = (f.guardRuns || [])[0] || '';
    ok(/^On the instance VastDeck follows, a small watcher reads the GPU every 5 seconds and stops the instance after 35 minutes idle \(5 minutes later than VastDeck would, so its warning comes first\), with the instance's own Vast key\. It works with this device off, and gives no warning\. It is running there now \(stop after 35 minutes\)\.$/.test(await t.text('txt-guard-remote')),
       'ticked while connected: set on the instance at once: ' + await t.text('txt-guard-remote'));
    ok(gs.includes("MIN=35; ACT=stop; BELOW=5") && gs.includes('KEY=${CONTAINER_API_KEY:-$(envof CONTAINER_API_KEY)}') && gs.includes('-X PUT') && gs.includes('{"state":"stopped"}') && gs.includes('https://console.vast.ai/api/v0/instances/$ID/') &&
       gs.includes('pgrep -f "ollama (pull|create)"') && gs.includes('nohup setsid bash /root/.vastdeck/idle-guard.sh') && !/vast_api_key|Bearer [0-9a-f]{8}/i.test(gs), 'the watcher uses the instance\'s own key, counts a download as busy, and holds no key of yours');
    ok((await t.page.evaluate(() => prepScript(plan))).includes('MIN=35; ACT=stop; BELOW=5') && (await t.page.evaluate(() => onstartScript())).includes('[ -f /root/.vastdeck/idle-guard.sh ] && (nohup setsid bash /root/.vastdeck/idle-guard.sh'), 'Prepare sets it too, and a new rental starts it with the container');
    // Destroy after an hour: the instance is told again.
    await t.page.selectOption('#sel-guard-act', 'destroy'); await t.page.selectOption('#sel-guard-min', '60');
    await t.page.waitForFunction(() => /destroy after 65 minutes/.test(document.getElementById('txt-guard-remote').textContent), null, {timeout: 5000}).catch(() => {});
    f = await t.fake(); gs = f.guardRuns[f.guardRuns.length - 1];
    ok(gs.includes('MIN=65; ACT=destroy') && gs.includes('-X DELETE') && /destroys the instance after 65 minutes idle .* It is running there now \(destroy after 65 minutes\)\.$/.test(await t.text('txt-guard-remote')), 'a changed choice is sent again: ' + (await t.text('txt-guard-remote')).slice(-52));
    // Unticked: taken off the instance.
    await t.page.uncheck('#opt-guard-remote');
    await t.page.waitForFunction(() => /VASTDECK_GUARD=off"/.test((window.__FAKE.guardRuns || []).slice(-1)[0] || ''), null, {timeout: 5000}).catch(() => {});
    f = await t.fake();
    ok(f.guardRuns[f.guardRuns.length - 1].includes('echo "VASTDECK_GUARD=off"') && !f.guardRuns[f.guardRuns.length - 1].includes('nohup') && f.guardRuns[f.guardRuns.length - 1].includes('rm -f /root/.vastdeck/idle-guard.sh') && await t.page.locator('#txt-guard-remote').isHidden(), 'unticked: the watcher is stopped and removed there');
    // The SSH run fails: said, and left for the next Prepare.
    await t.page.evaluate(() => { window.__FAKE.guardFail = true; });
    await t.page.check('#opt-guard-remote');
    ok(await t.page.waitForFunction(() => /It could not be set on the instance just now: it is set the next time the instance is prepared\.$/.test(document.getElementById('txt-guard-remote').textContent), null, {timeout: 5000}).then(() => true, () => false), 'not reachable: said, and left for the next Prepare');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AK. tools for the terminal: recommended packs, installed where it runs, what failed is told');
  {
    // WSL2: the list comes without starting anything; the recommended packs are ticked.
    let t = await open(browser, {term: {versions: {wsl: "0.19.1"}, distro: "Ubuntu", running: {port: 47218, place: "wsl"}}, toolsMissing: ["jadx"]});
    const toolsOut = () => t.page.evaluate(() => [...document.querySelectorAll('#tools-out > div')].map(d => d.textContent));
    const ticked = () => t.page.evaluate(() => [...document.querySelectorAll('#tools-list input:checked')].map(c => c.dataset.pack));
    const stOf = id => t.page.evaluate(i => document.querySelector('#tools-list input[data-pack="' + i + '"]').closest('.tool').querySelector('.tl-st').textContent, id);
    const done = () => t.page.waitForFunction(() => /^Install ticked/.test(document.getElementById('btn-tools-install').textContent) && !document.getElementById('btn-tools-check').disabled, null, {timeout: 5000});
    await t.page.click('.tabs button[data-tab="presets"]');
    ok(await t.page.evaluate(() => !document.getElementById('term-tools').open) && !((await t.fake()).toolCalls || []).length, 'folded at first, nothing asked');
    await t.page.click('#term-tools > summary');
    await t.page.waitForSelector('#tools-list .tool');
    ok(JSON.stringify(await ticked()) === JSON.stringify(["build", "python", "node", "cli", "opencode", "re-core", "re-firmware", "re-android", "re-python"]), 'the recommended packs are ticked: ' + (await ticked()).join(' '));
    ok(await t.page.locator('#tools-list .tools-g').allInnerTexts().then(a => a.join('|').toUpperCase() === 'PROGRAMMING|CODING AGENT|REVERSE ENGINEERING') && await t.page.locator('#tools-list .tool').count() === 14 &&
       await stOf('ghidra') === 'large' && await stOf('build') === 'recommended' && await stOf('go') === '', 'three groups, fourteen packs, large and recommended marked');
    ok(/^Installed in WSL2 \(Ubuntu\) with apt, .*VastDeck runs apt as WSL2's root, so no password is asked\. The model is told which packs are there\.$/.test(await t.text('tools-how')) &&
       await t.text('btn-tools-install') === 'Install ticked (9)' && await t.page.evaluate(() => document.getElementById('oc-box').hidden), 'says where and how: ' + await t.text('tools-how'));
    // Untick all but two, install: one is complete, one misses a package and stays ticked.
    for(const id of ["python", "node", "cli", "opencode", "re-core", "re-firmware", "re-python"]) await t.page.click('#tools-list input[data-pack="' + id + '"]');
    ok(await t.text('btn-tools-install') === 'Install ticked (2)', 'the button counts the ticks');
    await t.page.click('#btn-tools-install'); await done();
    let o = await toolsOut();
    ok(/^Installing in WSL2 \(Ubuntu\): Compilers and build tools, Android apps\./.test(o[0]) && o.includes('Installed: Compilers and build tools.') && o.includes('Not complete: Android apps.') &&
       o.includes('Could not be installed with apt: jadx.') && o.includes('There now: Compilers and build tools.') &&
       o.includes("Open Terminal was started again, so the chat's model is told what is there."), 'what was installed and what was not: ' + o.join(' / '));
    ok(await stOf('build') === 'installed' && JSON.stringify(await ticked()) === '["re-android"]' && (await t.fake()).term.starts === 1, 'installed is marked, the failed one stays ticked, the terminal started again');
    // Update: only the ticked packs that are there; Tick installed ticks exactly those.
    ok(await t.page.isDisabled('#btn-tools-update') && await t.text('btn-tools-update') === 'Update ticked', 'nothing installed is ticked: nothing to update');
    await t.page.click('#btn-tools-inst');
    ok(JSON.stringify(await ticked()) === '["build"]' && await t.text('btn-tools-update') === 'Update ticked (1)', 'Tick installed ticks what is there');
    await t.page.click('#tools-list input[data-pack="go"]');
    await t.page.click('#btn-tools-update'); await done();
    o = await toolsOut();
    ok(/^Updating in WSL2 \(Ubuntu\): Compilers and build tools\./.test(o[0]) && o.includes('Up to date now: Compilers and build tools.') &&
       JSON.stringify((await t.fake()).toolCalls.slice(-1)[0]) === '["update",["build"]]' && JSON.stringify(await ticked()) === '["go"]', 'Update takes the installed ones only; the rest stays ticked: ' + o.join(' / '));
    await t.page.click('#btn-tools-none');
    ok((await ticked()).length === 0 && await t.page.isDisabled('#btn-tools-install'), 'Untick all');
    await t.page.click('#tools-list input[data-pack="re-android"]');
    // Tick recommended again: what is there is left out. Check alone installs nothing.
    await t.page.click('#btn-tools-rec');
    ok(!(await ticked()).includes('build') && (await ticked()).length === 8, 'recommended ticks leave out what is there');
    await t.page.click('#btn-tools-check'); await done();
    o = await toolsOut();
    ok(o[0] === 'Looking in WSL2 (Ubuntu)…' && o[o.length - 1] === 'There now: Compilers and build tools.' && (await t.fake()).toolCalls.slice(-1)[0][0] === 'check', 'a check only looks: ' + o.join(' / '));
    // Windows: fewer packs, winget, and the note about WSL2.
    await t.page.selectOption('#sel-term-where', 'windows');
    await t.page.waitForFunction(() => /with winget/.test(document.getElementById('tools-how').textContent));
    ok(await t.page.locator('#tools-list .tool').count() === 11 && /More reverse engineering tools are offered in WSL2/.test(await t.text('tools-how')) &&
       await stOf('build') === 'recommended', 'Windows: its own list (11 packs), nothing there yet');
    // OpenCode in Windows: installed, then pointed at the Deck's model through the tunnel, with the add-ons ticked.
    for(const id of await ticked()) if(id !== 'opencode') await t.page.click('#tools-list input[data-pack="' + id + '"]');
    await t.page.click('#btn-tools-install'); await done();
    const want = await t.page.evaluate(() => ({id: plan.id, ctx: plan.ctx}));
    ok(await t.page.evaluate(() => !document.getElementById('oc-box').hidden) && (await t.text('oc-how')).startsWith("OpenCode in Windows uses the Deck's model (" + want.id + ", context " + (want.ctx / 1024) + "K) through VastDeck's tunnel, at http://127.0.0.1:11434/v1.") &&
       JSON.stringify(await t.page.evaluate(() => [...document.querySelectorAll('#oc-plugins input')].map(c => [c.dataset.plugin, c.checked]))) ===
       JSON.stringify([["@tarquinen/opencode-dcp", true], ["opencode-pty", false], ["oh-my-opencode", false]]), 'OpenCode is there: its model and add-ons show: ' + await t.text('oc-how'));
    await t.page.click('#oc-plugins input[data-plugin="opencode-pty"]');
    await t.page.click('#btn-oc-apply');
    await t.page.waitForFunction(() => /now uses/.test(document.getElementById('oc-note').textContent));
    let oc = (await t.fake()).opencode;
    ok(JSON.stringify(oc.calls[0]) === JSON.stringify({port: 11434, model: want.id, context: want.ctx, plugins: ["@tarquinen/opencode-dcp", "opencode-pty"]}) &&
       await t.text('oc-note') === 'OpenCode in Windows now uses ' + want.id + '. The model does not answer on port 11434 yet: open the tunnel on the Deck and it will.',
       'its config gets the model, the port and the add-ons; no tunnel is said: ' + await t.text('oc-note'));
    await t.page.evaluate(() => { window.__FAKE.ocReach = true; });
    await t.page.click('#btn-oc-apply');
    await t.page.waitForFunction(() => /the rest of your config is as it was\.$/.test(document.getElementById('oc-note').textContent));
    ok(await t.page.evaluate(() => document.getElementById('oc-note').className) === 'hint', 'again with the tunnel open: merged, no warning: ' + await t.text('oc-note'));
    await t.page.evaluate(() => { window.__FAKE.ocConfig = "unreadable"; });
    await t.page.click('#btn-oc-apply');
    await t.page.waitForFunction(() => /left it alone\.$/.test(document.getElementById('oc-note').textContent));
    ok(await t.text('oc-note') === 'Your opencode.json could not be read (it may have comments), so VastDeck left it alone.', 'a config it cannot read is left alone and said');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
    // Linux where sudo asks for a password: the command to run is shown.
    t = await open(browser, {os: "linux", term: {versions: {local: "0.19.1"}}, toolsSudo: true});
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.click('#term-tools > summary'); await t.page.waitForSelector('#tools-list .tool');
    await t.page.click('#btn-tools-install'); await done();
    o = await toolsOut();
    ok(/^Installing needs your password for sudo/.test(o[1]) && /^sudo apt-get install -y cmake python3 /.test(o[2]) && (await ticked()).length === 9, 'sudo with a password: the command is given, the ticks stay: ' + o.slice(1).join(' / '));
    await t.ctx.close();
    // A Mac: Homebrew, and when it is missing that is said.
    t = await open(browser, {os: "macos", term: {versions: {local: "0.19.1"}}, toolsNeed: "Homebrew (brew.sh)"});
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.click('#term-tools > summary'); await t.page.waitForSelector('#tools-list .tool');
    ok(/^Installed in your account with Homebrew/.test(await t.text('tools-how')) && await t.page.locator('#tools-list .tool').count() === 13, 'a Mac: Homebrew, thirteen packs');
    await t.page.click('#btn-tools-check'); await done();
    o = await toolsOut();
    ok(o[1] === 'The tools are installed with Homebrew, which is not there: it needs Homebrew (brew.sh).', 'no Homebrew: ' + o[1]);
    await t.ctx.close();
    // The phone: in Termux's distribution.
    t = await open(browser, {os: "android", term: {versions: {termux: {ubuntu: "0.19.1"}}, termux: {installed: true, distros: ["ubuntu"], allowed: true}}});
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.click('#term-tools > summary'); await t.page.waitForSelector('#tools-list .tool');
    ok(/^Installed in Ubuntu in Termux with apt/.test(await t.text('tools-how')) && await t.page.locator('#tools-list .tool').count() === 14, 'the phone: apt in Ubuntu in Termux');
    await t.page.click('#btn-tools-rec'); await t.page.click('#btn-tools-install'); await done();
    o = await toolsOut();
    ok(/^Installed: Compilers and build tools, Python, /.test(o[1]) && (await ticked()).length === 0, 'installed there: ' + o[1]);
    ok((await t.text('oc-how')).startsWith("OpenCode in Ubuntu in Termux uses the Deck's model"), 'OpenCode on the phone: ' + (await t.text('oc-how')).slice(0, 60));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AH. the terminal for the chat: set up in WSL2 or Windows, given to the chat on this PC, taken out');
  {
    const t = await open(browser, {ow: owSeed()}), {waitText, out} = psTools(t);
    const termOut = () => t.page.evaluate(() => [...document.querySelectorAll('#term-out > div')].map(d => d.textContent));
    const apply = async () => { await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456');
      await t.page.click('#btn-ps-apply'); return waitText('ps-ow-out', /^.*Done/); };
    const want = await t.page.evaluate(() => plan.id);
    await t.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; }, want);
    await t.page.click('.tabs button[data-tab="presets"]');
    await waitText('txt-term', /yet\.$/);
    ok(await t.text('txt-term') === 'Not set up in WSL2 yet.' && await t.page.inputValue('#sel-term-where') === 'wsl' && await t.page.locator('#term-where-f').isVisible(),
       'Windows: WSL2 first, not set up: ' + await t.text('txt-term'));
    ok(await t.text('btn-term-setup') === 'Set up' && await t.page.locator('#btn-term-start').isHidden() && await t.page.locator('#btn-term-stop').isHidden() && await t.page.locator('#term-out').isHidden(),
       'only Set up, and no empty output box');
    ok(await t.text('term-how') === 'In WSL2 it has your Linux distribution\'s tools, as your Linux user.', 'what WSL2 means: ' + await t.text('term-how'));
    // Applying while it was never set up asks Open WebUI nothing about machines.
    ok(await apply(), 'applied: ' + (await out()).join(' | '));
    ok(!(await t.fake()).owLog.some(l => /machines|terminal_servers/.test(l)) && !(await out()).some(l => /Terminal/.test(l)), 'never set up: nothing asked, nothing said');
    // Set up: install, start, and it is wanted in the chat from then on.
    await t.page.click('#btn-term-setup');
    ok(await waitText('txt-term', /runs in/), 'set up: ' + (await termOut()).join(' | '));
    let lines = await termOut();
    ok(lines[0] === 'Installing Open Terminal in WSL2 with uv (a few minutes the first time)…' && lines.includes('Installed 2 executables: open-terminal, owui') &&
       lines.includes('Open Terminal 0.19.1 is set up in WSL2 (Ubuntu).') && lines.includes('It runs on port 47218 of this PC.'), 'what Set up did: ' + lines.join(' | '));
    ok(await t.text('txt-term') === 'Open Terminal 0.19.1 runs in WSL2 (Ubuntu), on port 47218.' && await t.text('btn-term-setup') === 'Update' &&
       await t.page.locator('#btn-term-stop').isVisible() && await t.page.isChecked('#chk-term-chat'), 'running, Update and Stop offered, and given to the chat when applying');
    ok(await t.text('term-note') === 'Press Apply presets to give it to the chat.', 'says what is next: ' + await t.text('term-note'));
    // Apply: Open WebUI gets the machine with the key the program keeps.
    ok(await apply(), 'applied');
    let f = await t.fake(), m = (f.ow.machines || []).filter(x => x.id === 'vastdeck-terminal');
    ok(m.length === 1 && m[0].url === 'http://127.0.0.1:47218' && m[0].key === 'vdt_test_key' && m[0].name === 'This PC (WSL2)' && m[0].auth_type === 'bearer' && m[0].path === '/openapi.json' && m[0].enabled === true,
       'a machine in Open WebUI: ' + JSON.stringify(m));
    ok(!JSON.stringify(calls(f, 'webui_terminal')).includes('vdt_test_key') && !JSON.stringify(calls(f, 'terminal_settings')).includes('vdt_'), 'the page never had the key: the program put it there');
    ok((await out()).includes('Terminal “This PC (WSL2)” added. In a chat, pick it in the chat box\'s machine menu.'), 'and says how to use it: ' + (await out()).join(' | '));
    // A machine added by hand stays; applying again changes nothing.
    await t.page.evaluate(() => { const o = window.__FAKE.ow; o.machines.unshift({id: 'lab', name: 'Lab', url: 'http://10.0.0.5:8000', key: 'x'}); });
    const posts = () => t.fake().then(f => f.owLog.filter(l => l === 'POST /api/v1/configs/machines').length);
    const before = await posts();
    ok(await apply(), 'applied again');
    f = await t.fake();
    ok(await posts() === before && f.ow.machines.length === 2 && f.ow.machines[0].id === 'lab', 'nothing changed: not written again, and the hand-made machine stays');
    // Windows itself: the running one stops (it ran in WSL2); Set up there, then Apply renames it.
    await t.page.selectOption('#sel-term-where', 'windows');
    ok(await waitText('term-note', /^It stopped, as it ran in WSL2 \(Ubuntu\): press Start\.$/), 'moved to Windows: the WSL2 one stopped: ' + await t.text('term-note'));
    ok(await t.text('txt-term') === 'Not set up in Windows yet.' && (await t.fake()).term.place === 'windows', 'Windows: not set up there yet');
    await t.page.click('#btn-term-setup');
    ok(await waitText('txt-term', /runs in Windows/), 'set up in Windows: ' + (await termOut()).join(' | '));
    ok(await t.text('term-note') === 'Press Apply presets to give it to the chat again: it moved to Windows.' &&
       await t.text('term-how') === 'In Windows its commands run in cmd; the model is told to use powershell -Command for PowerShell.', 'moved: Apply again, and how Windows runs commands');
    ok(await apply(), 'applied');
    f = await t.fake(); m = f.ow.machines.filter(x => x.id === 'vastdeck-terminal');
    ok(m.length === 1 && m[0].name === 'This PC (Windows)' && f.ow.machines.length === 2, 'one machine, now This PC (Windows)');
    // The folder to start in: home or below it only.
    await t.page.fill('#in-term-dir', '/etc'); await t.page.dispatchEvent('#in-term-dir', 'change');
    ok(await waitText('term-note', /^Start in is ~ or a folder in it, like ~\/projects\.$/) && (await t.fake()).term.startDir === '', 'a folder outside the home: refused, and not kept');
    await t.page.fill('#in-term-dir', '~/projects'); await t.page.dispatchEvent('#in-term-dir', 'change');
    ok(await waitText('term-note', /^The new folder counts from its next start/) && (await t.fake()).term.startDir === '~/projects', '~/projects kept, from the next start');
    // Stop, then Start on a port that moved: Apply is needed again.
    await t.page.click('#btn-term-stop');
    ok(await waitText('txt-term', /not running\.$/), 'stopped: ' + await t.text('txt-term'));
    await t.page.evaluate(() => { window.__FAKE.termPortBusy = true; });
    await t.page.click('#btn-term-start');
    ok(await waitText('term-note', /^Press Apply presets to give it to the chat again: its port changed\.$/), 'the port moved: Apply again: ' + await t.text('term-note'));
    await t.page.click('#chk-term-auto');
    ok(await t.page.waitForFunction(() => window.__FAKE.term.autostart === true, null, {timeout: 3000}).then(() => true, () => false), 'Start it with VastDeck: kept by the program');
    // Off: Apply takes VastDeck's machine out, then asks nothing more.
    await t.page.click('#chk-term-chat');
    ok(await apply(), 'applied with the terminal off');
    f = await t.fake();
    ok(!f.ow.machines.some(x => x.id === 'vastdeck-terminal') && f.ow.machines.length === 1 && (await out()).includes('Terminal off: the one VastDeck added was taken out.'), 'off: taken out, the hand-made one kept');
    const n = (await t.fake()).owLog.length;
    ok(await apply(), 'applied once more');
    ok(!(await t.fake()).owLog.slice(n).some(l => /machines/.test(l)), 'then nothing more is asked about machines');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }
  {
    // Not an admin: skipped, and said. An Open WebUI 0.12 takes it under the old name;
    // one without terminals says so.
    const seed = owSeed();
    let t = await open(browser, {ow: seed, term: {versions: {wsl: '0.19.1'}, distro: 'Ubuntu', chat: true}});
    let {waitText, out} = psTools(t);
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.fill('#ps-ow-email', 'kid@example.com'); await t.page.fill('#ps-ow-pass', 'kid-pass-1'); await t.page.click('#btn-ps-apply');
    await waitText('ps-ow-out', /Done/);
    ok((await out()).includes('Terminal skipped: it needs an admin account.') && !(await t.fake()).term.running, 'not an admin: skipped, and not started for nothing');
    await t.ctx.close();
    t = await open(browser, {ow: Object.assign(owSeed(), {termRoute: 'terminal_servers'}), term: {versions: {wsl: '0.19.1'}, chat: true}});
    ({waitText, out} = psTools(t));
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    await waitText('ps-ow-out', /Done/);
    ok(((await t.fake()).ow.machines || []).some(x => x.id === 'vastdeck-terminal') && (await t.fake()).owLog.includes('POST /api/v1/configs/terminal_servers'), 'Open WebUI 0.12: added as a terminal server');
    ok((await t.fake()).term.running && (await out()).includes('Starting the terminal in WSL2…'), 'it was not running: started first');
    await t.ctx.close();
    t = await open(browser, {ow: Object.assign(owSeed(), {termRoute: 'none'}), term: {versions: {wsl: '0.19.1'}, chat: true}});
    ({waitText, out} = psTools(t));
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
    await waitText('ps-ow-out', /Done/);
    ok((await out()).includes('Terminal: This Open WebUI has no Open Terminal support. Update Open WebUI.'), 'no terminals in that Open WebUI: said: ' + (await out()).join(' | '));
    ok(!(await t.fake()).term.running, 'and the terminal was not started for it');
    await t.ctx.close();
  }
  {
    // Set up fails: said. Linux: no place to choose. The Android module: no card.
    let t = await open(browser, {term: {}, termFail: 'The install needs curl or wget in WSL2.'});
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.waitForFunction(() => document.getElementById('txt-term').textContent !== '', null, {timeout: 3000});
    await t.page.click('#btn-term-setup');
    await t.page.waitForFunction(() => document.querySelector('#term-out .err'), null, {timeout: 3000}).catch(() => {});
    ok((await t.page.locator('#term-out .err').innerText()) === 'The install needs curl or wget in WSL2.' && await t.text('txt-term') === 'Not set up in WSL2 yet.', 'Set up failed: said, nothing changed');
    await t.ctx.close();
    t = await open(browser, {os: 'linux'});
    await t.page.click('.tabs button[data-tab="presets"]');
    await t.page.waitForFunction(() => document.getElementById('txt-term').textContent !== '', null, {timeout: 3000});
    ok(await t.page.locator('#term-where-f').isHidden() && await t.text('term-how') === 'It runs in your own account, with the tools of your login shell.' && await t.text('txt-term') === 'Not set up in your account yet.', 'Linux: in your own account, nothing to choose: ' + await t.text('txt-term'));
    await t.ctx.close();
    // A Mac: the same, in the login shell (Homebrew's tools too), and named This Mac in the chat.
    t = await open(browser, {os: 'macos', ow: owSeed(), term: {versions: {local: '0.19.1'}, chat: true}});
    {
      const {waitText, out} = psTools(t);
      await t.page.click('.tabs button[data-tab="presets"]');
      await t.page.waitForFunction(() => document.getElementById('txt-term').textContent !== '', null, {timeout: 3000});
      ok(await t.text('term-how') === 'It runs in your own account, with the tools of your login shell (Homebrew\'s too).' && await t.page.locator('#term-where-f').isHidden(), 'a Mac: ' + await t.text('term-how'));
      await t.page.fill('#ps-ow-email', 'me@example.com'); await t.page.fill('#ps-ow-pass', 'pw-123456'); await t.page.click('#btn-ps-apply');
      await waitText('ps-ow-out', /Done/);
      ok(((await t.fake()).ow.machines || []).some(x => x.id === 'vastdeck-terminal' && x.name === 'This Mac') && (await out()).some(l => /^Terminal “This Mac” added\./.test(l)), 'given to the chat as This Mac');
      ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    }
    await t.ctx.close();
  }
  {
    // The Android module: in a Linux distribution inside Termux, run by Termux itself.
    const seed = Object.assign(owSeed(), {port: 8080});
    let ph = await open(browser, {os: 'android', edition: 'Android module', ow: seed, term: {termux: {installed: true, distros: ['debian', 'ubuntu'], allowed: false}, distro: 'ubuntu'}}, null, {viewport: {width: 420, height: 900}});
    const {waitText, out} = psTools(ph);
    await ph.page.click('.tabs button[data-tab="presets"]');
    await waitText('txt-term', /yet\.$/);
    ok(await ph.page.locator('#ps-term').isVisible() && await ph.text('txt-term') === 'Not set up in Ubuntu in Termux yet.', 'the phone: ' + await ph.text('txt-term'));
    ok(await ph.text('term-how') === 'Termux runs it in Ubuntu (proot-distro) as its own user, never as root, when VastDeck asks it to. For that, Set up turns on allow-external-apps in Termux\'s settings.',
       'says who runs it, and what Set up changes in Termux: ' + await ph.text('term-how'));
    const dopts = await ph.page.evaluate(() => [...document.querySelectorAll('#sel-term-where option')].map(o => o.value + '=' + o.textContent));
    ok(JSON.stringify(dopts) === '["debian=Debian","ubuntu=Ubuntu"]' && await ph.page.inputValue('#sel-term-where') === 'ubuntu' && await ph.text('lbl-term-auto') === 'Start it when the phone starts',
       'two distributions to choose from, and starting with the phone: ' + dopts.join(' | '));
    await ph.page.click('#btn-term-setup');
    ok(await waitText('txt-term', /runs in Ubuntu in Termux, on port 47218\.$/), 'set up and running: ' + await ph.text('txt-term'));
    ok(await ph.text('term-how') === 'Termux runs it in Ubuntu (proot-distro) as its own user, never as root, when VastDeck asks it to.', 'allow-external-apps is on now: no more said');
    const want = await ph.page.evaluate(() => plan.id);
    await ph.page.evaluate(w => { window.__FAKE.ow.list = [w.includes(':') ? w : w + ':latest']; }, want);
    await ph.page.fill('#ps-ow-port', '8080'); await ph.page.fill('#ps-ow-email', 'me@example.com'); await ph.page.fill('#ps-ow-pass', 'pw-123456'); await ph.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done/), 'applied on the phone');
    const m = ((await ph.fake()).ow.machines || []).find(x => x.id === 'vastdeck-terminal');
    ok(m && m.name === 'This phone (Ubuntu in Termux)' && m.url === 'http://127.0.0.1:47218' && (await out()).some(l => /^Terminal “This phone \(Ubuntu in Termux\)” added\./.test(l)), 'the phone\'s Open WebUI gets it: ' + JSON.stringify(m));
    await ph.page.selectOption('#sel-term-where', 'debian');
    ok(await waitText('term-note', /^It stopped, as it ran in Ubuntu in Termux: press Start\.$/) && (await ph.fake()).term.distro === 'debian' && await ph.text('txt-term') === 'Not set up in Debian in Termux yet.',
       'another distribution: the running one stops: ' + await ph.text('term-note'));
    ok(ph.errors.length === 0, 'no page errors ' + ph.errors.join(' | '));
    await ph.ctx.close();
    // Termux ignores the request (it has not read its settings yet): said, with what to do.
    ph = await open(browser, {os: 'android', edition: 'Android module', termuxDeaf: true, term: {termux: {installed: true, distros: ['ubuntu'], allowed: true}, versions: {termux: {ubuntu: '0.19.1'}}}});
    await ph.page.click('.tabs button[data-tab="presets"]');
    await ph.page.waitForFunction(() => document.getElementById('txt-term').textContent !== '', null, {timeout: 3000});
    ok(await ph.page.locator('#term-where-f').isHidden(), 'one distribution: nothing to choose');
    await ph.page.click('#btn-term-start');
    await ph.page.waitForFunction(() => document.querySelector('#term-out .err'), null, {timeout: 3000}).catch(() => {});
    ok(/^Termux did not run it\. Termux reads its allow-external-apps setting when it starts: close Termux/.test(await ph.page.locator('#term-out .err').innerText()), 'Termux did not answer: what to do');
    await ph.ctx.close();
    // No Termux: said, and nothing to press.
    ph = await open(browser, {os: 'android', edition: 'Android module', term: {termux: {installed: false, distros: [], allowed: false}}});
    await ph.page.click('.tabs button[data-tab="presets"]');
    await ph.page.waitForFunction(() => document.getElementById('term-how').textContent !== '', null, {timeout: 3000});
    ok(await ph.text('term-how') === 'It needs Termux (the F-Droid or GitHub build): install it and open it once.' && await ph.page.isDisabled('#btn-term-setup') && ph.errors.length === 0, 'no Termux: said, Set up off');
    await ph.ctx.close();
  }

  console.log('AO. side files are not models: saved ones taken out, sizes told by the weights, the file Hugging Face would hand out');
  {
    // Saved by an older VastDeck: GLM-4.6's importance matrix as if it were the model, and chosen.
    const glm = {key: "h:hf.co/mradermacher/GLM-4.6-Derestricted-v3-i1-GGUF:GLM-4.6-Derestricted-v3.imatrix.gguf", name: "GLM-4.6-Derestricted-v3-i1", custom: true, kind: "abl",
                 ollama: "hf.co/mradermacher/GLM-4.6-Derestricted-v3-i1-GGUF:GLM-4.6-Derestricted-v3.imatrix.gguf", vllm: null, sizeGB: {fp4: 0.7}, quant: "", defaultCtx: 32768, maxCtx: 0};
    const real = {key: "h:hf.co/u/Fine-8B-GGUF:Fine-8B-Q4_K_M.gguf", name: "Fine-8B · Q4_K_M", custom: true, kind: "abl", ollama: "hf.co/u/Fine-8B-GGUF:Fine-8B-Q4_K_M.gguf", vllm: null, sizeGB: {fp4: 4.9}, quant: "Q4_K_M", defaultCtx: 32768, maxCtx: 0};
    const tiny = {key: "h:hf.co/u/Weird-GGUF:Weird.gguf", name: "Weird", custom: true, kind: "abl", ollama: "hf.co/u/Weird-GGUF:Weird.gguf", vllm: null, sizeGB: {fp4: 0.5}, quant: "", defaultCtx: 32768, maxCtx: 0, params: 70};
    let t = await open(browser, {modelFiles: {"u/NoSize-GGUF": {repo: "u/NoSize-GGUF", ctx: 131072, params: 120.5, files: [
        {file: "NoSize.extra.gguf", quant: "", tag: "NoSize.extra.gguf", size_gb: 0.8}, {file: "NoSize-Q4_K_M.gguf", quant: "Q4_K_M", tag: "NoSize-Q4_K_M.gguf", size_gb: 70.1}],},
      "u/Swap-GGUF": {repo: "u/Swap-GGUF", ctx: 32768, files: [{file: "Swap-Q8_0.gguf", quant: "Q8_0", tag: "Swap-Q8_0.gguf", size_gb: 8.5}]}},
      modelChecks: {"u/Swap-GGUF:Swap-Q8_0.gguf": {ollama: "hf.co/u/Swap-GGUF:Swap-Q8_0.gguf", size_gb: 0.7}}},
      {"vd.models": [glm, real, tiny], "vd.pick": {model: glm.key, gpu: "h100", kind: "abl", sort: "downloads"}});
    const keys = await t.page.evaluate(() => custom.models.map(m => m.key));
    ok(JSON.stringify(keys) === JSON.stringify([real.key]) && await t.page.evaluate(() => pick.model) === 'q38' &&
       JSON.parse(await t.page.evaluate(() => localStorage.getItem('vd.models'))).length === 1, 'saved side files are taken out (by name, and by the weights), the choice goes back to the first model: ' + JSON.stringify(keys));
    ok(/^GLM-4\.6-Derestricted-v3-i1 was taken out of the model list: it is a side file of the model \(0\.7 GB\), not the model itself\..* Weird was taken out/.test(await t.text('txt-model')) &&
       await t.page.evaluate(() => document.getElementById('txt-model').classList.contains('warn')), 'and says so: ' + await t.text('txt-model'));
    // A name with no size in it: the base model's weights tell the side file apart.
    await t.page.evaluate(() => { document.getElementById('opt-showdraft').checked = true; return showModelFiles('u/NoSize-GGUF'); });
    await t.page.waitForFunction(() => document.querySelectorAll('#model-results .offer').length === 3);
    const r = await t.page.evaluate(() => [...document.querySelectorAll('#model-results .offer')].map(x => [x.querySelector('b').textContent, x.classList.contains('side'), x.querySelector('small').textContent]));
    ok(r[2][0] === 'NoSize.extra.gguf · 0.8 GB' && r[2][1] && !r[1][1] && /; it has 120\.5 billion weights\.$/.test(r[0][2]), 'a 0.8 GB file of a 120.5B model is a side file: ' + JSON.stringify(r));
    // The file Hugging Face would hand Ollama is much smaller than the one listed: refused.
    await t.page.evaluate(() => showModelFiles('u/Swap-GGUF'));
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('Q8_0')));
    await t.page.locator('#model-results .offer', {hasText: 'Q8_0'}).locator('button').click();
    await t.page.waitForFunction(() => /not the same file/.test(document.getElementById('txt-model').textContent));
    ok(await t.text('txt-model') === 'Hugging Face would hand Ollama 0.7 GB for Swap-Q8_0.gguf, which the listing gives as 8.5 GB: not the same file. Pick another size.' &&
       await t.page.evaluate(() => custom.models.length) === 1, 'a file that is not the one listed is refused, nothing added');
    // The weights are kept with the model and used for its estimates.
    ok(await t.page.evaluate(() => modelShape({m: {name: 'Odd', params: 30}, id: 'x', build: 'Q4_K_M', need: 18}).total === 30 &&
       modelShape({m: {name: 'Odd', params: 300}, id: 'x', build: 'Q4_K_M', need: 18}).total !== 300), 'the counted weights are used when they match the file');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AO2. gated models: a Hugging Face token, the files listed, the model downloaded by VastDeck on the instance');
  {
    const t = await open(browser, {modelFiles: {"meta/Gated-8B-GGUF": {repo: "meta/Gated-8B-GGUF", ctx: 131072, params: 8, gated: true, files: [
      {file: "Gated-8B-Q4_K_M.gguf", quant: "Q4_K_M", tag: "Q4_K_M", size_gb: 4.9, ollama: "hf.co/meta/Gated-8B-GGUF:Q4_K_M"}]},
      "u/Big-GGUF": {repo: "u/Big-GGUF", ctx: 131072, params: 8, files: [
      {file: "Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf", quant: "Q4_K_M", tag: "Q4_K_M", size_gb: 5.2, ollama: "hf.co/u/Big-GGUF:Q4_K_M",
       split: {kind: "gguf-split", parts: ["Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf", "Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf"]}}]}}});
    await t.page.fill('#in-hf-token', 'hf_abcdefghijklmnopqrstuvwxyz12');
    await t.page.click('#btn-hf-save');
    await t.page.waitForFunction(() => /ending in yz12, of me/.test(document.getElementById('txt-hf').textContent));
    ok(await t.page.inputValue('#in-hf-token') === '' && !(await t.page.evaluate(() => Object.values(localStorage).join('|'))).includes('hf_abcdef'), 'the token is saved by the program, never on the page');
    await t.page.click('.tabs button[data-tab="deck"]');
    await t.page.evaluate(() => showModelFiles('meta/Gated-8B-GGUF'));
    await t.page.waitForFunction(() => /Gated: VastDeck downloads it/.test(document.getElementById('model-results').textContent));
    await t.page.locator('#model-results .offer', {hasText: 'Q4_K_M'}).locator('button').click();
    await t.page.waitForFunction(() => custom.models.some(m => m.gated));
    const m = await t.page.evaluate(() => custom.models.find(m => m.gated));
    ok(m.hfRepo === 'meta/Gated-8B-GGUF' && m.hfFile === 'Gated-8B-Q4_K_M.gguf' && m.ollama === 'hf.co/meta/Gated-8B-GGUF:Q4_K_M' && !calls(await t.fake(), 'model_check').length, 'added without Ollama\'s check, kept as gated');
    const sc = await t.page.evaluate(() => { pick.model = custom.models.find(m => m.gated).key; render(); return prepScript(plan); });
    ok(sc.includes("T='@@VASTDECK_HF_TOKEN@@'") && sc.includes('https://huggingface.co/meta/Gated-8B-GGUF/resolve/main/Gated-8B-Q4_K_M.gguf') && /ollama create "\$MODEL"/.test(sc) &&
       !/ollama pull "\$MODEL"/.test(sc) && !sc.includes('hf_abcdef'), 'the preparation downloads it itself, the token left for the program to put in');
    // A model only there in parts: listed, joined on the instance, with room for it twice.
    await t.page.evaluate(() => showModelFiles('u/Big-GGUF'));
    await t.page.waitForFunction(() => /in 2 parts, joined on the instance/.test(document.getElementById('model-results').textContent));
    await t.page.locator('#model-results .offer', {hasText: 'Q4_K_M'}).locator('button').click();
    await t.page.waitForFunction(() => custom.models.some(m => m.split));
    const sp = await t.page.evaluate(() => { pick.model = custom.models.find(m => m.split).key; render(); return {sc: prepScript(plan), need: plan.need, disk: document.getElementById('txt-disk').textContent}; });
    ok(/--merge "\$D\/Big-Q4_K_M-00001-of-00002\.gguf" "\$D\/model\.gguf"/.test(sp.sc) && sp.sc.includes('resolve/main/Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf') && /NEED=1[01]\b/.test(sp.sc) &&
       /joining its parts 5\.2 GB/.test(sp.disk) && !sp.sc.includes('@@VASTDECK_HF_TOKEN@@'), 'parts: both downloaded, joined by llama.cpp\'s tool, room for twice its size, no token asked: ' + sp.disk);
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AP2. possibly modified GPUs: left out of offers and the recommendation unless included, marked when they are');
  {
    const cmp = Object.assign({}, offer, {id: 777, gpu_name: "CMP 170HX", vram_gb: 64, dph_total: 0.41});
    const pro = Object.assign({}, offer, {vram_gb: 96});
    const t = await open(browser, {offersStrict: [cmp, pro], gpuNames: ["CMP 170HX", "RTX PRO 6000 WS"],
      gpuSpeeds: {"CMP 170HX": {offers: 12, mem_bw: 1490, dlperf: 90, dph: 0.41, vram_gb: 64}, "RTX PRO 6000 WS": {offers: 3, mem_bw: 1790, dlperf: 200, dph: 1.4, vram_gb: 96}}});
    ok(await t.page.evaluate(() => !!moddedGpu('CMP 170HX', 64) && !moddedGpu('CMP 170HX', 8) && !!moddedGpu('RTX 2080 Ti', 22) && !moddedGpu('RTX 4090', 24) && !moddedGpu('Unknown X', 999)),
       'possibly modified: more memory than the card is sold with');
    await t.page.evaluate(() => { gpuSpeeds = window.__FAKE.gpuSpeeds; gpuSpeedsAt = Date.now(); renderGpuRec(); });
    ok(await t.page.evaluate(() => !gpuRec() || gpuRec().name !== 'CMP 170HX'), 'not recommended while left out: ' + await t.page.evaluate(() => JSON.stringify(gpuRec() && gpuRec().name)));
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    let names = await t.page.locator('#offers .offer b').allInnerTexts();
    ok(names.length === 1 && /RTX PRO 6000/.test(names[0]) && /1 possibly modified card was left out/.test(await t.text('txt-offers')), 'the modified card is left out of the offers, and said: ' + await t.text('txt-offers'));
    await t.idle().catch(() => {});
    await t.page.evaluate(() => { const e = document.getElementById('o-modded'); e.checked = true; e.dispatchEvent(new Event('change')); });
    ok(await t.page.evaluate(() => gpuRec() && gpuRec().name === 'CMP 170HX'), 'included: it can be recommended (cheap memory speed)');
    await t.page.click('#btn-launch');
    await t.page.waitForFunction(() => document.querySelectorAll('#offers .offer').length === 2);
    const row = await t.page.locator('#offers .offer', {hasText: 'CMP 170HX'}).innerText();
    ok(/Possibly modified/.test(row) && /64 GB reported, sold with 8 or 10 GB; a mining card on PCIe x4/.test(row), 'included: listed, marked, with the trade-off: ' + row.replace(/\n/g, ' | '));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AP. templates: Vast\'s list, chosen before the offer search, rented with it');
  {
    const card = (o) => Object.assign({hash: "", name: "", image: "", desc: "", href: "", ssh: true, jupyter: true, vm: false, portal: true, ollama: false, webui: false,
      pullsModel: false, arm: false, cuda: null, disk: 32, filters: {}, onstart: "entrypoint.sh", recommended: true, mine: false, private: false, count: 0, tags: []}, o);
    const owui = card({hash: "1ead0b0e0d216936a5e8781d2f45288c", name: "Open Webui (Ollama)", image: "vastai/openwebui:v0.12.4", desc: "Open Webui with Ollama backend",
      ollama: true, webui: true, pullsModel: true, arm: true, cuda: 12.8, filters: {cpu_arch: {in: ["amd64", "arm64"]}, cuda_max_good: {gte: 12.8}, gpu_ram: {gte: 16000}}});
    const comfy = card({hash: "677d08e76aa56a1c707ef50eb81ffa1c", name: "ComfyUI", image: "vastai/comfy:v0.46.0", desc: "Node based image generation", cuda: 13.2, disk: 32});
    const vm = card({hash: "2c18cabd8f2f0525c2ff8446f5d4e063", name: "Ubuntu 22.04 VM", image: "docker.io/vastai/kvm", vm: true, disk: 130, onstart: ""});
    const mine = card({hash: "0123456789abcdef0123456789abcdef", name: "My tools", image: "me/tools:1", recommended: false, mine: true, private: true, portal: false, jupyter: false, disk: 0, onstart: ""});
    const t = await open(browser, {offersStrict: [offer], statusSeq: {9001: [{status: "running", msg: "ok", addrs}]}, tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 0,
      templates: {recommended: [owui, vm, comfy], mine: [mine], ["hash:" + mine.hash]: [mine]}});
    ok(await t.text('tpl-name') === 'VastDeck (Open WebUI + Ollama)' && /^VastDeck's own setup/.test(await t.text('txt-tpl')), 'VastDeck\'s own setup until a template is chosen');
    await t.page.click('#btn-tpl');
    ok(await t.page.locator('#tpl').isVisible() && /VastDeck \(Open WebUI \+ Ollama\)/.test(await t.page.locator('#tpl-list').innerText()), 'Change template opens the list, on VastDeck\'s own');
    await t.page.locator('#seg-tpl button', {hasText: 'Recommended'}).click();
    await t.page.waitForFunction(() => document.querySelectorAll('#tpl-list .offer').length === 3);
    const rows = () => t.page.evaluate(() => [...document.querySelectorAll('#tpl-list .offer')].map(r => [r.querySelector('b').firstChild.textContent, r.classList.contains('off'), (r.querySelector('button') || {}).textContent || '', r.querySelector('b').textContent]));
    let r = await rows();
    ok(JSON.stringify(r.map(x => x.slice(0, 3))) === JSON.stringify([["Open Webui (Ollama)", false, "Use"], ["ComfyUI", false, "Use"], ["Ubuntu 22.04 VM", true, ""]]) &&
       /Open WebUI.*Open button.*Jupyter.*ARM.*CUDA 12\.8/.test(r[0][3]), 'Vast\'s recommended templates, a virtual machine last and greyed out: ' + JSON.stringify(r.map(x => x[3])));
    ok(/^3 of 3 template\(s\), as Vast recommends them\.$/.test(await t.text('tpl-note')) && (await t.fake()).tplAsked.join() === 'recommended', 'asked once, and counted');
    await t.page.locator('#seg-tpltag button', {hasText: 'Ollama'}).click();
    r = await rows();
    ok(r.length === 1 && r[0][0] === 'Open Webui (Ollama)', 'Show only: Ollama');
    await t.page.locator('#seg-tpltag button', {hasText: 'All'}).click();
    await t.page.fill('#tpl-q', 'node based');
    r = await rows();
    ok(r.length === 1 && r[0][0] === 'ComfyUI', 'search by what it is for');
    await t.page.fill('#tpl-q', '');
    await t.page.locator('#seg-tpl button', {hasText: 'My templates'}).click();
    await t.page.waitForFunction(() => document.querySelectorAll('#tpl-list .offer').length === 1);
    ok(/Yours, private/.test((await rows())[0][3]), 'your own templates, private ones marked');
    // A template link: looked up by its hash.
    await t.page.fill('#tpl-link', 'https://cloud.vast.ai/?ref_id=1&template_id=' + mine.hash);
    await t.page.click('#tpl-link-go');
    await t.page.waitForFunction(() => /^Found My tools/.test(document.getElementById('tpl-note').textContent));
    ok(await t.page.evaluate(() => tplTab === 'recent' && tplRecent[0].name === 'My tools'), 'a pasted link is looked up and listed under Used here');
    // Use the Open WebUI one.
    await t.page.locator('#seg-tpl button', {hasText: 'Recommended'}).click();
    await t.page.waitForFunction(() => document.querySelectorAll('#tpl-list .offer').length === 3);
    await t.page.locator('#tpl-list .offer', {hasText: 'Open Webui (Ollama)'}).locator('button').click();
    ok(await t.page.locator('#tpl').isHidden() && await t.text('tpl-name') === 'Open Webui (Ollama)' && /Template: Open Webui \(Ollama\)\.$/.test(await t.text('txt-want')) &&
       /^VastDeck uses the template's Ollama for .*The template's own model download at start is turned off.*Open button/.test(await t.text('txt-tpl')), 'chosen: shown on the card and in the search line: ' + await t.text('txt-tpl'));
    ok(await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.tpl')).hash) === owui.hash && await t.page.evaluate(() => plan.autoDisk === Math.max(40, Math.ceil((32 + plan.need + 5) / 10) * 10)) &&
       /^Auto disk \d+ GB: the template 32 GB, the model/.test(await t.text('txt-disk')), 'kept, and the disk counts the template\'s own room: ' + await t.text('txt-disk'));
    // Search and rent with it.
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    let f = await t.fake();
    ok(JSON.stringify(f.filters[0].templateFilters) === JSON.stringify(owui.filters), 'the offer search takes the template\'s own filters');
    await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.calls.some(c => c[0] === 'vast_create'), null, {timeout: 8000});
    f = await t.fake();
    const cr = calls(f, 'vast_create')[0][1];
    ok(cr.template === owui.hash && cr.image === '' && cr.env.OLLAMA_MODEL === '' && cr.env.WEBUI_NAME === 'VastDeck' && /OLLAMA_KEEP_ALIVE/.test(cr.onstart) &&
       / entrypoint\.sh$/.test(cr.onstart) && !/start\.sh/.test(cr.onstart.replace('entrypoint.sh', '')) && /ollama-added/.test(cr.onstart),
       'rented from the template: no image of ours, its start kept after ours, its own model download off: ' + JSON.stringify({template: cr.template, image: cr.image, onstart: cr.onstart.slice(-80)}));
    await t.idle(15000).catch(() => {});
    // Back to VastDeck's own.
    await t.page.click('#btn-tpl');
    await t.page.locator('#seg-tpl button', {hasText: 'VastDeck'}).click();
    await t.page.locator('#tpl-list .offer button').click();
    ok(await t.text('tpl-name') === 'VastDeck (Open WebUI + Ollama)' && await t.page.evaluate(() => localStorage.getItem('vd.tpl')) === 'null' &&
       await t.page.evaluate(() => offerFilter(plan, false).templateFilters === undefined && /start\.sh/.test(onstartScript(tpl))), 'back to VastDeck\'s own setup');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AR2. the template editor: made here, saved to Vast, rented by its parts, tested, deleted');
  {
    const t = await open(browser, {offersStrict: [offer], statusSeq: {9001: [{status: "running", msg: "ok", addrs}], 9002: [{status: "running", msg: "ok", addrs}]},
      tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 0, templates: {recommended: [], mine: []}});
    await t.page.click('#btn-tpl');
    await t.page.locator('#seg-tpl button', {hasText: 'Made here'}).click();
    ok(/No template made here yet/.test(await t.page.innerText('#tpl-list')), 'Made here: none yet');
    await t.page.locator('#tpl-list button', {hasText: 'New template'}).click();
    ok(await t.page.isVisible('#tpled') && await t.page.inputValue('#te-image') === 'ghcr.io/najip/vastdeck:ollama', 'the editor opens, on VastDeck\'s own image');
    await t.page.fill('#te-name', 'My Ollama');
    await t.page.fill('#te-ports', '8080, 7860');
    await t.page.selectOption('#te-ollama', 'other'); await t.page.fill('#te-oport', '21434');
    await t.page.fill('#te-env', 'OLLAMA_KEEP_ALIVE=-1\nHF=hf_abcdefghijklmnopqrstuvwxyz');
    await t.page.fill('#te-onstart', 'echo hello');
    await t.page.click('#te-save');
    ok(/looks like a key or token/.test(await t.page.innerText('#te-out')), 'a token in the settings is refused');
    await t.page.fill('#te-env', 'OLLAMA_KEEP_ALIVE=-1');
    await t.page.click('#te-save');
    ok(/Saved here\./.test(await t.page.innerText('#te-out')), 'saved here');
    let mt = await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.mytpl')));
    ok(mt.length === 1 && mt[0].name === 'My Ollama' && JSON.stringify(mt[0].ports) === '[8080,7860]' && mt[0].ollama === 21434 && !mt[0].vast, 'kept by VastDeck: ' + JSON.stringify(mt[0]));
    await t.page.click('#tpled-close');
    await t.page.locator('#tpl-list .offer', {hasText: 'My Ollama'}).locator('button', {hasText: 'Use'}).click();
    ok(await t.text('tpl-name') === 'My Ollama', 'used as the rental template');
    await t.page.click('#btn-launch');
    await t.page.waitForSelector('#offers .offer');
    await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.calls.some(c => c[0] === 'vast_create'), null, {timeout: 8000});
    let f = await t.fake();
    const cr = calls(f, 'vast_create')[0][1];
    ok(cr.image === 'ghcr.io/najip/vastdeck:ollama' && cr.template === null && cr.runtype === 'ssh' && cr.env['-p 8080:8080'] === '1' && cr.env['-p 7860:7860'] === '1' &&
       cr.env.OLLAMA_HOST === '127.0.0.1:21434' && cr.env.OLLAMA_KEEP_ALIVE === '-1' && /echo hello/.test(cr.onstart) && /start\.sh/.test(cr.onstart),
       'rented by its parts: image, ports, settings, launch mode, its start-up: ' + JSON.stringify({image: cr.image, runtype: cr.runtype, env: cr.env}));
    await t.idle(15000).catch(() => {});
    // Saved to Vast: a new one, then a new version of it.
    await t.page.click('#btn-tpl');
    await t.page.locator('#seg-tpl button', {hasText: 'Made here'}).click();
    await t.page.locator('#tpl-list .offer', {hasText: 'My Ollama'}).locator('button', {hasText: 'Edit'}).click();
    await t.page.click('#te-save-vast');
    ok(await waitTextIn(t, 'te-out', /Saved to your Vast account \(private\)/), 'saved to the Vast account');
    await t.page.click('#te-save-vast');
    await t.page.waitForTimeout(200);
    f = await t.fake();
    ok(f.tplSaved.length === 2 && f.tplSaved[0].vastId == null && f.tplSaved[1].vastId === 4243 && f.tplSaved[1].vastHash === 'abcdefabcdefabcdefabcdefabcdef01' &&
       JSON.stringify(f.tplSaved[0].ports) === '[8080,7860]' && f.tplSaved[0].env.some(e => e.k === 'OLLAMA_HOST') && /start\.sh/.test(f.tplSaved[0].onstart) && f.tplSaved[0].private === true,
       'a new one, then a new version of the same: ' + JSON.stringify(f.tplSaved[1]));
    // Test SSH: a cheap machine, a knock on SSH, destroyed.
    await t.page.click('#te-test');
    ok(await waitTextIn(t, 'te-out', /Test instance #\d+ destroyed\./, 20000) && /SSH answers \(SSH-2\.0-OpenSSH_9\.6\)/.test(await t.page.innerText('#te-out')), 'tested: ' + (await t.page.innerText('#te-out')).replace(/\n/g, ' | '));
    f = await t.fake();
    const tc = calls(f, 'vast_create').pop()[1];
    ok(tc.label === 'vastdeck-test' && calls(f, 'vast_destroy').some(c => c[1].id === 9002) && f.probed.length >= 1, 'rented as vastdeck-test, destroyed after');
    await t.page.click('#tpled-close');
    // Deleted: here and on Vast.
    const del = t.page.locator('#tpl-list .offer', {hasText: 'My Ollama'}).locator('button', {hasText: 'Delete'});
    await del.evaluate(b => { b.click(); b.click(); });   // page time runs fast: both clicks at once
    await t.page.waitForTimeout(200);
    f = await t.fake();
    ok(JSON.stringify(f.tplDeleted) === '[4244]' && (await t.page.evaluate(() => JSON.parse(localStorage.getItem('vd.mytpl')))).length === 0 && await t.text('tpl-name') === 'VastDeck (Open WebUI + Ollama)',
       'deleted here and on Vast; the rental template goes back to VastDeck\'s own: ' + JSON.stringify([f.tplDeleted, await t.page.evaluate(() => localStorage.getItem('vd.mytpl')), await t.text('tpl-name')]));
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AQ. a new rental that cannot be reached: keep it or destroy it (first launch only)');
  {
    const down = n => Array.from({length: n}, () => "ssh: connect to host x port 1: Connection timed out");
    const rent = async (scen, storage) => {
      const t = await open(browser, Object.assign({offersStrict: [offer], statusSeq: {9001: [{status: "running", msg: "ok", addrs}]}, tunnelPorts: {local_api: 11434, local_chat: 8081}, httpReadyAfter: 0}, scen), storage);
      await t.page.click('#btn-launch');
      await t.page.waitForSelector('#offers .offer');
      await t.idle();
      await dbl(t.page, '#offers .offer button');
      return t;
    };
    const asked = t => t.page.waitForFunction(() => !document.getElementById('askfail').hidden, null, {timeout: 20000});
    // Never reachable: asked, the alarm rings, Destroy.
    let t = await rent({sshFail: {"203.0.113.9:40123": "always", "ssh4.vast.ai:12345": "always"},
      logText: "Welcome to vast.ai\nsshd: error: Bind to port 22 on 0.0.0.0 failed: Address already in use."});
    await asked(t);
    ok(/^What the machine says: a port it needs is taken on the machine: sshd: error: Bind to port 22/.test(await t.text('askfail-why')) &&
       /== The instance's own output ==/.test(await t.text('askfail-log')) && /Pulling image/.test(await t.text('hostlog')) && await t.page.locator('#hostlog-w').isVisible(),
       'the machine\'s logs, read from Vast without SSH: shown under Activity, and the reason in the question: ' + await t.text('askfail-why'));
    ok((await t.fake()).logReads.includes('daemon') && (await t.fake()).logReads.includes('container'), 'both logs: Vast\'s on the machine, and the instance\'s own');
    ok(/^the machine's image has no SSH programs \("ssh: command not found"\).*press Repair SSH .* or destroy it\.$/.test(await t.page.evaluate(() =>
         hostWhy("2026-12-12 03:59:30 UTC: success, running ghcr.io/open-webui/open-webui_ollama/ssh", "Sat Dec 12 04:04:11 UTC 2026\n/.launch: line 48: ssh: command not found", true))),
       'the log line from a real failing rental is explained: no SSH programs in the image');
    ok(/^VastDeck rented instance #9001 but could not reach it: SSH did not come up after 30 tries/.test(await t.text('askfail-txt')) &&
       /^Without an answer, VastDeck destroys it in 1[45]:\d\d\.$/.test(await t.text('askfail-auto')) && await t.page.locator('#alarm-bar').isVisible(),
       'asked, with the reason and the time left, and the alarm rings: ' + await t.text('askfail-auto'));
    await t.page.click('#askfail-destroy');
    await t.idle();
    let f = await t.fake(), a = await t.activity();
    ok(calls(f, 'vast_destroy').length === 1 && calls(f, 'vast_destroy')[0][1].id === 9001 && (await t.conn()).id == null && await t.page.locator('#askfail').isHidden() &&
       has(a, /^Instance #9001 could not be reached, so it was destroyed\. Its billing has stopped/) && !has(a, /SSH did not come up after 30 tries \(/), 'Destroy it: destroyed, said so, no error on top');
    await t.ctx.close();
    // Keep trying, and the second round reaches it: the launch goes on.
    t = await rent({sshFail: {"203.0.113.9:40123": down(15), "ssh4.vast.ai:12345": down(15)}});
    await asked(t);
    await t.page.click('#askfail-retry');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 20000});
    await t.idle();
    f = await t.fake(); a = await t.activity();
    ok(calls(f, 'vast_destroy').length === 0 && has(a, /^Trying again to reach instance #9001/) && has(a, /^Done\./), 'Keep trying: tried again, reached it, and the chat opened');
    ok(await t.page.locator('#hostlog-w').isHidden(), 'reached: the machine\'s log panel goes away');
    await t.ctx.close();
    // Repair SSH and try again: Vast makes it again with the SSH repair; still refused, asked again.
    t = await rent({sshFail: {"203.0.113.9:40123": "always", "ssh4.vast.ai:12345": "always"}, logText: "/.launch: line 48: ssh: command not found"});
    await asked(t);
    ok(await t.page.evaluate(() => document.getElementById('askfail-repair').classList.contains('primary-ish')) && /no SSH programs/.test(await t.text('askfail-why')),
       'the logs say the image has no SSH: Repair SSH is suggested');
    await t.page.click('#askfail-repair');
    await t.page.waitForFunction(() => (window.__FAKE.onstarts || []).length === 1);
    await asked(t);
    f = await t.fake(); a = await t.activity();
    ok(f.onstarts[0].id === 9001 && /installing OpenSSH/.test(f.onstarts[0].onstart) && /-o AllowTcpForwarding=yes/.test(f.onstarts[0].onstart) && /start\.sh/.test(f.onstarts[0].onstart) &&
       has(a, /^Repairing SSH on instance #9001/) && calls(f, 'vast_destroy').length === 0, 'Repair SSH: the instance is made again with the SSH repair in its start-up, then VastDeck tries again');
    await t.page.click('#askfail-destroy'); await t.idle();
    await t.ctx.close();
    // Keep it: nothing destroyed, the launch stops.
    t = await rent({sshFail: {"203.0.113.9:40123": "always", "ssh4.vast.ai:12345": "always"}});
    await asked(t);
    await t.page.click('#askfail-keep');
    await t.idle();
    f = await t.fake(); a = await t.activity();
    ok(calls(f, 'vast_destroy').length === 0 && (await t.conn()).id === 9001 && has(a, /^Instance #9001 stays on your account and keeps billing/) && !has(a, /^Done\./), 'Keep it: kept, said it bills, the launch stops');
    await t.ctx.close();
    // Nobody answers: destroyed after the time set.
    t = await rent({sshFail: {"203.0.113.9:40123": "always", "ssh4.vast.ai:12345": "always"}}, {"vd.askfail": {on: true, after: 5}});
    await asked(t);
    await t.page.waitForFunction(() => document.getElementById('askfail').hidden, null, {timeout: 20000});
    await t.idle();
    f = await t.fake(); a = await t.activity();
    ok(calls(f, 'vast_destroy').length === 1 && has(a, /destroyed \(no answer in 5 minutes\)/), 'no answer in 5 minutes: destroyed');
    await t.ctx.close();
    // Turned off: the failure is told as before, nothing asked, nothing destroyed.
    t = await rent({sshFail: {"203.0.113.9:40123": "always", "ssh4.vast.ai:12345": "always"}}, {"vd.askfail": {on: false, after: 15}});
    await t.idle(30000);
    f = await t.fake(); a = await t.activity();
    ok(calls(f, 'vast_destroy').length === 0 && await t.page.locator('#askfail').isHidden() && has(a, /SSH did not come up after 30 tries/) &&
       await t.page.locator('#askfail-row').isHidden() && !(await t.page.isChecked('#opt-askfail')), 'turned off: not asked, the error as before, its setting hidden');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('AR. backups locked with recovery words: shown to write down, typed back into word boxes');
  {
    const t = await open(browser, {});
    await t.page.click('#bk summary');
    await t.page.waitForFunction(() => document.querySelectorAll('#bk-words li').length === 12);
    const shown = () => t.page.evaluate(() => [...document.querySelectorAll('#bk-words li')].map(l => l.textContent).join(' '));
    ok(await shown() === 'legal winner thank year wave sausage worth useful legal winner thank yellow' && await t.page.isDisabled('#btn-bk-save') &&
       /Write the 12 words down first/.test(await t.page.getAttribute('#btn-bk-save', 'title')), 'VastDeck makes 12 words to write down; Back up waits for the tick');
    await t.page.click('#btn-bk-wnew');
    await t.page.waitForFunction(() => document.querySelector('#bk-words li').textContent === 'letter');
    ok(!(await t.page.isChecked('#bk-wsaved')), 'New words: other words, and the tick is taken off');
    await t.page.check('#bk-wsaved');
    ok(!(await t.page.isDisabled('#btn-bk-save')), 'ticked: Back up is on');
    await t.page.click('#btn-bk-save');
    await t.page.waitForFunction(() => /Saved in your Downloads/.test(document.getElementById('bk-msg').textContent), null, {timeout: 3000});
    let f = await t.fake(); const sv = calls(f, 'backup_save')[0][1];
    ok(sv.words === true && sv.passphrase === 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above' && /locked with your recovery words\./.test(await t.text('bk-msg')),
       'saved with the words as the lock: ' + await t.text('bk-msg'));
    ok(await shown() === 'legal winner thank year wave sausage worth useful legal winner thank yellow' && !(await t.page.isChecked('#bk-wsaved')), 'the next backup gets new words');
    // Restore it: word boxes instead of a passphrase field.
    await t.page.locator('#bk-list .offer').first().locator('button').click();
    await t.page.waitForFunction(() => !document.getElementById('bk-win').hidden && document.querySelectorAll('#bk-wordin input').length === 12);
    ok(await t.page.locator('#bk-open').isHidden() && /Type its 12 recovery words/.test(await t.text('bk-info')) && /^Type or paste the 12 recovery words/.test(await t.text('bk-wcheck')),
       'a backup locked with words asks for them, one box a word');
    const paste = (n, text) => t.page.evaluate(([n, text]) => { const dt = new DataTransfer(); dt.setData('text/plain', text);
      document.querySelectorAll('#bk-wordin input')[n].dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }, [n, text]);
    const boxes = () => t.page.evaluate(() => [...document.querySelectorAll('#bk-wordin li')].map(l => [l.querySelector('input').value, l.className]));
    await paste(0, '1. letter 2. advice 3. cage 4. absurd 5. amount 6. doctor 7. acoustic 8. avoid 9. letter 10. advice 11. cage 12. above');
    await t.page.waitForFunction(() => /check out/.test(document.getElementById('bk-wcheck').textContent));
    let b = await boxes();
    ok(b.map(x => x[0]).join(' ') === 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above' && b.every(x => x[1] === 'good'), 'the whole phrase pasted into the first box fills all 12, and they check out');
    await t.page.fill('#bk-wordin li:nth-child(5) input', 'amoxx');
    await t.page.waitForFunction(() => /Word 5 is not in the word list/.test(document.getElementById('bk-wcheck').textContent));
    ok((await boxes())[4][1] === 'bad', 'a word not in the list is named and marked');
    await t.page.fill('#bk-wordin li:nth-child(5) input', 'doctor'); await t.page.fill('#bk-wordin li:nth-child(6) input', 'amount');
    await t.page.waitForFunction(() => /do not belong together/.test(document.getElementById('bk-wcheck').textContent));
    ok(true, 'two words swapped: told they do not belong together');
    // Typed word by word, the first 4 letters each, a space moving on.
    await t.page.evaluate(() => document.querySelectorAll('#bk-wordin input').forEach(i => { i.value = ''; }));
    await t.page.click('#bk-wordin li:nth-child(1) input');
    await t.page.keyboard.type('lett advi cage absu amou doct acou avoi lett advi cage abov');
    await t.page.waitForFunction(() => /check out/.test(document.getElementById('bk-wcheck').textContent));
    b = await boxes();
    ok(b.map(x => x[0]).join(' ') === 'lett advi cage absu amou doct acou avoi lett advi cage abov', 'typed with spaces: each word lands in its own box, 4 letters are enough');
    const sent = [];
    t.page.on('console', m => { if(m.text().startsWith('RESTORE:')) sent.push(m.text().slice(8)); });
    await t.page.evaluate(() => { const old = window.__TAURI__.core.invoke; window.__TAURI__.core.invoke = (c, a) => { if(c === 'backup_restore') console.log('RESTORE:' + a.passphrase); return old(c, a); }; });
    await Promise.all([t.page.waitForEvent('load'), dbl(t.page, '#btn-bk-restore')]);
    await t.page.waitForTimeout(250);
    ok(sent[0] === 'lett advi cage absu amou doct acou avoi lett advi cage abov' && has(await t.activity(), /Restored the backup made .*: settings, Vast API key, SSH key\./),
       'restored with the words as typed (the program reads the short forms): the keys came back');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  await browser.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
