// Voice dictation for the editor's composer, shared by server.mjs and standalone.mjs
// (app/src/server.rs does the same in Rust). The page posts 16 kHz mono PCM to
// POST /api/dictate; this hands it to server/dictate.py, a Python worker that keeps
// Whisper loaded, and relays its JSON answer.
//
// One worker per server process, started on the first /api/dictate call (never at
// startup) and again if it has gone. It leaves on its own when this process ends
// (it watches this process id) or after 10 idle minutes.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const MAX_DICTATE_BODY = 20_000_000
const START_WAIT_MS = 20_000
// A final pass over a five-minute recording on the CPU can take a couple of minutes.
const REPLY_WAIT_MS = 300_000
// The page shows this as its notice when the mic is clicked before the install.
const SETUP = {
  ok: false,
  setup: true,
  error: `Dictation needs a one-time install (about 3 GB, runs on this computer). In a terminal: node "${join(dirname(HERE), 'cli', 'af.mjs')}" dictation setup`,
}

export function dictationDir() {
  return join(homedir(), '.agent-flow', 'dictation')
}

/** The venv's python, or AGENT_FLOW_DICTATION_PYTHON (a path, or a command on PATH). */
export function dictationPython() {
  const given = process.env.AGENT_FLOW_DICTATION_PYTHON
  if (given) return given
  return join(dictationDir(), 'venv', process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python'))
}

/** Whether the file is there, without following links: Store Python's python.exe is an
 *  app execution alias that existsSync and stat can't follow. */
export function pathPresent(file) {
  try { return !!lstatSync(file, { throwIfNoEntry: false }) } catch { return false }
}

let worker = null

function startWorker(python) {
  const key = randomBytes(24).toString('hex')
  const child = spawn(python, ['-u', join(HERE, 'dictate.py')], {
    env: { ...process.env, DICTATE_KEY: key, DICTATE_PARENT_PID: String(process.pid) },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const w = { child, key, port: 0, gone: false }
  const gone = () => {
    w.gone = true
    if (worker === w) worker = null
  }
  child.on('exit', gone)
  child.on('error', gone)
  // Never written to or read: the worker watches DICTATE_PARENT_PID instead.
  child.stdin.on('error', () => {})
  w.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("The dictation worker didn't start within 20 s"))
      child.kill()
    }, START_WAIT_MS)
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (w.port) return
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        let port = 0
        try { port = Number(JSON.parse(line).port) } catch {}
        if (Number.isInteger(port) && port > 0 && port < 65536) {
          w.port = port
          clearTimeout(timer)
          return resolve(w)
        }
      }
      if (buf.length > 8192) buf = buf.slice(-8192)
    })
    child.on('exit', code => {
      clearTimeout(timer)
      reject(new Error(`The dictation worker stopped (exit code ${code})`))
    })
    child.on('error', err => {
      clearTimeout(timer)
      reject(new Error(`Couldn't start the dictation worker: ${err.message}`))
    })
  })
  w.ready.catch(() => {})
  worker = w
  return w
}

function stopWorker(w) {
  if (worker === w) worker = null
  try { w.child.kill() } catch {}
}

/** One request to the worker: { status, body } or throws (err.connect when nothing answered the port). */
function forward(w, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: w.port, path, method: 'POST', agent: false, headers: { ...headers, 'x-dictate-key': w.key, 'content-type': 'application/octet-stream', 'content-length': body.length } },
      res => {
        const chunks = []
        let size = 0
        res.on('data', c => {
          size += c.length
          if (size <= 1_000_000) chunks.push(c)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      },
    )
    req.setTimeout(REPLY_WAIT_MS, () => req.destroy(new Error('The dictation worker took too long to answer')))
    req.on('error', err => {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')) err.connect = true
      reject(err)
    })
    req.end(body)
  })
}

/** Printable ASCII only (the page sends encodeURIComponent text), clipped. */
function headerValue(value, max) {
  return String(Array.isArray(value) ? value[0] : value ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, max)
}

function readAll(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_DICTATE_BODY) {
        reject(Object.assign(new Error('too large'), { tooLarge: true }))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function json(res, status, value) {
  if (res.headersSent) return res.end()
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(value))
}

/**
 * POST /api/dictate, after the caller has checked the token. Query: warm=1 (start
 * loading, answer at once), final=1|0, lang=<code>. Headers: x-dictate-prompt and
 * x-dictate-words (URI-encoded; the worker decodes and clips them). Body: PCM s16le.
 */
export async function handleDictate(req, res, url) {
  let body
  try {
    body = await readAll(req)
  } catch (err) {
    return json(res, err && err.tooLarge ? 413 : 400, { ok: false, error: err && err.tooLarge ? 'Recording too long' : 'Bad request' })
  }
  const python = dictationPython()
  if (isAbsolute(python) && !pathPresent(python)) return json(res, 503, SETUP)

  const lang = (url.searchParams.get('lang') || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 12)
  const path = `/transcribe?warm=${url.searchParams.get('warm') === '1' ? 1 : 0}&final=${url.searchParams.get('final') === '0' ? 0 : 1}&lang=${lang}`
  const headers = {
    'x-prompt': headerValue(req.headers['x-dictate-prompt'], 24_000),
    'x-words': headerValue(req.headers['x-dictate-words'], 12_000),
  }
  let reply
  try {
    for (let attempt = 0; ; attempt += 1) {
      const w = worker && !worker.gone ? worker : startWorker(python)
      await w.ready
      try {
        reply = await forward(w, path, headers, body)
        break
      } catch (err) {
        // It left (idle) just as this came in: start another, once.
        if (!err.connect || attempt > 0) throw err
        stopWorker(w)
      }
    }
  } catch (err) {
    return json(res, 502, { ok: false, error: err && err.message ? err.message : String(err) })
  }
  let parsed = null
  try { parsed = JSON.parse(reply.body) } catch {}
  if (reply.status === 200 && parsed && typeof parsed === 'object') return json(res, 200, parsed)
  // Installed only in part (no packages or no model): the same fix, so the same notice.
  if (reply.status === 503 && parsed && parsed.setup === true) return json(res, 503, SETUP)
  const error = parsed && typeof parsed.error === 'string' ? parsed.error : `The dictation worker answered ${reply.status}`
  return json(res, 502, { ok: false, error })
}
