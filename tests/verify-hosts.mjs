// One editor server for every session: hooks/register.tsx's check-in loop, run as
// several sessions at once against real servers (server/server.mjs) on real ports.
//
//   bun tests/verify-hosts.mjs          (or: npx bun tests/verify-hosts.mjs)
//
// It needs Bun because register.tsx holds JSX, which plain Node does not load. Each
// session is its own loaded copy of the mod with its own `$`; they share a store (with
// the engine's compare-and-set), a plugin folder in the temp directory and the ports
// from AGENT_FLOW_TEST_PORT (47470 when unset). Nothing here touches port 4747 or
// the plugin's own server/live.json.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (typeof Bun === 'undefined') {
  console.error('Run this with Bun (register.tsx holds JSX): bun tests/verify-hosts.mjs')
  process.exit(1)
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const HOST_VERSION = Number(/const HOST_VERSION = (\d+)/.exec(readFileSync(join(ROOT, 'hooks', 'register.tsx'), 'utf8'))?.[1])
const FIRST_PORT = Number(process.env.AGENT_FLOW_TEST_PORT) || 47470
const TOKEN = 't'.repeat(48)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ------------------------------------------------- the engine, as far as it is used

// Stands in for the 'claude-code' module: atoms kept per `$`, elements as plain objects.
const KIT = mkdtempSync(join(tmpdir(), 'agent-flow-kit-'))
const STUB = join(KIT, 'claude-code.mjs')
writeFileSync(
  STUB,
  `const values = new WeakMap()
const bag = $ => values.get($) ?? values.set($, new Map()).get($)
export const atom = (key, initial) => ({ key, initial })
export const read = async ($, a) => (bag($).has(a) ? bag($).get(a) : a.initial)
export const update = async ($, a, change) => {
  const next = change(bag($).has(a) ? bag($).get(a) : a.initial)
  bag($).set(a, next)
  return next
}
export const h = (type, props, ...children) => ({ type, props, children })
export const Fragment = 'Fragment'
`,
)
// The engine compiles a mod's JSX to `h(...)`; here the same, with `h` from the stub.
const tsx = new Bun.Transpiler({ loader: 'tsx', tsconfig: { compilerOptions: { jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment' } } })
Bun.plugin({
  name: 'agent-flow-mod',
  setup(build) {
    build.onLoad({ filter: /agent-flow-hosts-.*\.tsx$/ }, ({ path }) => ({
      contents: `import { h, Fragment } from 'claude-code'\n${tsx.transformSync(readFileSync(path, 'utf8'))}`.replace(/(from\s*)["']claude-code["']/g, `$1${JSON.stringify(STUB)}`),
      loader: 'js',
    }))
  },
})

/** Answers `undefined` to whatever the mod asks that this world does not model. */
function lenient(known) {
  return new Proxy(known, {
    get(target, noun) {
      if (noun in target) return target[noun]
      if (typeof noun !== 'string' || noun === 'then') return undefined
      return new Proxy({}, { get: (_, verb) => (verb === 'then' ? undefined : async () => undefined) })
    },
  })
}

let worlds = 0

/** A plugin folder, a store and a range of ports, and the sessions that share them. */
function makeWorld() {
  const basePort = FIRST_PORT + 30 * worlds++
  const root = mkdtempSync(join(tmpdir(), 'agent-flow-hosts-'))
  mkdirSync(join(root, 'server'))
  // The server and what it loads beside it (the page, and modules such as dictation.mjs).
  for (const name of readdirSync(join(ROOT, 'server'))) {
    if (/\.(mjs|html)$/.test(name)) cpSync(join(ROOT, 'server', name), join(root, 'server', name))
  }
  const live = join(root, 'server', 'live.json')
  const store = new Map([['editor-token', { value: TOKEN, version: 1 }]])
  let versions = 1
  const sessions = []
  let copies = 0
  const servers = new Set()
  const others = []
  /** Where each session last checked in, and when. */
  const joined = new Map()
  const world = { basePort, started: 0 }

  // The store as the engine keeps it: values with versions, and a compare-and-set.
  const storeOf = isBroken => ({
    async get(key, options) {
      const held = store.get(key)
      if (options?.isVersioned !== true) return held === undefined ? undefined : structuredClone(held.value)
      if (isBroken) throw new Error('the store would not lock')
      return { value: held?.value, version: held?.version ?? 0 }
    },
    async set(key, value, options) {
      const held = store.get(key)
      if (options !== undefined) {
        if (isBroken) throw new Error('the store would not lock')
        if ((held?.version ?? 0) !== options.ifVersion) return { isSet: false, version: held?.version ?? 0 }
      }
      store.set(key, { value: structuredClone(value), version: ++versions })
      return options === undefined ? undefined : { isSet: true, version: versions }
    },
    delete: async key => void store.delete(key),
    keys: async () => [...store.keys()],
  })

  function serve(input) {
    const child = spawn('node', [join(root, 'server', 'server.mjs')], { stdio: ['pipe', 'pipe', 'ignore'] })
    servers.add(child)
    child.on('exit', () => servers.delete(child))
    // The server the mod asks for, on this world's ports in place of 4747.
    child.stdin.end(JSON.stringify({ ...input, port: basePort, dir: join(root, 'server') }))
    return child
  }

  /** One session with the mod loaded. `isStoreBroken`: its compare-and-set rejects. */
  world.startSession = async (id, { isStoreBroken = false } = {}) => {
    const timers = new Set()
    const children = new Set()
    let isOver = false
    const $ = lenient({
      plugin: { root },
      session: lenient({
        id: async () => id,
        model: async () => 'model',
        root: async () => `/work/${id}`,
        messages: async () => [],
        machine: async () => ({ sysname: 'Linux' }),
      }),
      env: lenient({ get: async () => undefined }),
      store: storeOf(isStoreBroken),
      fs: lenient({
        read: async path => readFileSync(path, 'utf8'),
        // The Node server is the one run here; the Windows one is not looked for.
        exists: async () => false,
        write: async (path, data) => writeFileSync(path, data),
        list: async () => [],
      }),
      clock: {
        now: async () => Date.now(),
        sleep,
        every(ms, fn) {
          const timer = setInterval(() => !isOver && fn(), ms)
          timers.add(timer)
          return () => clearInterval(timer)
        },
      },
      http: {
        async fetch(url, init) {
          if (isOver) throw new Error('the session is over')
          const res = await fetch(url, init)
          const text = await res.text()
          if (res.ok && String(url).endsWith('/api/hello') && JSON.parse(String(init?.body ?? '{}')).peek !== true) {
            joined.set(id, { port: Number(new URL(url).port), at: Date.now() })
          }
          return { status: res.status, ok: res.ok, headers: {}, text }
        },
      },
      process: lenient({
        spawn({ input }) {
          world.started += 1
          const child = serve(JSON.parse(input))
          children.add(child)
          child.on('exit', () => children.delete(child))
          return (async function* () {
            for await (const chunk of child.stdout) yield { stream: 'stdout', text: String(chunk) }
            return { value: { code: child.exitCode, signal: null } }
          })()
        },
        run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
      command: lenient({ register: async () => ({ command: 'agent-flow' }) }),
      tool: lenient({ register: async () => ({ tool: 'flow_step' }) }),
      agent: lenient({ register: async () => ({ agent: 'a' }), list: async () => [] }),
      prompt: lenient({ submit: async () => ({}) }),
    })
    // Each session loads its own copy of the mod, as each Claude Code session does: a
    // copy of the files, since one path is one module however often it is imported.
    const own = join(root, 'copies', String(++copies), 'hooks')
    cpSync(join(ROOT, 'hooks'), own, { recursive: true })
    const mod = await import(pathToFileURL(join(own, 'register.tsx')).href)
    const hooks = new Map()
    // `on` answers a promise: some registrations are caught where the engine may refuse them.
    mod.register((name, ...rest) => (hooks.set(name, rest.at(-1)), Promise.resolve()))
    const session = {
      id,
      hosts: () => children.size > 0,
      end() {
        isOver = true
        for (const timer of timers) clearInterval(timer)
        for (const child of children) child.kill()
      },
    }
    sessions.push(session)
    await hooks.get('session.start')($, { cwd: `/work/${id}` }, async e => e)
    return session
  }

  /** An editor server that no session here hosts, as one from a session elsewhere; resolves once it listens. */
  world.startServer = async version => {
    const child = serve({ token: TOKEN, version, host: { session: 'elsewhere', instance: 'x' } })
    let out = ''
    for await (const chunk of child.stdout) {
      out += chunk
      if (out.includes('\n')) break
    }
    child.port = JSON.parse(out.split('\n')[0]).port
    return child
  }

  /** Something else takes a port, and is no editor server. */
  world.occupy = async port => {
    const other = createServer(socket => socket.destroy())
    await new Promise((resolve, reject) => other.once('error', reject).listen(port, '127.0.0.1', resolve))
    others.push(other)
  }

  /** The ports of this world that an editor server answers on. */
  world.servers = async () => {
    const found = []
    for (let port = basePort; port < basePort + 20; port += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) })
        if (res.ok && (await res.json()).ok === true) found.push(port)
      } catch {}
    }
    return found
  }

  world.live = () => {
    try {
      return JSON.parse(readFileSync(live, 'utf8'))
    } catch {
      return undefined
    }
  }
  world.writeLive = value => writeFileSync(live, JSON.stringify(value))
  world.removeLive = () => rmSync(live, { force: true })

  /** What there is now: the servers, the one live.json names, who hosts, and where each session checked in of late. */
  world.now = async () => ({
    servers: await world.servers(),
    live: world.live()?.port,
    hosts: sessions.filter(s => s.hosts()).map(s => s.id),
    joined: Object.fromEntries(sessions.map(s => [s.id, Date.now() - (joined.get(s.id)?.at ?? 0) < 3_500 ? joined.get(s.id).port : null])),
    started: world.started,
  })

  /**
   * Waits until one server is left, live.json names it and every session checks in
   * with it, and that this still holds a few check-ins later.
   */
  world.settled = async (within = 25_000) => {
    const isOne = now => now.servers.length === 1 && now.live === now.servers[0] && now.hosts.length <= 1 && Object.values(now.joined).every(port => port === now.servers[0])
    const until = Date.now() + within
    let now = await world.now()
    while (!isOne(now) && Date.now() < until) {
      await sleep(500)
      now = await world.now()
    }
    assert.ok(isOne(now), `the sessions did not end on one server: ${JSON.stringify(now)}`)
    await sleep(4_000)
    now = await world.now()
    assert.ok(isOne(now), `the sessions did not stay on one server: ${JSON.stringify(now)}`)
    return now
  }

  world.close = async () => {
    for (const s of sessions) s.end()
    for (const child of servers) child.kill()
    for (const other of others) other.close()
    await sleep(200)
    rmSync(root, { recursive: true, force: true })
  }
  return world
}

// -------------------------------------------------------------------- the checks

const IDS = ['s1', 's2', 's3', 's4', 's5']
let failed = 0

async function check(name, body) {
  const world = makeWorld()
  try {
    await body(world)
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(err?.message ?? err)}`)
  } finally {
    await world.close()
  }
}

await check('five sessions that start at the same moment start one server', async world => {
  await Promise.all(IDS.map(id => world.startSession(id)))
  const now = await world.settled()
  assert.equal(now.started, 1, 'only the session that claimed the start runs a server')
  assert.equal(now.servers[0], world.basePort)
})

await check('the shared server goes away and its port stays taken: one session starts the next', async world => {
  // As on 2026-12-18: every session misses the server at once, and each new server
  // waits 3 s for the port before it takes another, far longer than the sessions wait.
  const shared = await world.startServer(HOST_VERSION)
  for (const id of IDS) {
    await world.startSession(id)
    await sleep(230)
  }
  await world.settled()
  assert.equal(world.started, 0, 'every session uses the server that runs')
  shared.kill()
  await sleep(100)
  await world.occupy(world.basePort)
  const now = await world.settled()
  assert.equal(now.started, 1)
  assert.equal(now.servers[0], world.basePort + 1)
})

await check('the shared server goes away and frees its port: one session starts the next', async world => {
  const shared = await world.startServer(HOST_VERSION)
  for (const id of IDS) {
    await world.startSession(id)
    await sleep(230)
  }
  await world.settled()
  shared.kill()
  const now = await world.settled()
  assert.equal(now.started, 1)
  assert.equal(now.servers[0], world.basePort)
})

await check('an older server is replaced by one session, not by each', async world => {
  const old = await world.startServer(1)
  await Promise.all(IDS.map(id => world.startSession(id)))
  const now = await world.settled()
  assert.equal(now.started, 1)
  assert.equal(old.exitCode, 0, 'the older server was asked to quit')
})

await check('a host whose server is on the higher port steps down', async world => {
  // A server as new as the mod holds the first port, and live.json does not name it yet.
  const first = await world.startServer(HOST_VERSION)
  world.removeLive()
  const session = await world.startSession('s1')
  for (let tries = 0; world.live()?.port !== world.basePort + 1 && tries < 20; tries += 1) await sleep(500)
  assert.equal(world.live()?.port, world.basePort + 1, 'the session started its own server on the next port')
  assert.ok(session.hosts())
  // live.json names the first one again, as its host would write it.
  world.writeLive({ port: first.port, token: TOKEN })
  const now = await world.settled()
  assert.equal(now.servers[0], world.basePort)
  assert.equal(session.hosts(), false)
})

await check('a host on the lower port keeps live.json naming it, and has an older server quit', async world => {
  const session = await world.startSession('s1')
  await world.settled()
  // live.json is removed: the app window and new sessions would find no server.
  world.removeLive()
  await world.settled()
  assert.equal(typeof world.live().pid, 'number', "the file names the server's process again")
  // A server from older code starts beside it and writes its own address.
  const older = await world.startServer(HOST_VERSION - 1)
  assert.equal(older.port, world.basePort + 1)
  const now = await world.settled()
  assert.equal(now.servers[0], world.basePort)
  assert.equal(older.exitCode, 0, 'the older server was asked to quit')
  assert.ok(session.hosts())
  // A second session then joins instead of starting its own.
  await world.startSession('s2')
  assert.equal((await world.settled()).started, 1)
})

await check('with a store that will not lock, every session starts a server and they end on one', async world => {
  await Promise.all(IDS.map(id => world.startSession(id, { isStoreBroken: true })))
  const now = await world.settled(40_000)
  assert.equal(now.started, 5, 'each started one: the claim failed open')
  assert.equal(now.servers[0], world.basePort, 'the lowest port stays')
})

rmSync(KIT, { recursive: true, force: true })
if (failed > 0) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
console.log('\nAll host checks passed')
process.exit(0)
