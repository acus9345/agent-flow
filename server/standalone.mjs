#!/usr/bin/env node
// Standalone Agent Flow local server (127.0.0.1:4747).
// Runs when Claude Code is not open so Antigravity, Codex, OpenCode, dsh,
// Cursor, and ZCode can open, edit, and track live Agent Flow charts using
// the exact same store and editor UI.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { handleDictate } from './dictation.mjs'

const { detectLocalAgents, discoverLocalModels, runLocalAgent } = await import('../cli/run-local.mjs')
const { itemsFrom, slim, splitBack } = await import('../hooks/transcript.ts')
const { runPrompt } = await import('../hooks/prompts.ts')
const {
  advisorsOf,
  applyOp,
  EFFORTS,
  emptyRun,
  LIMITS,
  markRun,
  markStep,
  MODELS,
  nodeTags,
  normalizeFlow,
  ordered,
  parseOp,
  PAYLOADS,
  reportsOf,
  RUNNERS,
  SQUAD_TEMPLATES,
  templateList,
  stepNumbers,
  teamOf,
  WHEN_PRESETS,
  whoLabel,
} = await import('../hooks/flow.ts')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const HOME = homedir()
const PORT = Number(process.env.AGENT_FLOW_PORT) || 4747
const STATUSES = ['running', 'done', 'failed', 'skipped']

function resolveStoreFile() {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'plugins', 'store')
  if (existsSync(dir)) {
    const found = []
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('agent-flow') || !name.endsWith('.json')) continue
      const p = join(dir, name)
      try {
        if (readFileSync(p, 'utf8').includes('"editor-token"')) found.push({ p, at: statSync(p).mtimeMs })
      } catch {}
    }
    if (found.length) return found.sort((a, b) => b.at - a.at)[0].p
  }
  const fallbackDir = join(HOME, '.agent-flow')
  mkdirSync(fallbackDir, { recursive: true })
  return join(fallbackDir, 'store.json')
}

const STORE_FILE = resolveStoreFile()

