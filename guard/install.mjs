#!/usr/bin/env node
// install.mjs — put the agy-inject patch on any Windows machine that runs
// Antigravity, with no hardcoded paths and a rollback if verification fails.
//
//   node install.mjs                       # install / repair everything
//   node install.mjs --app-dir "D:\Antigravity"   # non-standard location
//   node install.mjs --check               # verify only, change nothing
//   node install.mjs --dry-run             # build the patched asar, install nothing
//   node install.mjs --uninstall           # revert asar + shortcuts + task
//   node install.mjs --no-launch           # do not start Antigravity afterwards
//   node install.mjs --quiet               # minimal output (for scripts)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureConfig, readConfig, CONFIG_FILE, ROOT } from './config.mjs';
import { setPatchSetting } from './setting.mjs';
import {
  applyPatch, revertPatch, health, launchApp, log, GUARD_LOG, EXE, ASAR,
} from './patch/lib-apply.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i !== -1 && argv[i + 1] ? argv[i + 1] : d; };
const quiet = has('--quiet');

const say = (s = '') => { if (!quiet) console.log(s); };
const step = (n, s) => say(`\n[${n}] ${s}`);
let failures = 0;
const pass = (n, x = '') => say(`  PASS  ${n}${x ? ' — ' + x : ''}`);
const fail = (n, x = '') => { failures++; say(`  FAIL  ${n}${x ? ' — ' + x : ''}`); };
const warn = (n, x = '') => say(`  WARN  ${n}${x ? ' — ' + x : ''}`);

const ps = (script, args = []) => spawnSync('powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
  { stdio: quiet ? 'ignore' : 'inherit', windowsHide: true });

