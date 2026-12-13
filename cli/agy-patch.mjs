#!/usr/bin/env node
// The "Patch Antigravity" setting: reads it, turns it on or off, and reports as JSON.
// The editor's server runs this for Settings and for the popup; `af guard on|off` too.
//
//   node cli/agy-patch.mjs [status|on|off]
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startBridge, stopBridge } from '../guard/bridge.mjs'
import { patchedNow, patchEnabled, patchSetting, setPatchSetting, TASK } from '../guard/setting.mjs'

const GUARD_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'guard')
const GUARD = join(GUARD_DIR, 'patch', 'guard.mjs')
const SUPPORTED = process.platform === 'win32'

const guard = (args, timeout) => spawnSync(process.execPath, [GUARD, ...args], { encoding: 'utf8', windowsHide: true, timeout })
const taskExists = () => spawnSync('schtasks.exe', ['/Query', '/TN', TASK], { windowsHide: true, stdio: 'ignore', timeout: 20_000 }).status === 0
const reason = r => {
  const line = String(r.stderr || r.stdout || r.error?.message || '').split(/\r?\n/).find(l => /error|failed|not found/i.test(l)) || ''
  return /Antigravity not found/.test(line) ? 'Antigravity was not found on this PC.' : line.trim().slice(0, 300)
}

/** { supported, on, patched, pending }. pending: the change waits for Antigravity to quit. */
export function patchStatus() {
  if (!SUPPORTED) return { supported: false, on: false, patched: false, pending: false }
  const on = patchEnabled(), patched = patchedNow()
  return { supported: true, on, patched, pending: on !== patched }
}

/** Repairs the patch, its scheduled task and the bridge. Does nothing while the setting is off. */
export async function keepPatched() {
  if (!SUPPORTED || !patchEnabled() || !existsSync(GUARD)) return { ok: true }
  const pass = guard(['--once', '--quiet'], 90_000)
  // 3: Antigravity is running, so the patch lands when it quits.
  if (pass.status !== 0 && pass.status !== 3) return { ok: false, error: reason(pass) || 'The patch could not be applied.' }
  if (!taskExists()) {
    const task = guard(['--install-task'], 120_000)
    if (task.status !== 0) return { ok: false, error: reason(task) || 'The scheduled task could not be added.' }
  }
  await startBridge()
  return { ok: true }
}

export async function turnOn() {
  if (!SUPPORTED) return { ok: false, error: 'The Antigravity patch works on Windows only.' }
  const before = patchSetting()
  setPatchSetting(true)
  const res = await keepPatched()
  if (!res.ok) {
    // Put back whatever it did before failing, unless it was already on.
    if (before === true) return res
    setPatchSetting(false)
    guard(['--once', '--quiet'], 90_000)
    if (before === null) setPatchSetting(null)
  }
  return res
}

export async function turnOff() {
  setPatchSetting(false)
  if (!SUPPORTED) return { ok: true }
  stopBridge()
  // With the setting off a guard pass undoes the patch, or waits for Antigravity to quit to do it.
  const pass = guard(['--once', '--quiet'], 90_000)
  if (pass.status !== 0 && pass.status !== 3) return { ok: false, error: reason(pass) || 'The patch could not be removed.' }
  return { ok: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2] || 'status'
  const res = cmd === 'on' ? await turnOn() : cmd === 'off' ? await turnOff() : { ok: true }
  console.log(JSON.stringify({ ...res, ...patchStatus() }))
}