function readStore() {
  try {
    return JSON.parse(readFileSync(STORE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function writeStore(store) {
  mkdirSync(dirname(STORE_FILE), { recursive: true })

  // Debug (AGY_DEBUG_STORE=1): which write turns "On send" off, and for which chat.
  if (process.env.AGY_DEBUG_STORE === '1') {
    try {
      const off = Object.entries(store).filter(([k, v]) => k.startsWith('flow:') && v && v.everyPrompt === false).map(([k]) => k.slice(5))
      if (off.length) {
        appendFileSync(join(homedir(), 'agy-inject-flow-writes.log'),
          `${new Date().toISOString()} everyPrompt=false ${off.join(',')} lastOp=${globalThis.__agyLastOp ?? '-'}\n`)
      }
    } catch { }
  }
  writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8')
}

function discoverSkills() {
  const out = []
  const seen = new Set()
  const addFromDir = (dir, runner, source, pluginName = '') => {
    if (!existsSync(dir)) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const skillMd = join(dir, ent.name, 'SKILL.md')
      if (!existsSync(skillMd)) continue
      const key = `${runner}:${ent.name}`
      if (seen.has(key)) continue
      seen.add(key)
      let tokens = 0
      try { tokens = Math.max(1, Math.round(statSync(skillMd).size / 4)) } catch {}
      out.push({ name: ent.name, runner, source, ...(pluginName ? { pluginName } : {}), ...(tokens ? { tokens } : {}) })
    }
  }
  const addPluginsDir = (pluginsRoot, runner) => {
    if (!existsSync(pluginsRoot)) return
    let plugins = []
    try { plugins = readdirSync(pluginsRoot, { withFileTypes: true }) } catch { return }
    for (const p of plugins) {
      if (!p.isDirectory() || p.name.startsWith('.')) continue
      addFromDir(join(pluginsRoot, p.name, 'skills'), runner, 'plugin', p.name)
    }
  }

  // Antigravity: user skills, plugin skills, and built-in skills
  addFromDir(join(HOME, '.gemini', 'config', 'skills'), 'antigravity', 'user')
  addPluginsDir(join(HOME, '.gemini', 'config', 'plugins'), 'antigravity')
  addFromDir(join(HOME, '.gemini', 'antigravity', 'builtin', 'skills'), 'antigravity', 'bundled')

  // Claude Code: user skills and plugin skills
  addFromDir(join(HOME, '.claude', 'skills'), 'claude', 'user')
  addPluginsDir(join(HOME, '.claude', 'plugins'), 'claude')

  // Codex, OpenCode, dsh, Cursor, ZCode, and shared (~/.agents/skills)
  addFromDir(join(HOME, '.codex', 'skills'), 'codex', 'user')
  addFromDir(join(HOME, '.config', 'opencode', 'skills'), 'opencode', 'user')
  addFromDir(join(HOME, '.dsh', 'skills'), 'dsh', 'user')
  addFromDir(join(HOME, '.cursor', 'skills'), 'cursor', 'user')
  addFromDir(join(HOME, '.cursor', 'skills-cursor'), 'cursor', 'bundled')
  addFromDir(join(HOME, '.zcode', 'skills'), 'zcode', 'user')
  addFromDir(join(HOME, '.agents', 'skills'), 'shared', 'shared')

  return out.sort((a, b) => a.runner.localeCompare(b.runner) || a.name.localeCompare(b.name))
}

let store = readStore()
let token = typeof store['editor-token'] === 'string' && store['editor-token'].length >= 32
  ? store['editor-token']
  : randomBytes(24).toString('hex')
if (store['editor-token'] !== token || store['editor-port'] !== PORT) {
  store['editor-token'] = token
  store['editor-port'] = PORT
  writeStore(store)
}

function writeLiveJson(port, tok) {
  try {
    writeFileSync(join(HERE, 'live.json'), JSON.stringify({ pid: process.pid, port, token: tok, standalone: true }, null, 2), 'utf8')
  } catch {}
}

function defaultChat() {
  if (typeof store.viewing === 'string' && store.viewing) return store.viewing
  const chats = store.chats && typeof store.chats === 'object' ? store.chats : {}
  const sorted = Object.entries(chats).filter(([, at]) => typeof at === 'number' && at > 0).sort((a, b) => b[1] - a[1])
  if (sorted.length) return sorted[0][0]
  return 'local'
}

/** The chat the window is on. Re-read from the store when memory has none, so a
 *  server restart does not leave the dock on an empty canvas. */
function syncViewing() {
  if (viewing && viewing !== 'local') return viewing
  store = readStore()
  const stored = typeof store.viewing === 'string' ? store.viewing : ''
  if (stored) viewing = stored
  else if (!viewing) viewing = defaultChat()
  return viewing
}

let viewing = defaultChat()
let appliedRev = 0
let skills = discoverSkills()
let catalogModels = discoverLocalModels()
let notice = ''
const runs = new Map()
const liveSessions = new Map()
const inbox = new Map()
const extConvos = new Map()
let openConvoChat = ''
const undoStack = []

function appendExtMsg(chatId, role, text) {
  const clean = String(text || '').trim().slice(0, 12_000)
  if (!chatId || !clean) return
  const list = extConvos.get(chatId) ?? []
  list.push(role === 'user' ? { kind: 'user', at: Date.now(), text: clean, images: 0 } : { kind: 'text', at: Date.now(), text: clean })
  if (list.length > 200) list.splice(0, list.length - 200)
  extConvos.set(chatId, list)
}

function resolveTranscriptPath(chatId) {
  const live = liveSessions.get(chatId)
  if (live?.transcriptPath && existsSync(live.transcriptPath)) return live.transcriptPath
  const fromStore = store.transcripts && typeof store.transcripts === 'object' ? store.transcripts[chatId] : ''
  if (typeof fromStore === 'string' && fromStore && existsSync(fromStore)) return fromStore
  const agy = join(HOME, '.gemini', 'antigravity', 'brain', chatId, '.system_generated', 'logs', 'transcript.jsonl')
  if (existsSync(agy)) return agy
  return ''
}

function readTranscriptItems(chatId) {
  const p = resolveTranscriptPath(chatId)
  if (!p) return null
  try {
    const size = statSync(p).size
    const maxBytes = 2_000_000
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    if (len <= 0) return []
    const fd = openSync(p, 'r')
    const buf = Buffer.alloc(len)
    try { readSync(fd, buf, 0, len, start) } finally { closeSync(fd) }
    const part = splitBack(buf.toString('utf8'), '', start === 0)
    const entries = part.lines.map(slim).filter(e => e !== undefined)
    return itemsFrom(entries).slice(-140)
  } catch {
    return null
  }
}

function buildStandaloneRunPrompt(flow, chatId, task, from = '') {
  const rootPosix = ROOT.replace(/\\/g, '/')
  const tools = {
    cli: `node "${rootPosix}/cli/af.mjs" --chat "${chatId}"`,
    guide: `${rootPosix}/cli/GUIDE.md`,
    runnerCli: `node "${rootPosix}/cli/run-local.mjs"`,
  }
  return runPrompt(flow, task, from, '', tools)
}

/**
 * Deliver a dock submission straight into the live Antigravity conversation via
 * agy-inject (http://127.0.0.1:9334), so "type here → it runs now" instead of
 * "queued until the agent's next turn". Returns true when the bridge accepted
 * it; false (silently) when the bridge is not installed or unreachable, in
 * which case callers fall back to the queue/direct path.
 */
const AGY_BRIDGE = process.env.AGY_BRIDGE_URL || 'http://127.0.0.1:9334'
function ownerClientOf(chatId) {
  if (!chatId) return ''
  store = readStore()
  const saved = store.savedChats?.[chatId] || store.agySessions?.[chatId] || null
  const live = liveSessions.get(chatId) || null
  const direct = saved?.client || live?.client || ''
  if (direct) return direct
  const enriched = enrichSavedChat(chatId, saved || live || { id: chatId }, 0)
  return enriched.client || ''
}
function isAntigravityOwner(chatId) {
  return ownerClientOf(chatId) === 'antigravity'
}
function ownerRunnerOf(chatId) {
  const client = ownerClientOf(chatId).toLowerCase()
  if (client === 'antigravity') return 'antigravity'
  if (client === 'codex') return 'codex'
  if (client === 'dsh' || client === 'deepseek') return 'dsh'
  if (client === 'opencode') return 'opencode'
  if (client === 'cursor') return 'cursor'
  if (client === 'zcode') return 'zcode'
  // An empty client is not Claude's: ownerClientOf already names Claude chats from their transcript.
  if (client.includes('claude') || client === 'cli' || client.startsWith('sdk')) return 'claude'
  // Another agent this server has no runner for (gemini-cli, qwen-cli, ...): none.
  return ''
}
async function deliverViaBridge(chatId, text, { workflow = false } = {}) {
  if (!chatId || !text) return { ok: false, status: 400 }
  if (!isAntigravityOwner(chatId)) return { ok: false, status: 409, error: 'not an antigravity chat' }
  if (process.env.AGY_DISABLE_BRIDGE === '1') return { ok: false, status: 503 }
  try {
    const health = await fetch(`${AGY_BRIDGE}/health`, { signal: AbortSignal.timeout(800) })
    if (!health.ok) return { ok: false, status: 503 }
    const res = await fetch(`${AGY_BRIDGE}/session/${encodeURIComponent(chatId)}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: text, workflow }),
      signal: AbortSignal.timeout(15000),
    })
    if (res.status === 409) return { ok: false, status: 409, error: 'foreign session id' }
    if (!res.ok) return { ok: false, status: res.status }
    const body = await res.json().catch(() => ({}))
    return { ok: body?.ok !== false, status: 200 }
  } catch {
    return { ok: false, status: 503 }
  }
}

function runDirectFallback(chatId, item) {
  const agents = detectLocalAgents()
  const preferred = ownerRunnerOf(chatId)
  if (preferred === '') {
    // Running it in some other agent would start an unrelated conversation.
    runs.set(chatId, markRun(runs.get(chatId) ?? emptyRun(), 'failed', `Can't deliver to this chat: its agent (${ownerClientOf(chatId) || 'unknown'}) has no local runner here. Open the chat and send it there.`))
    broadcast()
    return
  }
  // Only the chat's own agent: another agent's CLI would answer in an unrelated conversation.
  const ready = agents.find(a => a.id === preferred && a.headless)
  if (!ready) {
    runs.set(chatId, markRun(runs.get(chatId) ?? emptyRun(), 'failed', `Can't deliver to this chat: no headless ${preferred} CLI found on PATH. Open the chat and send it there.`))
    broadcast()
    return
  }
  runs.set(chatId, { ...(runs.get(chatId) ?? emptyRun()), task: item.task, isActive: true, note: `Running in ${ready.label}…` })
  broadcast()
  const targetCwd = liveSessions.get(chatId)?.cwd || store.savedChats?.[chatId]?.cwd || store.agySessions?.[chatId]?.cwd || process.cwd()
  void runLocalAgent({
    runner: ready.id,
    prompt: item.text,
    model: item.model || '',
    effort: item.effort || '',
    // Resume only the chat's own agent: a fallback runner must never resume another agent's id.
    conversationId: ready.id === preferred && (ready.id === 'antigravity' || ready.id === 'claude') ? chatId : '',
    cwd: existsSync(targetCwd) ? targetCwd : process.cwd(),
  }).then(res => {
    const reply = (res.stdout || res.stderr || '').trim()
    if (reply) appendExtMsg(chatId, 'assistant', reply)
    const firstLine = reply.split(/\r?\n/).find(l => l.trim()) || ''
    runs.set(chatId, markRun(runs.get(chatId) ?? emptyRun(), res.ok ? 'done' : 'failed', firstLine.slice(0, 180) || (res.ok ? 'Done' : `Exited with code ${res.code}`)))
    broadcast()
  })
}
const redoStack = []
const clients = new Set()

function ownPart(f) {
  const { squads: _s, memory: _m, tailorHandoff: _t, extraModels: _x, library: _l, templates: _tp, ...own } = f
  return own
}
function sharedPart(f) {
  return {
    squads: f.squads,
    memory: f.memory,
    ...(f.tailorHandoff === false ? { tailorHandoff: false } : {}),
    ...(f.extraModels?.length ? { extraModels: f.extraModels } : {}),
    library: f.library,
    templates: f.templates,
  }
}

function loadFlow(chatId) {
  store = readStore()
  const own = store[`flow:${chatId}`]
  const shared = store.flow && typeof store.flow === 'object' ? store.flow : {}
  const base = own && typeof own === 'object' ? own : { nodes: [], edges: [] }
  return normalizeFlow({ ...base, squads: shared.squads, memory: shared.memory, tailorHandoff: shared.tailorHandoff, extraModels: shared.extraModels, library: shared.library, templates: shared.templates })
}

function saveFlow(chatId, nextFlow) {
  store = readStore()
  const own = ownPart(nextFlow)
  // Only the `every` op may change On send. Progress/edit ops carry a snapshot
  // taken when the flow was loaded; writing that back used to flip the flag off
  // every few seconds while a run reported progress.
  const prev = store[`flow:${chatId}`]
  if (prev && typeof prev.everyPrompt === 'boolean' && globalThis.__agyLastOp !== 'every') {
    own.everyPrompt = prev.everyPrompt
  }
  store[`flow:${chatId}`] = own
  store.flow = { ...(store.flow && typeof store.flow === 'object' ? store.flow : {}), ...sharedPart(nextFlow) }
  if (!store.chats || typeof store.chats !== 'object') store.chats = {}
  if (!store.chats[chatId]) store.chats[chatId] = Date.now()
  store.viewing = viewing
  writeStore(store)
}

function fillOf(n) {
  const map = { main: '#d97757', subagent: '#a99cf8', discussion: '#e2b04a', squad: '#8db374', shell: '#7aa7d8', advisor: '#8ab4f8', report: '#8db374' }
  return map[n.kind] || '#5b6b7f'
}

function openUri(uri) {
  if (!uri) return false
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd.exe' : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', uri] : [uri]
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

function isAppRunning(kind) {
  try {
    if (process.platform === 'win32') {
      const map = {
        antigravity: ['Antigravity.exe'],
        codex: ['Codex.exe'],
        dsh: ['DeepSeek Harness.exe', 'dsh.exe'],
        opencode: ['OpenCode.exe', 'opencode-desktop.exe'],
        zcode: ['ZCode.exe'],
        cursor: ['Cursor.exe'],
        vscode: ['Code.exe'],
        windsurf: ['Windsurf.exe'],
        qoder: ['Qoder.exe'],
        kiro: ['Kiro.exe'],
        zed: ['Zed.exe'],
      }
      const images = map[kind] || ['claude.exe']
      for (const image of images) {
        const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], { encoding: 'utf8', windowsHide: true })
        if (out.toLowerCase().includes(image.toLowerCase())) return true
      }
      return false
    }
    const map = {
      antigravity: 'Antigravity',
      codex: 'Codex',
      dsh: 'DeepSeek Harness',
      opencode: 'OpenCode',
      zcode: 'ZCode',
      cursor: 'Cursor',
      vscode: 'Code',
      windsurf: 'Windsurf',
      qoder: 'Qoder',
      kiro: 'Kiro',
      zed: 'Zed',
    }
    const name = map[kind] || 'Claude'
    execFileSync('pgrep', ['-x', name], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function openDesktopApp(kind, opts = {}) {
  if (kind === 'antigravity') return openUri('antigravity://')
  if (kind === 'codex') return openUri(opts.sessionId ? `codex://threads/${encodeURIComponent(opts.sessionId)}` : 'codex://')
  if (kind === 'dsh') {
    const clean = String(opts.sessionId || '').replace(/^deepseek:/, '')
    return openUri(clean ? `dsh://open?session=${encodeURIComponent(clean)}` : 'dsh://')
  }
  if (kind === 'opencode') return openUri('opencode://')
  if (kind === 'cursor') {
    if (typeof opts.sessionId === 'string' && opts.sessionId.startsWith('bc-')) {
      return openUri(`cursor://anysphere.cursor-deeplink/agent?id=${encodeURIComponent(opts.sessionId)}`)
    }
    return openUri(opts.cwd ? `cursor://file/${encodeURI(opts.cwd.replace(/\\/g, '/'))}` : 'cursor://')
  }
  if (['zcode', 'vscode', 'windsurf', 'qoder', 'kiro', 'zed'].includes(kind)) {
    return openUri(opts.cwd ? `${kind}://file/${encodeURI(opts.cwd.replace(/\\/g, '/'))}` : `${kind}://`)
  }
  const desktopId = typeof opts.desktopSessionId === 'string' && opts.desktopSessionId ? opts.desktopSessionId : ''
  return openUri(desktopId ? `claude://claude.ai/epitaxy/${encodeURIComponent(desktopId)}` : 'claude://')
}

function findClaudeDesktopSession(cliSessionId) {
  if (!cliSessionId) return null
  const roots = []
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local')
    const claudeData = join(localApp, 'Claude-Data')
    if (existsSync(claudeData)) {
      try {
        for (const ent of readdirSync(claudeData, { withFileTypes: true })) {
          if (ent.isDirectory()) roots.push(join(claudeData, ent.name, 'claude-code-sessions'))
        }
      } catch {}
    }
    if (process.env.APPDATA) roots.push(join(process.env.APPDATA, 'Claude', 'claude-code-sessions'))
  } else if (process.platform === 'darwin') {
    roots.push(join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions'))
  } else {
    roots.push(join(HOME, '.config', 'Claude', 'claude-code-sessions'))
  }
  const scan = (dir, depth = 0) => {
    if (depth > 4 || !existsSync(dir)) return null
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
    for (const ent of entries) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) {
        const hit = scan(p, depth + 1)
        if (hit) return hit
      } else if (ent.name.endsWith('.json')) {
        try {
          const raw = readFileSync(p, 'utf8')
          if (!raw.includes(cliSessionId)) continue
          const obj = JSON.parse(raw)
          if (obj && obj.cliSessionId === cliSessionId) {
            return {
              path: p,
              isArchived: obj.isArchived === true,
              desktopSessionId: typeof obj.sessionId === 'string' ? obj.sessionId : '',
              title: typeof obj.title === 'string' ? obj.title : '',
              cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
            }
          }
        } catch {}
      }
    }
    return null
  }
  for (const r of roots) {
    const hit = scan(r)
    if (hit) return hit
  }
  return null
}

function findClaudeTranscriptMeta(chatId) {
  const projDir = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'projects')
  if (!existsSync(projDir)) return null
  try {
    for (const ent of readdirSync(projDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const p = join(projDir, ent.name, `${chatId}.jsonl`)
      if (!existsSync(p)) continue
      const fd = openSync(p, 'r')
      const buf = Buffer.alloc(16_384)
      let n = 0
      try { n = readSync(fd, buf, 0, buf.length, 0) } finally { closeSync(fd) }
      const lines = buf.toString('utf8', 0, n).split(/\r?\n/)
      let entrypoint = ''
      let cwd = ''
      for (const l of lines) {
        if (!l.trim()) continue
        try {
          const o = JSON.parse(l)
          if (!entrypoint && typeof o.entrypoint === 'string') entrypoint = o.entrypoint.toLowerCase()
          if (!cwd && typeof o.cwd === 'string') cwd = o.cwd
          if (entrypoint && cwd) break
        } catch {}
      }
      return { entrypoint, cwd, transcriptPath: p }
    }
  } catch {}
  return null
}

const chatMetaCache = new Map()
function enrichSavedChat(id, base, claimedAt) {
  const prev = base && typeof base === 'object' ? { ...base } : { id }
  prev.id = id
  prev.claimed = Math.max(Number(prev.claimed) || 0, Number(claimedAt) || 0)
  const agyDir = join(HOME, '.gemini', 'antigravity', 'brain', id)
  if (prev.hookControlled || prev.client === 'antigravity' || existsSync(agyDir)) {
    prev.hookControlled = true
    prev.client = 'antigravity'
    prev.isCli = false
    return prev
  }
  let cached = chatMetaCache.get(id)
  if (cached === undefined) {
    const desktop = findClaudeDesktopSession(id)
    const tr = findClaudeTranscriptMeta(id)
    cached = { desktop, tr }
    chatMetaCache.set(id, cached)
  }
  if (cached.desktop) {
    if (!prev.desktopSessionId && cached.desktop.desktopSessionId) prev.desktopSessionId = cached.desktop.desktopSessionId
    if (!prev.label && cached.desktop.title) prev.label = cached.desktop.title
    if (!prev.cwd && cached.desktop.cwd) prev.cwd = cached.desktop.cwd
    if (prev.isCli === undefined) prev.isCli = false
    if (!prev.client) prev.client = 'claude-desktop'
  }
  if (cached.tr) {
    if (!prev.cwd && cached.tr.cwd) prev.cwd = cached.tr.cwd
    if (!prev.transcriptPath && cached.tr.transcriptPath) prev.transcriptPath = cached.tr.transcriptPath
    if (prev.isCli === undefined && cached.tr.entrypoint) prev.isCli = cached.tr.entrypoint === 'cli'
    // A Claude Code transcript makes it a Claude chat even when an older one names no entrypoint.
    if (!prev.client) prev.client = cached.tr.entrypoint || 'cli'
  }
  if (prev.isCli === undefined) prev.isCli = false
  return prev
}

function buildState() {
  const flow = loadFlow(viewing)
  const number = stepNumbers(flow)
  const view = {}
  for (const n of flow.nodes) {
    view[n.id] = { number: number.get(n.id) ?? null, who: whoLabel(n, flow), tags: nodeTags(n).join(' · '), fill: fillOf(n) }
  }
  const chats = store.chats && typeof store.chats === 'object' ? store.chats : { [viewing]: Date.now() }
  const now = Date.now()
  const sessions = []
  for (const [id, s] of liveSessions.entries()) {
    if (now - s.seen > 120_000) { liveSessions.delete(id); continue }
    sessions.push(s)
  }
  const savedChats = {}
  const storedSaved = store.savedChats && typeof store.savedChats === 'object' ? store.savedChats : {}
  const storedAgy = store.agySessions && typeof store.agySessions === 'object' ? store.agySessions : {}
  for (const [id, at] of Object.entries(chats)) {
    if (typeof at !== 'number' || at <= 0) continue
    const base = storedSaved[id] || storedAgy[id] || { id }
    savedChats[id] = enrichSavedChat(id, base, at)
  }
  for (const [id, meta] of Object.entries(storedSaved)) {
    if (!meta || typeof meta !== 'object') continue
    if (!savedChats[id] && Number(meta.claimed) > 0) {
      savedChats[id] = enrichSavedChat(id, meta, Number(meta.claimed))
    }
  }
  if (!sessions.length && !Object.keys(savedChats).length) {
    sessions.push({
      id: viewing,
      label: viewing === 'local' ? 'Local session' : viewing.replace(/^antigravity-/, 'Antigravity · '),
      cwd: process.cwd(),
      claimed: typeof chats[viewing] === 'number' ? chats[viewing] : now,
    })
  }
  return {
    flow,
    viewing,
    host: viewing,
    chats,
    savedChats,
    sessions,
    removedChats: [],
    convo: openConvoChat
      ? (() => {
          const fromDisk = readTranscriptItems(openConvoChat)
          const items = fromDisk && fromDisk.length ? fromDisk : (extConvos.get(openConvoChat) ?? [])
          return {
            chat: openConvoChat,
            items,
            hasMore: false,
            note: items.length ? '' : 'Messages sent through Agent Flow to this chat appear here.',
          }
        })()
      : null,
    run: runs.get(viewing) ?? emptyRun(),
    designing: null,
    notice,
    history: { back: undoStack.length, forward: redoStack.length },
    rev: appliedRev,
    focus: { id: '', seq: 0 },
    view,
    models: MODELS,
    catalogModels,
    runners: RUNNERS,
    payloads: PAYLOADS,
    squadTemplates: SQUAD_TEMPLATES.map(t => ({ id: t.id, label: t.label })),
    templates: templateList(flow),
    files: [],
    skills,
    efforts: EFFORTS,
    whens: WHEN_PRESETS,
    limits: LIMITS,
  }
}

function broadcast() {
  const data = `data: ${JSON.stringify(buildState())}\n\n`
  for (const res of [...clients]) {
    try { res.write(data) } catch { clients.delete(res) }
  }
}

async function handleOp(raw, rev) {
  globalThis.__agyLastOp = raw && raw.op ? String(raw.op) : ''
  syncViewing()
  appliedRev = Math.max(appliedRev, Number(rev) || 0)
  if (!raw || typeof raw !== 'object') return
  if (raw.op === 'reset-run') {
    const chat = typeof raw.session === 'string' && raw.session ? raw.session : viewing
    const cur = runs.get(chat)
    if (cur && !cur.isActive && Object.keys(cur.statuses || {}).length > 0) {
      runs.set(chat, emptyRun())
      broadcast()
    }
    return
  }
  if (raw.op === 'progress') {
    const from = typeof raw.from === 'string' && raw.from ? raw.from : viewing
    const status = STATUSES.includes(raw.status) ? raw.status : ''
    if (!status) return
    const step = typeof raw.step === 'string' ? raw.step : ''
    const note = typeof raw.note === 'string' && raw.note ? raw.note : undefined
    const cur = runs.get(from) ?? emptyRun()
    runs.set(from, step === '' ? markRun(cur, status, note) : markStep(cur, step, status, note))
    broadcast()
    return
  }
  if (raw.op === 'refresh-skills') {
    skills = discoverSkills()
    broadcast()
    return
  }
  if (raw.op === 'refresh-models') {
    catalogModels = discoverLocalModels({ refresh: true })
    broadcast()
    return
  }
  if (raw.op === 'view' && typeof raw.session === 'string' && raw.session) {
    viewing = raw.session
    store = readStore()
    store.viewing = viewing
    writeStore(store)
    broadcast()
    return
  }
  if (raw.op === 'open-session' && typeof raw.session === 'string' && raw.session) {
    if (raw.isCli === true) return { ok: true, launched: false, skipped: true }
    const id = raw.session.trim()
    const saved = (store.savedChats && store.savedChats[id]) || (store.agySessions && store.agySessions[id]) || {}
    if (saved.isCli === true) return { ok: true, launched: false, skipped: true }
    const isAgy = raw.hookControlled === true || raw.client === 'antigravity' || saved.hookControlled === true || existsSync(join(HOME, '.gemini', 'antigravity', 'brain', id))
    const client = (typeof raw.client === 'string' && raw.client) || saved.client || ''
    const kind = isAgy ? 'antigravity'
      : client === 'codex' ? 'codex'
      : (client === 'dsh' || client === 'deepseek' || id.startsWith('deepseek:') || id.startsWith('session-')) ? 'dsh'
      : client === 'opencode' ? 'opencode'
      : client === 'zcode' ? 'zcode'
      : client === 'cursor' ? 'cursor'
      : (client === 'claude-vscode' || client === 'vscode') ? 'vscode'
      : client === 'windsurf' ? 'windsurf'
      : client === 'qoder' ? 'qoder'
      : client === 'kiro' ? 'kiro'
      : client === 'zed' ? 'zed'
      : 'claude'
    const wasRunning = isAppRunning(kind)
    const cwd = (typeof raw.cwd === 'string' && raw.cwd) || saved.cwd || ''
    if (kind === 'claude') {
      const desktop = findClaudeDesktopSession(id)
      if (desktop && desktop.isArchived && desktop.path) {
        try {
          const obj = JSON.parse(readFileSync(desktop.path, 'utf8'))
          obj.isArchived = false
          writeFileSync(desktop.path, JSON.stringify(obj), 'utf8')
        } catch {}
      }
      const desktopSessionId = (typeof raw.desktopSessionId === 'string' && raw.desktopSessionId) || saved.desktopSessionId || desktop?.desktopSessionId || ''
      openDesktopApp('claude', { desktopSessionId, cwd })
    } else {
      openDesktopApp(kind, { sessionId: id, cwd })
    }
    return { ok: true, launched: !wasRunning }
  }
  if (raw.op === 'delete-chat' && typeof raw.session === 'string' && raw.session) {
    store = readStore()
    if (store.chats && typeof store.chats === 'object') delete store.chats[raw.session]
    if (store.savedChats && typeof store.savedChats === 'object') delete store.savedChats[raw.session]
    if (store.mcpSessions && typeof store.mcpSessions === 'object') delete store.mcpSessions[raw.session]
    if (store.agySessions && typeof store.agySessions === 'object') delete store.agySessions[raw.session]
    delete store[`flow:${raw.session}`]
    liveSessions.delete(raw.session)
    inbox.delete(raw.session)
    if (viewing === raw.session) viewing = defaultChat()
    store.viewing = viewing
    writeStore(store)
    broadcast()
    return
  }
  if (raw.op === 'convo') {
    const chat = typeof raw.session === 'string' && raw.session ? raw.session : viewing
    openConvoChat = raw.open === true ? chat : ''
    broadcast()
    return
  }
  if (raw.op === 'ext-msg') {
    const chat = typeof raw.session === 'string' && raw.session ? raw.session : viewing
    appendExtMsg(chat, raw.role === 'user' ? 'user' : 'assistant', raw.text)
    broadcast()
    return
  }
  if (raw.op === 'run') {
    const files = (Array.isArray(raw.files) ? raw.files : []).filter(f => typeof f === 'string' && f).slice(0, 20)
    const typed = typeof raw.task === 'string' ? raw.task.trim() : ''
    if (!typed && !files.length) return
    const task = files.length ? `${typed}\n\nAttached files:\n${files.map(f => `- ${f}`).join('\n')}` : typed
    const from = typeof raw.from === 'string' ? raw.from : ''
    const targets = (Array.isArray(raw.targets) ? raw.targets : [])
      .filter(t => t && typeof t === 'object' && typeof t.id === 'string' && t.id)
      .map(t => ({ id: t.id, model: typeof t.model === 'string' ? t.model : '', effort: typeof t.effort === 'string' ? t.effort : '' }))
    const list = targets.length ? targets : [{ id: viewing, model: '', effort: '' }]
    for (const t of list) {
      const targetFlow = loadFlow(t.id)
      const text = buildStandaloneRunPrompt(targetFlow, t.id, task, from)
      const item = { task: typed, text, model: t.model, effort: t.effort, from, plain: false }
      appendExtMsg(t.id, 'user', typed)
      runs.set(t.id, { ...emptyRun(), task: typed, isActive: true, from, note: 'Queued: delivering to agent…' })
      // Route strictly by owner: only Antigravity chats touch agy-inject.
      if (isAntigravityOwner(t.id)) {
        const res = await deliverViaBridge(t.id, text, { workflow: true })
        if (res.ok) {
          runs.set(t.id, { ...(runs.get(t.id) ?? emptyRun()), task: typed, isActive: true, from, note: 'Delivered through agy-inject' })
          broadcast()
          continue
        }
      }
      if (liveSessions.has(t.id)) {
        const q = inbox.get(t.id) ?? []
        q.push(item)
        inbox.set(t.id, q)
      } else {
        runDirectFallback(t.id, item)
      }
    }
    broadcast()
    return
  }
  if (raw.op === 'say') {
    const chat = typeof raw.session === 'string' && raw.session ? raw.session : viewing
    const said = typeof raw.text === 'string' ? raw.text.trim() : ''
    const files = (Array.isArray(raw.files) ? raw.files : []).filter(f => typeof f === 'string' && f !== '').slice(0, 20)
    if (!said && files.length === 0) return
    // Keep what the panel chose: the attachments, and the agent it is for (as the mod does).
    const attached = files.length === 0 ? '' : `\n\nAttached files (open each with the Read tool, which shows images too):\n${files.map(f => `- ${f}`).join('\n')}`
    const name = raw.to && typeof raw.to === 'object' && typeof raw.to.name === 'string' ? raw.to.name.slice(0, 80) : ''
    const typed = name === '' || name === 'Claude' || name === 'Main agent'
      ? said + attached
      : `@${name}: ${said}${attached}\n\n(agent-flow: pass this message to ${name} word for word, then show me its reply.)`
    const item = { task: said, text: typed, model: '', effort: '', from: '', plain: true }
    appendExtMsg(chat, 'user', name && name !== 'Claude' && name !== 'Main agent' ? `@${name}: ${said}` : said)
    runs.set(chat, { ...(runs.get(chat) ?? emptyRun()), task: said, isActive: true, note: 'Delivering message…' })
    // Route strictly by owner: Antigravity -> agy-inject (workflow: false);
    // Claude/other sessions -> immediate delivery (never /api/agy, never queued).
    if (isAntigravityOwner(chat)) {
      const res = await deliverViaBridge(chat, typed, { workflow: false })
      if (res.ok) {
        runs.set(chat, { ...(runs.get(chat) ?? emptyRun()), task: said, isActive: true, note: 'Delivered through agy-inject' })
        broadcast()
        return
      }
    }
    runDirectFallback(chat, item)
    broadcast()
    return
  }
  if (raw.op === 'undo' || raw.op === 'redo') {
    const from = raw.op === 'undo' ? undoStack : redoStack
    const to = raw.op === 'undo' ? redoStack : undoStack
    const target = from.pop()
    if (target) {
      to.push(loadFlow(viewing))
      saveFlow(viewing, target)
    }
    broadcast()
    return
  }
  const op = parseOp(raw)
  if (!op) return
  const targetChat = typeof raw.chat === 'string' && raw.chat ? raw.chat : viewing
  const before = loadFlow(targetChat)
  if (targetChat === viewing) {
    undoStack.push(before)
    if (undoStack.length > 50) undoStack.shift()
    redoStack.length = 0
  }
  const { flow: next } = applyOp(before, op)
  saveFlow(targetChat, next)
  broadcast()
}

function launchWindow(url) {
  const exe = join(ROOT, 'app', 'bin', 'agent-flow.exe')
  if (process.platform === 'win32' && existsSync(exe)) {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false })
    child.unref()
    return
  }
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd.exe' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
}

async function isAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(700) })
    return res.status < 500
  } catch {
    return false
  }
}

