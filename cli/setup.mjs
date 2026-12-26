#!/usr/bin/env node
// Installs Agent Flow skills and registers the universal `agent-flow` MCP server
// across local coding agents: Antigravity, Codex, OpenCode, dsh, Cursor, ZCode,
// and Claude Code. Idempotent and creates .bak backups before modifying configs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const HOME = homedir()
const SKILL_SRC = join(ROOT, 'skills', 'agent-flow', 'SKILL.md')
const MCP_SERVER = join(ROOT, 'server', 'mcp-server.mjs')
const MCP_SERVER_POSIX = MCP_SERVER.replace(/\\/g, '/')
const AGY_HOOK_POSIX = join(ROOT, 'hooks', 'agy-hook.mjs').replace(/\\/g, '/')

function backupOnce(file) {
  if (!existsSync(file)) return
  const bak = `${file}.bak-agent-flow`
  if (!existsSync(bak)) copyFileSync(file, bak)
}

function installSkill(dir, label) {
  const targetDir = join(dir, 'agent-flow')
  mkdirSync(targetDir, { recursive: true })
  const content = readFileSync(SKILL_SRC, 'utf8').replaceAll(
    '<AGENT_FLOW_DIR>',
    ROOT.replace(/\\/g, '/'),
  )
  writeFileSync(join(targetDir, 'SKILL.md'), content, 'utf8')
  return `${label}: skill -> ${join(targetDir, 'SKILL.md')}`
}

/** A config file as an object, or null when it is not plain JSON (comments, say): writing it back would drop the rest. */
function readConfig(file) {
  if (!existsSync(file)) return {}
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (!text.trim()) return {}
  try {
    const data = JSON.parse(text)
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null
  } catch {
    return null
  }
}

function upsertJsonMcp(file, keyPath, entry, label) {
  mkdirSync(dirname(file), { recursive: true })
  const data = readConfig(file)
  if (!data) return `${label}: skipped MCP, ${file} is not plain JSON. Add this under "${keyPath}" yourself: "agent-flow": ${JSON.stringify(entry)}`
  backupOnce(file)
  if (!data[keyPath] || typeof data[keyPath] !== 'object') data[keyPath] = {}
  data[keyPath]['agent-flow'] = entry
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8')
  return `${label}: MCP -> ${file}`
}

function upsertCodexToml(file) {
  if (!existsSync(file)) return 'Codex: skipped MCP (config.toml not found)'
  backupOnce(file)
  const raw = readFileSync(file, 'utf8')
  const lines = raw.split(/\r?\n/)
  const start = lines.findIndex(l => l.trim() === '[mcp_servers.agent-flow]')
  const block = ['[mcp_servers.agent-flow]', 'command = "node"', `args = ["${MCP_SERVER_POSIX}"]`]
  if (start >= 0) {
    let end = start + 1
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1
    lines.splice(start, end - start, ...block, '')
    writeFileSync(file, lines.join('\n').trimEnd() + '\n', 'utf8')
  } else {
    writeFileSync(file, raw.trimEnd() + '\n\n' + block.join('\n') + '\n', 'utf8')
  }
  return `Codex: MCP -> ${file}`
}

function upsertAntigravityHooks(file) {
  mkdirSync(dirname(file), { recursive: true })
  const handler = { type: 'command', command: `node "${AGY_HOOK_POSIX}"`, timeout: 10 }
  const data = readConfig(file)
  if (!data) return `Antigravity: skipped hooks, ${file} is not plain JSON. Add "agent-flow" with SessionStart, PreInvocation and Stop set to [${JSON.stringify(handler)}] yourself`
  backupOnce(file)
  data['agent-flow'] = {
    SessionStart: [handler],
    PreInvocation: [handler],
    Stop: [handler],
  }
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8')
  return `Antigravity: hooks -> ${file}`
}

const results = []

// 1. Shared ~/.agents/skills (read by Antigravity, dsh, OpenCode, etc.)
results.push(installSkill(join(HOME, '.agents', 'skills'), 'Shared (.agents)'))

// 2. Claude Code
results.push(installSkill(join(HOME, '.claude', 'skills'), 'Claude Code'))

// 3. Antigravity (~/.gemini/config/skills + mcp_config.json + hooks.json)
if (existsSync(join(HOME, '.gemini', 'config'))) {
  results.push(installSkill(join(HOME, '.gemini', 'config', 'skills'), 'Antigravity'))
  results.push(
    upsertJsonMcp(
      join(HOME, '.gemini', 'config', 'mcp_config.json'),
      'mcpServers',
      { command: 'node', args: [MCP_SERVER_POSIX] },
      'Antigravity',
    ),
  )
  results.push(upsertAntigravityHooks(join(HOME, '.gemini', 'config', 'hooks.json')))
}

// 4. Codex (~/.codex/skills + config.toml)
if (existsSync(join(HOME, '.codex'))) {
  results.push(installSkill(join(HOME, '.codex', 'skills'), 'Codex'))
  results.push(upsertCodexToml(join(HOME, '.codex', 'config.toml')))
}

// 5. Cursor (~/.cursor/skills + mcp.json)
if (existsSync(join(HOME, '.cursor'))) {
  results.push(installSkill(join(HOME, '.cursor', 'skills'), 'Cursor'))
  results.push(
    upsertJsonMcp(
      join(HOME, '.cursor', 'mcp.json'),
      'mcpServers',
      { command: 'node', args: [MCP_SERVER_POSIX] },
      'Cursor',
    ),
  )
}

// 6. dsh (DeepSeek Harness: ~/.dsh/skills + ~/.agents/skills)
if (existsSync(join(HOME, '.dsh'))) {
  results.push(installSkill(join(HOME, '.dsh', 'skills'), 'dsh'))
}

// 7. ZCode (~/.zcode/skills)
if (existsSync(join(HOME, '.zcode'))) {
  results.push(installSkill(join(HOME, '.zcode', 'skills'), 'ZCode'))
}

// 8. OpenCode (~/.config/opencode/skills + opencode.json)
const opencodeDir = join(HOME, '.config', 'opencode')
results.push(installSkill(join(opencodeDir, 'skills'), 'OpenCode'))
results.push(
  upsertJsonMcp(
    join(opencodeDir, 'opencode.json'),
    'mcp',
    { type: 'local', command: ['node', MCP_SERVER_POSIX], enabled: true },
    'OpenCode',
  ),
)

console.log('Agent Flow installed across local agents:\n' + results.map(r => '  - ' + r).join('\n'))
