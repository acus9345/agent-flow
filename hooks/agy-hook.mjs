#!/usr/bin/env node
// Native Antigravity lifecycle hook bridge for Agent Flow.
// Installed into ~/.gemini/config/hooks.json for SessionStart, PreInvocation, and Stop.
//
// Responsibilities:
// 1. Registers the real open Antigravity conversation (UUID, folder, model, title,
//    and transcriptPath) into Agent Flow's live Chats list via POST /api/hello.
// 2. When Agent Flow's "Every prompt" (everyPrompt) is ON for this chat, injects the live
//    workflow + Auto-mode + model-roster context directly into this Antigravity chat
//    on PreInvocation (once per user prompt).
// 3. When the user types /agent-flow in Antigravity, claims this chat, switches the
//    Agent Flow window to it, and ensures the local server is running.
// 4. Delivers queued runs/messages from Agent Flow directly into the real open
//    Antigravity conversation via PreInvocation (injectSteps) and Stop (continue).
//
// Always fast (short HTTP timeouts) and fail-open (prints {} and exits 0 on errors).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

process.removeAllListeners('warning')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const HOME = homedir()
const STATE_FILE = join(tmpdir(), 'agent-flow-agy-hook-state.json')

const {
  advisorsOf,
  incoming,
  loopsOf,
  modelPhrase,
  normalizeFlow,
  ordered,
  payloadText,
  reportsOf,
  runnerLabel,
  squadOf,
  stepNumbers,
  teamOf,
} = await import('./flow.ts')

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj ?? {})}\n`)
}

function readStdin() {
  return new Promise(resolve => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { text += chunk })
    process.stdin.on('end', () => resolve(text))
    process.stdin.on('error', () => resolve(''))
  })
}

function findStorePath() {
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
  return join(HOME, '.agent-flow', 'store.json')
}

function readJson(path, fallback = {}) {
  try {
    if (!existsSync(path)) return fallback
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJson(path, obj) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(obj, null, 2), 'utf8')
  } catch {}
}

function getLiveConfig(store) {
  let port = Number(store['editor-port']) || 4747
  let token = typeof store['editor-token'] === 'string' ? store['editor-token'] : ''
  const live = join(ROOT, 'server', 'live.json')
  if (existsSync(live)) {
    const j = readJson(live, null)
    if (j) {
      if (typeof j.port === 'number') port = j.port
      if (typeof j.token === 'string' && j.token.length >= 16) token = j.token
    }
  }
  return { port, token }
}

function prettyModel(raw) {
  const s = String(raw || '').trim()
  if (!s) return 'Antigravity'
  const lower = s.toLowerCase()
  if (lower.includes('gemini')) {
    return s
      .replace(/[-_]+/g, ' ')
      .replace(/\b(xhigh|high|medium|low)\b/gi, m => `(${m[0].toUpperCase()}${m.slice(1).toLowerCase()})`)
      .replace(/\b[a-z]/g, c => c.toUpperCase())
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64)
  }
  if (lower.includes('claude')) {
    return s
      .replace(/[-_]+/g, ' ')
      .replace(/\b[a-z]/g, c => c.toUpperCase())
      .trim()
      .slice(0, 64)
  }
  return s.slice(0, 64)
}

function cleanUserInput(raw) {
  let t = String(raw || '')
  const taskMatch = /<task>\s*([\s\S]*?)\s*<\/task>/i.exec(t)
  if (taskMatch && /^Run my agent workflow\b/i.test(t.replace(/<USER_REQUEST>\s*/i, '').trim())) {
    t = taskMatch[1]
  } else {
    const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(t)
    if (reqMatch) t = reqMatch[1]
  }
  t = t
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t
}

function flowOf(store, chat) {
  const own = store[`flow:${chat}`]
  const shared = store.flow && typeof store.flow === 'object' ? store.flow : {}
  const base = own && typeof own === 'object' ? own : { nodes: [], edges: [] }
  return normalizeFlow({
    ...base,
    squads: shared.squads,
    memory: shared.memory,
    tailorHandoff: shared.tailorHandoff,
    extraModels: shared.extraModels,
    library: shared.library,
  })
}

function buildWorkflowSummary(flow, chatId) {
  const rootPosix = ROOT.replace(/\\/g, '/')
  const runnerCli = `node "${rootPosix}/cli/run-local.mjs"`
  const no = stepNumbers(flow)
  const lines = []
  for (const n of ordered(flow)) {
    const num = no.get(n.id)
    if (num === undefined) continue
    const head = `${num}. ${n.title} [${n.id}]`
    const instr = (n.prompt.trim() || n.task.trim() || n.title).replace(/\n/g, '\n   ')
    if (n.kind === 'main') {
      lines.push(`${head} — you, the main agent.\n   Instructions: ${instr}`)
    } else if (n.kind === 'shell') {
      lines.push(`${head} — shell command via run_command: ${n.command.trim() || '(none — report skipped)'}`)
    } else if (n.kind === 'squad') {
      const q = squadOf(flow, n)
      const team = q ? teamOf(q, n).map(i => q.agents[i]).filter(Boolean) : []
      const names = team.map((a, idx) => `${a.name}${q && teamOf(q, n)[idx] === q.leader ? ' (lead)' : ''} (${a.runner && a.runner !== 'claude' ? `${runnerLabel(a.runner)}:` : ''}${modelPhrase(a.model)})`).join(', ')
      lines.push(`${head} — squad "${q?.name || n.title}": ${names || 'no members'}\n   Task: ${instr}`)
    } else if (n.kind === 'discussion') {
      const voices = n.participants.map(p => `${p.name}${p.role.trim() ? ` (${p.role.trim()})` : ''}`).join(', ')
      lines.push(`${head} — discussion (${n.rounds} rounds): ${voices}\n   Topic: ${instr}`)
    } else if (n.runner && n.runner !== 'antigravity') {
      const mFlag = n.model && n.model !== 'inherit' ? ` --model ${n.model}` : ''
      const roFlag = n.readOnly ? ' --read-only' : ''
      lines.push(`${head} — external ${runnerLabel(n.runner)} agent via run_command: ${runnerCli} --runner ${n.runner}${mFlag}${roFlag} --prompt "..."\n   Instructions: ${instr}`)
    } else {
      lines.push(`${head} — subagent via invoke_subagent (${modelPhrase(n.model)}${n.readOnly ? ', read-only' : ''}).\n   Instructions: ${instr}`)
    }
    const ins = incoming(flow, n.id)
    if (ins.length) {
      lines.push(`   Comes after: ${ins.map(i => `step ${no.get(i.from.id)} (${i.from.title})${i.when ? ` if ${i.when}` : ''}`).join('; or ')}.`)
    }
    for (const a of advisorsOf(flow, n)) {
      lines.push(`   Advisor: "${a.advisor.title}" [${a.advisor.id}] (${a.advisor.participants.map(p => p.name).join(', ')})${a.when ? ` when ${a.when}` : ''}.`)
    }
    for (const r of reportsOf(flow, n)) {
      const hand = payloadText(r.payload)
      lines.push(`   Report to: "${r.report.title}" [${r.report.id}]${r.when ? ` if ${r.when}` : ''}${hand ? ` (${hand})` : ''}.`)
    }
    for (const l of loopsOf(flow, n)) {
      lines.push(`   Loop: ${l.wire.when ? `if ${l.wire.when}, ` : ''}back to step ${no.get(l.to.id)} (${l.to.title}), max ${l.wire.max} (on limit: ${l.wire.onLimit}).`)
    }
    if (n.askFirst) lines.push('   Ask user for approval before running this step.')
  }
  const tools = autoToolsFor(chatId)
  const extras = Array.isArray(flow.extraModels) && flow.extraModels.length ? `, plus enabled cross-agent models: ${flow.extraModels.join(', ')}` : ''
  const autoBlock = flow.auto
    ? `\n\nAuto mode is ON — REQUIRED:\n- Actively reshape this workflow on the canvas BEFORE executing and whenever the plan shifts using Agent Flow MCP \`flow_edit\` (with \`chat: "${chatId}"\`) or \`${tools.cli} <command>\` (read ${tools.guide} first).\n- Create/update squads and tailor every agent prompt, model (selector models: opus, sonnet, haiku, fable, inherit${extras}), effort, runner, tools, and skills to this task.\n- Use conditional ("if") next wires, bounded retry loop wires, ask (advisor) wires, report wires, and block merge/ungroup/save; run \`arrange\` after reshaping.\n- Follow team management and ToS guardrails in ${tools.guide}.`
    : ''
  return `${antigravityRuntimeNote(chatId)}\n\nSteps:\n${lines.length ? lines.join('\n') : '(No steps yet.)'}${autoBlock}`
}

