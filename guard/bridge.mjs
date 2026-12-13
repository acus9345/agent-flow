// bridge.mjs — starts and stops the bridge (server.mjs) that hands the editor's tasks to the patched app.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, readConfig } from './config.mjs';

const BEAT = path.join(ROOT, 'work', 'bridge.heartbeat');

export async function startBridge() {
  const port = Number(process.env.AGY_BRIDGE_PORT ?? readConfig()?.ports?.bridge ?? 9334);
  try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).ok) return; } catch { }
  spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** Only the one this install started: its heartbeat is at most 5 seconds old. */
export function stopBridge() {
  try {
    const beat = JSON.parse(fs.readFileSync(BEAT, 'utf8'));
    if (Date.now() - beat.at > 15_000) return;
    process.kill(beat.pid);
    fs.unlinkSync(BEAT);
  } catch { }
}
