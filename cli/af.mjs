#!/usr/bin/env node
// agent-flow CLI: reads and changes a chat's workflow while the editor runs.
// Works from Claude Code (auto mode) AND from Antigravity, Codex, OpenCode,
// dsh, Cursor, ZCode, or directly in a terminal.
//
//   node af.mjs [--chat <chat id>] <command> [args]     (node af.mjs help lists them)
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
// The mod's own workflow code, read as TypeScript (Node 22.6+ strips the types); its
// note about the module type is noise for whoever runs this.
process.removeAllListeners('warning')
const { FAIL, PASS, builtInTemplates, normalizeFlow, ordered, preloadSkillsOn, runnerOf, stepNumbers, teamOf, templateList, whenWords } = await import('../hooks/flow.ts')
const { detectLocalAgents, discoverLocalModels, runLocalAgent } = await import('./run-local.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const KINDS = ['main', 'subagent', 'discussion', 'squad', 'shell', 'advisor', 'report']
const STATUSES = ['running', 'done', 'failed', 'skipped']
const WAIT_MS = 4000
/** Options that never take the word after them as their value. */
const FLAGS = new Set(['start', 'end'])

// ------------------------------------------------------------------ arguments

function parseArgs(argv) {
  const pos = []
  const opt = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s)
      const next = argv[i + 1]
      if (inline !== undefined) opt[k] = inline
      else if (!FLAGS.has(k) && next !== undefined && !next.startsWith('--')) { opt[k] = next; i += 1 }
      else opt[k] = true
    } else pos.push(a)
  }
  return { pos, opt }
}

function fail(text) {
  process.stderr.write(`af: ${text}\n`)
  process.exit(1)
}

// ---------------------------------------------------------------- the store

/** The agent-flow store file: Claude Code's plugin store, else ~/.agent-flow/store.json. */
export function storePath() {
  const roots = [process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')]
  const found = []
  for (const root of roots) {
    const dir = join(root, 'plugins', 'store')
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('agent-flow') || !name.endsWith('.json')) continue
      const path = join(dir, name)
      try {
        if (readFileSync(path, 'utf8').includes('"editor-token"')) found.push({ path, at: statSync(path).mtimeMs })
      } catch {}
    }
  }
  if (found.length) return found.sort((a, b) => b.at - a.at)[0].path
  const standalone = join(homedir(), '.agent-flow', 'store.json')
  if (existsSync(standalone)) return standalone
  fail('no agent-flow store found. Run "open" to launch standalone Agent Flow, or type /agent-flow in Claude Code.')
}

function readStore() {
  try { return JSON.parse(readFileSync(storePath(), 'utf8')) } catch (e) { fail(`could not read the store: ${e.message}`) }
}

function readLiveConfig(store) {
  let port = Number(store['editor-port']) || 4747
  let token = typeof store['editor-token'] === 'string' ? store['editor-token'] : ''
  const liveFile = join(ROOT, 'server', 'live.json')
  if (existsSync(liveFile)) {
    try {
      const live = JSON.parse(readFileSync(liveFile, 'utf8'))
      if (typeof live.port === 'number') port = live.port
      if (typeof live.token === 'string' && live.token.length >= 16) token = live.token
    } catch {}
  }
  return { port, token }
}

function defaultChatId(store) {
  if (typeof store.viewing === 'string' && store.viewing) return store.viewing
  const chats = store.chats && typeof store.chats === 'object' ? store.chats : {}
  const sorted = Object.entries(chats)
    .filter(([, at]) => typeof at === 'number' && at > 0)
    .sort((a, b) => b[1] - a[1])
  if (sorted.length) return sorted[0][0]
  return 'local'
}

/** A chat's workflow as the mod keeps it: its own steps with the shared squads. */
function flowOf(store, chatId) {
  const own = store[`flow:${chatId}`]
  const shared = store.flow && typeof store.flow === 'object' ? store.flow : {}
  const base = own && typeof own === 'object' ? own : { nodes: [], edges: [] }
  return normalizeFlow({ ...base, squads: shared.squads, memory: shared.memory, tailorHandoff: shared.tailorHandoff, extraModels: shared.extraModels, library: shared.library, templates: shared.templates })
}

// ----------------------------------------------------------------- sending ops

let chat = ''

async function isServerAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(800) })
    return res.status < 500
  } catch {
    return false
  }
}

async function startStandaloneDaemon(openWindow = false) {
  const script = join(ROOT, 'server', 'standalone.mjs')
  const args = [script, ...(openWindow ? ['--open'] : [])]
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  const until = Date.now() + 5000
  while (Date.now() < until) {
    if (await isServerAlive(4747)) return true
    await new Promise(r => setTimeout(r, 150))
  }
  return false
}

async function sendOp(op) {
  let store = readStore()
  let { port, token } = readLiveConfig(store)
  if (!(await isServerAlive(port))) {
    await startStandaloneDaemon(false)
    store = readStore()
    ;({ port, token } = readLiveConfig(store))
  }
  if (!token) fail('no editor token in the store. Run "open" or type /agent-flow in Claude Code.')
  const before = JSON.stringify([store[`flow:${chat}`], store.flow])
  let res
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/op`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flow-token': token },
      body: JSON.stringify({ op: { ...op, chat }, rev: 0, wait: true }),
    })
  } catch {
    fail(`the editor's server is not answering on port ${port}. Run "open" or type /agent-flow in Claude Code.`)
  }
  if (res.status === 401) fail('the editor turned the token down. Run "open" or type /agent-flow in Claude Code and try again.')
  if (!res.ok && res.status !== 204) fail(`the editor answered ${res.status}`)
  if (op.op === 'progress') return flowOf(readStore(), chat)
  // The mod saves the change to the store a moment later.
  const until = Date.now() + WAIT_MS
  for (;;) {
    const now = readStore()
    if (JSON.stringify([now[`flow:${chat}`], now.flow]) !== before) return flowOf(now, chat)
    if (Date.now() > until) return flowOf(now, chat)
    await new Promise(r => setTimeout(r, 120))
  }
}

// ------------------------------------------------------------------ helpers

function current() { return flowOf(readStore(), chat) }

function stepOf(flow, ref) {
  const n = flow.nodes.find(x => x.id === ref) ?? flow.nodes.find(x => x.title.toLowerCase() === String(ref).toLowerCase())
  if (!n) {
    const no = Number(String(ref).replace(/^#/, ''))
    const byNo = Number.isInteger(no) ? [...stepNumbers(flow)].find(([, v]) => v === no) : undefined
    if (byNo) return flow.nodes.find(x => x.id === byNo[0])
    fail(`no step "${ref}". Run "show" for the ids.`)
  }
  return n
}

/** Removes steps and joins what ran before them to what ran after. A removed step counts as passed. */
async function removeSteps(flow, ids) {
  const gone = new Set(ids)
  const bridges = []
  const walk = (id, seen = new Set()) =>
    flow.edges.filter(e => e.kind === 'next' && e.from === id && e.when !== FAIL).map(e => (e.when === PASS ? { ...e, when: '' } : e)).flatMap(e => {
      if (!gone.has(e.to)) return [e]
      if (seen.has(e.to)) return []
      seen.add(e.to)
      return walk(e.to, seen).map(x => ({ ...x, when: x.when || e.when }))
    })
  for (const e of flow.edges) {
    if (e.kind !== 'next' || gone.has(e.from) || !gone.has(e.to)) continue
    for (const out of walk(e.to)) {
      if ([...flow.edges, ...bridges].some(x => x.from === e.from && x.to === out.to)) continue // keep the wire that is there
      bridges.push({ from: e.from, to: out.to, when: e.when || out.when })
    }
  }
  await sendOp(ids.length === 1 ? { op: 'remove', id: ids[0] } : { op: 'remove-many', ids })
  for (const b of bridges) {
    await sendOp({ op: 'link', from: b.from, to: b.to, kind: 'next' })
    if (b.when) await sendOp({ op: 'edge', from: b.from, to: b.to, set: { when: b.when } })
  }
  return bridges
}

/** The step a new `part-c` copies: the first one named `part-<something>`. */
function siblingOf(nodes, id) {
  const stem = /^(.+)-[a-z0-9]+$/.exec(id)?.[1]
  return stem ? nodes.find(n => n.id !== id && new RegExp(`^${stem.replace(/[^a-z0-9-]/g, '')}-[a-z0-9]$`).test(n.id)) : undefined
}

/** Adds a step like `like`, with the same wires, for another parallel part. */
async function addSibling(flow, like, id, task) {
  const letter = id.slice(id.lastIndexOf('-') + 1).toUpperCase()
  const before = new Set(flow.nodes.map(n => n.id))
  const at = placeFor(flow, like)
  const made = (await sendOp({ op: 'add', kind: like.kind, x: at.x, y: at.y })).nodes.find(n => !before.has(n.id))
  if (!made) fail(`could not add a step for "${id}"`)
  await sendOp({ op: 'patch', id: made.id, set: { title: like.title.replace(/\b[A-Z0-9]$/, letter), task, prompt: like.prompt, model: like.model, effort: like.effort, readOnly: like.readOnly, ...(like.runner ? { runner: like.runner } : {}) } })
  for (const e of flow.edges.filter(e => e.from === like.id || e.to === like.id)) {
    const from = e.from === like.id ? made.id : e.from, to = e.to === like.id ? made.id : e.to
    await sendOp({ op: 'link', from, to, kind: e.kind })
    const set = Object.fromEntries(['when', 'payload', 'askBack', 'max', 'onLimit'].filter(k => e[k] !== undefined && e[k] !== '').map(k => [k, e[k]]))
    if (Object.keys(set).length) await sendOp({ op: 'edge', from, to, set })
  }
  return made.id
}

function squadOf(flow, ref) {
  const q = flow.squads.find(x => x.id === ref) ?? flow.squads.find(x => x.name.toLowerCase() === String(ref).toLowerCase())
  if (!q) fail(`no squad "${ref}". Run "squad list".`)
  return q
}

/** Squad member indexes from "1,3" (1-based) or names "Worker,QA tester". */
function membersOf(q, text) {
  return String(text).split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const i = /^\d+$/.test(s) ? Number(s) - 1 : q.agents.findIndex(a => a.name.toLowerCase() === s.toLowerCase())
    if (i < 0 || i >= q.agents.length) fail(`${q.name} has no member "${s}"`)
    return i
  })
}