function buildEveryPromptContext(flow, chatId) {
  return `The user's Agent Flow workflow is set to "Every prompt" in this Antigravity chat. If this prompt is a substantive multi-step task (new feature, multi-file change, debugging, or review), execute it through the workflow below (treating the user's message as the task). For simple questions, casual chat, or trivial 1-2 line tweaks/follow-ups, ignore the workflow and answer or edit directly without reshaping the canvas or spawning subagents.\n\n${buildWorkflowSummary(flow, chatId)}`
}

function buildRunPrompt(flow, chatId, task) {
  return `Run the user's Agent Flow workflow on this task:\n\n<task>\n${task.trim()}\n</task>\n\n${buildWorkflowSummary(flow, chatId)}`
}

function autoToolsFor(chatId) {
  const rootPosix = ROOT.replace(/\\/g, '/')
  return {
    cli: `node "${rootPosix}/cli/af.mjs" --chat "${chatId}"`,
    guide: `${rootPosix}/cli/GUIDE.md`,
    runnerCli: `node "${rootPosix}/cli/run-local.mjs"`,
  }
}

function antigravityRuntimeNote(chatId) {
  const rootPosix = ROOT.replace(/\\/g, '/')
  return [
    `[Agent Flow · Antigravity native session ${chatId}]`,
    `- Report step progress using Agent Flow MCP tool \`flow_step\` (passing \`chat: "${chatId}"\`) or \`node "${rootPosix}/cli/af.mjs" --chat "${chatId}" step <id> running|done|failed|skipped --note "..."\`.`,
    `- For native Antigravity subagents, use \`invoke_subagent\` / \`send_message\`. For shell steps or steps routed to another local runtime (\`--runner\`), use \`run_command\`.`,
    `- To reshape the canvas live in Auto mode, call \`flow_edit\` (with \`chat: "${chatId}"\`) or \`node "${rootPosix}/cli/af.mjs" --chat "${chatId}" <command>\`.`,
    `- When the user says "release it" / "ship it", run \`node "${rootPosix}/cli/af.mjs" release\` (add \`--bump patch\` or \`--commit\` if asked). It gates on \`install --check\` + \`ship --check\`, packs \`dist/agy-inject-<version>.zip\` with SHA256SUMS and release notes, and aborts before packing if a gate fails. Never pack or publish by hand, and report version/size/sha256 back.`,
  ].join('\n')
}

