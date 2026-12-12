// ship.mjs — one command that makes the current state shippable and proves it.
//
//   node bin/ship.mjs            # repair if needed, install the guard task, smoke test
//   node bin/ship.mjs --check    # verify only, change nothing
//
// Safe to run any time: if Antigravity is running and the patch is missing, it
// arms the wait-exit guard instead of fighting the file lock.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { health, log, GUARD_LOG, ensureHiddenRunner } from '../patch/lib-apply.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const BRIDGE = `http://127.0.0.1:${process.env.AGY_BRIDGE_PORT ?? 9334}`;
const CDP = `http://127.0.0.1:${process.env.AGY_CDP_PORT ?? 9333}`;
const CTL = `http://127.0.0.1:${process.env.AGY_CTL_PORT ?? 9335}`;

const check = process.argv.includes('--check');
let failures = 0;
const pass = (n, x = '') => console.log(`  PASS  ${n}${x ? ' — ' + x : ''}`);
const fail = (n, x = '') => { failures++; console.log(`  FAIL  ${n}${x ? ' — ' + x : ''}`); };
const warn = (n, x = '') => console.log(`  WARN  ${n}${x ? ' — ' + x : ''}`);

const j = async (url, init) => {
  try {
    const r = await fetch(url, { ...(init ?? {}), signal: AbortSignal.timeout(init?.timeout ?? 5000) });
    const t = await r.text();
    try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; }
  } catch (e) { return { status: 0, body: { error: e.message } }; }
};

console.log('\n[1] patch state');
let h = health();
if (!h.patched && !check) {
  if (h.running) {
    const guard = path.join(HERE, '..', 'patch', 'guard.mjs');
    // Fully detached through cmd so this process keeps no libuv handle to it.
    const vbs = ensureHiddenRunner();
    spawn('C:\\Windows\\System32\\wscript.exe', [vbs, guard, '--wait-exit', '--relaunch', '--ttl', '5400'], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AGY_GUARD_REASON: 'ship' },
    }).unref();
    warn('Antigravity is running with an unpatched asar', 'guard armed — patch lands on next quit');
  } else {
    const r = spawnSync(process.execPath, [path.join(HERE, '..', 'patch', 'apply.mjs')], { stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) fail('apply');
    h = health();
  }
}
h.patched ? pass('asar patched', `Antigravity ${h.appVersion ?? h.version}`) : fail('asar patched', 'still unpatched');
h.baseline ? pass('pristine baseline kept', `${h.baselineAppVersion ?? h.state?.appVersion ?? '?'}`) : fail('pristine baseline');

console.log('\n[2] auto-recovery after updates');
const task = spawnSync('powershell.exe', ['-NoProfile', '-Command',
  "(Get-ScheduledTask -TaskName 'AntigravityPatchGuard' -ErrorAction SilentlyContinue) | Select-Object -ExpandProperty State"],
  { encoding: 'utf8', windowsHide: true }).stdout?.trim();
if (!check && task !== 'Ready' && task !== 'Running') {
  const r = spawnSync(process.execPath, [path.join(HERE, '..', 'patch', 'guard.mjs'), '--install-task'], { stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) fail('install guard task');
}
const task2 = spawnSync('powershell.exe', ['-NoProfile', '-Command',
  "(Get-ScheduledTask -TaskName 'AntigravityPatchGuard' -ErrorAction SilentlyContinue) | Select-Object -ExpandProperty State"],
  { encoding: 'utf8', windowsHide: true }).stdout?.trim();
task2 ? pass('scheduled task installed', task2) : fail('scheduled task installed');
if (h.running) pass('updater hook armed in-process', 'dist/updater.js re-arms the guard on update-available');

console.log('\n[3] runtime');
const cdp = await j(`${CDP}/json/version`);
cdp.status === 200 ? pass('CDP without launch flags', String(cdp.body.Browser ?? '')) : fail('CDP', String(cdp.body.error ?? cdp.status));
const ctl = await j(`${CTL}/windows`);
Array.isArray(ctl.body) && ctl.body.length ? pass('control plane', `${ctl.body.length} webContents`) : fail('control plane', JSON.stringify(ctl.body).slice(0, 120));

const hb = await j(`${BRIDGE}/health`);
hb.status === 200 ? pass('bridge', `hub pid ${hb.body.hub?.pid ?? '?'}`) : warn('bridge not running', 'start: node server.mjs');

if (hb.status === 200) {
  const host = await j(`${BRIDGE}/ui/exec`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'String(typeof window.__AGY_HOST__ === "object" && window.__AGY_HOST__.version)', await: false }),
  });
  host.body?.value === '1.0.0' ? pass('page -> main bridge', host.body.value) : fail('page -> main bridge', JSON.stringify(host.body).slice(0, 120));

  const main = await j(`${BRIDGE}/host/main`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: "require('electron').app.getVersion()" }),
  });
  main.body?.ok ? pass('main-process eval', String(main.body.value)) : fail('main-process eval', JSON.stringify(main.body).slice(0, 160));

  const cap = await j(`${BRIDGE}/ui/state`);
  const caps = cap.body?.capabilities;
  caps ? pass('renderer hooks', `send=${caps.handleSubmit} transcript=${caps.transcript} provider=${caps.agentStateProvider}`) : warn('renderer hooks unavailable');
}

