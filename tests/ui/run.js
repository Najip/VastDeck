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

async function open(browser, scen, storage){
  const ctx = await browser.newContext({ viewport: {width: 1040, height: 900} });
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
    await t.page.click('[data-tab="deck"]'); await t.page.click('#btn-launch');
    await t.page.waitForFunction(() => window.__FAKE.opened.length > 0, null, {timeout: 8000}); await t.idle();
    const f = await t.fake(), a = await t.activity();
    ok(calls(f, 'vast_set_state').some(c => c[1].state === 'running'), 'asked Vast to start it');
    ok(calls(f, 'vast_create').length === 0 && calls(f, 'vast_search').length === 0, 'did not rent or search again');
    ok(has(a, /is stopped\. Starting it/), 'activity explains the resume');
    ok(f.opened[0] === 'http://localhost:8080', 'chat opened');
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
    await t.page.click('[data-tab="deck"]'); await t.page.locator('#seg-gpu button').first().click();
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
    await t.page.click('[data-tab="deck"]'); await t.page.click('#btn-launch');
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
    await t.page.click('[data-tab="connect"]');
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
    await t.page.click('[data-tab="connect"]');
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
    const t = await open(browser, null);
    ok((await t.page.locator('#plan .row').count()) === 7, 'Deck renders');
    await t.page.click('#btn-launch');
    ok((await t.page.locator('#toast').innerText()).includes('inside the VastDeck app'), 'explains it needs the app');
    ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));
    await t.ctx.close();
  }

  console.log('K. API key save paths; Start button; instance destroyed while the app is open');
  {
    let t = await open(browser, { hasKey: false, listError: "Vast.ai answered 401: Invalid user key (check the API key)" });
    await t.page.click('[data-tab="connect"]');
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
    await t.page.click('[data-tab="connect"]'); await t.page.waitForTimeout(100);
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

  await browser.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