async function isAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) })
    return res.status < 500
  } catch {
    return false
  }
}

async function ensureServerRunning(store, openWindow = false) {
  const cfg = getLiveConfig(store)
  if (await isAlive(cfg.port)) {
    if (openWindow) {
      try {
        const child = spawn(process.execPath, [join(ROOT, 'server', 'standalone.mjs'), '--open'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        child.unref()
      } catch {}
    }
    return cfg
  }
  try {
    const args = [join(ROOT, 'server', 'standalone.mjs'), ...(openWindow ? ['--open'] : [])]
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    const until = Date.now() + 2500
    while (Date.now() < until) {
      const next = getLiveConfig(readJson(findStorePath(), {}))
      if (next.token && (await isAlive(next.port))) return next
      await new Promise(r => setTimeout(r, 150))
    }
  } catch {}
  return getLiveConfig(readJson(findStorePath(), {}))
}

async function postHello(cfg, payload) {
  if (!cfg?.token) return null
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/hello`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flow-token': cfg.token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    return await res.json().catch(() => null)
  } catch {
    return null
  }
}

async function postOp(cfg, op) {
  if (!cfg?.token) return
  try {
    await fetch(`http://127.0.0.1:${cfg.port}/api/op`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flow-token': cfg.token },
      body: JSON.stringify({ op, rev: Date.now() }),
      signal: AbortSignal.timeout(800),
    })
  } catch {}
}