const CARD = { w: 270, h: 300, gap: 40 }
function overlaps(flow, x, y) {
  return flow.nodes.some(n => x < n.x + CARD.w + CARD.gap && x + CARD.w + CARD.gap > n.x && y < n.y + CARD.h && y + CARD.h > n.y)
}
/** A free place: right of `after`, else right of everything; moved down until clear. */
function placeFor(flow, after) {
  let x = after ? after.x + CARD.w + CARD.gap : flow.nodes.length ? Math.max(...flow.nodes.map(n => n.x)) + CARD.w + CARD.gap : 0
  let y = after ? after.y : flow.nodes.length ? Math.min(...flow.nodes.map(n => n.y)) : 0
  for (let i = 0; i < 40 && overlaps(flow, x, y); i += 1) y += 80
  return { x, y }
}

function bool(v) {
  if (v === true || v === 'true' || v === 'on' || v === 'yes' || v === '1') return true
  if (v === 'false' || v === 'off' || v === 'no' || v === '0') return false
  fail(`"${v}" is not on or off`)
}

function parsePreloadSkills(v) {
  if (v === 'default' || v === 'reset' || v === '') return null
  return v === true ? true : bool(v)
}

/** What a --skills value means for preloading when --preload-skills isn't given. */
function preloadForSkills(v) {
  const raw = String(v).trim()
  return raw === '' || raw === 'default' || raw === 'reset' ? 'default' : raw === 'none' ? 'off' : 'on'
}

function parseSkillsFlag(v) {
  const raw = String(v).trim()
  if (raw === '' || raw === 'all' || raw === 'default' || raw === 'reset') return null
  if (raw === 'none') return []
  return raw.split(',').map(s => s.trim()).filter(Boolean)
}

function parseRunnerFlag(v) {
  const raw = String(v).trim().toLowerCase()
  if (raw === '' || raw === 'claude' || raw === 'default') return null
  const r = runnerOf(raw)
  if (!r) fail(`unknown runner "${v}". Use: claude, antigravity, codex, opencode, dsh, cursor, zcode`)
  return r
}

function parseWhenAgentFlag(v) {
  const raw = String(v).trim()
  if (raw === '' || raw === 'clear' || raw === 'reset') return null
  const out = {}
  for (const part of raw.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) fail(`invalid --when-agent entry "${trimmed}". Use "AgentName=condition;Other=condition" (use __off to disable)`)
    const name = trimmed.slice(0, eq).trim()
    const cond = trimmed.slice(eq + 1).trim()
    if (name) out[name] = cond
  }
  return Object.keys(out).length ? out : null
}

/** Step fields from --options or key=value pairs. */
function fieldsFrom(flow, opt, pairs = []) {
  const set = {}
  const all = { ...opt }
  for (const p of pairs) {
    const [k, v] = p.split(/=(.*)/s)
    if (v === undefined) fail(`"${p}" is not key=value`)
    all[k] = v
  }
  for (const [k, v] of Object.entries(all)) {
    switch (k) {
      case 'kind':
        if (!KINDS.includes(String(v))) fail(`unknown kind "${v}". One of: ${KINDS.join(', ')}`)
        set.kind = String(v)
        break
      case 'title': case 'task': case 'prompt': case 'model': case 'effort': case 'command': set[k] = String(v); break
      case 'read-only': case 'readOnly': set.readOnly = v === true ? true : bool(v); break
      case 'can-edit': set.readOnly = !(v === true ? true : bool(v)); break
      case 'enabled': case 'askFirst': case 'ask-first': set[k === 'ask-first' ? 'askFirst' : k] = v === true ? true : bool(v); break
      case 'share-memory': case 'shareMemory': set.shareMemory = v === true ? true : bool(v); break
      case 'preload-skills': case 'preloadSkills': set.preloadSkills = parsePreloadSkills(v); break
      case 'skills':
        set.skills = parseSkillsFlag(v)
        if (set.preloadSkills === undefined) set.preloadSkills = parsePreloadSkills(preloadForSkills(v))
        break
      case 'runner': set.runner = parseRunnerFlag(v); break
      case 'rounds': set.rounds = Number(v); break
      case 'squad': set.squad = squadOf(flow, v).id; break
      case 'members': break
      case 'after': case 'chat': case 'json': break
      default: fail(`unknown field "${k}". Fields: kind title task prompt model effort runner read-only can-edit share-memory preload-skills skills enabled ask-first rounds command squad members`)
    }
  }
  if (all.members !== undefined) {
    const q = squadOf(flow, set.squad ?? all.squad ?? '')
    set.members = membersOf(q, all.members)
    set.squad = q.id
  }
  return set
}

// --------------------------------------------------------------------- show

function skillSummary(a) {
  if (!preloadSkillsOn(a)) return ''
  return `preloads: ${Array.isArray(a.skills) ? a.skills.join(', ') || 'none' : 'all skills'}`
}

function sessionHost(state) {
  const sess = (state?.sessions || []).find(s => s.id === chat) || state?.savedChats?.[chat]
  if (!sess) return 'claude'
  if (sess.hookControlled) return 'antigravity'
  const c = String(sess.client || '').toLowerCase()
  if (c === 'antigravity' || c === 'agy') return 'antigravity'
  if (c === 'codex') return 'codex'
  if (c === 'opencode') return 'opencode'
  if (c === 'dsh' || c === 'deepseek') return 'dsh'
  if (c === 'cursor') return 'cursor'
  if (c === 'zcode') return 'zcode'
  const m = String(sess.model || '').toLowerCase()
  if (/antigravity|\bagy\b/.test(m)) return 'antigravity'
  if (/codex/.test(m)) return 'codex'
  if (/opencode/.test(m)) return 'opencode'
  if (/\bdsh\b|deepseek/.test(m)) return 'dsh'
  if (/cursor/.test(m)) return 'cursor'
  if (/zcode/.test(m)) return 'zcode'
  return 'claude'
}

