// The KernelSU WebUI bridge (src/bridge-ksu.js) with the real Android program
// behind it, run on Linux: the page gets a stand-in `ksu` object whose spawn runs
// the command line here (the module's path is mapped to a temporary folder), the
// way the KernelSU manager runs it as root on the phone. ssh is a stand-in that
// runs the "remote" script on this machine.
//
//   cargo build --no-default-features --features cli --bin vastdeck-cli
//   VD_CLI=target/debug/vastdeck-cli VD_KEYGEN=/path/to/ssh-keygen \
//     NODE_PATH=$(npm root -g) node tests/android/bridge-test.js
//   (optional VD_CLI_GATE=a build with --features gate: checks the refusal banner)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { execFile } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let failed = 0;
const ok = (c, m) => { if (c) console.log('   ok  ' + m); else { failed++; console.log('   FAIL ' + m); } };
const MODULE = '/data/adb/modules/vastdeck';
const URL = 'file://' + path.resolve(__dirname, '../../src/index.html');

function setup(cli) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-bridge-'));
  const bin = path.join(root, 'bin'), home = path.join(root, 'home');
  fs.mkdirSync(bin); fs.mkdirSync(home);
  fs.copyFileSync(cli, path.join(bin, 'vastdeck-cli')); fs.chmodSync(path.join(bin, 'vastdeck-cli'), 0o755);
  fs.copyFileSync(process.env.VD_KEYGEN, path.join(bin, 'ssh-keygen')); fs.chmodSync(path.join(bin, 'ssh-keygen'), 0o755);
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\n# stand-in: run the remote command on this machine\nfor last; do :; done\nexec sh -c "$last"\n', {mode: 0o755});
  return {root, bin, home};
}

async function open(browser, env) {
  const page = await (await browser.newContext({viewport: {width: 420, height: 900}})).newPage();
  const errors = [], commands = [];
  page.on('pageerror', e => errors.push(e.message));
  // The manager's side of ksu.spawn: run the command line, hand back its lines.
  await page.exposeFunction('__vdRun', cmd => new Promise(resolve => {
    commands.push(cmd);
    const local = cmd.split(MODULE + '/bin/').join(env.bin + '/');
    execFile('/bin/sh', ['-c', local], {env: Object.assign({}, process.env, {VASTDECK_HOME: env.home}), timeout: 60000},
      (err, stdout) => resolve({code: err ? (err.code || 1) : 0, lines: String(stdout).split('\n').filter(Boolean)}));
  }));
  await page.addInitScript(() => {
    window.ksu = {
      spawn(cmd, args, opts, cb) {
        window.__vdRun(cmd).then(r => { r.lines.forEach(l => window[cb].stdout.emit('data', l)); window[cb].emit('exit', r.code); });
      },
      exec(cmd, opts, cb) { window.__vdRun(cmd).then(r => window[cb](r.code, r.lines.join('\n'), '')); },
      toast() {}
    };
  });
  await page.goto(URL);
  return {page, errors, commands, text: id => page.evaluate(i => document.getElementById(i).textContent, id)};
}

