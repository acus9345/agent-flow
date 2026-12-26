// Reading and writing the store file, which the standalone server, the MCP servers and the
// Antigravity hook share. A plain writeFileSync empties the file first: another process reading
// at that moment saw no store, and wrote its empty one back over every workflow.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** The store as an object. One that stays unreadable is kept as `<file>.unreadable` and read as empty. */
export function readStoreFile(path) {
  for (let left = 10; existsSync(path); left -= 1) {
    try {
      const store = JSON.parse(readFileSync(path, 'utf8'))
      if (store && typeof store === 'object') return store
    } catch {}
    if (left === 0) {
      try { copyFileSync(path, `${path}.unreadable`) } catch {}
      break
    }
    pause(20)
  }
  return {}
}

/** Replaces the store in one step, so no reader finds half of it. */
export function writeStoreFile(path, store) {
  mkdirSync(dirname(path), { recursive: true })
  const text = JSON.stringify(store, null, 2)
  const next = `${path}.${process.pid}.tmp`
  writeFileSync(next, text, 'utf8')
  for (let left = 25; ; left -= 1) {
    try {
      renameSync(next, path)
      return
    } catch (err) {
      // Windows refuses while another process has the file open.
      if (left > 0 && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        pause(20)
        continue
      }
      rmSync(next, { force: true })
      throw err
    }
  }
}
