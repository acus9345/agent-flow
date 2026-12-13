// guard.mjs — keeps the agy-inject patch alive across Antigravity updates.
//
//   node patch/guard.mjs                 # one check: repair if needed and possible
//   node patch/guard.mjs --wait-exit     # wait for the app to quit, then repair
//   node patch/guard.mjs --watch         # daemon: check every --interval seconds
//   node patch/guard.mjs --status        # JSON health report
//   node patch/guard.mjs --revert        # turn the setting off and restore the pristine build
//   node patch/guard.mjs --install-task  # Scheduled Task: at logon + every 10 min
//
// Nothing is patched while the setting is off (../setting.mjs); a pass then undoes what
// this install patched before, and removes its scheduled task.
//
// Exit codes: 0 healthy / repaired, 3 repair deferred (app still running), 1 error.
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
import { createRequire } from 'node:module';
import {
  health, applyPatch, revertPatch, waitForExit, launchApp, log, GUARD_LOG, ensureHiddenRunner, WORK, antigravityRunning, isPatched,
} from './lib-apply.mjs';
import { startBridge } from '../bridge.mjs';
import { patchSetting, setPatchSetting, patchEnabled, SETTINGS_FILE, TASK } from '../setting.mjs';

const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => {
  const i = argv.indexOf(f);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : d;
};

const once = has('--once') || (!has('--wait-exit') && !has('--watch') && !has('--status') && !has('--revert'));
const ttlMs = Number(val('--ttl', '3600')) * 1000;
const intervalMs = Number(val('--interval', '60')) * 1000;
const relaunch = has('--relaunch');
const reason = process.env.AGY_GUARD_REASON ?? 'manual';

function report(tag) {
  const h = health();
  const line = `${tag} reason=${reason} version=${h.version} patched=${h.patched} running=${h.running} stateMatches=${h.stateMatches}`;
  log(line);
  if (has('--verbose') || !has('--quiet')) console.log(line);
  return h;
}

// The setting is off: put Antigravity back, then stop coming back.
function undo(tag) {
  if (patchSetting() !== false) {
    if (!has('--quiet')) console.log('The Antigravity patch is off. Turn it on with: af guard on');
    return 0;
  }
  if (isPatched()) {
    if (antigravityRunning()) {
      log(`${tag} setting is off — the patch comes out when Antigravity quits`);
      if (tag === 'once') armWaiter();
      return 3;
    }
    try {
      log(`${tag} setting is off — reverted: ${revertPatch()}`);
    } catch (err) {
      log(`${tag} revert FAILED: ${err.message}`);
      console.error('revert failed:', err.message);
      return 1;
    }
  }
  removeTask();
  return 0;
}

function removeTask() {
  const { spawnSync } = require('node:child_process');
  const run = (...args) => spawnSync('schtasks.exe', [...args, '/TN', TASK], { stdio: 'ignore', windowsHide: true, timeout: 20000 }).status;
  if (run('/Query') === 0 && run('/Delete', '/F') !== 0) log('could not remove the scheduled task');
}

async function repair(tag) {
  if (!patchEnabled()) return undo(tag);
  // The scheduled pass is what brings the bridge back after a restart of the PC.
  if (patchSetting() === true) await startBridge();
  const h = report(tag);
  if (h.patched && h.stateMatches && h.patchUpToDate) { ensureAgentFlowPatch(); return 0; }

  if (h.running) {
    log(`${tag} repair deferred — Antigravity is running`);
    // Arm a waiter so the repair still happens at the next quit, instead of
    // waiting for another detection cycle to notice the same thing.
    if (tag === 'once') armWaiter();
    ensureAgentFlowPatch();
    return 3;
  }

  try {
    const r = applyPatch({ refreshBaseline: !h.patched });
    log(`${tag} patch applied — version ${r.version}, baseline ${r.baseline}, ${r.info.files} files, ${r.info.unpacked} unpacked, ${r.info.bytes} bytes`);
    if (!has('--quiet')) console.log(`patched Antigravity ${r.version} (${r.target})`);
    ensureAgentFlowPatch();
    return 0;
  } catch (err) {
    log(`${tag} patch FAILED: ${err.message}`);
    console.error('patch failed:', err.message);
    return 1;
  }
}

// Agent Flow and Antigravity update on their own schedules; both wipe the
// integration. Re-apply it on every guard pass — af-patch is a no-op when whole.
function ensureAgentFlowPatch() {
  try {
    const { spawnSync } = require('node:child_process');
    const script = path.join(HERE, 'af-patch.mjs');
    if (!fs.existsSync(script)) return;
    const r = spawnSync(process.execPath, [script, '--quiet'], { encoding: 'utf8', windowsHide: true, timeout: 600000 });
    if (r.status !== 0) log(`af-patch reported a problem: ${(r.stdout || r.stderr || '').trim().slice(-300)}`);
  } catch (e) {
    log('af-patch failed to run: ' + e.message);
  }
}

// Detached "wait for the app to quit, then repair and relaunch" helper.
// Started through the hidden runner (wscript), so no console window appears.
const WAITER_LOCK = path.join(WORK, 'waiter.pid');