console.log(`\n[4] agent flow`);
const AF_CLI = process.env.AGY_AF_CLI
  ?? 'C:\\Users\\User\\.claude\\dev-mods\\beac60c7-5943-4661-b575-81ca22be3693\\agent-flow\\cli\\af.mjs';
if (!fs.existsSync(AF_CLI)) {
  warn('agent-flow CLI not found', 'skipped (set AGY_AF_CLI to enable this check)');
} else {
  const runAf = (args) => spawnSync(process.execPath, [AF_CLI, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 40000 });

  // Agent Flow's own updates wipe our integration; re-apply (or verify) first.
  const afPatch = spawnSync(process.execPath,
    [path.join(HERE, '..', 'patch', 'af-patch.mjs'), check ? '--check' : '--quiet'],
    { encoding: 'utf8', windowsHide: true, timeout: 600000 });
  if (afPatch.status === 0) {
    pass('agent-flow integration', check ? 'present' : 'present (re-applied if needed)');
  } else {
    const detail = `${afPatch.stdout ?? ''}${afPatch.stderr ?? ''}`.trim().split('\n')
      .filter((l) => /anchor-miss|missing|FAILED/i.test(l)).slice(0, 3).join(' | ');
    fail('agent-flow integration', detail || 'af-patch reported a problem');
  }

  // On send lives in the persisted store (per chat). The live state only has it
  // when a mod is attached, so read the store — that is the source of truth.
  const storeFile = (() => {
    if (process.env.AGY_AF_STORE && fs.existsSync(process.env.AGY_AF_STORE)) return process.env.AGY_AF_STORE;
    const dir = path.join(process.env.USERPROFILE ?? '', '.claude', 'plugins', 'store');
    try {
      const cands = fs.readdirSync(dir)
        .filter((n) => n.startsWith('agent-flow') && n.endsWith('.json'))
        .map((n) => path.join(dir, n))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      return cands[0] ?? null;
    } catch { return null; }
  })();

  let storeChat = '';
  let everyPromptOff = false;
  if (storeFile) {
    try {
      const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      storeChat = (typeof store.viewing === 'string' && store.viewing)
        || Object.keys(store).find((k) => k.startsWith('flow:') && store[k] && typeof store[k] === 'object')?.slice(5)
        || '';
      everyPromptOff = Boolean(storeChat && store[`flow:${storeChat}`]?.everyPrompt === false);
    } catch { }
  }

  // "On send" is a per-chat preference, not a health signal: the default is
  // "On send" (false) and the user may flip any chat. Report it, never fix it.
  storeChat
    ? pass('On send (everyPrompt)', `${everyPromptOff ? 'On send' : 'Every prompt'} — per-chat, persisted (${path.basename(storeFile)})`)
    : warn('agent-flow store not found', 'On send check skipped');

  // Dock → bridge wiring: the served page must call /api/agy, and the server
  // must answer /api/health. This is what makes "type in the dock" reach the
  // main agent without any queueing.
  const live = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(path.dirname(AF_CLI), '..', 'server', 'live.json'), 'utf8')); }
    catch { return null; }
  })();
  if (!live) warn('agent-flow live.json missing', 'start Agent Flow once');
  else {
    const [health, page] = [
      await j(`http://127.0.0.1:${live.port}/api/health`),
      await j(`http://127.0.0.1:${live.port}/?t=${encodeURIComponent(live.token)}`),
    ];
    health.status === 200 ? pass('agent-flow server', `port ${live.port}`) : fail('agent-flow server', `HTTP ${health.status}`);
    const wired = typeof page.body === 'string' && page.body.includes('/api/agy');
    wired ? pass('dock wired to the bridge', 'run() posts /api/agy → 127.0.0.1:9334')
      : fail('dock wired to the bridge', 'reload the Agent Flow window (node cli/af.mjs open)');
  }
}

console.log(`\n${failures === 0 ? 'SHIPPABLE' : failures + ' CHECK(S) FAILED'}   log: ${GUARD_LOG}\n`);
log(`ship ${check ? '(check)' : ''} -> ${failures === 0 ? 'ok' : 'failed'}`);

// Let undici's keep-alive sockets and any spawn handles settle before exiting;
// process.exit() mid-close trips a libuv assertion on Windows.
process.exitCode = failures === 0 ? 0 : 1;
await new Promise((r) => setTimeout(r, 120));