const wantsOpen = process.argv.includes('--open')

if (await isAlive(PORT)) {
  if (wantsOpen) launchWindow(`http://127.0.0.1:${PORT}/?t=${encodeURIComponent(token)}`)
  process.exit(0)
}

const server = createServer((req, res) => {
  const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  const host = req.headers.host || ''
  if (host && !/^127\.0\.0\.1(:\d+)?$|^localhost(:\d+)?$/i.test(host)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, standalone: true, port: PORT }))
    return
  }
  const reqToken = u.searchParams.get('t') || req.headers['x-flow-token'] || ''
  if (reqToken !== token) {
    res.writeHead(401)
    res.end('Unauthorized')
    return
  }
  if (u.pathname === '/' || u.pathname === '/index.html') {
    const html = readFileSync(join(HERE, 'editor.html'), 'utf8')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
    return
  }
  if (u.pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(`data: ${JSON.stringify(buildState())}\n\n`)
    clients.add(res)
    req.on('close', () => clients.delete(res))
    return
  }
  if (u.pathname === '/api/models') {
    const refresh = u.searchParams.get('refresh') === '1'
    catalogModels = discoverLocalModels({ refresh })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, models: catalogModels }))
    return
  }
  if (u.pathname === '/api/state') {
    syncViewing()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(buildState()))
    return
  }
  if (u.pathname === '/api/hello' && req.method === 'POST') {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      try {
        const b = JSON.parse(body || '{}')
        const id = typeof b.id === 'string' ? b.id.trim().slice(0, 200) : ''
        if (!id) { res.writeHead(400); res.end('no id'); return }
        const prev = liveSessions.get(id)
        const nowMs = Date.now()
        const uiBridgeSeen = b.uiBridge === true ? nowMs : (prev?.uiBridgeSeen || 0)
        const s = {
          id,
          label: typeof b.label === 'string' && b.label.trim() ? b.label.trim().slice(0, 160) : (prev?.label || id),
          model: typeof b.model === 'string' ? b.model.trim().slice(0, 80) : (prev?.model || ''),
          cwd: typeof b.cwd === 'string' ? b.cwd.trim().slice(0, 400) : (prev?.cwd || ''),
          transcriptPath: typeof b.transcriptPath === 'string' && b.transcriptPath.trim() ? b.transcriptPath.trim().slice(0, 500) : (prev?.transcriptPath || ''),
          hookControlled: b.hookControlled === true || prev?.hookControlled === true,
          isCli: typeof b.isCli === 'boolean' ? b.isCli : (prev?.isCli ?? false),
          client: typeof b.client === 'string' && b.client.trim() ? b.client.trim().slice(0, 40) : (prev?.client || ''),
          uiBridgeSeen,
          uiBridge: uiBridgeSeen > 0 && nowMs - uiBridgeSeen <= 8_000,
          active: typeof b.active === 'number' ? b.active : nowMs,
          claimed: typeof b.claimed === 'number' ? b.claimed : nowMs,
          seen: nowMs,
        }
        liveSessions.set(id, s)
        const claimedAt = Math.max(Number(s.claimed) || 0, Number(store.chats?.[id]) || 0)
        if (claimedAt > 0) {
          store = readStore()
          if (!store.savedChats || typeof store.savedChats !== 'object') store.savedChats = {}
          store.savedChats[id] = enrichSavedChat(id, { ...(store.savedChats[id] || {}), ...s, claimed: claimedAt }, claimedAt)
          writeStore(store)
        }
        const peek = b.peek === true
        const waiting = peek ? [] : (inbox.get(id) ?? [])
        if (!peek && waiting.length) inbox.delete(id)
        broadcast()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, runs: waiting, version: 0 }))
      } catch {
        res.writeHead(400)
        res.end('bad json')
      }
    })
    return
  }
  if (u.pathname === '/api/quit' && req.method === 'POST') {
    res.writeHead(204)
    res.end()
    setTimeout(() => process.exit(0), 50)
    return
  }
  // The "Patch Antigravity" setting. Same contract as the Rust server's route.
  if (u.pathname === '/api/agy-patch' && (req.method === 'GET' || req.method === 'POST')) {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let on
      try { on = JSON.parse(body || '{}').on } catch { }
      if (req.method === 'POST' && typeof on !== 'boolean') {
        res.writeHead(400)
        res.end('missing on')
        return
      }
      const action = req.method === 'GET' ? 'status' : on ? 'on' : 'off'
      execFile(process.execPath, [join(HERE, '..', 'cli', 'agy-patch.mjs'), action], { windowsHide: true }, (err, stdout) => {
        let out
        try { out = JSON.parse(stdout) } catch { out = { ok: false, error: err ? err.message : 'no answer' } }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
      })
    })
    return
  }
  // agy-inject: hand a dock submission to the Antigravity conversation. Same
  // contract as the Rust server's route, so either server can serve the page.
  if (u.pathname === '/api/agy' && req.method === 'POST') {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      let chat = ''
      let text = ''
      let workflow = false
      try {
        const parsed = JSON.parse(body || '{}')
        chat = typeof parsed.chat === 'string' ? parsed.chat : ''
        text = typeof parsed.text === 'string' ? parsed.text : ''
        workflow = parsed.workflow === true
      } catch { }
      if (!chat.trim() || !text.trim()) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'missing chat or text' }))
        return
      }
      if (!isAntigravityOwner(chat.trim())) {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'not an antigravity chat' }))
        return
      }
      const result = await deliverViaBridge(chat.trim(), text, { workflow })
      res.writeHead(result.status === 409 ? 409 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: result.ok, ...(result.error ? { error: result.error } : {}) }))
    })
    return
  }
  // agy-inject: clipboard/drag uploads. The page POSTs the raw file body here
  // and gets back { path }; without this route every paste fails with
  // "Couldn't add image.png: upload failed".
  if (u.pathname === '/api/upload' && req.method === 'POST') {
    const name = u.searchParams.get('name') || 'file'
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const dir = join(homedir(), 'AppData', 'Local', 'Temp', 'agent-flow-files')
        mkdirSync(dir, { recursive: true })
        const clean = String(name).replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+/, '').slice(0, 80) || 'file'
        const file = join(dir, `${Date.now()}-${clean}`)
        writeFileSync(file, Buffer.concat(chunks))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: file }))
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      }
    })
    return
  }
  // Voice dictation: the recording goes to the local Whisper worker (dictation.mjs).
  if (u.pathname === '/api/dictate' && req.method === 'POST') {
    handleDictate(req, res, u).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
    return
  }
  if (u.pathname === '/api/op' && req.method === 'POST') {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}')
        if (parsed.op && parsed.op.op === 'open-session') {
          Promise.resolve(handleOp(parsed.op, parsed.rev))
            .then(result => {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify(result || { ok: true, launched: false }))
            })
            .catch(() => {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ ok: false, launched: false }))
            })
          return
        }
        // handleOp may await the agy-inject bridge (dock submit → live turn);
        // acknowledge right away and let delivery finish in the background.
        Promise.resolve(handleOp(parsed.op, parsed.rev)).catch(err => {
          console.error('[agent-flow] op failed:', err instanceof Error ? err.message : err)
        })
        res.writeHead(204)
        res.end()
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      }
    })
    return
  }
  res.writeHead(404)
  res.end('Not found')
})

server.listen(PORT, '127.0.0.1', () => {
  writeLiveJson(PORT, token)
  if (wantsOpen) launchWindow(`http://127.0.0.1:${PORT}/?t=${encodeURIComponent(token)}`)
})