function formatQueuedRuns(runs) {
  return runs
    .map(r => {
      const body = typeof r?.text === 'string' && r.text.trim() ? r.text.trim() : typeof r?.task === 'string' ? r.task.trim() : ''
      return body
    })
    .filter(Boolean)
    .join('\n\n---\n\n')
}

async function main() {
  const raw = await readStdin()
  if (!raw.trim()) return emit({})
  let input
  try {
    input = JSON.parse(raw)
  } catch {
    return emit({})
  }
  if (!input || typeof input !== 'object') return emit({})

  const event = String(input.hookEventName || '').trim()
  const conversationId = String(input.conversationId || '').trim()
  if (!conversationId) return emit({})

  const workspacePaths = Array.isArray(input.workspacePaths) ? input.workspacePaths.filter(p => typeof p === 'string' && p) : []
  const cwd = String(input.cwd || workspacePaths[0] || process.cwd()).trim()
  const transcriptPath = String(input.transcriptPath || '').trim()
  // Ignore headless `agy -p` subagent CLI runs so they don't pollute the Chats sidebar.
  if (/[\\/]antigravity-cli[\\/]/i.test(transcriptPath)) return emit({})
  const model = prettyModel(input.modelName)
  const userText = cleanUserInput(input.lastUserInput)
  const isSlashCmd = /^\/agent-flow(?:\s|$)/i.test(userText)
  const slashArgs = isSlashCmd ? userText.replace(/^\/agent-flow\s*/i, '').trim() : ''

  const storePath = findStorePath()
  const store = readJson(storePath, {})
  if (!store.agySessions || typeof store.agySessions !== 'object') store.agySessions = {}
  if (!store.transcripts || typeof store.transcripts !== 'object') store.transcripts = {}
  if (!store.chats || typeof store.chats !== 'object') store.chats = {}

  const prev = store.agySessions[conversationId] && typeof store.agySessions[conversationId] === 'object'
    ? store.agySessions[conversationId]
    : {}
  const folder = basename(cwd) || 'Antigravity'
  const prevLabel = typeof prev.label === 'string' ? prev.label : ''
  const snippet = userText && !isSlashCmd ? userText.slice(0, 72) : ''
  const label = snippet
    ? `${folder} — ${snippet}`
    : (prevLabel || `Antigravity · ${folder}`)

  const now = Date.now()
  let claimed = Math.max(Number(store.chats[conversationId]) || 0, Number(prev.claimed) || 0)
  if (isSlashCmd) {
    claimed = now
    store.chats[conversationId] = now
    store.viewing = conversationId
  }

  // Only attach to chats where the user explicitly typed /agent-flow (claimed > 0).
  // Unclaimed chats stay completely untouched — no sidebar clutter, no injected prompts.
  if (!claimed) {
    return emit({})
  }

  if (transcriptPath) store.transcripts[conversationId] = transcriptPath
  store.agySessions[conversationId] = {
    id: conversationId,
    label,
    model,
    cwd,
    transcriptPath: transcriptPath || prev.transcriptPath || '',
    active: now,
    claimed,
    hookControlled: true,
    isCli: false,
    client: 'antigravity',
    updatedAt: now,
  }
  writeJson(storePath, store)

  // Determine whether we should consume queued runs on this hook event.
  const canDrainOnPre = event === 'PreInvocation'
  const canDrainOnStop = event === 'Stop' && input.continuationActive !== true
  const peek = !(canDrainOnPre || canDrainOnStop)

  const cfg = isSlashCmd ? await ensureServerRunning(store, true) : getLiveConfig(store)
  const hello = await postHello(cfg, {
    id: conversationId,
    label,
    model,
    cwd,
    transcriptPath: transcriptPath || prev.transcriptPath || '',
    active: now,
    claimed,
    hookControlled: true,
    isCli: false,
    client: 'antigravity',
    peek,
  })

  if (isSlashCmd && cfg?.token) {
    await postOp(cfg, { op: 'view', session: conversationId })
  }

  const queuedRuns = Array.isArray(hello?.runs) ? hello.runs : []

  const hookState = readJson(STATE_FILE, {})
  const chatState = hookState[conversationId] && typeof hookState[conversationId] === 'object' ? hookState[conversationId] : {}

  // --- Stop hook: pull any queued Agent Flow task/message directly into this open chat ---
  if (event === 'Stop') {
    hookState[conversationId] = { turnOpen: false, lastInput: userText, lastAt: now }
    writeJson(STATE_FILE, hookState)
    if (canDrainOnStop && queuedRuns.length > 0) {
      const combined = formatQueuedRuns(queuedRuns)
      if (combined) {
        return emit({
          decision: 'continue',
          reason: `${antigravityRuntimeNote(conversationId)}\n\n${combined}`,
        })
      }
    }
    return emit({})
  }

  // --- PreInvocation hook: inject queued runs and/or "On send" workflow ---
  if (event === 'PreInvocation') {
    const injectSteps = []

    if (queuedRuns.length > 0) {
      const combined = formatQueuedRuns(queuedRuns)
      if (combined) {
        injectSteps.push({ systemMessage: { systemMessage: antigravityRuntimeNote(conversationId) } })
        injectSteps.push({ userMessage: combined })
      }
    }

    const flow = flowOf(store, conversationId)
    const isFreshTurn = chatState.turnOpen !== true || (userText !== '' && userText !== chatState.lastInput)

    if (isSlashCmd && isFreshTurn) {
      const runMatch = /^run\s+([\s\S]+)$/i.exec(slashArgs)
      const msg = runMatch
        ? buildRunPrompt(flow, conversationId, runMatch[1])
        : `${antigravityRuntimeNote(conversationId)}\n\nThe user typed \`/agent-flow\`. Agent Flow is now attached to this Antigravity chat (\`${conversationId}\`) and opened at http://127.0.0.1:${cfg.port}. Briefly confirm it is connected (and mention their current workflow mode: ${flow.auto ? 'Auto' : 'Workflow'}, trigger: ${flow.everyPrompt ? 'Every prompt' : 'On send'}).`
      injectSteps.push({ systemMessage: { systemMessage: msg } })
      hookState[conversationId] = { turnOpen: true, lastInput: userText, lastAt: now }
      writeJson(STATE_FILE, hookState)
    } else if (claimed > 0 && flow.everyPrompt === true && isFreshTurn && queuedRuns.length === 0) {
      await postOp(cfg, { op: 'reset-run', session: conversationId })
      const ctx = buildEveryPromptContext(flow, conversationId)
      injectSteps.push({ systemMessage: { systemMessage: ctx } })
      hookState[conversationId] = { turnOpen: true, lastInput: userText, lastAt: now }
      writeJson(STATE_FILE, hookState)
    } else if (isFreshTurn) {
      hookState[conversationId] = { turnOpen: true, lastInput: userText, lastAt: now }
      writeJson(STATE_FILE, hookState)
    }

    return emit(injectSteps.length > 0 ? { injectSteps } : {})
  }

  // --- SessionStart (or any other event): already checked in via /api/hello ---
  return emit({})
}

// Exported so the agy-inject bridge can build the SAME workflow prompt the hook
// injects, instead of inventing its own wrapper.
export { buildRunPrompt, buildWorkflowSummary, flowOf, findStorePath, readJson }

const isEntry = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false
if (isEntry) main().catch(() => emit({}))