(async () => {
  const browser = await chromium.launch();

  console.log('1. the page runs on the module program');
  const env = setup(process.env.VD_CLI);
  const t = await open(browser, env);
  await t.page.waitForFunction(() => /Android edition/.test(document.getElementById('edtag').textContent), null, {timeout: 15000});
  ok(true, 'it reports itself: ' + await t.text('edtag'));
  await t.page.waitForFunction(() => /This phone/.test(document.getElementById('tab-deck').innerText), null, {timeout: 10000}).catch(() => {});
  const deckText = await t.page.innerText('#tab-deck');
  ok(/2 · This phone/i.test(deckText) && !/this PC/i.test(deckText), 'the page speaks of this phone, not this PC: ' + (deckText.match(/.{0,30}(this PC|This phone).{0,10}/i) || [''])[0]);
  await t.page.waitForFunction(() => /OpenSSH is installed/.test(document.getElementById('txt-ssh').textContent), null, {timeout: 10000});
  ok(true, 'the ssh that comes with the module is found');
  ok(t.commands.every(c => /^\/data\/adb\/modules\/vastdeck\/bin\/vastdeck-cli (call [a-z_]+ [A-Za-z0-9+/=]+|run [A-Za-z0-9+/=]+)$/.test(c)), 'every command line is the program plus base64 (' + t.commands.length + ' calls)');
  ok(!t.commands.some(c => /\bexit\b/.test(c)), 'no command line contains exit');

  console.log('2. key, API key, a command on the "instance"');
  await t.page.click('#btn-key-make');
  await t.page.waitForFunction(() => /SSH key ready/.test(document.getElementById('txt-key').textContent), null, {timeout: 15000});
  ok(fs.existsSync(path.join(env.home, '.ssh', 'vastdeck_ed25519')), 'Create key makes the key in the module\'s folder');
  // A made-up key: the program saves it, asks the real Vast API (HTTPS from the
  // program itself), is refused, and takes the key back out.
  await t.page.fill('#in-api', 'abcdef123456');
  await t.page.click('#btn-api-save');
  const idle = () => t.page.waitForFunction(() => document.getElementById('btn-cancel').hidden, null, {timeout: 60000});
  await t.page.waitForFunction(() => /Save key failed/.test(document.getElementById('activity').textContent), null, {timeout: 60000});
  await idle();
  const a1 = await t.page.evaluate(() => document.getElementById('activity').textContent);
  ok(/Vast did not accept that key, so it was not kept/.test(a1) && /answered 401/.test(a1), 'the key is checked with Vast over HTTPS and a wrong one is not kept');
  ok(/API key: not saved/.test(await t.text('txt-api')), 'the page says so: ' + await t.text('txt-api'));
  await t.page.fill('#in-line', 'ssh -p 2222 root@127.0.0.1');
  await t.page.waitForFunction(() => document.getElementById('i-addr').textContent.startsWith('127.0.0.1:2222'), null, {timeout: 5000});
  await t.page.fill('#in-cmd', 'echo hello-from-instance; echo to-stderr >&2; exit 4');
  await t.page.click('#btn-cmd');
  await t.page.waitForFunction(() => /\(exit code 4\)/.test(document.getElementById('activity').textContent), null, {timeout: 20000});
  const act = await t.page.evaluate(() => [...document.querySelectorAll('#activity > div')].map(d => d.textContent));
  ok(act.includes('hello-from-instance') && act.includes('to-stderr'), 'its output streams into Activity');
  ok(act.some(l => l === '(exit code 4)'), 'and its exit code arrives');

  console.log('3. log and Manual tab');
  await t.page.click('[data-tab="log"]');
  await t.page.waitForFunction(() => /finished with exit code 4/.test(document.getElementById('log-out').textContent), null, {timeout: 15000});
  ok(true, 'the Log tab follows the log file');
  await t.page.click('[data-tab="manual"]');
  const where = await t.page.locator('#steps .gstep', {hasText: 'Open the tunnel'}).locator('.where').innerText();
  ok(where === 'This phone · Termux', 'the Manual tab writes for Termux: ' + where);
  ok(t.errors.length === 0, 'no page errors ' + t.errors.join(' | '));

  if (process.env.VD_CLI_GATE) {
    console.log('4. a release build on an unsupported device');
    const g = await open(browser, setup(process.env.VD_CLI_GATE));
    await g.page.waitForFunction(() => document.querySelector('.banner.warnbar'), null, {timeout: 15000});
    ok((await g.page.innerText('.banner.warnbar')) === 'VastDeck does not support this device.', 'a banner says so, and nothing more');
    ok(await g.page.isDisabled('#btn-launch') && await g.page.isDisabled('#btn-offers'), 'renting is switched off');
    ok(g.errors.length === 0, 'no page errors ' + g.errors.join(' | '));
  }

  await browser.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
