// Shared patch engine used by apply.mjs (manual) and guard.mjs (automatic).
// The rule that makes recovery possible: whatever is installed and NOT patched
// becomes the pristine baseline, so an update only has to be detected — the new
// build is captured as the new baseline before it is rewritten.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openAsar, list, lookup, stat } from '../tools/asar.mjs';
import { pack } from './pack.mjs';
import { ensureConfigSync } from '../config.mjs';

const require = createRequire(import.meta.url);

const cfg = ensureConfigSync();

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP = cfg.appDir;
export const EXE = cfg.exe;
export const ASAR = cfg.asar;
export const BACKUP = cfg.backup;
export const VERSION_FILE = path.join(APP, 'version');
export const WORK = path.join(HERE, '..', 'work');   // <toolkit>/work — never outside the toolkit
export const CLEAN = path.join(WORK, 'asar-clean');
export const PATCHED_DIR = path.join(WORK, 'asar-patched');
export const STATE = path.join(HERE, 'state.json');
export const GUARD_LOG = path.join(WORK, 'guard.log');
export const CONFIG = cfg;

export const MARK_HEAD = '/* == agy-inject:head == */';
export const MARK_TAIL = '/* == agy-inject:tail == */';
export const MARK_PRELOAD = '/* == agy-inject:preload == */';
export const MARK_UPDATER = '/* == agy-inject:updater == */';

// Bump whenever the injections change: install/guard re-apply on mismatch even
// if the marker strings are still present (old patch content, new toolkit).
export const PATCH_VERSION = 5;

const read = (p) => fs.readFileSync(path.join(HERE, p), 'utf8');

// Templates carry machine-specific values; they are filled in at patch time so
// the same repo can be installed on any machine / any path.
function tpl(name, extra = {}) {
  const map = {
    __AGY_ROOT__: CONFIG.root.replace(/\\/g, '\\\\'),
    __NODE__: (CONFIG.node ?? '').replace(/\\/g, '\\\\'),
    __CDP_PORT__: String(CONFIG.ports?.cdp ?? 9333),
    __CTL_PORT__: String(CONFIG.ports?.ctl ?? 9335),
    ...extra,
  };
  let text = read(name);
  for (const [k, v] of Object.entries(map)) text = text.split(k).join(String(v));
  return text;
}

export function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function readVersion() {
  try { return fs.readFileSync(VERSION_FILE, 'utf8').trim(); } catch { return 'unknown'; }
}

// Real app version (2.38.0), read from the archive's package.json — the flat
// `version` file next to the exe only carries the Chromium/Electron version.
export function readAppVersion(asar = ASAR) {
  try {
    const r = openAsar(asar);
    const pkg = JSON.parse(stat(r.fd, r.dataStart, lookup(r.header, 'package.json')).toString('utf8'));
    return String(pkg.version ?? 'unknown');
  } catch { return 'unknown'; }
}

// An asar is patched iff our marker string is present in its data section.
// Cheap enough (6-7 MB) to run on every launch / watchdog tick.
export function isPatched(asar = ASAR) {
  try {
    const buf = fs.readFileSync(asar);
    return buf.includes(MARK_HEAD) && buf.includes(MARK_PRELOAD) && buf.includes(MARK_UPDATER);
  } catch { return false; }
}

export function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return null; }
}

export function writeState(patch) {
  const state = {
    version: readVersion(),
    appVersion: readAppVersion(),
    patchedSha: sha(ASAR),
    baselineSha: fs.existsSync(BACKUP) ? sha(BACKUP) : null,
    patchedAt: new Date().toISOString(),
    ...patch,
  };
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  return state;
}

export function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.mkdirSync(path.dirname(GUARD_LOG), { recursive: true });
    fs.appendFileSync(GUARD_LOG, msg);
  } catch { }
  return msg.trimEnd();
}

/**
 * A windowless launcher: wscript.exe is a GUI binary, so a console app started
 * through it gets no visible console. Used by the Scheduled Task and by the
 * guard's own deferred-repair spawn — otherwise a black window flashes every
 * few minutes.
 */
export function ensureHiddenRunner() {
  const vbs = path.join(HERE, 'run-node-hidden.vbs');
  const node = CONFIG.node ?? 'node.exe';
  const body = [
    "' agy-inject hidden runner",
    'Option Explicit',
    'Dim sh, node, cmd, i',
    'Set sh = CreateObject("WScript.Shell")',
    `node = "${node.replace(/"/g, '""')}"`,
    'cmd = Chr(34) & node & Chr(34)',
    'For i = 0 To WScript.Arguments.Count - 1',
    '  cmd = cmd & " " & Chr(34) & WScript.Arguments(i) & Chr(34)',
    'Next',
    'sh.Run cmd, 0, False',
    '',
  ].join('\r\n');
  try {
    const current = fs.existsSync(vbs) ? fs.readFileSync(vbs, 'utf8') : '';
    if (current !== body) fs.writeFileSync(vbs, body, 'ascii');
  } catch { }
  return vbs;
}

