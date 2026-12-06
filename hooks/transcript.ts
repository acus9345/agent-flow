// A chat's conversation as the editor's message panel shows it, read from the chat's
// transcript (one JSON object per line): what the person typed, what the main agent
// said, its tool calls grouped between messages, and each agent it started with that
// agent's own messages and report.

/** One tool call: its name and a short line of what it was given. */
export type ConvoTool = { name: string; text: string }

export type ConvoItem =
  | { kind: 'user'; at: number; text: string; images: number; to?: string; run?: true }
  | { kind: 'command'; at: number; text: string }
  | { kind: 'text'; at: number; text: string }
  /** A message sent to another agent with SendMessage, by the agent whose log holds it. */
  | { kind: 'send'; at: number; to: string; text: string }
  | { kind: 'work'; at: number; end: number; tools: ConvoTool[] }
  | {
      kind: 'agent'
      at: number
      end: number
      toolUseId: string
      agentId: string
      type: string
      description: string
      status: 'running' | 'done' | 'failed' | 'background'
      report: string
      tokens: number
      toolCount: number
      items?: ConvoItem[]
    }

const TEXT_MAX = 6000
const REPORT_MAX = 3000
const TOOL_TEXT = 140

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const s = (v: unknown) => (typeof v === 'string' ? v : '')
const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}…` : t)
const timeOf = (e: Record<string, unknown>) => Date.parse(s(e.timestamp) || s(e.created_at)) || 0

/** Strips Antigravity's XML wrapper tags from USER_INPUT content. */
function cleanAntigravityUser(text: string): string {
  let t = text
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(t)
  if (m && m[1] !== undefined) t = m[1]
  t = t
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim()
  return t
}

/** A tool call's one line: the command, file, pattern or query it was given. */
function toolLine(name: string, input: unknown): string {
  if (!isObj(input)) return ''
  const pick = ['toolSummary', 'focus', 'description', 'command', 'CommandLine', 'file_path', 'Path', 'path', 'pattern', 'url', 'query', 'prompt', 'skill', 'action']
  for (const k of pick) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '') {
      const cleaned = v.trim().replace(/^"(.*)"$/, '$1')
      return clip(cleaned.split('\n')[0] ?? '', TOOL_TEXT)
    }
  }
  const first = Object.values(input).find(v => typeof v === 'string') as string | undefined
  return clip((first ?? '').replace(/^"(.*)"$/, '$1').split('\n')[0] ?? '', TOOL_TEXT)
}

/** The text of a tool result's content, which is a string or a list of blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(c => (isObj(c) && c.type === 'text' ? s(c.text) : '')).filter(Boolean).join('\n')
}

/** An agent's report without the harness's notes around it. */
function cleanReport(text: string): string {
  const lines = text
    .split('\n')
    .filter(l => !/^\s*\[(Harness note|Subagent hand-back)/.test(l) && !/^\s*agentId: /.test(l) && !/^<usage>|^<\/usage>|^(subagent_tokens|tool_uses|duration_ms):/.test(l.trim()))
  // The harness indents a report; take the indent every line shares back off.
  const indent = Math.min(...lines.filter(l => l.trim() !== '').map(l => /^ */.exec(l)?.[0].length ?? 0))
  return lines.map(l => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n').trim()
}

/** A message the panel sent to one agent, through the main agent: whom to, and what. */
export function relayed(text: string): { to: string; text: string } | undefined {
  const m = /^@([^:\n]{1,80}): ([\s\S]*?)\n\n\(agent-flow: pass this message to /.exec(text)
  return m === null ? undefined : { to: (m[1] ?? '').trim(), text: (m[2] ?? '').trim() }
}

/** A workflow run's prompt: only the task the person typed, which is what the panel shows. */
export function runTask(text: string): string | undefined {
  const m = /^Run my agent workflow\b[^\n]*\n+<task>\n?([\s\S]*?)\n?<\/task>/.exec(text.trim())
  return m === null ? undefined : (m[1] ?? '').trim()
}

/** A typed message as the panel shows it: a relayed note by whom it is to, a run by its task. */
function userItem(at: number, text: string, images: number): ConvoItem {
  const r = relayed(text)
  const task = r === undefined ? runTask(text) : undefined
  return { kind: 'user', at, text: clip(r?.text ?? task ?? text, TEXT_MAX), images, ...(r ? { to: r.to } : {}), ...(task !== undefined ? { run: true as const } : {}) }
}

/** What the person typed, leaving out the app's own notes (system reminders and the like). */
function typedText(text: string): string {
  const t = text.trim()
  if (t === '' || t.startsWith('<') || t.startsWith('[Image: source:') || t.startsWith('[Request interrupted')) return ''
  return t
}

/**
 * The conversation in transcript entries, oldest first. `sidechain` keeps the entries a
 * subagent's own log holds (all of them are side-chain there).
 */
export function itemsFrom(entries: readonly unknown[], sidechain = false): ConvoItem[] {
  const items: ConvoItem[] = []
  const agents = new Map<string, Extract<ConvoItem, { kind: 'agent' }>>()
  let work: Extract<ConvoItem, { kind: 'work' }> | undefined
  for (const raw of entries) {
    if (!isObj(raw)) continue
    if (raw.isSidechain === true && !sidechain) continue
    const at = timeOf(raw)
    // Antigravity transcript entries (USER_INPUT / PLANNER_RESPONSE).
    if (raw.type === 'USER_INPUT') {
      const text = cleanAntigravityUser(s(raw.content))
      if (text !== '') {
        items.push(userItem(at, text, 0))
        work = undefined
      }
      continue
    }
    if (raw.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
        for (const tc of raw.tool_calls) {
          if (!isObj(tc)) continue
          const name = s(tc.name)
          if (!name) continue
          if (work === undefined) {
            work = { kind: 'work', at, end: at, tools: [] }
            items.push(work)
          }
          work.tools.push({ name: name.replace(/^mcp_[^_]+_/, ''), text: toolLine(name, tc.args) })
          work.end = Math.max(work.end, at)
        }
      }
      const text = s(raw.content).trim()
      if (text !== '') {
        items.push({ kind: 'text', at, text: clip(text, TEXT_MAX) })
        work = undefined
      }
      continue
    }
    const msg = isObj(raw.message) ? raw.message : undefined
    if (raw.type === 'user' && msg !== undefined) {
      if (raw.isMeta === true) continue
      const content = msg.content
      if (typeof content === 'string') {
        const command = /<command-name>([^<]+)<\/command-name>/.exec(content)
        if (command !== null) {
          const args = /<command-args>([^<]*)<\/command-args>/.exec(content)?.[1]?.trim() ?? ''
          items.push({ kind: 'command', at, text: `${command[1]}${args ? ` ${args}` : ''}` })
          work = undefined
        } else {
          // In a subagent's own log, the first of these is what it was asked to do.
          const text = typedText(content)
          if (text !== '') {
            items.push(userItem(at, text, 0))
            work = undefined
          }
        }
        continue
      }
      if (!Array.isArray(content)) continue
      let text = ''
      let images = 0
      for (const c of content) {
        if (!isObj(c)) continue
        if (c.type === 'image') images += 1
        else if (c.type === 'text') text += (text ? '\n' : '') + typedText(s(c.text))
        else if (c.type === 'tool_result') {
          const agent = agents.get(s(c.tool_use_id))
          if (work !== undefined) work.end = Math.max(work.end, at)
          if (agent === undefined) continue
          const result = isObj(raw.toolUseResult) ? raw.toolUseResult : {}
          const body = resultText(c.content)
          agent.end = at
          agent.agentId = s(result.agentId) || /agentId: ([a-z0-9]+)/.exec(body)?.[1] || agent.agentId
          agent.tokens = typeof result.totalTokens === 'number' ? result.totalTokens : agent.tokens
          agent.toolCount = typeof result.totalToolUseCount === 'number' ? result.totalToolUseCount : agent.toolCount
          const launched = result.status === 'async_launched' || /launched in the background|running in the background/i.test(body.slice(0, 400))
          agent.status = c.is_error === true ? 'failed' : launched ? 'background' : 'done'
          if (!launched) agent.report = clip(cleanReport(body), REPORT_MAX)
        }
      }
      text = text.trim()
      if (text !== '' || images > 0) {
        items.push(userItem(at, text, images))
        work = undefined
      }
      continue
    }
    if (raw.type === 'assistant' && msg !== undefined && Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (!isObj(c)) continue
        if (c.type === 'text') {
          const text = s(c.text).trim()
          if (text === '') continue
          const last = items.at(-1)
          if (last !== undefined && last.kind === 'text' && at - last.at < 2000) last.text = clip(`${last.text}\n\n${text}`, TEXT_MAX)
          else items.push({ kind: 'text', at, text: clip(text, TEXT_MAX) })
          work = undefined
        } else if (c.type === 'tool_use') {
          const name = s(c.name)
          const input = isObj(c.input) ? c.input : {}
          if (name === 'SendMessage') {
            const text = s(input.message) || s(input.summary)
            items.push({ kind: 'send', at, to: s(input.to) || 'an agent', text: clip(text.trim(), TEXT_MAX) })
            work = undefined
          } else if (name === 'Agent' || name === 'Task') {
            const agent: Extract<ConvoItem, { kind: 'agent' }> = {
              kind: 'agent',
              at,
              end: 0,
              toolUseId: s(c.id),
              agentId: '',
              type: s(input.subagent_type) || 'general-purpose',
              description: clip(s(input.description) || s(input.name) || 'Agent', 120),
              status: 'running',
              report: '',
              tokens: 0,
              toolCount: 0,
            }
            agents.set(agent.toolUseId, agent)
            items.push(agent)
            work = undefined
          } else {
            if (work === undefined) {
              work = { kind: 'work', at, end: at, tools: [] }
              items.push(work)
            }
            work.tools.push({ name: name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, ''), text: toolLine(name, input) })
            work.end = Math.max(work.end, at)
          }
        }
      }
    }
  }
  return items
}

/**
 * The lines a backward read of a file gives, with the partial line it starts in held
 * back: `head` is that partial line, to be finished by the next (earlier) read.
 */
export function splitBack(chunk: string, head: string, atStart: boolean): { lines: string[]; head: string } {
  const text = chunk + head
  const cut = atStart ? -1 : text.indexOf('\n')
  return { lines: text.slice(cut + 1).split('\n').filter(Boolean), head: cut < 0 ? '' : text.slice(0, cut) }
}

/** The lines a forward read gives, with the unfinished last line held back as `tail`. */
export function splitForward(chunk: string, tail: string): { lines: string[]; tail: string } {
  const text = tail + chunk
  const cut = text.lastIndexOf('\n')
  return { lines: cut < 0 ? [] : text.slice(0, cut).split('\n').filter(Boolean), tail: cut < 0 ? text : text.slice(cut + 1) }
}

/** A transcript line, kept small: only what `itemsFrom` reads. */
export function slim(line: string): unknown {
  let e: unknown
  try {
    e = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObj(e)) return undefined
  // Antigravity transcript line (USER_INPUT / PLANNER_RESPONSE).
  if (e.type === 'USER_INPUT' && typeof e.content === 'string') {
    const clean = cleanAntigravityUser(e.content)
    return clean ? { type: 'USER_INPUT', created_at: e.created_at, content: clip(clean, TEXT_MAX) } : undefined
  }
  if (e.type === 'PLANNER_RESPONSE') {
    const content = typeof e.content === 'string' ? clip(e.content.trim(), TEXT_MAX) : ''
    const tool_calls = Array.isArray(e.tool_calls)
      ? e.tool_calls.flatMap(tc => (isObj(tc) && typeof tc.name === 'string' ? [{ name: tc.name, args: { x: toolLine(tc.name, tc.args) } }] : []))
      : []
    if (!content && tool_calls.length === 0) return undefined
    return {
      type: 'PLANNER_RESPONSE',
      created_at: e.created_at,
      ...(content ? { content } : {}),
      ...(tool_calls.length ? { tool_calls } : {}),
    }
  }
  if ((e.type !== 'user' && e.type !== 'assistant') || !isObj(e.message)) return undefined
  const content = e.message.content
  const small = Array.isArray(content)
    ? content.flatMap(c => {
        if (!isObj(c)) return []
        if (c.type === 'text') return [{ type: 'text', text: clip(s(c.text), TEXT_MAX) }]
        if (c.type === 'image') return [{ type: 'image' }]
        if (c.type === 'tool_use' && c.name === 'SendMessage') {
          const input = isObj(c.input) ? c.input : {}
          const message = typeof input.message === 'string' ? input.message : JSON.stringify(input.message ?? '')
          return [{ type: 'tool_use', id: c.id, name: c.name, input: { to: input.to, message: clip(message, TEXT_MAX), summary: input.summary } }]
        }
        if (c.type === 'tool_use') return [{ type: 'tool_use', id: c.id, name: c.name, input: c.name === 'Agent' || c.name === 'Task' ? { subagent_type: (c.input as Record<string, unknown>)?.subagent_type, description: (c.input as Record<string, unknown>)?.description, name: (c.input as Record<string, unknown>)?.name } : { x: toolLine(s(c.name), c.input) } }]
        if (c.type === 'tool_result') return [{ type: 'tool_result', tool_use_id: c.tool_use_id, is_error: c.is_error, content: clip(resultText(c.content), REPORT_MAX + 600) }]
        return []
      })
    : typeof content === 'string'
      ? clip(content, TEXT_MAX)
      : ''
  const r = isObj(e.toolUseResult) ? e.toolUseResult : undefined
  return {
    type: e.type,
    timestamp: e.timestamp,
    isMeta: e.isMeta,
    isSidechain: e.isSidechain,
    message: { content: small },
    ...(r !== undefined && r.agentId !== undefined
      ? { toolUseResult: { agentId: r.agentId, status: r.status, totalTokens: r.totalTokens, totalToolUseCount: r.totalToolUseCount } }
      : r !== undefined && r.status === 'async_launched'
        ? { toolUseResult: { status: r.status, agentId: r.agentId } }
        : {}),
  }
}

/** How many entries hold something the panel shows (typed text or the agent's words). */
export function shownCount(entries: readonly unknown[]): number {
  return itemsFrom(entries).filter(i => i.kind === 'user' || i.kind === 'text').length
}