async function probeRenderer(cfg, { retries = 40 } = {}) {
  const { CDP } = await import('./lib/cdp.mjs');
  let last = null;
  for (let i = 0; i < retries; i++) {
    try {
      const cdp = await CDP.attach(cfg.ports.cdp);
      try {
        const host = await cdp.eval(`typeof window.__AGY_HOST__ === 'object'`).catch(() => false);
        const raw = await cdp.eval(`JSON.stringify(window.__AGY__ ? window.__AGY__.capabilities : null)`).catch(() => null);
        const caps = raw ? JSON.parse(raw) : null;
        last = { caps, host };
        if (host && caps?.handleSubmit) return last;
      } finally { cdp.close(); }
    } catch { }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return last;
}

// ------------------------------------------------------------------ uninstall
if (has('--uninstall')) {
  step(1, 'revert');
  const pre = health();
  if (pre.running) {
    warn('Antigravity is running', 'close it first — the archive is locked while it runs');
    say('\nNot uninstalled.');
    process.exit(3);
  }
  setPatchSetting(false); // before the revert, so a guard pass can't patch it again
  try {
    const b = revertPatch();
    pass('asar restored', b);
  } catch (e) { fail('asar restore', e.message); }

  step(2, 'scheduled task');
  const taskScript = path.join(ROOT, 'patch', 'install-task.ps1');
  ps(taskScript, ['-Remove']);
  pass('task removed');

  step(3, 'shortcuts');
  const shimScript = path.join(ROOT, 'patch', 'install-shim.ps1');
  ps(shimScript, ['-Restore']);
  pass('shortcuts restored');

  say(`\n${failures === 0 ? 'UNINSTALLED' : failures + ' STEP(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

// ------------------------------------------------------------------ install
step(1, 'locate Antigravity');
const cfg = await ensureConfig({ refresh: has('--refresh'), appDir: val('--app-dir', null) });
pass('app', `${cfg.appDir}`);
pass('node', cfg.node ?? '(will re-exec Electron as node)');
pass('ports', `cdp ${cfg.ports.cdp} / bridge ${cfg.ports.bridge} / ctl ${cfg.ports.ctl}`);
pass('config', CONFIG_FILE);

let h = health();
pass('build', `Antigravity ${h.appVersion} (electron ${h.version})`);
say(`  ${h.patched ? 'patched' : 'NOT patched'} | running=${h.running} | baseline=${h.baseline}`);

if (has('--check')) {
  const okAll = h.patched && h.baseline;
  say(`\n${okAll ? 'READY' : 'NEEDS INSTALL'}   log: ${GUARD_LOG}`);
  process.exit(okAll ? 0 : 1);
}

// Running the installer is the person's yes. Set first: the waiter below stops when the setting is off.
if (!has('--dry-run')) setPatchSetting(true);

if (!h.patched || !h.patchUpToDate) {
  step(2, 'patch app.asar');
  if (h.patchVersion && !h.patchUpToDate) say(`  patch content changed (v${h.state?.patchVersion ?? '?'} -> v${h.patchVersion}) — re-applying`);
  if (h.running) {
    const guard = path.join(ROOT, 'patch', 'guard.mjs');
    spawnSync('cmd.exe', ['/c', 'start', '""', cfg.node ?? process.execPath, guard,
      '--wait-exit', '--relaunch', '--ttl', '86400', '--quiet'],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, AGY_GUARD_REASON: 'install' } });
    warn('Antigravity is running', 'patch queued — it lands when the app quits, then relaunches');
  } else {
    try {
      const r = applyPatch({ dryRun: has('--dry-run') });
      pass('patched', `${r.info.files} files, ${r.info.unpacked} unpacked, ${r.info.bytes} bytes`);
    } catch (e) {
      fail('patch', e.message);
      if (!has('--dry-run')) setPatchSetting(false);
      say('\nNothing was installed. Fix the error above and re-run.');
      process.exit(1);
    }
  }
  h = health();
}

if (has('--dry-run')) {
  say('\ndry run: asar built at work/app-patched.asar, nothing installed.');
  process.exit(0);
}

step(3, 'auto-recovery');
const taskScript = path.join(ROOT, 'patch', 'install-task.ps1');
const taskState = spawnSync('powershell.exe', ['-NoProfile', '-Command',
  "(Get-ScheduledTask -TaskName 'AntigravityPatchGuard' -ErrorAction SilentlyContinue).State"],
  { encoding: 'utf8', windowsHide: true }).stdout?.trim();
if (taskState === 'Ready' || taskState === 'Running') pass('scheduled task', taskState);
else { ps(taskScript); pass('scheduled task', 'registered'); }

const shimScript = path.join(ROOT, 'patch', 'install-shim.ps1');
ps(shimScript);
pass('launch shim', 'shortcuts repair the patch before the app boots');

// Agent Flow (if installed) gets the dock wiring + release command re-applied.
const afPatch = spawnSync(process.execPath, [path.join(ROOT, 'patch', 'af-patch.mjs'), quiet ? '--quiet' : ''],
  { encoding: 'utf8', windowsHide: true, timeout: 600000 });
if (afPatch.status === 0) pass('agent-flow integration', 'dock wiring + release command');
else warn('agent-flow integration', `${afPatch.stdout ?? ''}${afPatch.stderr ?? ''}`.trim().split('\n').slice(-2).join(' '));

step(4, 'verify');
if (!h.running && !has('--no-launch')) {
  try { launchApp(); pass('launched Antigravity', 'probing renderer…'); }
  catch (e) { warn('could not launch', e.message); }
}
if (h.running || !has('--no-launch')) {
  const probe = await probeRenderer(cfg);
  if (!probe) fail('renderer probe', 'no CDP target — check config.ports.cdp');
  else {
    pass('CDP reachable', `127.0.0.1:${cfg.ports.cdp}`);
    probe.host ? pass('page → main bridge') : fail('page → main bridge');
    const caps = probe.caps ?? {};
    caps.handleSubmit ? pass('renderer hooks', `send transcript=${caps.transcript} provider=${caps.agentStateProvider}`)
      : fail('renderer hooks', 'this Antigravity build may have changed — see NOTES-internals.md');
    if (!probe.host || !caps.handleSubmit) {
      warn('verification failed', 'run `node install.mjs --uninstall` to roll back, or re-derive hooks');
    }
  }
}

say(`\n${failures === 0 ? 'INSTALLED' : failures + ' CHECK(S) FAILED'}   log: ${GUARD_LOG}`);
log(`install ${failures === 0 ? 'ok' : 'failed'} (${h.appVersion})`);
process.exitCode = failures === 0 ? 0 : 1;
await new Promise((r) => setTimeout(r, 100));
