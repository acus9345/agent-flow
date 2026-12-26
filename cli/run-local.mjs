#!/usr/bin/env node
// Runs a prompt on a chosen local coding agent CLI (Claude, Antigravity, Codex,
// OpenCode, dsh, Cursor, or ZCode) in headless one-shot mode, or detects which
// local agents are installed on this machine (`--detect`).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const IS_WIN = process.platform === 'win32'
const HOME = homedir()

function which(name) {
  // Fast pure-JS PATH lookup first so we never flash a Windows console window.
  const dirs = String(process.env.PATH || '').split(IS_WIN ? ';' : ':').filter(Boolean)
  const exts = IS_WIN
    ? (/\.[a-z0-9]+$/i.test(name) ? [''] : String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, name + ext)
      if (existsSync(full)) return full
    }
  }
  try {
    const cmd = IS_WIN ? 'where.exe' : 'which'
    const out = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const first = out.trim().split(/\r?\n/)[0]?.trim()
    return first && existsSync(first) ? first : ''
  } catch {
    return ''
  }
}

function findCodexWindowsApp() {
  if (!IS_WIN) return ''
  const root = 'C:\\Program Files\\WindowsApps'
  try {
    const dirs = readdirSync(root)
      .filter(d => d.startsWith('OpenAI.Codex_') && !d.includes('PrimaryRuntime'))
      .sort()
      .reverse()
    for (const d of dirs) {
      const exe = join(root, d, 'app', 'resources', 'codex.exe')
      if (existsSync(exe)) return exe
    }
  } catch {}
  // Fallback via PowerShell Appx query when WindowsApps listing is restricted
  try {
    const loc = execFileSync(
      'pwsh',
      ['-NoProfile', '-Command', "(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim()
    if (loc) {
      const exe = join(loc, 'app', 'resources', 'codex.exe')
      if (existsSync(exe)) return exe
    }
  } catch {}
  return ''
}

function findZcodeBundle() {
  const base = join(HOME, 'AppData', 'Local', 'Programs', 'ZCode', 'resources', 'glm')
  const script = join(base, 'zcode.cjs')
  if (!existsSync(script)) return null
  const bundledNode = join(base, 'node-runtime', IS_WIN ? 'node.exe' : 'node')
  return { node: existsSync(bundledNode) ? bundledNode : process.execPath, script }
}

/** Resolves the executable/invocation for one local agent runner. */
export function resolveRunner(id) {
  const norm = String(id || 'claude').trim().toLowerCase()
  const key = norm === 'agy' ? 'antigravity' : norm === 'open-code' || norm === 'open code' ? 'opencode' : norm

  switch (key) {
    case 'claude': {
      const bin = which('claude') || (existsSync(join(HOME, '.local', 'bin', IS_WIN ? 'claude.exe' : 'claude')) ? join(HOME, '.local', 'bin', IS_WIN ? 'claude.exe' : 'claude') : '')
      return { id: 'claude', label: 'Claude Code', installed: Boolean(bin), headless: Boolean(bin), path: bin }
    }
    case 'antigravity': {
      const fallback = join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
      const bin = which('agy') || (IS_WIN && existsSync(fallback) ? fallback : '')
      return { id: 'antigravity', label: 'Antigravity (agy)', installed: Boolean(bin), headless: Boolean(bin), path: bin }
    }
    case 'codex': {
      const bin = which('codex') || findCodexWindowsApp()
      return { id: 'codex', label: 'Codex', installed: Boolean(bin), headless: Boolean(bin), path: bin }
    }
    case 'opencode': {
      const fallbacks = [
        join(HOME, '.opencode', 'bin', IS_WIN ? 'opencode.exe' : 'opencode'),
        join(HOME, '.local', 'bin', IS_WIN ? 'opencode.exe' : 'opencode'),
      ]
      const bin = which('opencode') || fallbacks.find(p => existsSync(p)) || ''
      return { id: 'opencode', label: 'OpenCode', installed: Boolean(bin), headless: Boolean(bin), path: bin }
    }
    case 'dsh': {
      const bin = which('dsh.cmd') || which('dsh') || ''
      return { id: 'dsh', label: 'dsh (DeepSeek Harness)', installed: Boolean(bin), headless: Boolean(bin), path: bin }
    }
    case 'cursor': {
      const agentBin = which('cursor-agent') || which('cursor-agent.cmd') || which('agent') || ''
      const appBin = which('cursor') || (IS_WIN && existsSync(join(HOME, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd')) ? join(HOME, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd') : '')
      return {
        id: 'cursor',
        label: 'Cursor',
        installed: Boolean(agentBin || appBin),
        headless: Boolean(agentBin),
        path: agentBin || appBin,
        note: agentBin ? '' : appBin ? 'Desktop IDE found (MCP/skills ready; install cursor-agent CLI for headless step execution)' : '',
      }
    }
    case 'zcode': {
      const bin = which('zcode')
      if (bin) return { id: 'zcode', label: 'ZCode', installed: true, headless: true, path: bin }
      const bundle = findZcodeBundle()
      if (bundle) return { id: 'zcode', label: 'ZCode', installed: true, headless: true, path: bundle.script, node: bundle.node }
      return { id: 'zcode', label: 'ZCode', installed: false, headless: false, path: '' }
    }
    default:
      return { id: key, label: key, installed: false, headless: false, path: '' }
  }
}

export function detectLocalAgents() {
  return ['claude', 'antigravity', 'codex', 'opencode', 'dsh', 'cursor', 'zcode'].map(resolveRunner)
}

const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const AGY_EFFORT_RE = /\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i
let agyNamesMemo = null

/** The models agy accepts, as { slug, label }, e.g. "Gemini 4 Neon (Medium)". Asking takes seconds, so the answer is kept for an hour. */
function agyModelNames(agyBin, { refresh = false } = {}) {
  if (!agyBin) return []
  const cacheFile = join(HOME, '.agent-flow', 'agy-models.json')
  if (!agyNamesMemo) {
    try {
      const kept = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (Number.isFinite(kept.at) && Array.isArray(kept.names) && kept.names.every(n => typeof n?.label === 'string' && typeof n?.slug === 'string')) agyNamesMemo = kept
    } catch {}
  }
  if (!refresh && agyNamesMemo && Date.now() - agyNamesMemo.at < 3_600_000) return agyNamesMemo.names
  let names = []
  try {
    const out = execFileSync(agyBin, ['models'], { encoding: 'utf8', timeout: 12_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    names = out.split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length === 2 && p[0].trim() && p[1].trim()).map(p => ({ slug: p[0].trim(), label: p[1].trim() }))
  } catch {}
  if (!names.length) {
    // An agy without the `models` command still lists them when refusing a made-up one.
    let out = ''
    try {
      execFileSync(agyBin, ['--model', '__agent_flow_probe__', '-p', 'hi'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) {
      out = String(err?.stdout || '') + '\n' + String(err?.stderr || '')
    }
    const idx = out.indexOf('Available models:')
    for (const raw of idx < 0 ? [] : out.slice(idx + 'Available models:'.length).split(/\r?\n/)) {
      if (!/^\s+\S/.test(raw)) { if (names.length) break; continue }
      names.push({ slug: '', label: raw.trim() })
    }
  }
  if (!names.length) return agyNamesMemo?.names || []
  agyNamesMemo = { at: Date.now(), names }
  try {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, JSON.stringify(agyNamesMemo))
  } catch {}
  return names
}

/**
 * The exact name agy takes for a model and effort. agy sells each effort as its own model
 * ("Gemini 4 Neon (Medium)") and refuses both the bare name and --effort beside it.
 */
export function resolveAgyModel(model, effort, names) {
  const m = String(model || '').trim()
  if (!m) return ''
  const lower = m.toLowerCase()
  const exact = names.find(n => n.label.toLowerCase() === lower || n.slug.toLowerCase() === lower)
  const full = exact ? exact.label : m
  const base = full.replace(AGY_EFFORT_RE, '').trim()
  const own = (full.match(AGY_EFFORT_RE)?.[1] || '').toLowerCase()
  const want = AGY_EFFORTS.indexOf(String(effort || own || 'medium').toLowerCase())
  // No list to check against: the usual pattern is the best guess, the bare name never works.
  if (!names.length && !/\(|^[a-z0-9.-]+$/.test(base)) return `${base} (${['Low', 'Medium', 'High', 'XHigh', 'Max'][want]})`
  const variants = names
    .filter(n => AGY_EFFORT_RE.test(n.label) && n.label.replace(AGY_EFFORT_RE, '').trim().toLowerCase() === base.toLowerCase())
    .map(n => ({ label: n.label, rank: AGY_EFFORTS.indexOf(n.label.match(AGY_EFFORT_RE)[1].toLowerCase()) }))
    .sort((x, y) => x.rank - y.rank)
  if (!variants.length) return full
  // The asked effort, else the closest one below it, else the lowest there is.
  return (variants.filter(v => v.rank <= want).pop() || variants[0]).label
}

function discoverAgyModels(agyBin, refresh) {
  const seen = new Set()
  const models = []
  for (const { label } of agyModelNames(agyBin, { refresh })) {
    const base = label.replace(AGY_EFFORT_RE, '').trim()
    if (!base || seen.has(base)) continue
    seen.add(base)
    models.push({ runner: 'antigravity', value: base, label: base })
  }
  return models
}

function discoverCodexModels() {
  const out = []
  const seen = new Set()
  const cachePath = join(HOME, '.codex', 'models_cache.json')
  if (existsSync(cachePath)) {
    try {
      const data = JSON.parse(readFileSync(cachePath, 'utf8'))
      for (const m of Array.isArray(data?.models) ? data.models : []) {
        if (!m || m.visibility === 'hide' || !m.slug || seen.has(m.slug)) continue
        seen.add(m.slug)
        out.push({ runner: 'codex', value: m.slug, label: m.display_name || m.slug })
      }
    } catch {}
  }
  const cfgPath = join(HOME, '.codex', 'config.toml')
  if (!out.length && existsSync(cfgPath)) {
    try {
      const m = readFileSync(cfgPath, 'utf8').match(/^\s*model\s*=\s*"([^"]+)"/m)
      if (m?.[1] && !seen.has(m[1])) {
        seen.add(m[1])
        out.push({ runner: 'codex', value: m[1], label: m[1] })
      }
    } catch {}
  }
  return out
}

function discoverDshModels(dshBin) {
  const out = []
  const seen = new Set()
  const add = id => {
    const v = String(id || '').trim().replace(/^["']|["']$/g, '')
    if (!v || v.startsWith('{{') || seen.has(v)) return
    seen.add(v)
    out.push({ runner: 'dsh', value: v, label: v })
  }
  const profilesDir = join(HOME, '.dsh', 'profiles')
  if (existsSync(profilesDir)) {
    try {
      for (const name of readdirSync(profilesDir)) {
        const dir = join(profilesDir, name)
        if (!statSync(dir).isDirectory()) continue
        for (const f of readdirSync(dir)) {
          if (!/\.(ya?ml|json)$/i.test(f)) continue
          try {
            const txt = readFileSync(join(dir, f), 'utf8')
            for (const m of txt.matchAll(/^\s*model\s*:\s*([^\s,#\r\n"']+)/gm)) add(m[1])
          } catch {}
        }
      }
    } catch {}
  }
  if (!out.length && dshBin) {
    try {
      const cfg = execFileSync(dshBin, ['headless', '--dump-config'], { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: IS_WIN && /\.(cmd|bat)$/i.test(dshBin) })
      for (const m of cfg.matchAll(/^\s*model\s*:\s*([^\s,#\r\n"']+)/gm)) add(m[1])
    } catch {}
  }
  if (!out.length) {
    add('deepseek-flash')
    add('deepseek-chat')
    add('deepseek-reasoner')
  }
  return out
}

function discoverZcodeModels() {
  const out = []
  const seen = new Set()
  const add = id => {
    const v = String(id || '').trim()
    if (!v || seen.has(v)) return
    seen.add(v)
    out.push({ runner: 'zcode', value: v, label: v })
  }
  const cfgPath = join(HOME, '.zcode', 'v2', 'provider_config.json')
  if (existsSync(cfgPath)) {
    try {
      const data = JSON.parse(readFileSync(cfgPath, 'utf8'))
      const rules = data?.config?.providerConfigRules?.providerRules
      for (const rule of Array.isArray(rules) ? rules : []) {
        const cfg = rule?.config
        if (!cfg || typeof cfg !== 'object') continue
        for (const id of Array.isArray(cfg.modelOrder) ? cfg.modelOrder : []) add(id)
        for (const id of Array.isArray(cfg.personalModelIds) ? cfg.personalModelIds : []) add(id)
      }
    } catch {}
  }
  if (!out.length) add('default')
  return out
}

function discoverOpencodeModels(opencodeBin) {
  const out = []
  const seen = new Set()
  const add = id => {
    const v = String(id || '').trim()
    if (!v || seen.has(v)) return
    seen.add(v)
    out.push({ runner: 'opencode', value: v, label: v })
  }
  const cfgPath = join(HOME, '.config', 'opencode', 'opencode.json')
  if (existsSync(cfgPath)) {
    try {
      const data = JSON.parse(readFileSync(cfgPath, 'utf8'))
      if (typeof data?.model === 'string') add(data.model)
      if (data?.provider && typeof data.provider === 'object') {
        for (const [prov, pcfg] of Object.entries(data.provider)) {
          if (pcfg?.models && typeof pcfg.models === 'object') {
            for (const mid of Object.keys(pcfg.models)) add(mid.includes('/') ? mid : `${prov}/${mid}`)
          }
        }
      }
    } catch {}
  }
  if (!out.length && opencodeBin) {
    try {
      const raw = execFileSync(opencodeBin, ['models'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: IS_WIN && /\.(cmd|bat)$/i.test(opencodeBin) })
      for (const line of raw.split(/\r?\n/)) {
        const v = line.trim()
        if (v && !/\s/.test(v) && v.includes('/')) add(v)
      }
    } catch {}
  }
  return out
}

function discoverCursorModels(agent) {
  const out = []
  const seen = new Set()
  const add = (id, label = id) => {
    const v = String(id || '').trim()
    if (!v || seen.has(v)) return
    seen.add(v)
    out.push({ runner: 'cursor', value: v, label })
  }
  if (agent?.headless && agent.path) {
    try {
      const raw = execFileSync(agent.path, ['--list-models'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: IS_WIN && /\.(cmd|bat)$/i.test(agent.path) })
      for (const line of raw.split(/\r?\n/)) {
        const m = line.trim().match(/^([a-z0-9._:/-]+)(?:\s+-\s+(.+))?$/i)
        if (m?.[1] && !/^(available|models|usage)/i.test(m[1])) add(m[1], (m[2] || m[1]).trim())
      }
    } catch {}
  }
  if (!out.length) add('auto', 'Auto (Cursor default)')
  return out
}

/** Discovers real models available from installed local coding agents on this machine. */
export function discoverLocalModels({ refresh = false } = {}) {
  const cacheDir = join(HOME, '.agent-flow')
  const cacheFile = join(cacheDir, 'models-cache.json')
  if (!refresh && existsSync(cacheFile)) {
    try {
      const st = statSync(cacheFile)
      if (Date.now() - st.mtimeMs < 10 * 60 * 1000) {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'))
        if (Array.isArray(cached) && cached.length) return cached
      }
    } catch {}
  }
  const agents = Object.fromEntries(detectLocalAgents().map(a => [a.id, a]))
  const out = []
  if (agents.antigravity?.installed) out.push(...discoverAgyModels(agents.antigravity.path, refresh))
  if (agents.claude?.installed) {
    out.push(
      // Same labels as MODELS in hooks/flow.ts.
      { runner: 'claude', value: 'opus', label: 'Opus 5.6' },
      { runner: 'claude', value: 'sonnet', label: 'Sonnet 5.6' },
      { runner: 'claude', value: 'haiku', label: 'Haiku 5.5' },
      { runner: 'claude', value: 'fable', label: 'Fable 5.2' },
    )
  }
  if (agents.codex?.installed) out.push(...discoverCodexModels())
  if (agents.opencode?.installed) out.push(...discoverOpencodeModels(agents.opencode.path))
  if (agents.dsh?.installed) out.push(...discoverDshModels(agents.dsh.path))
  if (agents.cursor?.installed) out.push(...discoverCursorModels(agents.cursor))
  if (agents.zcode?.installed) out.push(...discoverZcodeModels())
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(cacheFile, JSON.stringify(out, null, 2), 'utf8')
  } catch {}
  return out
}

/** Builds { command, args, stdin, shell } for running a one-shot prompt on a local agent. */
export function buildInvocation(info, { prompt, model, effort, readOnly, conversationId = '', timeoutMs = 300_000, agyNames }) {
  const m = model && !/^(inherit|default|)$/i.test(model) ? model : ''
  const e = effort && /^(low|medium|high|xhigh|max)$/i.test(effort) ? effort.toLowerCase() : ''
  // Map Claude shorthand aliases only for Claude; pass explicit model ids straight through for other runtimes.
  const isClaudeAlias = /^(opus|sonnet|haiku|fable)$/i.test(m)
  const extModel = isClaudeAlias ? '' : m
  const uuidOk = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(conversationId || '').trim())

  switch (info.id) {
    case 'claude': {
      const args = []
      if (uuidOk) args.push('--resume', String(conversationId).trim())
      args.push('-p')
      if (m) args.push('--model', m)
      if (e) args.push('--effort', e)
      if (readOnly) args.push('--permission-mode', 'plan')
      // `--` ends the options, so a prompt starting with `-` is never read as a flag.
      args.push('--', prompt)
      return { command: info.path, args, stdin: '' }
    }
    case 'codex': {
      const args = ['exec', '--sandbox', readOnly ? 'read-only' : 'workspace-write']
      if (extModel) args.push('--model', extModel)
      args.push('-')
      return { command: info.path, args, stdin: prompt }
    }
    case 'antigravity': {
      const args = []
      if (uuidOk) args.push('--conversation', String(conversationId).trim())
      args.push('-p', prompt, '--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`, '--mode', 'auto')
      // Headless agy denies whatever it would have to ask about. Read-only allows commands
      // (tests, git diff) and denies its file-writing tools; plan mode did the opposite.
      if (readOnly) args.push('--settings', JSON.stringify({ permissions: { allow: ['command(*)', 'read_file(*)'], deny: ['write_file(*)', 'edit_file(*)'] } }))
      else args.push('--dangerously-skip-permissions')
      if (extModel) args.push('--model', resolveAgyModel(extModel, e, agyNames || (!e && AGY_EFFORT_RE.test(extModel) ? [] : agyModelNames(info.path))))
      else if (e) args.push('--effort', e)
      return { command: info.path, args, stdin: '' }
    }
    case 'opencode': {
      const args = ['run']
      if (extModel) args.push('--model', extModel)
      args.push(prompt)
      return { command: info.path, args, stdin: '' }
    }
    case 'dsh': {
      const args = ['--profile', 'headless', prompt]
      return { command: info.path, args, stdin: '' }
    }
    case 'cursor': {
      if (!info.headless) {
        throw new Error('Cursor desktop is installed (MCP/skills supported), but the headless `cursor-agent` CLI is not on PATH.')
      }
      const args = ['-p', prompt, '--output-format', 'text']
      if (extModel) args.push('--model', extModel)
      return { command: info.path, args, stdin: '' }
    }
    case 'zcode': {
      const args = info.node ? [info.path, '-p', prompt] : ['-p', prompt]
      return { command: info.node || info.path, args, stdin: '' }
    }
    default:
      throw new Error(`Unsupported local agent runner "${info.id}".`)
  }
}

const cmdEscape = s => s.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&')

/** One argument for a .cmd run by cmd.exe, which reads it twice: on its own line and in the shim's %*. */
function cmdArg(arg) {
  return cmdEscape(cmdEscape(`"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`))
}

/**
 * How to start a Windows .cmd shim, which is what npm installs. Node refuses to spawn one, and
 * cmd.exe drops everything after the first line of a prompt, so the program inside it is started
 * instead. A shim that is not understood goes through cmd.exe with the prompt on one line.
 */
function throughShim(inv) {
  if (!IS_WIN || !/\.(?:cmd|bat)$/i.test(inv.command)) return inv
  const dir = dirname(inv.command)
  let text = ''
  try { text = readFileSync(inv.command, 'utf8') } catch {}
  const script = (/_prog=node"/i.test(text) && /"%_prog%"\s+"%dp0%\\([^"%]+)"\s+%\*/i.exec(text)?.[1]) || /"%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"\s+%\*/i.exec(text)?.[1]
  if (script && existsSync(join(dir, script))) {
    const node = join(dir, 'node.exe')
    return { ...inv, command: existsSync(node) ? node : process.execPath, args: [join(dir, script), ...inv.args] }
  }
  const exe = /"%(?:~dp0|dp0%)\\?([^"%]+\.exe)"\s+%\*/i.exec(text)?.[1]
  if (exe && existsSync(join(dir, exe))) return { ...inv, command: join(dir, exe) }
  const line = [cmdEscape(inv.command), ...inv.args.map(a => cmdArg(a.replace(/\s*[\r\n]+\s*/g, ' ')))].join(' ')
  return { ...inv, command: 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

const CLAUDE_MEMORY_MAX_LINES = 200
const CLAUDE_MEMORY_MAX_CHARS = 20_000

/** Loads Claude Code's project auto memory (MEMORY.md) for non-Claude runners so they share the same memory. */
export function loadClaudeMemory(cwd = process.cwd()) {
  const candidates = []
  try {
    const settingsPath = join(HOME, '.claude', 'settings.json')
    if (existsSync(settingsPath)) {
      const cfg = JSON.parse(readFileSync(settingsPath, 'utf8'))
      if (typeof cfg?.autoMemoryDirectory === 'string' && cfg.autoMemoryDirectory.trim()) {
        candidates.push(cfg.autoMemoryDirectory.trim().replace(/^~(?=$|[\\/])/, HOME))
      }
    }
  } catch {}
  let cur = resolve(cwd)
  for (let i = 0; i < 6; i += 1) {
    const slug = cur.replace(/[^a-zA-Z0-9-]/g, '-')
    candidates.push(join(HOME, '.claude', 'projects', slug, 'memory'))
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const seen = new Set()
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const indexPath = join(dir, 'MEMORY.md')
    if (existsSync(indexPath)) {
      try {
        const text = readFileSync(indexPath, 'utf8').trim()
        if (text) {
          const lines = text.split(/\r?\n/).slice(0, CLAUDE_MEMORY_MAX_LINES).join('\n')
          const capped = lines.length > CLAUDE_MEMORY_MAX_CHARS ? `${lines.slice(0, CLAUDE_MEMORY_MAX_CHARS)}…` : lines
          const shownDir = dir.replace(/\\/g, '/')
          return `<claude-memory path="${shownDir}">\nThe user's Claude Code auto memory for this project (MEMORY.md). Topic files linked from it live in "${shownDir}" — read them if relevant to your task.\n${capped}\n</claude-memory>\n\n`
        }
      } catch {}
    }
    if (existsSync(dir)) {
      try {
        const mdFiles = readdirSync(dir).filter(f => f.endsWith('.md')).sort()
        if (mdFiles.length > 0) {
          const shownDir = dir.replace(/\\/g, '/')
          return `<claude-memory path="${shownDir}">\nThe user's Claude Code auto memory folder is "${shownDir}". Available memory files: ${mdFiles.join(', ')}. Read any that are relevant to your task.\n</claude-memory>\n\n`
        }
      } catch {}
    }
  }
  return ''
}

function killProcessTree(child) {
  const pid = child?.pid
  if (!pid) {
    try { child.kill() } catch {}
    return
  }
  if (IS_WIN) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 })
      return
    } catch {}
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {}
  }
  try { child.kill('SIGKILL') } catch {}
}

/** Runs a one-shot prompt on a local coding agent and returns { ok, code, stdout, stderr }. */
export async function runLocalAgent({ runner = 'claude', prompt = '', system = '', model = '', effort = '', readOnly = false, claudeMemory = true, conversationId = '', cwd = process.cwd(), timeoutMs = 300_000, signal }) {
  const info = resolveRunner(runner)
  if (!info.installed) {
    return {
      ok: false,
      code: 127,
      stdout: '',
      stderr: `Local agent "${info.label}" is not installed or not found on PATH.`,
    }
  }
  const claudeMem = claudeMemory && info.id !== 'claude' ? loadClaudeMemory(cwd) : ''
  const body = `${claudeMem}${readOnly ? 'IMPORTANT: Do not edit or write any files (read-only mode).\n\n' : ''}${prompt.trim()}`
  const fullPrompt = system.trim() ? `${system.trim()}\n\n${body}` : body
  const execOnce = convId => {
    let inv
    try {
      inv = throughShim(buildInvocation(info, { prompt: fullPrompt, model, effort, readOnly, conversationId: convId, timeoutMs }))
    } catch (err) {
      return Promise.resolve({ ok: false, code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
    }
    return new Promise(resolve => {
      // A claude started from inside a Claude Code session would take itself for a
      // nested session and refuse: it runs with the session's markers taken out.
      const env = { ...process.env }
      if (info.id === 'claude') for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS']) delete env[k]
      let child
      try {
        child = spawn(inv.command, inv.args, {
          cwd,
          env,
          detached: !IS_WIN,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: inv.verbatim === true,
        })
      } catch (err) {
        const why = err?.code === 'ENAMETOOLONG' ? `The prompt is too long for a Windows command line (${fullPrompt.length} characters, the limit is about 32,000).` : err instanceof Error ? err.message : String(err)
        resolve({ ok: false, code: 1, stdout: '', stderr: why })
        return
      }
      let stdout = ''
      let stderr = ''
      let done = false
      const stop = (code, why) => {
        if (done) return
        done = true
        clearTimeout(timer)
        killProcessTree(child)
        resolve({ ok: false, code, stdout, stderr: (stderr ? stderr + '\n' : '') + why })
      }
      const timer = setTimeout(() => stop(124, `Timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs)
      if (signal) {
        if (signal.aborted) stop(130, 'Stopped.')
        else signal.addEventListener('abort', () => stop(130, 'Stopped.'), { once: true })
      }

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', d => { stdout += d })
      child.stderr.on('data', d => { stderr += d })
      child.on('error', err => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ ok: false, code: 1, stdout, stderr: err.message })
      })
      child.on('close', code => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ ok: code === 0, code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
      })
      if (inv.stdin) child.stdin.write(inv.stdin)
      child.stdin.end()
    })
  }
  const first = await execOnce(conversationId)
  if (!first.ok && info.id === 'antigravity' && conversationId && !signal?.aborted) {
    // If resuming the active GUI conversation failed (e.g. locked or unavailable), fall back to a fresh headless turn.
    return execOnce('')
  }
  return first
}

// ----------------------------------------------------------------------- CLI
function parseArgs(argv) {
  const opt = {}
  const pos = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s)
      const next = argv[i + 1]
      if (inline !== undefined) opt[k] = inline
      else if (next !== undefined && !next.startsWith('--')) { opt[k] = next; i += 1 }
      else opt[k] = true
    } else pos.push(a)
  }
  return { pos, opt }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pos, opt } = parseArgs(process.argv.slice(2))
  if (opt.models) {
    const list = discoverLocalModels({ refresh: Boolean(opt.refresh) })
    if (opt.json) console.log(JSON.stringify(list, null, 2))
    else for (const m of list) console.log(`${m.runner.padEnd(12)} ${m.value.padEnd(28)} ${m.label}`)
    process.exit(0)
  }
  if (opt.detect) {
    const list = detectLocalAgents()
    if (opt.json) console.log(JSON.stringify(list, null, 2))
    else {
      for (const a of list) {
        const st = a.headless ? 'ready' : a.installed ? 'mcp/skills only' : 'not found'
        console.log(`${a.id.padEnd(12)} ${st.padEnd(16)} ${a.path || '-'}${a.note ? ` (${a.note})` : ''}`)
      }
    }
    process.exit(0)
  }
  if (opt.help || (!opt.runner && !pos.length)) {
    console.log(`Usage:
  node run-local.mjs --detect [--json]
  node run-local.mjs --runner <claude|antigravity|codex|opencode|dsh|cursor|zcode> --prompt "<text>" [--system "<text>"] [--model <m>] [--read-only] [--cwd <dir>] [--timeout <sec>]`)
    process.exit(0)
  }
  const runner = typeof opt.runner === 'string' ? opt.runner : pos[0]
  let prompt = typeof opt.prompt === 'string' ? opt.prompt : pos.slice(opt.runner ? 0 : 1).join(' ')
  if (typeof opt['prompt-file'] === 'string') prompt = readFileSync(opt['prompt-file'], 'utf8')
  const system = typeof opt['system-file'] === 'string' ? readFileSync(opt['system-file'], 'utf8') : typeof opt.system === 'string' ? opt.system : ''
  if (!prompt.trim()) {
    process.stderr.write('run-local: --prompt is required\n')
    process.exit(1)
  }
  const res = await runLocalAgent({
    runner,
    prompt,
    system,
    model: typeof opt.model === 'string' ? opt.model : '',
    effort: typeof opt.effort === 'string' ? opt.effort : '',
    readOnly: Boolean(opt['read-only']),
    claudeMemory: !opt['no-claude-memory'],
    cwd: typeof opt.cwd === 'string' ? opt.cwd : process.cwd(),
    timeoutMs: opt.timeout ? Number(opt.timeout) * 1000 : 300_000,
  })
  if (res.stdout) process.stdout.write(res.stdout + '\n')
  if (res.stderr) process.stderr.write(res.stderr + '\n')
  process.exit(res.ok ? 0 : res.code || 1)
}