function showText(flow, state) {
  const no = stepNumbers(flow)
  const host = sessionHost(state)
  const disabled = new Set(Array.isArray(flow.disabledModels) ? flow.disabledModels : [])
  const discovered = (() => { try { return discoverLocalModels() } catch { return [] } })()
  const own = discovered.filter(m => m.runner === host).map(m => m.value)
  const ownList = (own.length ? own : (host === 'claude' ? ['opus', 'sonnet', 'haiku', 'fable'] : []))
    .filter(v => !disabled.has(v) && !disabled.has(`${host}:${v}`))
  const extras = (Array.isArray(flow.extraModels) ? flow.extraModels : []).filter(k => !disabled.has(k) && !k.startsWith(`${host}:`))
  const extra = extras.length ? ` | cross-agent: ${extras.join(', ')}` : ''
  const lines = [`Chat: ${chat}`, `Mode: ${flow.auto ? (flow.depth || 'auto') : 'workflow'}`, `Models (${host}): ${[...ownList, 'inherit'].join(', ')}${extra}`]
  const steps = ordered(flow)
  lines.push(steps.length ? 'Steps, in order:' : 'No steps yet.')
  for (const n of steps) {
    const head = `${no.has(n.id) ? `#${no.get(n.id)}` : 'off'} [${n.id}] ${n.kind} "${n.title}"`
    const bits = []
    if (n.kind === 'subagent') {
      const sk = skillSummary(n)
      bits.push(`${n.runner && n.runner !== 'claude' ? `${n.runner}:` : ''}${n.model}${n.effort ? ` ${n.effort}` : ''}${n.readOnly ? ', read-only' : ', can edit'}${sk ? `, ${sk}` : ''}`)
    }
    if (n.kind === 'squad') {
      const q = flow.squads.find(x => x.id === n.squad)
      bits.push(q ? `squad ${q.id}: ${teamOf(q, n).map(i => q.agents[i]?.name).join(', ')}` : 'no squad')
    }
    if (n.kind === 'discussion') bits.push(`${n.rounds} rounds: ${n.participants.map(p => `${p.name}${p.runner && p.runner !== 'claude' ? ` [${p.runner}]` : ''}`).join(', ') || 'no agents'}`)
    if (n.kind === 'shell') bits.push(`runs: ${n.command || (n.task ? 'the command it finds for its task' : 'nothing yet')}`)
    lines.push(`  ${head}${bits.length ? ` (${bits.join('; ')})` : ''}`)
    if (n.task.trim()) lines.push(`      task: ${n.task.trim().split('\n')[0].slice(0, 160)}`)
    if (n.prompt.trim()) lines.push(`      prompt: ${n.prompt.trim().split('\n')[0].slice(0, 120)} (${n.prompt.trim().length} chars)`)
  }
  const wires = flow.edges.filter(e => e.kind !== 'advise' && e.kind !== 'report')
  if (wires.length) {
    lines.push('Wires:')
    for (const e of wires) lines.push(`  ${e.from} -> ${e.to}${e.kind === 'loop' ? ` (loop, max ${e.max}, at the limit: ${e.onLimit})` : ''}${e.when ? ` when "${whenWords(e.when, flow.nodes.find(n => n.id === e.from))}"` : ''}`)
  }
  const advisors = flow.nodes.filter(n => n.kind === 'advisor')
  if (advisors.length) {
    lines.push('Advisors:')
    for (const a of advisors) {
      const asks = flow.edges.filter(e => e.kind === 'advise' && e.from === a.id).map(e => `${e.to}${e.when ? ` (when "${e.when}")` : ''}`)
      lines.push(`  [${a.id}] "${a.title}": ${a.participants.map(p => `${p.name}${p.runner && p.runner !== 'claude' ? ` [${p.runner}]` : ''}`).join(', ') || 'no agents'}; asked by ${asks.join(', ') || 'no step'}`)
    }
  }
  const reports = flow.nodes.filter(n => n.kind === 'report')
  if (reports.length) {
    lines.push('Reports:')
    for (const r of reports) {
      const from = flow.edges.filter(e => e.kind === 'report' && e.from === r.id).map(e => `${e.to}${e.when ? ` (when "${e.when}")` : ''}`)
      lines.push(`  [${r.id}] "${r.title}": ${r.participants.map(p => `${p.name}${p.runner && p.runner !== 'claude' ? ` [${p.runner}]` : ''}`).join(', ') || 'no agents'}; receives from ${from.join(', ') || 'no step'}`)
    }
  }
  lines.push('Squads:')
  for (const q of flow.squads) {
    lines.push(`  [${q.id}] ${q.name}: ${q.agents.map((a, i) => `${i + 1}. ${a.name}${i === q.leader ? ' (lead)' : ''} ${a.runner && a.runner !== 'claude' ? `${a.runner}:` : ''}${a.model}`).join(', ')}`)
  }
  if (Array.isArray(flow.blocks) && flow.blocks.length) {
    lines.push('Blocks:')
    for (const b of flow.blocks) lines.push(`  [${b.id}] "${b.title}": ${b.nodes.join(', ')}`)
  }
  if (Array.isArray(flow.library) && flow.library.length) {
    lines.push('Saved blocks:')
    for (const b of flow.library) lines.push(`  [${b.id}] "${b.title}" (${b.nodes.length} cards)`)
  }
  lines.push('Templates (whole workflows; template use <id> loads one):')
  for (const t of templateList(flow)) lines.push(`  [${t.id}] "${t.title}" (${t.steps} steps${t.builtIn ? ', built-in' : ''}): ${t.use || 'no description'}`)
  return lines.join('\n')
}

// ------------------------------------------------------------------ commands

