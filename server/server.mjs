// The agent-flow node editor's local server. The mod starts it and reads its
// stdout; it serves editor.html on 127.0.0.1 and relays between the page and
// the mod:
//   page  -> POST /api/op     -> one JSON line on stdout  -> mod
//   mod   -> POST /api/state  -> server-sent event        -> page
//   any session's mod -> POST /api/hello  -> listed to the page; answered with
//                        the runs waiting for that session
//   host mod -> POST /api/deliver -> held for the addressed session's next hello
//   any session's mod -> POST /api/progress -> one JSON line on stdout -> mod
// Every API call carries the token the mod handed in on stdin, so another
// site open in a browser cannot drive Claude through this port.
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleDictate } from './dictation.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAX_BODY = 1_000_000
const PORT_TRIES = 20
// The mod pushes its state at least every 30 s; past this the session is gone.
const IDLE_EXIT_MS = 120_000

function readStdin() {
  return new Promise(resolve => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => (text += chunk))
    process.stdin.on('end', () => resolve(text))
  })
}

function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const config = JSON.parse((await readStdin()) || '{}')
const TOKEN = Buffer.from(String(config.token ?? ''))
// Which agent-flow code started this server: a session with newer code takes over.
const VERSION = Number(config.version) || 0
if (TOKEN.length < 16) {
  emit({ type: 'error', message: 'no token' })
  process.exit(1)
}

let state = null
let lastPush = Date.now()
// The sessions whose mods check in, by session id, and the runs held for each.
const SESSION_GONE_MS = 30_000
const sessions = new Map()
const inbox = new Map()

function liveSessions() {
  const now = Date.now()
  for (const [id, s] of sessions) if (now - s.seen > SESSION_GONE_MS) sessions.delete(id)
  return [...sessions.values()].map(({ id, label, model, cwd, active, claimed, hookControlled }) => ({ id, label, model, cwd, active, claimed, hookControlled: !!hookControlled }))
}

function withSessions() {
  return state === null ? null : { ...state, sessions: liveSessions() }
}

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}
const clients = new Set()
const stateWaiters = new Set()

function tokenOk(given) {
  const got = Buffer.from(String(given ?? ''))
  return got.length === TOKEN.length && timingSafeEqual(got, TOKEN)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('too large'))
        req.destroy()
      } else {
        chunks.push(chunk)
      }
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function broadcast() {
  const data = `data: ${JSON.stringify(withSessions())}\n\n`
  for (const res of clients) res.write(data)
  for (const wake of [...stateWaiters]) wake()
}