function extractTo(srcAsar, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  const r = openAsar(srcAsar);
  for (const f of list(r)) {
    if (f.unpacked) continue;
    const target = path.join(dest, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, stat(r.fd, r.dataStart, lookup(r.header, f.path)));
  }
  // Bytes for unpacked files never enter the archive, but Electron still needs
  // a header node pointing at resources/app.asar.unpacked.
  return list(r).filter((f) => f.unpacked).map((f) => ({ path: f.path, size: f.size }));
}

function patchTree(dir) {
  const mainPath = path.join(dir, 'dist', 'main.js');
  const preloadPath = path.join(dir, 'dist', 'preload.js');
  const updaterPath = path.join(dir, 'dist', 'updater.js');

  let main = fs.readFileSync(mainPath, 'utf8');
  main = MARK_HEAD + '\n' + tpl('inject-main-head.js') + '\n' + main
    + '\n' + MARK_TAIL + '\n' + tpl('inject-main-tail.js') + '\n';
  fs.writeFileSync(mainPath, main);

  let preload = fs.readFileSync(preloadPath, 'utf8');
  preload = preload + '\n' + MARK_PRELOAD + '\n' + tpl('inject-preload.js') + '\n';
  fs.writeFileSync(preloadPath, preload);

  // updater.js gets the recovery hook: an update spawns the guard before it installs.
  if (fs.existsSync(updaterPath)) {
    const updater = fs.readFileSync(updaterPath, 'utf8');
    fs.writeFileSync(updaterPath, updater + '\n' + MARK_UPDATER + '\n' + tpl('inject-updater.js') + '\n');
  }

  return { main: main.length, preload: preload.length };
}

// A process named Antigravity.exe that is NOT running as a node sidecar and NOT
// one of our detached guards. Any live instance locks app.asar on Windows.
export function antigravityRunning() {
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return /Antigravity\.exe/i.test(out);
  } catch { return false; }
}

export function waitForExit({ ttlMs = 3600000, pollMs = 1500 } = {}) {
  const deadline = Date.now() + ttlMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (!antigravityRunning()) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, pollMs);
    };
    tick();
  });
}

/**
 * Rewrite app.asar from the pristine baseline plus the injections.
 * refreshBaseline: force the installed (unpatched) build to become the baseline.
 */
export function applyPatch({ dryRun = false, refreshBaseline = false } = {}) {
  const version = readVersion();
  const alreadyPatched = isPatched();

  // Baseline bookkeeping. An installed build without our marker IS a pristine
  // build, so an update is captured automatically as the new baseline.
  if (!alreadyPatched) {
    if (!fs.existsSync(BACKUP) || refreshBaseline || sha(ASAR) !== sha(BACKUP)) {
      fs.copyFileSync(ASAR, BACKUP);
    }
  } else if (!fs.existsSync(BACKUP)) {
    throw new Error('asar is patched but the pristine baseline is missing — reinstall Antigravity, then apply again');
  }

  const unpackedEntries = extractTo(BACKUP, CLEAN);
  fs.rmSync(PATCHED_DIR, { recursive: true, force: true });
  fs.cpSync(CLEAN, PATCHED_DIR, { recursive: true });

  const sizes = patchTree(PATCHED_DIR);

  const target = dryRun ? path.join(WORK, 'app-patched.asar') : ASAR;
  const info = pack(PATCHED_DIR, target, { unpackedEntries });

  if (!dryRun) writeState({ mode: 'patched', patchVersion: PATCH_VERSION });
  return { version, sizes, info, target, baseline: BACKUP, wasPatched: alreadyPatched };
}

export function revertPatch() {
  // An update already replaced the patched build: copying the old baseline over it would break the app.
  if (!isPatched()) {
    writeState({ mode: 'reverted' });
    return 'nothing to put back, the installed build is not patched';
  }
  if (!fs.existsSync(BACKUP)) throw new Error('no backup at ' + BACKUP);
  fs.copyFileSync(BACKUP, ASAR);
  writeState({ mode: 'reverted' });
  return BACKUP;
}

export function health() {
  const version = readVersion();
  const appVersion = readAppVersion();
  const patched = isPatched();
  const state = readState();
  const running = antigravityRunning();
  const currentSha = fs.existsSync(ASAR) ? sha(ASAR) : null;
  return {
    version,
    appVersion,
    patched,
    running,
    state,
    stateMatches: Boolean(state && state.patchedSha === currentSha && state.appVersion === appVersion),
    baseline: fs.existsSync(BACKUP),
    baselineAppVersion: state?.appVersion ?? null,
    currentSha: currentSha?.slice(0, 12) ?? null,
    needsRepair: !patched || state?.patchVersion !== PATCH_VERSION,
    patchVersion: PATCH_VERSION,
    patchUpToDate: state?.patchVersion === PATCH_VERSION,
  };
}

export function launchApp() {
  const { spawn } = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(EXE, [], { detached: true, stdio: 'ignore', windowsHide: false, env });
  child.unref();
  return child.pid;
}