function waiterAlreadyRunning() {
  try {
    const pid = Number(fs.readFileSync(WAITER_LOCK, 'utf8').trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function rememberWaiter() {
  try {
    fs.mkdirSync(WORK, { recursive: true });
    fs.writeFileSync(WAITER_LOCK, String(process.pid));
    process.on('exit', () => {
      try {
        if (fs.readFileSync(WAITER_LOCK, 'utf8').trim() === String(process.pid)) fs.unlinkSync(WAITER_LOCK);
      } catch {}
    });
  } catch (e) {
    log('could not record waiter pid: ' + e.message);
  }
}

/**
 * Machines that ran an older guard can have dozens of orphaned waiters, each
 * polling the process list. When this version runs, keep at most one (the lock
 * holder if alive, else the newest) and terminate the rest.
 */
function reapDuplicateWaiters() {
  try {
    const { execFileSync } = require('node:child_process');
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const out = execFileSync(ps, ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*guard.mjs*--wait-exit*' } | Select-Object ProcessId,CreationDate | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
    if (!out) return 0;
    const list = JSON.parse(out);
    const rows = Array.isArray(list) ? list : [list];
    if (rows.length <= 1) return 0;
    const lockPid = (() => { try { return Number(fs.readFileSync(WAITER_LOCK, 'utf8').trim()); } catch { return 0; } })();
    const keep = rows.some((r) => Number(r.ProcessId) === lockPid)
      ? lockPid
      : Number(rows.sort((a, b) => new Date(b.CreationDate) - new Date(a.CreationDate))[0].ProcessId);
    let killed = 0;
    for (const r of rows) {
      if (Number(r.ProcessId) === keep) continue;
      try { process.kill(Number(r.ProcessId)); killed++; } catch { }
    }
    if (killed) log(`reaped ${killed} duplicate waiter(s); kept pid ${keep}`);
    return killed;
  } catch (e) {
    log('waiter reap skipped: ' + e.message);
    return 0;
  }
}

/** A waiter from before the setting was turned off may run v0.1.24's code, which never undoes the patch. */
function dropOldWaiter() {
  try {
    if (!waiterAlreadyRunning() || fs.statSync(WAITER_LOCK).mtimeMs > fs.statSync(SETTINGS_FILE).mtimeMs) return;
    const pid = Number(fs.readFileSync(WAITER_LOCK, 'utf8').trim());
    const { execFileSync } = require('node:child_process');
    const line = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    if (!/guard\.mjs.*--wait-exit/.test(line)) return;
    process.kill(pid);
    fs.unlinkSync(WAITER_LOCK);
  } catch (e) {
    log('could not replace the old waiter: ' + e.message);
  }
}

function armWaiter() {
  reapDuplicateWaiters();
  if (!patchEnabled()) dropOldWaiter();
  if (waiterAlreadyRunning()) {
    log('deferred repair waiter already running; not starting another');
    return 0;
  }
  const { spawn } = require('node:child_process');
  const vbs = ensureHiddenRunner();
  const args = [process.argv[1], '--wait-exit', '--relaunch', '--ttl', '86400', '--quiet'];
  const child = spawn('C:\\Windows\\System32\\wscript.exe', [vbs, ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, AGY_GUARD_REASON: 'deferred-repair' },
  });
  child.unref();
  log(`armed deferred repair waiter via ${vbs} (pid ${child.pid})`);
  return child.pid;
}

if (has('--status')) {
  console.log(JSON.stringify({ ...health(), log: GUARD_LOG }, null, 2));
  process.exit(0);
}

if (has('--revert')) {
  try {
    setPatchSetting(false);
    const b = revertPatch();
    removeTask();
    log('reverted to ' + b);
    console.log('reverted from', b);
    process.exit(0);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (has('--install-task')) {
  if (!patchEnabled()) {
    console.error('The Antigravity patch is off. Turn it on with: af guard on');
    process.exit(1);
  }
  ensureHiddenRunner();
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const scriptPath = fileURLToPath(new URL('./install-task.ps1', import.meta.url));
  const r = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-TaskName', TASK],
    { stdio: 'inherit', windowsHide: true });
  process.exit(r.status ?? 1);
}

if (has('--watch')) {
  log(`watch started (every ${intervalMs / 1000}s)`);
  let running = true;
  const stop = () => { running = false; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('uncaughtException', (e) => log('watch error: ' + e.message));
  // eslint-disable-next-line no-constant-condition
  while (running) {
    try { await repair('watch'); } catch (e) { log('watch tick failed: ' + e.message); }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  process.exit(0);
}

if (has('--wait-exit')) {
  // One waiter only. Every arm path (scheduled guard, updater hook, ship,
  // manual) funnels through this check — duplicates used to poll the process
  // list in parallel and pin WMI Provider Host.
  if (waiterAlreadyRunning() && !has('--force')) {
    log('a deferral waiter is already running; exiting (use --force to override)');
    process.exit(0);
  }
  const h0 = report('wait-exit');
  // Armed by the updater (reason update-*) => an update IS pending: wait for the
  // exit even though the patch still looks healthy right now. Checking health
  // here was the bug that let 2.38.0 land unpatched.
  const updatePending = /^update/.test(reason);
  const enabled = patchEnabled();
  const healthy = h0.patched && h0.stateMatches && h0.patchUpToDate;
  if (enabled && healthy && !updatePending) process.exit(0);
  if (!enabled && !h0.patched) process.exit(0);

  const wasRunning = h0.running;
  if (enabled && !wasRunning && healthy) process.exit(0);
  rememberWaiter();
  log(`waiting for Antigravity to exit (reason=${reason}, ttl ${ttlMs / 60000} min)`);
  const exited = await waitForExit({ ttlMs, pollMs: 5000 });
  if (!exited) {
    log('wait-exit timed out; giving up for this run');
    process.exit(3);
  }
  const code = await repair('wait-exit');
  if (code === 0 && relaunch && wasRunning && patchEnabled()) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const pid = launchApp();
      log(`relaunched Antigravity (pid ${pid})`);
      if (!has('--quiet')) console.log(`relaunched Antigravity (pid ${pid})`);
    } catch (e) {
      log('relaunch failed: ' + e.message);
    }
  }
  process.exit(code);
}

process.exit(await repair('once'));