const HELP = `agent-flow CLI. Usage: node af.mjs [--chat <chat id>] <command>

  open                                start standalone server (if needed) and open the Agent Flow window
  guard on|off|--status               let Agent Flow patch Antigravity so tasks start there right away (Windows, off by default)
  chats                               list chats in the store (default --chat is the active/viewed chat)
  runners                             list local coding agents detected on this machine
  peek [<chat>] [--last N]            read another chat's recent messages (Claude Code or Antigravity); no chat lists them
  show [--json]                       the workflow: steps in order with ids, wires, advisors, reports, squads
  add <kind> [fields] [--after <step>]
                                      kind: main subagent discussion squad shell advisor report
                                      --after puts it right after that step, taking over its next wires
  set <step> [fields | key=value ...] change a step (including --prompt, --runner, --preload-skills, --skills)
  rm <step> [<step> ...]              remove steps and their wires
  link <from> <to> [--when <text>] [--payload <p>] [--ask-back on|off]
                                      <to> runs after <from> (when the condition holds)
  loop <from> <to> [--when <text>] [--max <n>] [--on-limit ask|continue|stop|draft-pr] [--payload <p>] [--ask-back on|off]
  wire <from> <to> [--when <text>] [--payload <p>] [--ask-back on|off] [--max <n>] [--on-limit <l>] [--when-agent "Name=cond;..."]
                                      edit an existing wire's conditions, payload, loop limit, or per-agent advisor rules
  unlink <from> <to> [--loop | --advise | --report]
  agents <step> add <name> [--model m] [--effort e] [--role <job>] [--runner r] [--preload-skills on|off] [--skills a,b]
  agents <step> set <name> [--name n] [--model m] [--effort e] [--role <job>] [--runner r] [--preload-skills on|off|default] [--skills a,b|all|none]
  agents <step> rm <name>             manage agents on a discussion, advisor, or report card
  advise <advisor> <step> [--when <text>] [--when-agent "Name=cond;..."]
  report <report-card> <step> [--when <text>] [--payload <diff|failures|summary|verdict|text>]
  squad list | squad new <name> | squad rename <squad> <name> | squad rm <squad>
  squad peer-talk <squad> on|off      let members message each other directly (off by default: they report only to the lead)
  squad add-agent <squad> <name> [--model m] [--effort e] [--role <job>] [--runner r] [--can-edit] [--share-memory on|off] [--preload-skills on|off] [--skills a,b]
  squad set-agent <squad> <name> [--name n] [--model m] [--effort e] [--role <prompt>] [--runner r] [--read-only | --can-edit] [--share-memory on|off] [--preload-skills on|off|default] [--skills a,b|all|none]
  squad rm-agent <squad> <name> | squad lead <squad> <name>
  block list | block merge <step1> <step2> [...] [--title <name>] | block rename <block> <name> | block ungroup <block>
  block join <block> <step1> [...] | block leave <block> <step1> [...] | block save <block>
  library list | library insert <saved-block> | library rename <saved-block> <name> | library rm <saved-block>
  templates                           list whole-workflow templates and the tasks each fits
  template use <template> [--task <text>] [<step>=<its task> ...] [--without <step>,<step>] [--start]
                                      replace the chart's steps and wires with a template (squads and settings stay)
                                      --task fills the first step; a new <name>-<x>= adds a step wired like <name>-a
                                      --without drops steps, --start reports the first steps as running
  template save <name> [--use <the tasks it fits>]
                                      save the current chart as a template (same name replaces it)
  template set <template> [--title <name>] [--use <text>] | template rm <template>
                                      edit or delete a saved template (built-in ones can't change)
  settings [--memory-team on|off] [--memory-subagents on|off] [--tailor-handoff on|off] [--checkpoint on|off] [--every-prompt on|off] [--extra-models r:m,...|none] [--disabled-models r:m,...|none]
                                      update workflow & global Agent Flow settings
  step [<step>] <running|done|failed|skipped> [<step> <status> ...] [--note <text>] [--end]
                                      report live step (or whole-run) progress to the Agent Flow canvas
                                      --end also reports the whole run as done
  run-agent <runner> --prompt <text> [--system <text>] [--model m] [--read-only]
                                      execute a prompt on a local agent (claude, antigravity, codex, opencode, dsh, cursor, zcode)
  arrange                             lay the steps out neatly
  mode workflow|auto|thorough|max     the mode slider: steps as drawn, or auto mode going further at each stop
  dictation setup [--cpu] [--model <name>]
                                      install local voice dictation for the editor's mic button: a Python venv with
                                      faster-whisper, CUDA libraries if there is an NVIDIA GPU (not with --cpu) and the
                                      Whisper model (large-v3-turbo, ~3 GB in all) in ~/.agent-flow/dictation
  dictation status [--selftest]       what is installed, the model, the device and the last self-test (--selftest runs it now)
  dictation remove                    delete ~/.agent-flow/dictation (the Python environment and the model)

  fields: --kind --title --task --prompt --model --effort --runner --read-only --can-edit
          --share-memory --preload-skills --skills --enabled --ask-first --rounds --command --squad <squad> --members <names or 1-based numbers>
  A step is named by its id, its title or its number (#2). The guide: GUIDE.md beside this file.`

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2))
  if (opt.skills !== undefined && opt['preload-skills'] === undefined) opt['preload-skills'] = preloadForSkills(opt.skills)
  const [cmd, ...rest] = pos
  if (!cmd || cmd === 'help' || opt.help) return console.log(HELP)

  if (cmd === 'runners') {
    const list = detectLocalAgents()
    if (opt.json) return console.log(JSON.stringify(list, null, 2))
    for (const a of list) {
      const st = a.headless ? 'ready' : a.installed ? 'mcp/skills only' : 'not found'
      console.log(`${a.id.padEnd(12)} ${st.padEnd(16)} ${a.path || '-'}${a.note ? ` (${a.note})` : ''}`)
    }
    return
  }

  if (cmd === 'peek') {
    const { peek } = await import('./peek.mjs')
    return console.log(peek(rest.join(' '), Number(opt.last) || 20))
  }

  if (cmd === 'open') {
    const ok = await startStandaloneDaemon(true)
    // Only with the person's yes (Settings > General > Antigravity): keep the Antigravity
    // patch, its scheduled task and its bridge in place. Does nothing while that is off.
    try {
      const { keepPatched } = await import('./agy-patch.mjs')
      await keepPatched()
    } catch { }
    return console.log(ok ? 'Agent Flow is running (http://127.0.0.1:4747).' : 'Started Agent Flow daemon.')
  }

  if (cmd === 'guard' && (rest[0] === 'on' || rest[0] === 'off')) {
    const { patchStatus, turnOff, turnOn } = await import('./agy-patch.mjs')
    const res = rest[0] === 'on' ? await turnOn() : await turnOff()
    if (!res.ok) fail(res.error)
    const wait = patchStatus().pending ? ' Quit Antigravity to finish.' : ''
    return console.log(`Antigravity patch is ${rest[0]}.${wait}`)
  }

  if (cmd === 'guard') {
    const guard = join(dirname(fileURLToPath(import.meta.url)), '..', 'guard', 'patch', 'guard.mjs')
    if (!existsSync(guard)) fail(`guard not bundled at ${guard}`)
    const passthrough = process.argv.slice(3) // keep the flags exactly as typed
    const r = spawnSync(process.execPath, [guard, ...passthrough], { stdio: 'inherit', windowsHide: true, timeout: 900000 })
    process.exit(r.status ?? 1)
  }

  if (cmd === 'run-agent') {
    const runner = rest[0] || opt.runner
    const prompt = typeof opt.prompt === 'string' ? opt.prompt : rest.slice(1).join(' ')
    if (!runner || !prompt.trim()) fail('run-agent <runner> --prompt "<text>"')
    const res = await runLocalAgent({
      runner,
      prompt,
      system: typeof opt.system === 'string' ? opt.system : '',
      model: typeof opt.model === 'string' ? opt.model : '',
      readOnly: Boolean(opt['read-only']),
      cwd: typeof opt.cwd === 'string' ? opt.cwd : process.cwd(),
    })
    if (res.stdout) process.stdout.write(res.stdout + '\n')
    if (res.stderr) process.stderr.write(res.stderr + '\n')
    process.exit(res.ok ? 0 : res.code || 1)
  }

  // Local voice dictation for the editor's mic button: a Python venv with faster-whisper
  // and the Whisper model in ~/.agent-flow/dictation, run by server/dictate.py.
  if (cmd === 'dictation') {
    const { mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const { dictationDir, dictationPython, pathPresent } = await import('../server/dictation.mjs')
    const dir = dictationDir()
    const venv = join(dir, 'venv')
    const venvPython = join(venv, process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python'))
    const script = join(ROOT, 'server', 'dictate.py')
    const configFile = join(dir, 'config.json')
    const readConfig = () => { try { return JSON.parse(readFileSync(configFile, 'utf8')) } catch { return {} } }
    const writeConfig = cfg => { mkdirSync(dir, { recursive: true }); writeFileSync(configFile, JSON.stringify(cfg, null, 2)) }
    const run = (exe, args, env = {}) => spawnSync(exe, args, { stdio: 'inherit', windowsHide: true, env: { ...process.env, ...env } })
    const capture = (exe, args, env = {}) => spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } })
    const lastJson = text => {
      for (const line of String(text || '').trim().split(/\r?\n/).reverse()) { try { return JSON.parse(line) } catch {} }
      return null
    }
    // A running worker holds the environment's files open (Windows can't replace or delete
    // them) and keeps its old model and device: stop it first. The editor starts a new one.
    const stopWorkers = () => {
      if (process.platform !== 'win32') return capture('pkill', ['-f', 'dictate\\.py'])
      const ps = `Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*dictate.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
      const r = capture('pwsh', ['-NoProfile', '-Command', ps])
      if (r.error) capture('powershell', ['-NoProfile', '-Command', ps])
    }
    // Loads the model once and transcribes 1 s of silence; a crash on the GPU falls back to the CPU.
    const selftest = (python, cfg) => {
      console.log('Testing the model (it loads once; this can take a minute)...')
      let r = capture(python, ['-u', script, '--selftest'])
      let result = lastJson(r.stdout)
      if (!result && cfg.device !== 'cpu') {
        console.log('The GPU test crashed; trying the CPU.')
        cfg.device = 'cpu'
        writeConfig(cfg)
        r = capture(python, ['-u', script, '--selftest'], { DICTATE_DEVICE: 'cpu' })
        result = lastJson(r.stdout)
      }
      if (!result) result = { ok: false, error: (String(r.stderr || '').trim().split(/\r?\n/).pop() || `exit code ${r.status}`).slice(0, 300) }
      if (result.ok && result.device === 'cpu') cfg.device = 'cpu'
      cfg.selftest = { ...result, at: new Date().toISOString() }
      writeConfig(cfg)
      return result
    }
    const sub = rest[0] || 'status'

    if (sub === 'setup') {
      stopWorkers()
      const model = typeof opt.model === 'string' && opt.model.trim() ? opt.model.trim() : 'large-v3-turbo'
      const gpu = !opt.cpu && capture('nvidia-smi', ['-L']).status === 0
      let base = null
      for (const [exe, ...pre] of [['python'], ['python3'], ['py', '-3']]) {
        const v = lastJson(capture(exe, [...pre, '-c', 'import json, sys; print(json.dumps([sys.version_info[0], sys.version_info[1], sys.executable]))']).stdout)
        if (Array.isArray(v) && (v[0] > 3 || (v[0] === 3 && v[1] >= 9))) { base = { exe, pre, version: `${v[0]}.${v[1]}`, path: v[2] }; break }
      }
      const fresh = !pathPresent(venvPython)
      if (fresh && !base) fail('dictation needs Python 3.9 or newer as python, python3 or py -3 on PATH. Install it from python.org and run this again.')
      console.log(`Dictation setup: local Whisper (${model}) for the editor's mic button, all in ${dir}`)
      console.log('It downloads:')
      console.log('  faster-whisper and its libraries (pip)       ~150 MB')
      if (gpu) console.log('  NVIDIA CUDA libraries, cuBLAS + cuDNN (pip)  ~1.3 GB')
      console.log(`  the ${model} model${' '.repeat(Math.max(1, 28 - model.length))}${model === 'large-v3-turbo' ? '~1.6 GB' : '(size depends on the model)'}`)
      console.log(gpu ? 'An NVIDIA GPU is here: it runs there if the CUDA libraries work on it, else on the CPU.' : `It runs on the CPU${opt.cpu ? ' (--cpu)' : ' (no NVIDIA GPU found)'}.`)
      if (fresh) {
        console.log(`\nCreating the Python environment with Python ${base.version} (${base.path})...`)
        if (run(base.exe, [...base.pre, '-m', 'venv', venv]).status !== 0 || !pathPresent(venvPython)) fail(`couldn't create the Python environment in ${venv}`)
      }
      console.log('\nInstalling faster-whisper...')
      if (run(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip', 'faster-whisper']).status !== 0) fail('pip could not install faster-whisper (see above)')
      if (gpu) {
        console.log('\nInstalling the CUDA libraries...')
        if (run(venvPython, ['-m', 'pip', 'install', '--upgrade', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12==9.*']).status !== 0) fail('pip could not install the CUDA libraries (see above). Run again with --cpu to skip them.')
      }
      const cfg = { ...readConfig(), model, device: gpu ? 'auto' : 'cpu' }
      delete cfg.selftest
      writeConfig(cfg)
      console.log(`\nDownloading the ${model} model...`)
      if (run(venvPython, [script, '--download'], { DICTATE_MODEL: model }).status !== 0) fail(`couldn't download the ${model} model (see above)`)
      const result = selftest(venvPython, cfg)
      if (!result.ok) fail(`the self-test failed: ${result.error || 'no answer'}`)
      console.log(`\nDictation is ready: ${model} on the ${result.device === 'cuda' ? 'GPU' : 'CPU'}${result.note ? ` (${result.note})` : ''}. The editor's mic button uses it from its next click.`)
      return
    }

    if (sub === 'status') {
      const cfg = readConfig()
      const python = dictationPython()
      console.log(`Folder:   ${dir}${existsSync(dir) ? '' : ' (not there)'}`)
      if (!pathPresent(python)) {
        console.log(`Python:   not installed. Run: node "${join(ROOT, 'cli', 'af.mjs')}" dictation setup`)
        return
      }
      console.log(`Python:   ${python}${process.env.AGENT_FLOW_DICTATION_PYTHON ? ' (from AGENT_FLOW_DICTATION_PYTHON)' : ''}`)
      let pkgs = []
      try { pkgs = JSON.parse(capture(python, ['-m', 'pip', 'list', '--format=json', '--disable-pip-version-check']).stdout) } catch {}
      const have = new Map(pkgs.map(p => [String(p.name).toLowerCase().replace(/_/g, '-'), p.version]))
      console.log(`Packages: ${['faster-whisper', 'ctranslate2', 'numpy', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12'].map(n => `${n} ${have.get(n) || '-'}`).join(', ')}`)
      const check = lastJson(capture(python, [script, '--check']).stdout)
      console.log(`Model:    ${check ? `${check.model}, ${check.cached ? 'downloaded' : 'not downloaded'}` : 'unknown (the check failed)'}`)
      console.log(`Device:   ${cfg.device === 'cpu' ? 'CPU' : 'GPU if it works, else CPU'}`)
      const last = opt.selftest ? selftest(python, cfg) : cfg.selftest
      if (!last) return console.log('Self-test: none yet (add --selftest to run it)')
      const when = last.at ? ` (${last.at})` : ''
      console.log(last.ok ? `Self-test: ok on ${last.device === 'cuda' ? 'the GPU' : 'the CPU'}${last.ms ? `, ${last.ms} ms` : ''}${when}${last.note ? `; ${last.note}` : ''}` : `Self-test: failed${when}: ${last.error || 'no answer'}`)
      return
    }

    if (sub === 'remove') {
      if (!existsSync(dir)) return console.log(`Nothing to remove: ${dir} isn't there.`)
      stopWorkers()
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      } catch (e) {
        fail(`couldn't delete ${dir} (${e.code || e.message}). The dictation worker may be running: close the Agent Flow editor, or wait 10 minutes, and run this again.`)
      }
      return console.log(`Removed ${dir} (the Python environment and the model).`)
    }
    fail('dictation setup [--cpu] [--model <name>] | dictation status [--selftest] | dictation remove')
  }

  const initialStore = readStore()
  if (cmd === 'chats') {
    const chats = initialStore.chats && typeof initialStore.chats === 'object' ? initialStore.chats : {}
    const viewing = typeof initialStore.viewing === 'string' ? initialStore.viewing : ''
    const ids = Object.keys(chats).sort((a, b) => (chats[b] || 0) - (chats[a] || 0))
    if (!ids.length) return console.log(`local (default)`)
    for (const id of ids) console.log(`${id === viewing ? '* ' : '  '}${id}`)
    return
  }

  chat = typeof opt.chat === 'string' && opt.chat.trim() ? opt.chat.trim() : process.env.AGENT_FLOW_CHAT || defaultChatId(initialStore)
  const flow = flowOf(initialStore, chat)

  switch (cmd) {
    case 'show':
      return console.log(opt.json ? JSON.stringify(flow, null, 2) : showText(flow, initialStore))

    case 'step': {
      const reports = []
      if (rest.length === 1 && STATUSES.includes(rest[0])) reports.push({ step: '', status: rest[0] })
      else for (let i = 0; i < rest.length; i += 2) {
        if (!STATUSES.includes(rest[i + 1])) fail(`step [<step>] ${STATUSES.join('|')} [<step> <status> ...] [--note "..."] [--end]`)
        reports.push({ step: stepOf(flow, rest[i]).id, status: rest[i + 1] })
      }
      if (opt.end !== undefined) reports.push({ step: '', status: 'done' })
      if (!reports.length) fail(`step [<step>] ${STATUSES.join('|')} [<step> <status> ...] [--note "..."] [--end]`)
      const note = typeof opt.note === 'string' ? opt.note : ''
      for (const [i, r] of reports.entries()) await sendOp({ op: 'progress', from: chat, ...r, note: i === 0 ? note : '', external: true })
      return console.log(`Reported ${reports.map(r => (r.step ? `[${r.step}] ${r.status}` : `workflow ${r.status}`)).join(', ')}.`)
    }

    case 'add': {
      const kind = rest[0]
      if (!KINDS.includes(kind)) fail(`add what? One of: ${KINDS.join(', ')}`)
      const after = opt.after ? stepOf(flow, opt.after) : undefined
      const set = fieldsFrom(flow, opt)
      if (kind === 'subagent' && set.runner === undefined) {
        const host = sessionHost(initialStore)
        if (host !== 'claude') {
          set.runner = host
          if (set.model && ['opus', 'sonnet', 'haiku', 'fable'].includes(set.model)) set.model = 'inherit'
        }
      }
      const at = placeFor(flow, after)
      const squad = kind === 'squad' ? (set.squad ?? flow.squads[0]?.id ?? '') : ''
      const before = new Set(flow.nodes.map(n => n.id))
      let now = await sendOp({ op: 'add', kind, x: at.x, y: at.y, squad, members: set.members ?? [] })
      const made = now.nodes.find(n => !before.has(n.id))
      if (!made) fail('the step was not added (is the editor running for this chat?)')
      if (Object.keys(set).length) now = await sendOp({ op: 'patch', id: made.id, set })
      if (after) {
        for (const e of now.edges.filter(e => e.kind === 'next' && e.from === after.id)) {
          await sendOp({ op: 'unlink', from: after.id, to: e.to, kind: 'next' })
          await sendOp({ op: 'link', from: made.id, to: e.to, kind: 'next' })
          if (e.when) await sendOp({ op: 'edge', from: made.id, to: e.to, set: { when: e.when } })
        }
        await sendOp({ op: 'link', from: after.id, to: made.id, kind: 'next' })
      }
      const done = current().nodes.find(n => n.id === made.id) ?? made
      return console.log(`Added ${kind} step [${done.id}] "${done.title}"${after ? ` after [${after.id}]` : ''}.`)
    }

    case 'set': {
      const n = stepOf(flow, rest[0])
      const set = fieldsFrom(flow, opt, rest.slice(1))
      if (!Object.keys(set).length) fail('set what? e.g. --task "..." or --prompt "..." or model=opus')
      if (set.runner && set.runner !== 'claude' && set.model === undefined) {
        const curModel = n.model || 'inherit'
        if (['opus', 'sonnet', 'haiku', 'fable'].includes(curModel) || (curModel.includes(':') && !curModel.startsWith(`${set.runner}:`))) {
          set.model = 'inherit'
        }
      }
      await sendOp({ op: 'patch', id: n.id, set })
      return console.log(`Changed [${n.id}]: ${Object.keys(set).join(', ')}.`)
    }

    case 'rm': {
      if (!rest.length) fail('rm which step?')
      const ids = rest.map(r => stepOf(flow, r).id)
      const bridges = await removeSteps(flow, ids)
      return console.log(`Removed ${ids.map(i => `[${i}]`).join(', ')}.${bridges.length ? ` Rewired ${bridges.map(b => `[${b.from}] -> [${b.to}]`).join(', ')}.` : ''}`)
    }

    case 'link':
    case 'loop': {
      const from = stepOf(flow, rest[0]), to = stepOf(flow, rest[1])
      const kind = cmd === 'loop' ? 'loop' : 'next'
      await sendOp({ op: 'link', from: from.id, to: to.id, kind })
      const set = {}
      if (typeof opt.when === 'string') set.when = opt.when
      if (typeof opt.payload === 'string') set.payload = opt.payload
      if (opt['ask-back'] !== undefined) set.askBack = opt['ask-back'] === true ? true : bool(opt['ask-back'])
      if (opt.max !== undefined) set.max = Number(opt.max)
      if (typeof opt['on-limit'] === 'string') set.onLimit = opt['on-limit']
      if (Object.keys(set).length) await sendOp({ op: 'edge', from: from.id, to: to.id, set })
      const made = current().edges.some(e => e.from === from.id && e.to === to.id && e.kind === kind)
      if (!made) fail(`no ${kind} wire from [${from.id}] to [${to.id}]: ${kind === 'loop' ? 'a loop goes back to an earlier step' : 'that would make a cycle; use loop'}.`)
      return console.log(`Wired [${from.id}] -> [${to.id}]${kind === 'loop' ? ' as a loop' : ''}${set.when ? ` when "${set.when}"` : ''}.`)
    }

    case 'wire': {
      const from = stepOf(flow, rest[0]), to = stepOf(flow, rest[1])
      const set = {}
      if (typeof opt.when === 'string') set.when = opt.when
      if (typeof opt.payload === 'string') set.payload = opt.payload
      if (opt['ask-back'] !== undefined) set.askBack = opt['ask-back'] === true ? true : bool(opt['ask-back'])
      if (opt.max !== undefined) set.max = Number(opt.max)
      if (typeof opt['on-limit'] === 'string') set.onLimit = opt['on-limit']
      if (opt['when-agent'] !== undefined) set.whenByAgent = parseWhenAgentFlag(opt['when-agent'])
      if (!Object.keys(set).length) fail('wire <from> <to> --when|--payload|--ask-back|--max|--on-limit|--when-agent')
      await sendOp({ op: 'edge', from: from.id, to: to.id, set })
      return console.log(`Updated wire [${from.id}] -> [${to.id}]: ${Object.keys(set).join(', ')}.`)
    }

    case 'unlink': {
      const from = stepOf(flow, rest[0]), to = stepOf(flow, rest[1])
      // With no kind given, the wire between the two steps, whatever its kind.
      const found = (flow.edges || []).filter(e => e.from === from.id && e.to === to.id)
      if (!opt.loop && !opt.advise && !opt.report && found.length > 1) fail(`[${from.id}] -> [${to.id}] has ${found.length} wires (${found.map(e => e.kind).join(', ')}): add --loop, --advise or --report to pick one.`)
      const kind = opt.loop ? 'loop' : opt.advise ? 'advise' : opt.report ? 'report' : found.length === 1 ? found[0].kind : 'next'
      if (!found.some(e => e.kind === kind)) fail(`No ${kind} wire from [${from.id}] to [${to.id}].`)
      await sendOp({ op: 'unlink', from: from.id, to: to.id, kind })
      return console.log(`Unwired [${from.id}] -> [${to.id}]${kind === 'next' ? '' : ` (${kind})`}.`)
    }

    case 'agents': {
      const n = stepOf(flow, rest[0])
      if (n.kind !== 'discussion' && n.kind !== 'advisor' && n.kind !== 'report') {
        fail(`[${n.id}] is a ${n.kind} step; agents belong to a discussion, advisor, or report card (use squad for teams).`)
      }
      const action = rest[1]
      const name = rest[2]
      if (!name) fail('agents <step> add|set|rm <name>')
      let parts = n.participants
      if (action === 'add') {
        if (parts.some(p => p.name.toLowerCase() === name.toLowerCase())) fail(`${name} is already there`)
        const known = flow.squads.flatMap(q => q.agents).find(a => a.name.toLowerCase() === name.toLowerCase())
        const runner = opt.runner !== undefined ? parseRunnerFlag(opt.runner) : known?.runner
        const preloadSkills = opt['preload-skills'] !== undefined ? parsePreloadSkills(opt['preload-skills']) : known?.preloadSkills
        const skills = opt.skills !== undefined ? parseSkillsFlag(opt.skills) : known?.skills
        parts = [
          ...parts,
          {
            name,
            model: opt.model ?? known?.model ?? 'sonnet',
            role: opt.role ?? known?.role ?? '',
            effort: opt.effort ?? known?.effort ?? '',
            ...(runner ? { runner } : {}),
            ...(typeof preloadSkills === 'boolean' ? { preloadSkills } : {}),
            ...(Array.isArray(skills) ? { skills } : {}),
          },
        ]
      } else if (action === 'set') {
        const idx = parts.findIndex(p => p.name.toLowerCase() === name.toLowerCase())
        if (idx < 0) fail(`[${n.id}] has no agent "${name}"`)
        const cur = { ...parts[idx] }
        if (typeof opt.name === 'string' && opt.name.trim()) cur.name = opt.name.trim()
        if (typeof opt.model === 'string') cur.model = opt.model
        if (typeof opt.effort === 'string') cur.effort = opt.effort
        if (typeof opt.role === 'string') cur.role = opt.role
        if (opt.runner !== undefined) {
          const r = parseRunnerFlag(opt.runner)
          if (r === null) delete cur.runner
          else cur.runner = r
        }
        if (opt['preload-skills'] !== undefined) {
          const ps = parsePreloadSkills(opt['preload-skills'])
          if (ps === null) delete cur.preloadSkills
          else cur.preloadSkills = ps
        }
        if (opt.skills !== undefined) {
          const sk = parseSkillsFlag(opt.skills)
          if (sk === null) delete cur.skills
          else cur.skills = sk
        }
        parts = parts.map((p, i) => (i === idx ? cur : p))
      } else if (action === 'rm') {
        parts = parts.filter(p => p.name.toLowerCase() !== name.toLowerCase())
      } else {
        fail('agents <step> add|set|rm <name>')
      }
      await sendOp({ op: 'patch', id: n.id, set: { participants: parts } })
      return console.log(`[${n.id}] agents: ${parts.map(p => p.name).join(', ') || 'none'}.`)
    }

    case 'advise': {
      const a = stepOf(flow, rest[0]), s = stepOf(flow, rest[1])
      if (a.kind !== 'advisor') fail(`[${a.id}] is not an advisor`)
      await sendOp({ op: 'link', from: a.id, to: s.id, kind: 'advise' })
      const set = {}
      if (typeof opt.when === 'string') set.when = opt.when
      if (opt['when-agent'] !== undefined) set.whenByAgent = parseWhenAgentFlag(opt['when-agent'])
      if (Object.keys(set).length) await sendOp({ op: 'edge', from: a.id, to: s.id, set })
      return console.log(`[${s.id}] may ask advisor [${a.id}]${typeof opt.when === 'string' ? ` when "${opt.when}"` : ''}.`)
    }

    case 'report': {
      const r = stepOf(flow, rest[0]), s = stepOf(flow, rest[1])
      if (r.kind !== 'report') fail(`[${r.id}] is not a report card`)
      await sendOp({ op: 'link', from: r.id, to: s.id, kind: 'report' })
      const set = {}
      if (typeof opt.when === 'string') set.when = opt.when
      if (typeof opt.payload === 'string') set.payload = opt.payload
      if (Object.keys(set).length) await sendOp({ op: 'edge', from: r.id, to: s.id, set })
      return console.log(`[${s.id}] reports to [${r.id}]${typeof opt.when === 'string' ? ` when "${opt.when}"` : ''}.`)
    }

    case 'squad': {
      const sub = rest[0]
      if (sub === 'list' || !sub) {
        return console.log(flow.squads.map(q => `[${q.id}] ${q.name}${q.peerTalk ? ' (members message each other)' : ''}\n${q.agents.map((a, i) => `  ${i + 1}. ${a.name}${i === q.leader ? ' (lead)' : ''}, ${a.runner && a.runner !== 'claude' ? `${a.runner}:` : ''}${a.model}${a.readOnly ? ', read-only' : ''}${skillSummary(a) ? `, ${skillSummary(a)}` : ''}: ${a.role.split('\n')[0].slice(0, 120)}`).join('\n')}`).join('\n'))
      }
      if (sub === 'new') {
        const name = rest.slice(1).join(' ').trim()
        if (!name) fail('squad new <name>')
        const now = await sendOp({ op: 'squad', action: 'add', id: '', set: { name } })
        const q = now.squads.find(x => !flow.squads.some(y => y.id === x.id))
        return console.log(q ? `Made squad [${q.id}] ${q.name} (a lead and a builder to start; change them with add-agent, rm-agent).` : 'No squad made (at most 12).')
      }
      const q = squadOf(flow, rest[1])
      if (sub === 'rename') {
        const newName = rest.slice(2).join(' ').trim()
        if (!newName) fail('squad rename <squad> <new-name>')
        await sendOp({ op: 'squad', action: 'patch', id: q.id, set: { name: newName } })
        return console.log(`Renamed squad [${q.id}] to "${newName}".`)
      }
      if (sub === 'peer-talk') {
        const v = String(rest[2] ?? '').toLowerCase()
        if (v !== 'on' && v !== 'off') fail('squad peer-talk <squad> on|off')
        await sendOp({ op: 'squad', action: 'patch', id: q.id, set: { peerTalk: v === 'on' } })
        return console.log(v === 'on' ? `Members of ${q.name} may now message each other directly.` : `Members of ${q.name} now report only to the lead.`)
      }
      if (sub === 'rm') {
        await sendOp({ op: 'squad', action: 'remove', id: q.id, set: {} })
        return console.log(`Removed squad [${q.id}].`)
      }
      const name = rest.slice(2).join(' ').trim()
      if (sub === 'add-agent') {
        if (!name) fail('squad add-agent <squad> <name>')
        const set = { name, model: opt.model ?? 'sonnet', role: opt.role ?? '', effort: opt.effort ?? '', readOnly: !opt['can-edit'] }
        if (opt.runner !== undefined) set.runner = parseRunnerFlag(opt.runner)
        if (opt['share-memory'] !== undefined) set.shareMemory = opt['share-memory'] === true ? true : bool(opt['share-memory'])
        if (opt['preload-skills'] !== undefined) set.preloadSkills = parsePreloadSkills(opt['preload-skills'])
        if (opt.skills !== undefined) set.skills = parseSkillsFlag(opt.skills)
        await sendOp({ op: 'squad-agent', action: 'add', squad: q.id, index: -1, set })
        return console.log(`Added ${name} to ${q.name}.`)
      }
      const i = membersOf(q, name)[0]
      if (sub === 'set-agent') {
        const set = {}
        if (typeof opt.name === 'string') set.name = opt.name
        if (typeof opt.model === 'string') set.model = opt.model
        if (typeof opt.effort === 'string') set.effort = opt.effort
        if (typeof opt.role === 'string') set.role = opt.role
        if (opt.runner !== undefined) set.runner = parseRunnerFlag(opt.runner)
        if (opt['read-only'] !== undefined) set.readOnly = opt['read-only'] === true ? true : bool(opt['read-only'])
        if (opt['can-edit'] !== undefined) set.readOnly = !(opt['can-edit'] === true ? true : bool(opt['can-edit']))
        if (opt['share-memory'] !== undefined) set.shareMemory = opt['share-memory'] === true ? true : bool(opt['share-memory'])
        if (opt['preload-skills'] !== undefined) set.preloadSkills = parsePreloadSkills(opt['preload-skills'])
        if (opt.skills !== undefined) set.skills = parseSkillsFlag(opt.skills)
        if (!Object.keys(set).length) fail('set what? --name --model --effort --role --runner --read-only --can-edit --share-memory --preload-skills --skills')
        await sendOp({ op: 'squad-agent', action: 'patch', squad: q.id, index: i, set })
        return console.log(`Changed ${name} in ${q.name}: ${Object.keys(set).join(', ')}.`)
      }
      if (sub === 'rm-agent') { await sendOp({ op: 'squad-agent', action: 'remove', squad: q.id, index: i, set: {} }); return console.log(`Removed ${name} from ${q.name}.`) }
      if (sub === 'lead') { await sendOp({ op: 'squad-agent', action: 'lead', squad: q.id, index: i, set: {} }); return console.log(`${name} leads ${q.name}.`) }
      return fail('squad list | new | rename | rm | peer-talk | add-agent | set-agent | rm-agent | lead')
    }

    case 'settings': {
      const changed = []
      if (opt['memory-team'] !== undefined || opt['memory-subagents'] !== undefined) {
        const op = { op: 'memory' }
        if (opt['memory-team'] !== undefined) op.team = opt['memory-team'] === true ? true : bool(opt['memory-team'])
        if (opt['memory-subagents'] !== undefined) op.subagents = opt['memory-subagents'] === true ? true : bool(opt['memory-subagents'])
        await sendOp(op)
        changed.push('memory')
      }
      if (opt['tailor-handoff'] !== undefined) {
        await sendOp({ op: 'tailor-handoff', on: opt['tailor-handoff'] === true ? true : bool(opt['tailor-handoff']) })
        changed.push('tailor-handoff')
      }
      if (opt.checkpoint !== undefined) {
        await sendOp({ op: 'checkpoint', on: opt.checkpoint === true ? true : bool(opt.checkpoint) })
        changed.push('checkpoint')
      }
      if (opt['every-prompt'] !== undefined) {
        await sendOp({ op: 'every', on: opt['every-prompt'] === true ? true : bool(opt['every-prompt']) })
        changed.push('every-prompt')
      }
      if (opt['extra-models'] !== undefined) {
        const raw = String(opt['extra-models']).trim()
        const models = !raw || raw === 'none' || raw === 'clear' ? [] : raw.split(',').map(s => s.trim()).filter(Boolean)
        await sendOp({ op: 'extra-models', models })
        changed.push('extra-models')
      }
      if (opt['disabled-models'] !== undefined) {
        const raw = String(opt['disabled-models']).trim()
        const models = !raw || raw === 'none' || raw === 'clear' ? [] : raw.split(',').map(s => s.trim()).filter(Boolean)
        await sendOp({ op: 'disabled-models', models })
        changed.push('disabled-models')
      }
      if (!changed.length) fail('settings --memory-team|--memory-subagents|--tailor-handoff|--checkpoint|--every-prompt on|off [--extra-models runner:model,...|none] [--disabled-models runner:model,...|none]')
      return console.log(`Updated settings: ${changed.join(', ')}.`)
    }

    case 'block': {
      const [sub, ...args] = rest
      const blocks = Array.isArray(flow.blocks) ? flow.blocks : []
      const findBlock = ref => {
        const q = String(ref || '').trim().toLowerCase()
        const b = blocks.find(x => x.id.toLowerCase() === q || x.title.toLowerCase() === q)
        return b || fail(`no block "${ref}". Existing: ${blocks.map(x => `${x.id} ("${x.title}")`).join(', ') || 'none'}`)
      }
      if (!sub || sub === 'list') {
        if (!blocks.length) return console.log('No blocks.')
        for (const b of blocks) console.log(`[${b.id}] "${b.title}": ${b.nodes.join(', ')}`)
        return
      }
      if (sub === 'merge' || sub === 'add') {
        if (args.length < 1) fail('block merge <step1> <step2> [...] [--title "Phase name"]')
        const nodes = args.map(r => stepOf(flow, r).id)
        const title = typeof opt.title === 'string' && opt.title.trim() ? opt.title.trim() : 'Block'
        await sendOp({ op: 'block', action: 'add', title, nodes })
        return console.log(`Merged ${nodes.join(', ')} into block "${title}".`)
      }
      if (sub === 'rename') {
        const b = findBlock(args[0])
        const title = (typeof opt.title === 'string' ? opt.title : args.slice(1).join(' ')).trim()
        if (!title) fail('block rename <block> <new-name>')
        await sendOp({ op: 'block', action: 'rename', id: b.id, title })
        return console.log(`Renamed block ${b.id} to "${title}".`)
      }
      if (sub === 'ungroup' || sub === 'rm') {
        const b = findBlock(args[0])
        await sendOp({ op: 'block', action: 'ungroup', id: b.id })
        return console.log(`Ungrouped block "${b.title}" [${b.id}].`)
      }
      if (sub === 'join' || sub === 'leave') {
        const b = findBlock(args[0])
        if (args.length < 2) fail(`block ${sub} <block> <step1> [...]`)
        const nodes = args.slice(1).map(r => stepOf(flow, r).id)
        await sendOp({ op: 'block', action: sub, id: b.id, nodes })
        return console.log(`${sub === 'join' ? 'Added' : 'Removed'} ${nodes.join(', ')} ${sub === 'join' ? 'to' : 'from'} block "${b.title}".`)
      }
      if (sub === 'save') {
        const b = findBlock(args[0])
        await sendOp({ op: 'block', action: 'save', id: b.id })
        return console.log(`Saved block "${b.title}" to library.`)
      }
      return fail('block list | merge | rename | ungroup | join | leave | save')
    }

    case 'library': {
      const [sub, ...args] = rest
      const lib = Array.isArray(flow.library) ? flow.library : []
      const findSaved = ref => {
        const q = String(ref || '').trim().toLowerCase()
        const b = lib.find(x => x.id.toLowerCase() === q || x.title.toLowerCase() === q)
        return b || fail(`no saved block "${ref}". Existing: ${lib.map(x => `${x.id} ("${x.title}")`).join(', ') || 'none'}`)
      }
      if (!sub || sub === 'list') {
        if (!lib.length) return console.log('No saved blocks.')
        for (const b of lib) console.log(`[${b.id}] "${b.title}" (${b.nodes.length} cards)`)
        return
      }
      if (sub === 'insert') {
        const b = findSaved(args[0])
        const at = placeFor(flow)
        await sendOp({ op: 'library', action: 'insert', id: b.id, x: at.x, y: at.y })
        return console.log(`Inserted saved block "${b.title}" [${b.id}].`)
      }
      if (sub === 'rename') {
        const b = findSaved(args[0])
        const title = (typeof opt.title === 'string' ? opt.title : args.slice(1).join(' ')).trim()
        if (!title) fail('library rename <saved-block> <new-name>')
        await sendOp({ op: 'library', action: 'rename', id: b.id, title })
        return console.log(`Renamed saved block ${b.id} to "${title}".`)
      }
      if (sub === 'rm' || sub === 'remove') {
        const b = findSaved(args[0])
        await sendOp({ op: 'library', action: 'remove', id: b.id })
        return console.log(`Removed saved block "${b.title}" [${b.id}].`)
      }
      return fail('library list | insert | rename | rm')
    }

    case 'templates':
    case 'template': {
      const [sub0, ...args] = cmd === 'templates' ? ['list'] : rest
      const sub = sub0 || 'list'
      const list = templateList(flow)
      const findT = ref => {
        const q = String(ref || '').trim().toLowerCase()
        const t = list.find(x => x.id.toLowerCase() === q || x.title.toLowerCase() === q)
        return t || fail(`no template "${ref}". Existing: ${list.map(x => x.id).join(', ')}`)
      }
      if (sub === 'list') {
        for (const t of list) console.log(`[${t.id}] "${t.title}" (${t.steps} steps${t.builtIn ? ', built-in' : ''}): ${t.use || 'no description'}`)
        return
      }
      if (sub === 'use' || sub === 'apply' || sub === 'load') {
        const t = findT(args[0])
        const nodes = [...(flow.templates ?? []), ...builtInTemplates()].find(x => x.id === t.id)?.nodes ?? []
        const known = ref => nodes.some(n => n.id === ref)
        const names = nodes.map(n => n.id).join(', ')
        const drop = typeof opt.without === 'string' ? opt.without.split(',').map(s => s.trim()).filter(Boolean) : []
        const tasks = args.slice(1).map(p => {
          const [id, text] = p.split(/=(.*)/s)
          if (!text?.trim()) fail(`"${p}" is not <step>="<its task>". Steps: ${names}`)
          return { id: id.trim(), text: text.trim() }
        })
        // Check everything first, so a typo doesn't leave a half-made chart.
        for (const ref of drop) if (!known(ref)) fail(`${t.id} has no step "${ref}" to leave out. Steps: ${names}`)
        for (const { id } of tasks) if (drop.includes(id) || (!known(id) && !siblingOf(nodes, id))) fail(`${t.id} has no step "${id}". Steps: ${names}`)
        if (drop.length && drop.length >= nodes.length) fail('that would leave no steps')

        let now = await sendOp({ op: 'template', action: 'apply', id: t.id })
        const added = []
        for (const { id, text } of tasks) {
          if (now.nodes.some(n => n.id === id)) now = await sendOp({ op: 'patch', id, set: { task: text } })
          else {
            const like = siblingOf(now.nodes, id)
            if (!like) fail(`no step "${id}" on the chart`)
            added.push(await addSibling(now, like, id, text))
            now = current()
          }
        }
        if (drop.length) {
          const ids = drop.filter(id => now.nodes.some(n => n.id === id))
          if (ids.length) await removeSteps(now, ids)
          now = current()
        }
        if (drop.length || added.length) { await sendOp({ op: 'arrange' }); now = current() }
        const roots = ordered(now).filter(n => !now.edges.some(e => e.kind === 'next' && e.to === n.id))
        if (typeof opt.task === 'string' && roots[0]) now = await sendOp({ op: 'patch', id: roots[0].id, set: { task: opt.task } })
        if (opt.start !== undefined) for (const n of roots) await sendOp({ op: 'progress', from: chat, step: n.id, status: 'running', note: '', external: true })
        const lines = ordered(now).map((n, i) => {
          const out = now.edges.filter(e => e.from === n.id && (e.kind === 'next' || e.kind === 'loop')).map(e => `${e.kind === 'loop' ? 'loop to ' : ''}${e.to}${e.when ? ` if ${whenWords(e.when, n).replace(/ \(.*\)$/, '')}` : ''}`)
          return `  #${i + 1} [${n.id}] ${n.kind} "${n.title}"${out.length ? ` -> ${out.join('; ')}` : ''}`
        })
        return console.log(`Loaded template "${t.title}"${opt.start !== undefined && roots.length ? `, ${roots.map(n => `[${n.id}]`).join(' and ')} running` : ''}:\n${lines.join('\n')}`)
      }
      if (sub === 'save') {
        const title = (typeof opt.title === 'string' ? opt.title : args.join(' ')).trim()
        if (!title) fail('template save <name> [--use <the tasks it fits>]')
        if (!flow.nodes.length) fail('the chart is empty: nothing to save')
        await sendOp({ op: 'template', action: 'save', title, use: typeof opt.use === 'string' ? opt.use : '' })
        return console.log(`Saved the chart as template "${title}".`)
      }
      if (sub === 'set' || sub === 'rename') {
        const t = findT(args[0])
        if (t.builtIn) fail(`"${t.title}" is built in: save a copy with template save <name> instead`)
        const title = typeof opt.title === 'string' ? opt.title : sub === 'rename' ? args.slice(1).join(' ') : ''
        const use = typeof opt.use === 'string' ? opt.use : ''
        if (!title.trim() && !use.trim()) fail('template set <template> [--title <name>] [--use <text>]')
        await sendOp({ op: 'template', action: 'rename', id: t.id, title: title.trim(), use: use.trim() })
        return console.log(`Updated template [${t.id}].`)
      }
      if (sub === 'rm' || sub === 'remove') {
        const t = findT(args[0])
        if (t.builtIn) fail(`"${t.title}" is built in and can't be removed`)
        await sendOp({ op: 'template', action: 'remove', id: t.id })
        return console.log(`Removed template "${t.title}".`)
      }
      return fail('templates | template use | save | set | rm')
    }

    case 'arrange':
      await sendOp({ op: 'arrange' })
      return console.log('Laid out.')

    case 'mode': {
      const level = ['workflow', 'auto', 'thorough', 'max'].includes(rest[0]) ? rest[0] : fail('mode workflow|auto|thorough|max')
      await sendOp({ op: 'mode', level })
      return console.log(`Mode: ${level}.`)
    }

    // Release the agy-inject toolkit (gated: checks, pack, checksums, notes).
    case 'release': {
      const dir = opt.dir || process.env.AGY_INJECT_DIR || join(homedir(), 'Downloads', 'nothing', 'agy-inject')
      const script = join(dir, 'bin', 'release.mjs')
      if (!existsSync(script)) fail(`no release pipeline at ${script} (pass --dir)`)
      const flags = []
      if (opt.bump) flags.push('--bump', String(opt.bump))
      if (opt.commit) flags.push('--commit')
      if (opt['dry-run']) flags.push('--dry-run')
      const res = spawnSync(process.execPath, [script, ...flags], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 600000 })
      process.stdout.write(res.stdout ?? '')
      process.stderr.write(res.stderr ?? '')
      process.exit(res.status ?? 1)
    }

    default:
      fail(`unknown command "${cmd}". Run "help".`)
  }
}

main().catch(e => fail(e && e.message ? e.message : String(e)))