function send(res, status, body = '', type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function handle(req, res, port) {
  // Only this machine, by this server's own name: no DNS rebinding.
  const host = req.headers.host ?? ''
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, 'bad host')
  const origin = req.headers.origin
  if (origin !== undefined && origin !== `http://${host}`) return send(res, 403, 'bad origin')

  const url = new URL(req.url ?? '/', `http://${host}`)

  if (req.method === 'GET' && url.pathname === '/') {
    const html = readFileSync(join(HERE, 'editor.html'), 'utf8')
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    return res.end(html)
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'bad token')
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    res.write('retry: 1500\n\n')
    if (state !== null) res.write(`data: ${JSON.stringify(withSessions())}\n\n`)
    clients.add(res)
    req.on('close', () => clients.delete(res))
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, JSON.stringify({ ok: true, standalone: false }), 'application/json; charset=utf-8')
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    if (!tokenOk(req.headers['x-flow-token'] ?? url.searchParams.get('t'))) return send(res, 401, 'bad token')
    return send(res, 200, JSON.stringify({ ok: true, state: withSessions() }), 'application/json; charset=utf-8')
  }

  // A file the page attaches to a run: kept in the temp folder for the run's agent to read.
  if (req.method === 'POST' && url.pathname === '/api/upload') {
    if (!tokenOk(req.headers['x-flow-token'])) return send(res, 401, 'bad token')
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 25_000_000) return req.destroy()
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const dir = join(tmpdir(), 'agent-flow-files')
        mkdirSync(dir, { recursive: true })
        const clean = (url.searchParams.get('name') || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80).replace(/^\.+/, '') || 'file'
        const path = join(dir, `${Date.now()}-${clean}`)
        writeFileSync(path, Buffer.concat(chunks))
        send(res, 200, JSON.stringify({ ok: true, path }), 'application/json; charset=utf-8')
      } catch (err) {
        send(res, 500, String(err))
      }
    })
    return
  }

  // Voice dictation: the recording goes to the local Whisper worker (dictation.mjs).
  if (req.method === 'POST' && url.pathname === '/api/dictate') {
    if (!tokenOk(req.headers['x-flow-token'])) return send(res, 401, 'bad token')
    return handleDictate(req, res, url)
  }

  // A session with newer agent-flow code asks this server to step aside.
  if (req.method === 'POST' && url.pathname === '/api/quit') {
    if (!tokenOk(req.headers['x-flow-token'])) return send(res, 401, 'bad token')
    send(res, 204)
    setTimeout(() => process.exit(0), 50)
    return
  }

  if (req.method === 'POST' && (url.pathname === '/api/hello' || url.pathname === '/api/deliver' || url.pathname === '/api/progress')) {
    if (!tokenOk(req.headers['x-flow-token'])) return send(res, 401, 'bad token')
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return send(res, 400, 'bad body')
    }
    const json = value => send(res, 200, JSON.stringify(value), 'application/json; charset=utf-8')
    if (url.pathname === '/api/hello') {
      const id = text(body.id, 200)
      if (id === '') return send(res, 400, 'no id')
      const before = sessions.get(id)
      const now = { id, label: text(body.label, 160), model: text(body.model, 80), cwd: text(body.cwd, 400), hookControlled: body.hookControlled === true || !!before?.hookControlled, active: Number(body.active) || 0, claimed: Number(body.claimed) || 0, seen: Date.now() }
      sessions.set(id, now)
      if (!before || before.label !== now.label || before.model !== now.model || before.active !== now.active || before.claimed !== now.claimed || before.hookControlled !== now.hookControlled) broadcast()
      const peek = body.peek === true
      const waiting = peek ? [] : (inbox.get(id) ?? [])
      if (!peek) inbox.delete(id)
      return json({ ok: true, runs: waiting, version: VERSION, host: config.host ?? null })
    }
    if (url.pathname === '/api/deliver') {
      const to = text(body.to, 200)
      if (to === '') return send(res, 400, 'no session')
      const held = inbox.get(to) ?? []
      held.push({ task: text(body.task, 8000), text: text(body.text, 200_000), model: text(body.model, 80), effort: text(body.effort, 10), flow: body.flow, plain: body.plain === true })
      inbox.set(to, held.slice(-5))
      return json({ ok: true, isLive: sessions.has(to) })
    }
    emit({ type: 'op', op: { op: 'progress', from: text(body.from, 200), step: text(body.step, 200), status: text(body.status, 20), note: text(body.note, 500) } })
    return send(res, 204)
  }

  if (req.method === 'POST' && (url.pathname === '/api/op' || url.pathname === '/api/state')) {
    if (!tokenOk(req.headers['x-flow-token'])) return send(res, 401, 'bad token')
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return send(res, 400, 'bad body')
    }
    if (url.pathname === '/api/op') {
      emit({ type: 'op', op: body.op, rev: body.rev })
      if (body.wait === true) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer)
            stateWaiters.delete(done)
            resolve()
          }
          const timer = setTimeout(done, 600)
          stateWaiters.add(done)
        })
        return send(res, 200, JSON.stringify({ ok: true, state: withSessions() }), 'application/json; charset=utf-8')
      }
    } else {
      lastPush = Date.now()
      if (body.state !== undefined) {
        state = body.state
        broadcast()
      }
    }
    return send(res, 204)
  }

  return send(res, 404, 'not found')
}

// The port the editor link names: wait for it a moment before taking another,
// since the server this one replaces may still be letting it go.
const SAME_PORT_RETRIES = 15
const SAME_PORT_WAIT_MS = 200

function listen(port, triesLeft, sameLeft = SAME_PORT_RETRIES) {
  const server = createServer((req, res) => {
    handle(req, res, port).catch(() => {
      if (!res.headersSent) send(res, 500, 'error')
      else res.end()
    })
  })
  server.on('error', err => {
    if (err.code === 'EADDRINUSE' && sameLeft > 0) setTimeout(() => listen(port, triesLeft, sameLeft - 1), SAME_PORT_WAIT_MS)
    else if (err.code === 'EADDRINUSE' && triesLeft > 1) listen(port + 1, triesLeft - 1, 0)
    else {
      emit({ type: 'error', message: String(err.message ?? err) })
      process.exit(1)
    }
  })
  server.listen(port, '127.0.0.1', () => {
    try {
      writeFileSync(join(HERE, 'live.json'), JSON.stringify({ port, token: String(config.token ?? ''), pid: process.pid }))
    } catch {}
    emit({ type: 'listening', port })
  })
}

// Keep event streams open through proxies, and leave once the session has gone.
setInterval(() => {
  // A session that stopped checking in leaves the page's list.
  const listed = sessions.size
  if (liveSessions().length !== listed && state !== null) broadcast()
}, 3_000)
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n')
  if (Date.now() - lastPush > IDLE_EXIT_MS) process.exit(0)
}, 15_000)
process.stdout.on('error', () => process.exit(0))

listen(Number(config.port) || 4747, PORT_TRIES)
