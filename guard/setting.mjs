// setting.mjs — whether the person lets Agent Flow patch Antigravity.
// Off until they turn it on (Settings > General > Antigravity, or `af guard on`).
// Kept outside the install, so an Agent Flow update does not forget the choice.
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SETTINGS_FILE = process.env.AGENT_FLOW_SETTINGS || path.join(homedir(), '.agent-flow', 'settings.json');
export const TASK = process.env.AGY_GUARD_TASK || 'AntigravityPatchGuard';
const MARK = '/* == agy-inject:head == */'; // MARK_HEAD in patch/lib-apply.mjs, which needs Antigravity to load

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** true or false once the person chose, null before that. */
export function patchSetting() {
  const v = readJson(SETTINGS_FILE)?.antigravityPatch;
  return typeof v === 'boolean' ? v : null;
}

export function setPatchSetting(on) {
  const all = readJson(SETTINGS_FILE) ?? {};
  if (on === null) delete all.antigravityPatch;
  else all.antigravityPatch = on === true;
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE);
}

/** The installed Antigravity carries the patch now. Reads the file, whichever copy of Agent Flow wrote it. */
export function patchedNow() {
  const asar = readJson(path.join(HERE, 'config.json'))?.asar
    ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'antigravity', 'resources', 'app.asar');
  try { return fs.readFileSync(asar).includes(MARK); } catch { return false; }
}

/** v0.1.24 patched without asking: such an app counts as on until the person chooses. */
export function patchEnabled() {
  return patchSetting() ?? patchedNow();
}
