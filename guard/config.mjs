// config.mjs — every machine-specific path in one place.
// Anything the patch needs (app dir, node binary, ports, repo root) is resolved
// here once, written to config.json, and reused by apply/guard/server/shim.
// No hardcoded usernames: this is what makes the toolkit installable anywhere.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url)); // .../agy-inject
export const CONFIG_FILE = path.join(ROOT, 'config.json');
export const HOME = os.homedir();

const DEFAULT_PORTS = { cdp: 9333, bridge: 9334, ctl: 9335 };

export function isPortFree(port) {
  // On Windows a second bind to 127.0.0.1 can succeed while another process
  // listens on the wildcard address, so probe with a real connect first.
  const occupied = () => new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port, timeout: 400 });
    const done = (v) => { try { sock.destroy(); } catch { } resolve(v); };
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });

  return occupied().then((busy) => {
    if (busy) return false;
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, '127.0.0.1');
    });
  });
}

export async function pickPort(preferred) {
  for (let p = preferred; p < preferred + 40; p++) {
    if (await isPortFree(p)) return p;
  }
  return preferred;
}

function psJson(script) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
    return out ? JSON.parse(out) : null;
  } catch { return null; }
}

/** Ask Windows where Antigravity actually lives. Works for per-user and machine-wide installs. */
export function detectAppDir() {
  const probe = psJson(`
    $entries = @()
    foreach ($root in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
                        'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
                        'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall')) {
      if (Test-Path $root) {
        $entries += Get-ChildItem $root -ErrorAction SilentlyContinue |
          ForEach-Object { Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue } |
          Where-Object { $_.DisplayName -like '*Antigravity*' } |
          Select-Object DisplayName, DisplayVersion, InstallLocation
      }
    }
    $proc = Get-Process Antigravity -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path
    [pscustomobject]@{ entries = $entries; running = $proc } | ConvertTo-Json -Depth 4`);

  const candidates = [];
  if (probe?.running) candidates.push(path.dirname(probe.running));
  for (const e of probe?.entries ?? []) {
    if (e.InstallLocation) candidates.push(String(e.InstallLocation).replace(/\\$/, ''));
  }
  candidates.push(path.join(HOME, 'AppData', 'Local', 'Programs', 'antigravity'));
  candidates.push(path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'antigravity'));
  candidates.push('C:\\Program Files\\Antigravity');
  candidates.push('C:\\Program Files (x86)\\Antigravity');

  for (const dir of candidates) {
    if (!dir) continue;
    if (fs.existsSync(path.join(dir, 'Antigravity.exe'))) return path.resolve(dir);
  }
  return null;
}

export function findNode() {
  for (const candidate of [process.execPath, process.env.AGY_NODE, 'C:\\Program Files\\nodejs\\node.exe']) {
    if (candidate && !/electron/i.test(candidate) && fs.existsSync(candidate)) return candidate;
  }
  try {
    const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0];
    if (out && fs.existsSync(out.trim())) return out.trim();
  } catch { }
  return null;
}

export function geminiHome() {
  return process.env.AGY_HOME ?? path.join(HOME, '.gemini', 'antigravity');
}

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return null; }
}

export function writeConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  return cfg;
}

/**
 * Synchronous variant for the guard and the patch engine (they run from a
 * scheduled task and must not depend on the async port probe). Uses the
 * preferred ports; `ensureConfig()` fixes collisions at install time.
 */
export function ensureConfigSync({ appDir = null } = {}) {
  const existing = readConfig();
  if (existing && !appDir) return existing;

  const dir = appDir ? path.resolve(appDir) : detectAppDir();
  if (!dir) {
    throw new Error('Antigravity not found. Run `node install.mjs --app-dir "C:\\path\\to\\antigravity"` once.');
  }
  const exe = path.join(dir, 'Antigravity.exe');
  if (!fs.existsSync(exe)) throw new Error(`no Antigravity.exe in ${dir}`);

  return writeConfig({
    appDir: dir,
    exe,
    asar: path.join(dir, 'resources', 'app.asar'),
    backup: path.join(dir, 'resources', 'app.asar.agy-orig'),
    node: findNode(),
    root: ROOT,
    geminiHome: geminiHome(),
    ports: existing?.ports ?? { ...DEFAULT_PORTS },
    installedAt: existing?.installedAt ?? new Date().toISOString(),
  });
}

/**
 * Resolve (or create) the machine config. Detection only runs when config.json
 * is missing, so the scheduled guard stays cheap.
 */
export async function ensureConfig({ refresh = false, appDir = null } = {}) {
  const existing = readConfig();
  if (existing && !refresh && !appDir) return existing;

  const dir = appDir ? path.resolve(appDir) : detectAppDir();
  if (!dir) {
    throw new Error('Antigravity not found. Pass --app-dir "C:\\path\\to\\antigravity" (folder containing Antigravity.exe).');
  }
  const exe = path.join(dir, 'Antigravity.exe');
  if (!fs.existsSync(exe)) throw new Error(`no Antigravity.exe in ${dir}`);

  const node = findNode();
  const ports = { ...DEFAULT_PORTS };
  ports.cdp = existing?.ports?.cdp ?? (await pickPort(DEFAULT_PORTS.cdp));
  ports.bridge = existing?.ports?.bridge ?? (await pickPort(DEFAULT_PORTS.bridge));
  ports.ctl = existing?.ports?.ctl ?? (await pickPort(DEFAULT_PORTS.ctl));

  const cfg = {
    appDir: dir,
    exe,
    asar: path.join(dir, 'resources', 'app.asar'),
    backup: path.join(dir, 'resources', 'app.asar.agy-orig'),
    node,
    root: ROOT,
    geminiHome: geminiHome(),
    ports,
    installedAt: new Date().toISOString(),
  };
  return writeConfig(cfg);
}
