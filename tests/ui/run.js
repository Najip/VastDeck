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
  return { page, errors, ctx,
    fake: () => page.evaluate(() => { const f = Object.assign({}, window.__FAKE); delete f.emit; return JSON.parse(JSON.stringify(f)); }),
    activity: () => page.evaluate(() => [...document.querySelectorAll('#activity > div')].map(d => d.textContent)),
    conn: () => page.evaluate(() => JSON.parse(localStorage.getItem('vd.conn') || '{}')),
    idle: async (ms = 6000) => { await page.waitForFunction(() => document.getElementById('btn-cancel').hidden, null, {timeout: ms}); },
    text: id => page.evaluate(i => document.getElementById(i).textContent, id),
  };
}
const dbl = (page, sel) => page.evaluate(q => { const b = document.querySelector(q); b.click(); const armed = b.textContent; b.click(); return armed; }, sel);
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

  console.log('H. errors: zero credit; prep failure; second rent blocked; no API key');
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
    ok(has(await t.activity(), /You already have instance #95/), 'renting a second instance is blocked');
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
    // A Windows browser: the guide must still not guess the system from it.
    const t = await open(browser, null, null, {userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0'});
    ok((await t.page.locator('#seg-model button').count()) === 2 && (await t.page.locator('#sum .pill2').count()) === 5, 'Deck renders the chooser and summary');
    await t.page.click('[data-tab="manual"]');
    ok((await t.page.locator('#plan .row').count()) === 7, 'Manual shows the plan table');
    ok((await t.page.locator('#steps .gstep').count()) >= 10, 'Manual shows the guide steps');
    const general = await t.page.locator('#steps').innerText();
    ok(!/PowerShell/.test(general) && /This PC · Terminal/.test(general), 'with no app to ask, the general text, nothing guessed from the browser');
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
    await t.page.waitForTimeout(150);
    ok((await t.fake()).guard === false, 'close guard off again');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('L. model search: Abliterated / Regular, sizes, typed Ollama name, pasted address, secret guard');
  {
    const hits = [
      {id: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", downloads: 4601973, likes: 2751, created: "2026-08-16", uncensored: true},
      {id: "SC117/Qwen4-35B-A3B-abliterated-UD-GGUF", downloads: 2935089, likes: 657, created: "2026-12-04", uncensored: true, pullable: "no"},
      {id: "unsloth/Qwen3.8-27B-GGUF", downloads: 9000000, likes: 4000, created: "2026-08-10", uncensored: false}];
    const files = {"huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF": {repo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", ctx: 262144, files: [
      {file: "Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", quant: "Q4_K_M", tag: "Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", size_gb: 16.6},
      {file: "Huihui-Qwen3.8-27B-abliterated-IQ2.gguf", quant: "IQ2", tag: "Huihui-Qwen3.8-27B-abliterated-IQ2.gguf", size_gb: 7.9},
      {file: "Huihui-Qwen3.8-27B-abliterated-BF16.gguf", quant: "BF16", tag: "Huihui-Qwen3.8-27B-abliterated-BF16.gguf", size_gb: 120.5}]}};
    // what Hugging Face confirms Ollama would get: the model plus its image projector
    const checks = {"huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf":
      {ollama: "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-Q4_K_M.gguf", size_gb: 17.5}};
    const t = await open(browser, { modelHits: hits, modelFiles: files, modelChecks: checks, ollamaLib: {"llama3.3:70b": 42.5}, offersStrict: [offer],
      statusSeq: {9001: [{status: "running", addrs: [addrs[1]]}]} });
    ok((await t.page.locator('#seg-kind button[aria-pressed="true"]').innerText()) === 'Abliterated', 'search starts on Abliterated');
    await t.page.fill('#in-model', 'qwen'); await t.page.click('#btn-model-search');
    await t.page.waitForSelector('#model-results .offer');
    let rows = await t.page.locator('#model-results .offer b').allInnerTexts();
    ok(rows.length === 3 && rows[0].includes('Ollama library') && rows[1] === hits[0].id, 'abliterated results (plus the typed-name row): ' + rows.join(' | '));
    const off = t.page.locator('#model-results .offer.off');
    ok((await off.count()) === 1 && /cannot pull/.test(await off.innerText()) && (await off.locator('button').count()) === 0, 'an upload split over several files is listed but cannot be chosen');
    ok(/1 abliterated model\(s\).*that Ollama can pull.*1 more cannot be pulled/.test(await t.text('txt-model')), 'the count says how many are usable: ' + await t.text('txt-model'));
    ok((await t.fake()).searches[0].abliterated === true && (await t.fake()).searches[0].query === 'qwen', 'search sent with the abliterated filter');
    await t.page.locator('#seg-kind button', {hasText: 'Regular'}).click();
    await t.page.waitForFunction(() => window.__FAKE.searches.length === 2);
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('unsloth/')));
    ok((await t.fake()).searches[1].abliterated === false, 'toggle re-runs the search as Regular');
    await t.page.locator('#seg-kind button', {hasText: 'Abliterated'}).click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('huihui-ai/')));
    await t.page.locator('#model-results .offer', {hasText: 'huihui-ai/'}).locator('button').click();
    await t.page.waitForFunction(() => [...document.querySelectorAll('#model-results .offer b')].some(b => b.textContent.startsWith('Q4_K_M')));
    const sizes = await t.page.locator('#model-results .offer').allInnerTexts();
    ok(sizes.some(x => /Q4_K_M · 16.6 GB/.test(x) && /fits RTX PRO 6000 \(96 GB\)/.test(x)), 'size row says it fits the chosen GPU');
    ok(sizes.some(x => /BF16 · 120.5 GB/.test(x) && /too big for RTX PRO 6000/.test(x)), 'oversized file is marked too big');
    // a file Hugging Face will not hand to Ollama is refused with the reason, and nothing is added
    await t.page.locator('#model-results .offer', {hasText: 'IQ2 ·'}).locator('button').click();
    await t.page.waitForFunction(() => /Ollama cannot pull this file/.test(document.getElementById('txt-model').textContent));
    ok((await t.page.locator('#seg-model button').count()) === 2, 'a file Ollama cannot pull is not added');
    await t.page.locator('#model-results .offer', {hasText: 'Q4_K_M'}).locator('button').click();
    await t.page.waitForFunction(() => document.querySelectorAll('#seg-model button').length === 3);
    ok((await t.page.locator('#seg-model button[aria-pressed="true"]').innerText()).includes('Huihui-Qwen3.8-27B-abliterated · Q4_K_M'), 'chosen model became a selected chip');
    ok((await t.page.locator('#seg-model-m button').count()) === 3, 'the chip also shows on the Manual tab');
    ok((await t.text('sum')).includes('17.5 GB') && (await t.text('sum')).includes('65,536'), 'summary uses the confirmed size and a capped context: ' + await t.text('sum'));
    // rent with it
    await t.page.click('#btn-launch'); await t.page.waitForSelector('#offers .offer'); await t.idle();
    await dbl(t.page, '#offers .offer button');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    let f = await t.fake();
    ok(/^\{\nMODEL="hf\.co\/huihui-ai\/Huihui-Qwen3\.8-27B-abliterated-GGUF:Huihui-Qwen3\.8-27B-abliterated-Q4_K_M\.gguf"; NEED=18;/.test(f.scripts.prep), 'instance script pulls exactly that Hugging Face file');
    ok(calls(f, 'vast_create')[0][1].env.OLLAMA_CONTEXT_LENGTH === '65536' && calls(f, 'vast_create')[0][1].disk === 40, 'rented with its context and disk');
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
    // a model that does not fit warns; two cards fix it
    await t.page.locator('#seg-model button', {hasText: 'Qwen4-35B-A3B'}).click();
    ok(await t.page.locator('#txt-fit').isVisible() && /larger than the GPU memory/.test(await t.text('txt-fit')), 'warns when the model is bigger than the GPU');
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
    ok(/^≈\d+ tok\/s$/.test(await rowOf('H100 SXM').locator('.rk-nums .on').innerText()) && /fits up to 256K/.test(await rowOf('H100 SXM').locator('.rk-nums').innerText()), 'with an estimated speed and the longest context that fits');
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

  console.log('O. Manual tab: guide values, copy guard, views, progress, stacks, fixes');
  {
    const t = await open(browser, {});
    await t.page.click('[data-tab="manual"]');
    const nSteps = () => t.page.locator('#steps .gstep').count();
    ok((await nSteps()) === 18, 'full setup shows 18 steps for the Ollama stack: ' + await nSteps());
    ok((await t.text('prog')) === '0 of 18 steps done', 'progress starts at zero');
    const layout = () => t.page.evaluate(() => { const l = document.querySelector('.cols.manual > .col:first-child').getBoundingClientRect(),
      g = document.getElementById('guide-col'), r = g.getBoundingClientRect();
      return {left: Math.round(l.bottom), guide: Math.round(r.bottom), inner: g.scrollHeight > g.clientHeight + 100, overflow: getComputedStyle(g).overflowY}; });
    const wide = await layout();
    ok(wide.left === wide.guide && wide.inner && wide.overflow === 'auto', 'the guide scrolls in its own box, which ends with the left column: ' + JSON.stringify(wide));
    await t.page.setViewportSize({width: 700, height: 900});
    ok((await layout()).overflow === 'visible', 'on a narrow window the guide follows the page instead');
    await t.page.setViewportSize({width: 1040, height: 900});
    const tunnel = t.page.locator('#steps .gstep', {hasText: 'Open the tunnel'});
    ok((await tunnel.locator('pre').innerText()).includes('‹sshPort›') && (await tunnel.locator('.val.missing').count()) === 2, 'missing values are marked in the command');
    await tunnel.locator('.copy').click();
    ok((await tunnel.locator('.status').innerText()) === 'Fill in the SSH line first' && await t.page.evaluate(() => document.activeElement.id === 'in-line-m'), 'copy is refused and the field gets focus');
    await t.page.fill('#in-line-m', 'ssh -p 22022 root@ssh9.vast.ai -L 8080:localhost:8080');
    await t.page.fill('#m-ollama', '21434'); await t.page.dispatchEvent('#m-ollama', 'change');
    ok((await tunnel.locator('pre').innerText()) === 'ssh -i "$env:USERPROFILE\\.ssh\\vastdeck_ed25519" -p 22022 root@ssh9.vast.ai -N -L 11434:localhost:21434', 'tunnel command filled in, for PowerShell with VastDeck\'s key: ' + await tunnel.locator('pre').innerText());
    ok((await tunnel.locator('.where').innerText()) === 'This PC · PowerShell', 'Windows commands are marked as PowerShell');
    ok((await t.page.locator('#steps .gstep', {hasText: 'Test the tunnel'}).locator('pre').innerText()) === 'curl.exe -s http://localhost:11434/api/tags', 'PowerShell gets curl.exe');
    const partC = await t.page.locator('#steps .part', {hasText: 'Chat app on your own PC'}).innerText();
    ok(/winget install --id=astral-sh\.uv -e/.test(partC) && /open-webui serve --host 127\.0\.0\.1 --port 3000/.test(partC) && !/docker|WSL/i.test(partC), 'Open WebUI on Windows runs from PowerShell, without WSL or Docker');
    ok((await t.page.locator('#steps .gstep', {hasText: 'Start Open WebUI on your PC'}).locator('pre').innerText()).startsWith('$dir = "$HOME\\open-webui"'), 'the PowerShell block keeps its backslash');
    await tunnel.locator('.copy').click();
    ok((await tunnel.locator('.copy').innerText()) === 'Copied', 'complete command can be copied');
    await t.page.click('[data-tab="deck"]');
    ok((await t.text('i-addr')) === 'ssh9.vast.ai:22022' && (await t.page.inputValue('#p-ollama')) === '21434', 'the same values show on the Deck tab');
    await t.page.click('[data-tab="manual"]');
    const pull = t.page.locator('#steps .gstep', {hasText: 'Download the model'});
    ok((await pull.locator('pre').first().innerText()).startsWith('ollama pull orcarouter/qwen4-35b-a3b-abliterated'), 'model comes from the choice');
    const rent = t.page.locator('#steps .gstep', {hasText: 'Rent the instance'});
    ok(/RTX PRO 6000, quantity 1/.test(await rent.innerText()) && /50 GB\. It cannot be enlarged later/.test(await rent.innerText()) && /OLLAMA_CONTEXT_LENGTH = 131072/.test(await rent.innerText()), 'rent table uses GPU, disk and context');
    // public key: the app's own by default, typed one wins, a private key is refused
    const sshd = t.page.locator('#steps .gstep', {hasText: 'Make SSH work'});
    ok((await sshd.innerText()).includes("echo 'ssh-ed25519 AAAAKEY vastdeck' >> /root/.ssh/authorized_keys"), "this PC's public key is filled in");
    await t.page.fill('#m-pubkey', 'ssh-ed25519 AAAAMINE me@wsl');
    ok((await sshd.innerText()).includes("echo 'ssh-ed25519 AAAAMINE me@wsl'"), 'a typed public key replaces it');
    ok((await tunnel.locator('pre').innerText()) === 'ssh -p 22022 root@ssh9.vast.ai -N -L 11434:localhost:21434', 'with a key of your own the tunnel command names no key file');
    await t.page.fill('#m-pubkey', '-----BEGIN OPENSSH PRIVATE KEY----- abc');
    ok((await t.page.inputValue('#m-pubkey')) === '' && /looks like a key or token/.test(await t.text('txt-guard')), 'a private key is cleared at once');
    // part D: the chat on the web, by hand
    const d1 = t.page.locator('#steps .gstep', {hasText: 'Install cloudflared'});
    ok((await d1.locator('pre').innerText()) === 'winget install --id Cloudflare.cloudflared', 'part D installs cloudflared with winget');
    const d2 = t.page.locator('#steps .gstep', {hasText: 'Your own address: set it up'});
    await d2.locator('.copy').click();
    ok((await d2.locator('.status').innerText()) === 'Fill in the web address first' && await t.page.evaluate(() => document.activeElement.id === 'm-web'), 'the own address waits for its web address');
    await t.page.fill('#m-web', 'https://Chat.Example.com/');
    ok((await d2.locator('pre').innerText()).endsWith('cloudflared tunnel route dns vastdeck-chat chat.example.com'), 'a pasted link is trimmed to its host name and filled in');
    const d3 = await t.page.locator('#steps .gstep', {hasText: 'Put the chat on the web'}).locator('pre').allInnerTexts();
    ok(d3[0] === 'cloudflared tunnel --url http://127.0.0.1:3000' && d3[1] === 'cloudflared tunnel run --url http://127.0.0.1:3000 vastdeck-chat',
       'the quick link and the own address lead to the chat app on port 3000: ' + d3.join(' | '));
    ok(/https:\/\/chat\.example\.com/.test(await t.page.locator('#steps .gstep', {hasText: 'Put the chat on the web'}).innerText()), 'and say where the chat is then');
    await t.page.fill('#m-web', 'cfut_abcdefghijklmnopqrstuvwxyz0123456789');
    ok((await t.page.inputValue('#m-web')) === '' && /looks like a key or token/.test(await t.text('txt-web-m')), 'a token pasted as the address is cleared at once');
    // ticks, views, resets
    await t.page.locator('#steps .gstep', {hasText: 'Test the tunnel'}).locator('.tick input').check();
    await t.page.locator('#steps .gstep', {hasText: 'Rent the instance'}).locator('.tick input').check();
    ok((await t.text('prog')) === '2 of 18 steps done', 'ticks are counted');
    await t.page.locator('#seg-view button', {hasText: 'Daily session'}).click();
    ok((await nSteps()) === 7 && (await t.text('prog')) === '1 of 7 steps done', 'Daily session shows the 7 session steps (with starting Open WebUI and the web)');
    await t.page.locator('#seg-view button', {hasText: 'New instance'}).click();
    ok((await nSteps()) === 13, 'New instance hides the one-time steps: ' + await nSteps());
    await t.page.click('#reset-session');
    ok((await t.text('prog')) === '1 of 13 steps done', 'Untick session steps keeps the instance ticks');
    await t.page.click('#reset-instance');
    ok((await t.text('prog')) === '0 of 13 steps done' && (await t.page.inputValue('#m-addr')) === '', 'Reset for a new instance unticks and clears the pasted address');
    await t.page.locator('#seg-view button', {hasText: 'Full setup'}).click();
    // vLLM stack
    await t.page.locator('#seg-stack button', {hasText: 'vLLM'}).click();
    ok((await nSteps()) === 16 && (await t.page.locator('#steps .gstep', {hasText: 'Start the model server'}).count()) === 1, 'vLLM swaps the Ollama steps for its own: ' + await nSteps());
    ok((await t.page.locator('#steps .gstep', {hasText: 'Start the model server'}).locator('pre').innerText()).startsWith('vllm serve OBLITERATUS/Qwen4-35B-A3B-OBLITERATED'), 'vLLM command filled in');
    ok((await t.text('cmd')).startsWith('vllm serve') && (await t.page.locator('#plan .row').first().innerText()).includes('safetensors'), 'plan card follows the stack');
    await t.page.click('#btn-copy-cmd'); ok((await t.page.locator('#toast').innerText()) === 'Commands copied.', 'Copy commands works');
    await t.page.locator('#seg-stack button', {hasText: 'Ollama'}).click();
    // fixes and rules
    let fixes = await t.page.locator('#fixes .fix').allInnerTexts();
    ok(fixes.length === 20 && (await t.page.locator('#rules li').count()) === 5, 'fixes and safety rules are listed: ' + fixes.length);
    ok(fixes.some(x => /The term 'ssh' is not recognized/.test(x)) && !fixes.some(x => /docker/i.test(x)), 'Windows gets PowerShell fixes and no Docker ones');
    await t.page.fill('#in-fix', 'tools');
    const fx = await t.page.locator('#fixes .fix').allInnerTexts();
    ok(fx.length >= 1 && fx.every(x => /tool/i.test(x)), 'fix search narrows the list (' + fx.length + ')');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('O2. Manual tab on Linux, macOS and Android: each system its own terminal');
  {
    for(const [osName, label] of [["linux", "This PC · Terminal"], ["macos", "This Mac · Terminal"], ["android", "This phone · Termux"]]){
      const t = await open(browser, {os: osName});
      await t.page.waitForTimeout(100);
      // The page names the device: this PC, this Mac or this phone.
      const word = {linux: "PC", macos: "Mac", android: "phone"}[osName];
      await t.page.waitForFunction(w => document.getElementById('tab-deck').textContent.includes('This ' + w), word, {timeout: 5000}).catch(() => {});
      const deck = await t.text('tab-deck');
      ok(deck.includes('2 · This ' + word) && (word === 'PC' || !/this PC/i.test(deck)), osName + ': the page speaks of this ' + word);
      await t.page.click('[data-tab="manual"]');
      await t.page.fill('#in-line-m', 'ssh -p 22022 root@ssh9.vast.ai');
      const tunnel = t.page.locator('#steps .gstep', {hasText: 'Open the tunnel'});
      const cmd = await tunnel.locator('pre').innerText(), where = await tunnel.locator('.where').innerText();
      const steps = await t.page.locator('#steps .gstep').count(), partC = await t.page.locator('#steps .part', {hasText: 'Chat app on your own PC'}).count();
      const test = await t.page.locator('#steps .gstep', {hasText: 'Test the tunnel'}).locator('pre').innerText();
      const fixes = (await t.page.locator('#fixes .fix').allInnerTexts()).join(' | ');
      if(osName === "android"){
        ok(cmd === 'ssh -p 22022 root@ssh9.vast.ai -N -L 11434:localhost:11434 -L 8080:localhost:8080' && where === label, osName + ': Termux tunnel also reaches the instance chat: ' + cmd);
        ok(partC === 0 && steps === 15, osName + ': no "chat app on your own PC" part: ' + steps + ' steps');
        ok(/pkg install openssh/.test(fixes) && !/docker|PowerShell|uv tool/i.test(fixes), osName + ': Termux fixes only');
      }else{
        ok(cmd === 'ssh -i ~/.ssh/vastdeck_ed25519 -p 22022 root@ssh9.vast.ai -N -L 11434:localhost:11434' && where === label, osName + ': ' + where + ': ' + cmd);
        ok(test === 'curl -s http://localhost:11434/api/tags' && partC === 1 && steps === 18, osName + ': plain curl and its own part C');
        const c = await t.page.locator('#steps .part', {hasText: 'Chat app on your own PC'}).innerText();
        if(osName === "linux") ok(/docker run/.test(c) && /-e HOST=127\.0\.0\.1 -e PORT=3000/.test(c) && /docker API/.test(fixes) && !/PowerShell/.test(fixes), 'linux: Open WebUI in Docker on port 3000, Docker fixes');
        else ok(/uv tool install --python 3\.11 open-webui/.test(c) && /--port 3000/.test(c) && !/docker/i.test(c + fixes), 'macos: Open WebUI through uv, no Docker');
      }
      // part D: cloudflared installed the system's own way, serving the chat on this device
      const cfd = await t.page.locator('#steps .gstep', {hasText: 'Install cloudflared'}).locator('pre').innerText();
      const web = await t.page.locator('#steps .gstep', {hasText: 'Put the chat on the web'}).locator('pre').first().innerText();
      const how = {linux: /cloudflared-linux-amd64\.deb\nsudo dpkg -i cloudflared\.deb$/, macos: /^brew install cloudflared$/, android: /^pkg install cloudflared$/}[osName];
      ok(how.test(cfd) && web === 'cloudflared tunnel --url http://127.0.0.1:' + (osName === 'android' ? 8080 : 3000),
         osName + ': part D: ' + cfd.split('\n').pop() + ' | ' + web);
      ok(t.errors.length === 0, osName + ': no page errors ' + t.errors.join(' | '));
      await t.ctx.close();
    }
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
    await t.page.click('#seg-web button:has-text("Quick link")');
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
    await t.page.click('#seg-web button:has-text("Own address")');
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
    ok(await t.page.locator('#bk-pass2').isHidden(), 'the second passphrase field waits for a passphrase');
    await t.page.fill('#bk-pass', 'short'); await t.page.dispatchEvent('#bk-pass', 'input');
    ok(!(await t.page.locator('#bk-pass2').isHidden()), 'and shows with one');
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
    ok((await t.page.inputValue('#bk-pass')) === '' && await t.page.locator('#bk-pass2').isHidden(), 'the passphrase fields are emptied');
    ok((await t.page.locator('#bk-list .offer').count()) === 1 && /with the keys, locked/.test(await t.page.locator('#bk-list .offer').first().innerText()), 'the new backup is listed');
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
  const owSeed = () => ({port: 8080,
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
    await t.page.click('.tabs button[data-tab="manual"]');
    const envRow = await t.page.evaluate(() => [...document.querySelectorAll('#steps tr')].map(r => r.textContent).find(x => /^Environment/.test(x)) || '');
    ok(envRow.includes('OLLAMA_FLASH_ATTENTION = 0, OLLAMA_KV_CACHE_TYPE = ' + kv2 + ', OLLAMA_KEEP_ALIVE = 24h'), 'the Manual guide shows the same settings: ' + envRow);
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

    // Apply to Open WebUI on this PC.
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
      'GET /api/models', 'GET /api/v1/models/model?id=vd-vastdeck-chat', 'POST /api/v1/models/create', 'GET /api/v1/chats/config', 'POST /api/v1/chats/config']), 'the calls, in order: ' + f.owLog.join(', '));
    ok((await out()).some(l => /^GitHub tools: VastDeck has no GitHub sign-in or token \(Keys for the chat\), so the chat has none\.$/.test(l)), 'no GitHub sign-in or token: said, and nothing set');
    ok(calls(f, 'webui_call').every(c => c[1].port === 8080) && calls(f, 'webui_call').slice(2).every(c => c[1].token === 'tok-0'), 'all to port 8080, signed in');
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
    ok(await t.page.inputValue('#ps-ow-pass') === '', 'the password field is emptied');
    const kept = await t.page.evaluate(() => Object.keys(localStorage).map(k => k + '=' + localStorage.getItem(k)).join('\n'));
    ok(!kept.includes('pw-123456') && kept.includes('vd.webui={"port":8080,"email":"me@example.com"}'), 'the password is never kept; the port and email are');
    // Again, after a change by hand in Open WebUI: nothing twice, the hand change kept.
    await t.page.evaluate(() => { const F = window.__FAKE; F.ow.models['vd-vastdeck-chat'].params.temperature = 0.6; F.owLog = []; });
    await t.page.fill('#ps-ow-pass', 'pw-123456');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /Done\./), 'applied again');
    f = await t.fake();
    ok(f.ow.memories.length === 2 && (await out()).some(l => /0 added, 2 already there/.test(l)), 'memories are not added twice');
    ok(f.owLog.includes('POST /api/v1/models/model/update') && !f.owLog.includes('POST /api/v1/models/create') && f.ow.models['vd-vastdeck-chat'].params.temperature === 0.6 &&
       f.ow.models['vd-vastdeck-chat'].params.think === true, 'the chat model is updated; a setting changed by hand in Open WebUI is kept');
    ok(!f.owLog.includes('POST /openai/config/update') && !f.owLog.includes('POST /ollama/config/update'), 'the OpenAI and Ollama connections are left alone when already as wanted');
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
    await t.page.fill('#ps-ow-port', '8080'); await t.page.fill('#ps-ow-pass', 'x');
    await t.page.click('#btn-ps-apply');
    ok(await waitText('ps-ow-out', /No Open WebUI answers on port 8080/) && (await t.fake()).owLog.join() === 'GET /api/config', 'another program on the port gets no password');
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
    ok(Object.keys(pushed).every(k => ['vd.pick', 'vd.opt', 'vd.models', 'vd.gpus', 'vd.autochat', 'vd.log', 'vd.guide.view', 'vd.guide.done', 'vd.guide.pub', 'vd.guide.web', 'vd.web', 'vd.conn', 'vd.presets'].includes(k)), 'only what a backup holds went up: ' + Object.keys(pushed).join(','));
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
    ok(JSON.stringify(await recChips('seg-gpu')) === '["RTX A6000"]' && !(await sug()).length && JSON.stringify(await recChips('seg-gpu-m')) === '["RTX A6000"]',
       'now it is in the list, marked recommended (the Manual tab too)');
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
    ok(await waitText('ps-ow-out', /Done\./), 'applied again');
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
    ok(JSON.stringify(opts) === JSON.stringify(['', base, 'qwen3:1.7b']), 'the models Open WebUI listed are offered: ' + opts.join(','));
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

  await browser.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
