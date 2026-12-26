import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { advisorsOf, applyOp, autoLayout, defaultFlow, normalizeFlow, ordered, sharesMemory, stepNumbers, talkLines } from './hooks/flow'

const PANE = {
  plugin: 'agent-flow',
  component: 'Pane',
  requestId: 'agent-flow',
  props: {
    title: 'Agent flow',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock' as 'dock' | 'widget',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const
const WIDGET = { ...PANE, props: { ...PANE.props, placement: 'widget' as const } }

const USAGE = {
  input_tokens: 10,
  output_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

type Pushed = { flow: { nodes: { id: string; model: string; prompt: string }[]; edges: unknown[] }; rev: number }

/**
 * Hooks that stand for the engine beneath the plugin, recording what it was
 * asked. `editorLines` is what the editor's server prints, as JSON values.
 */
function engine(
  on: On,
  options: { stored?: Record<string, unknown>; editorLines?: unknown[]; inbox?: unknown[]; otherHost?: boolean; hostVersion?: number; rustServer?: boolean; staysUp?: boolean } = {},
) {
  const delivered: Record<string, unknown>[] = []
  const quits: string[] = []
  const inbox = [...(options.inbox ?? [])]
  const agents: { name: string; model?: string; prompt: string; disallowedTools?: readonly string[] }[] = []
  const prompts: string[] = []
  const pushes: Pushed[] = []
  const spawns: string[][] = []
  // A chat's workflow is its own and starts empty; these tests start from the example one,
  // unless they store a workflow themselves.
  const { squads: _s, memory: _m, tailorHandoff: _t, extraModels: _e, library: _l, ...ownFlow } = defaultFlow()
  const stored = options.stored ?? {}
  mock.store(on, 'flow' in stored ? stored : { 'flow:this-session': ownFlow, ...stored })
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'agent-flow' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__agent-flow__flow_step' } }))
  on('agent.register', (_, e) => {
    agents.push(e)
    return { value: { agent: `agent-flow:${e.name}` } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.id', () => ({ value: 'this-session' }))
  // Another session already runs the editor's server: this one finds its address.
  if (options.otherHost === true) {
    on('fs.read', () => ({ value: JSON.stringify({ port: 4747, token: 'a'.repeat(48), pid: 1 }) }))
  }
  // The Rust server is built (Windows): it is started instead of the Node one.
  if (options.rustServer === true) on('fs.exists', (_, e) => ({ value: e.path.endsWith('agent-flow-server.exe') }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('model.fork', () => ({ value: { isAnswered: true, text: 'DESIGNED: check the docs.', usage: USAGE } }))
  on('http.fetch', (_, e) => {
    const body = JSON.parse(String(e.init?.body ?? '{}')) as Record<string, unknown>
    const ok = (value: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } })
    // Other sessions check in and are sent runs through the editor's server. The default host
    // is as new as this code (a host with older code is taken over instead of used).
    if (String(e.url).endsWith('/api/hello')) return ok({ ok: true, runs: inbox.splice(0), version: options.hostVersion ?? 1_000 })
    if (String(e.url).endsWith('/api/quit')) {
      quits.push(String(e.url))
      return { value: { status: 204, ok: true, headers: {}, text: '' } }
    }
    if (String(e.url).endsWith('/api/deliver')) {
      delivered.push(body)
      return ok({ ok: true, isLive: true })
    }
    if (body.state !== undefined) pushes.push(body.state as Pushed)
    return { value: { status: 204, ok: true, headers: {}, text: '' } }
  })
  on('process.spawn', async function* (_, e) {
    spawns.push([...e.argv])
    for (const line of [{ type: 'listening', port: 4747 }, ...(options.editorLines ?? [])]) {
      yield { stream: 'stdout' as const, text: `${JSON.stringify(line)}\n` }
    }
    // The server runs on, so this chat keeps hosting the editor.
    if (options.staysUp === true) await new Promise(() => {})
    return { value: { code: 0, signal: null } }
  })
  return { agents, prompts, pushes, spawns, clock, delivered, quits }
}

test('the default workflow is drawn, its subagents registered with their models', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The editor's server is read on its own, after the start.
  await seen.clock.settle()

  const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop' })
  const svg = String((await ui.find({ type: 'Svg' }))?.props.source)
  for (const title of ['Write the code', 'Review the code', 'Fix bugs &amp; test', 'Publish', 'Watch CI']) {
    expect(svg).toContain(title)
  }
  expect(svg).toContain('↺ max 2')
  expect(svg).toContain('if FAIL')
  expect(svg).toContain('if PASS')
  // The core team: eight roles, its CTO leading on opus.
  const core = seen.agents.filter(a => a.name.startsWith('sq-core-team-'))
  expect(core.length).toBe(8)
  expect(core.find(a => a.name === 'sq-core-team-1')?.prompt).toContain('You lead the squad')
  expect(seen.agents.filter(a => !a.name.startsWith('sq-core-team-')).map(a => `${a.name}:${a.model}`).sort()).toEqual([
    'ci:haiku',
    // The example squad's agents, ready for a squad step or for chat.
    'sq-review-squad-1:opus',
    'sq-review-squad-2:sonnet',
    'sq-review-squad-3:haiku',
  ])
  expect(seen.agents.find(a => a.name === 'ci')?.disallowedTools).toContain('Edit')
  await ui.unmount()
})

test('the editor server is started with node and gets the state', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The editor's server is read on its own, after the start.
  await seen.clock.settle()

  expect(seen.spawns[0]?.[0]).toBe('node')
  expect(seen.spawns[0]?.[1]).toMatch(/server[\\/]server\.mjs$/)
  const last = seen.pushes.at(-1)
  expect(last?.flow.nodes.map(n => n.id)).toEqual(['write', 'review', 'fix', 'publish', 'ci'])
})

test('a model list saved before an update gets the current Claude labels', async ($, on) => {
  const seen = engine(on)
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/someone' : undefined }))
  on('fs.read', (_, e) => {
    if (!e.path.endsWith('models-cache.json')) throw new Error('no such file')
    return { value: JSON.stringify([
      { runner: 'claude', value: 'opus', label: 'Opus' },
      { runner: 'claude', value: 'claude-opus-5-5', label: 'Pinned' },
      { runner: 'antigravity', value: 'opus', label: 'Opus' },
    ]) }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const list = (seen.pushes.at(-1) as unknown as { catalogModels: { label: string }[] }).catalogModels
  expect(list.map(m => m.label)).toEqual(['Opus 5.6', 'Pinned', 'Opus'])
})

type AppChat = { cliSessionId: string; priorCliSessionIds?: string[] }

/**
 * The Claude app's records of its chats (a string stands for a file being written), and what each
 * chat's transcript says it was copied from; with `otherHost`, another chat hosts the editor. Returns the files read and the folders listed, in order.
 */
function claudeApp(on: On, records: () => Record<string, AppChat | string>, copies: Record<string, { id: string; via: string }[]>, otherHost = false) {
  const org = 'C:/Local/Claude-Data/claude_x/claude-code-sessions/acct/org'
  const text = (r: AppChat | string) => (typeof r === 'string' ? r : `\uFEFF${JSON.stringify(r)}`)
  const slashed = (p: string) => p.replace(/\\/g, '/')
  const entry = (name: string, kind: 'dir' | 'file', size = 0) => ({ name, kind, size, mtimeMs: 0, isLink: false })
  const folders: Record<string, () => ReturnType<typeof entry>[]> = {
    'C:/Local/Claude-Data': () => [entry('claude_x', 'dir')],
    'C:/Local/Claude-Data/claude_x/claude-code-sessions': () => [entry('acct', 'dir')],
    'C:/Local/Claude-Data/claude_x/claude-code-sessions/acct': () => [entry('org', 'dir'), entry('index.json', 'file')],
    [org]: () => [...Object.entries(records()).map(([name, r]) => entry(`${name}.json`, 'file', text(r).length)), entry('deleted_local_9', 'file')],
    'C:/projects': () => [entry('one', 'dir'), entry('two', 'dir')],
  }
  const transcript = (path: string) => /^C:\/projects\/(\w+)\/([\w-]+)\.jsonl$/.exec(path)
  const copiesAt = (path: string) => {
    const [, folder, id = ''] = transcript(path) ?? []
    return folder === (id === 'this-session' ? 'one' : 'two') ? copies[id] : undefined
  }
  const reads: string[] = []
  const lists: string[] = []
  on('env.get', (_, e) => ({ value: e.name === 'LOCALAPPDATA' ? 'C:\\Local' : undefined }))
  on('session.info', () => ({ value: { transcriptPath: 'C:/projects/one/this-session.jsonl' } as never }))
  on('fs.exists', (_, e) => ({ value: copiesAt(slashed(e.path)) !== undefined }))
  on('fs.list', (_, e) => {
    lists.push(slashed(e.path))
    const folder = folders[slashed(e.path)]
    if (folder === undefined) throw new Error('no such folder')
    return { value: folder() }
  })
  on('fs.read', (_, e) => {
    const path = slashed(e.path)
    if (otherHost && path.endsWith('/server/live.json')) return { value: JSON.stringify({ port: 4747, token: 'a'.repeat(48), pid: 1 }) }
    const record = path.startsWith(`${org}/`) ? records()[path.slice(org.length + 1, -5)] : undefined
    const copied = copiesAt(path)
    if (record === undefined && copied === undefined) throw new Error('no such file')
    reads.push(path)
    return { value: record !== undefined ? text(record) : `${JSON.stringify({ type: 'derived-from', sessions: copied })}\n` }
  })
  return { reads, lists }
}
type Listed = { chats: Record<string, number>; replaced: Record<string, string> }
const ownFlow = () => {
  const { squads: _s, memory: _m, tailorHandoff: _t, extraModels: _e, library: _l, ...own } = defaultFlow()
  return own
}

test('a chat compacted under new ids replaces its older ids, not the chat it was forked from', async ($, on) => {
  const seen = engine(on, { staysUp: true, stored: { 'flow:this-session': ownFlow(), chats: { parent: 9, first: 5, second: 5, cleared: 5, 'this-session': 5 }, replacedChats: { first: 'second', other: 'other-now' } } })
  claudeApp(on, () => ({ local_1: { cliSessionId: 'this-session', priorCliSessionIds: ['first', 'cleared', 'second'] } }), {
    'this-session': [
      { id: 'parent', via: 'compact' },
      { id: 'parent', via: 'fork' },
      { id: 'first', via: 'compact' },
      { id: 'cleared', via: 'clear' },
      { id: 'second', via: 'compact' },
      { id: 'second', via: 'fork' },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  // Noted by the host, then sent to the editor.
  await seen.clock.advance(6_000)

  const last = seen.pushes.at(-1) as unknown as Listed
  expect(last.replaced).toEqual({ first: 'this-session', second: 'this-session', other: 'other-now' })
  // Nothing is deleted: the list only leaves the older ids out.
  expect(Object.keys(last.chats).sort()).toEqual(['cleared', 'first', 'parent', 'second', 'this-session'])
})

test('older ids of chats that are closed or run older code are noted by the chat that hosts the editor', async ($, on) => {
  const seen = engine(on, {
    staysUp: true,
    stored: {
      'flow:this-session': ownFlow(),
      chats: { 'roblox-1': 5, 'roblox-2': 5, 'roblox-now': 5, side: 5, 'pilot-now': 5, 'this-session': 5 },
      // The server keeps saved chats of its own too, so an older id counts wherever it is listed from.
      savedChats: { 'pilot-1': { id: 'pilot-1', claimed: 5 } },
    },
  })
  const { reads } = claudeApp(
    on,
    () => ({
      local_1: { cliSessionId: 'this-session' },
      local_2: { cliSessionId: 'roblox-now', priorCliSessionIds: ['roblox-1', 'saved-by-server', 'roblox-2'] },
      // A side chat forked from it is a chat of its own, and so is one whose id another chat had.
      local_3: { cliSessionId: 'side', priorCliSessionIds: [] },
      local_4: { cliSessionId: 'pilot-now', priorCliSessionIds: ['pilot-1', 'side'] },
    }),
    {
      'roblox-now': [{ id: 'roblox-1', via: 'compact' }, { id: 'saved-by-server', via: 'compact' }, { id: 'roblox-2', via: 'compact' }],
      side: [{ id: 'roblox-1', via: 'compact' }, { id: 'roblox-now', via: 'fork' }],
      'pilot-now': [{ id: 'pilot-1', via: 'resume' }, { id: 'side', via: 'fork' }],
    },
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(6_000)
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({ 'roblox-1': 'roblox-now', 'saved-by-server': 'roblox-now', 'roblox-2': 'roblox-now', 'pilot-1': 'pilot-now' })
  // A record that did not change is read once, and so is a transcript.
  await seen.clock.advance(20_000)
  const looked = reads.filter(p => !p.endsWith('/this-session.jsonl'))
  expect(looked.length).toBe(6)
  expect(new Set(looked).size).toBe(6)
})

test("a compacted chat waits for the Claude app's record to name its new id", async ($, on) => {
  let record: AppChat | string = { cliSessionId: 'first', priorCliSessionIds: [] }
  const seen = engine(on, { staysUp: true, stored: { 'flow:this-session': ownFlow(), chats: { first: 5, 'this-session': 5 } } })
  claudeApp(on, () => ({ local_1: record }), { 'this-session': [{ id: 'first', via: 'compact' }] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({})
  // Read while the app writes it.
  record = '{"cliSessionId":"this-ses'
  await seen.clock.advance(10_000)
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({})
  record = { cliSessionId: 'this-session', priorCliSessionIds: ['first'] }
  await seen.clock.advance(10_000)
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({ first: 'this-session' })
})

test('a chat whose transcript cannot be found is searched for again once a minute', async ($, on) => {
  const copies: Record<string, { id: string; via: string }[]> = { 'this-session': [] }
  const seen = engine(on, { staysUp: true, stored: { 'flow:this-session': ownFlow(), chats: { first: 5, now: 5, 'this-session': 5 } } })
  const { lists } = claudeApp(on, () => ({ local_1: { cliSessionId: 'now', priorCliSessionIds: ['first'] } }), copies)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(20_000)
  expect(lists.filter(p => p === 'C:/projects').length).toBe(1)
  copies.now = [{ id: 'first', via: 'compact' }]
  await seen.clock.advance(60_000)
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({ first: 'now' })
})

test('only the chat that hosts the editor reads the records of the Claude app', async ($, on) => {
  const seen = engine(on, { stored: { chats: { first: 5, 'this-session': 5 } } })
  const { lists } = claudeApp(on, () => ({ local_1: { cliSessionId: 'this-session', priorCliSessionIds: ['first'] } }), { 'this-session': [{ id: 'first', via: 'compact' }] }, true)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(20_000)
  expect(seen.spawns).toEqual([])
  expect(lists.filter(p => p.startsWith('C:/Local'))).toEqual([])
})

test('a chat that goes back to its first id is no longer noted as replaced', async ($, on) => {
  const seen = engine(on, { staysUp: true, stored: { 'flow:this-session': ownFlow(), chats: { later: 5, 'this-session': 5 }, replacedChats: { 'this-session': 'later', other: 'other-now' } } })
  // The first id's transcript names no chat it was copied from.
  claudeApp(on, () => ({ local_1: { cliSessionId: 'this-session', priorCliSessionIds: ['later'] } }), { 'this-session': [] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(6_000)
  expect((seen.pushes.at(-1) as unknown as Listed).replaced).toEqual({ other: 'other-now' })
})

test('a shared setting put back to its default while another chat is shown does not come back', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'view', session: 'other-chat' } },
      { type: 'op', rev: 2, op: { op: 'tailor-handoff', on: false } },
      { type: 'op', rev: 3, op: { op: 'extra-models', models: ['codex:gpt-6-luna'] } },
      { type: 'op', rev: 4, op: { op: 'tailor-handoff', on: true } },
      { type: 'op', rev: 5, op: { op: 'extra-models', models: [] } },
      // The chat that hosts the editor saves its own workflow next.
      { type: 'op', rev: 6, op: { op: 'patch', id: 'write', set: { title: 'Write it' }, chat: 'this-session' } },
      { type: 'op', rev: 7, op: { op: 'view', session: 'this-session' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.settle()

  const last = seen.pushes.at(-1) as unknown as { viewing: string; flow: { nodes: { title: string }[]; tailorHandoff?: boolean; extraModels?: string[] } }
  expect(last.viewing).toBe('this-session')
  expect(last.flow.nodes[0]?.title).toBe('Write it')
  expect(last.flow.tailorHandoff).toBeUndefined()
  expect(last.flow.extraModels).toBeUndefined()
})

test('the terminal gets the workflow as text', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await seen.clock.settle()

  const ui = await $.ui.mount({ ...WIDGET, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(texts).toContain('   ↺ back to "Review the code", at most 2×')
  expect(texts.some(t => t.includes('4. Fix bugs & test · Main agent (after 2 if FAIL)'))).toBe(true)
  await ui.unmount()
})

test('editor ops add a subagent, wire it, set its model and have the main agent design its prompt', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'add', kind: 'subagent', x: 320, y: 400 } },
      { type: 'op', rev: 2, op: { op: 'patch', id: 'subagent', set: { title: 'Security review', model: 'opus' } } },
      { type: 'op', rev: 3, op: { op: 'link', from: 'write', to: 'subagent', kind: 'next' } },
      { type: 'op', rev: 4, op: { op: 'link', from: 'subagent', to: 'fix', kind: 'next' } },
      { type: 'op', rev: 5, op: { op: 'design', id: 'subagent', task: 'Look for injection and leaked secrets.' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The editor's server is read on its own, after the start.
  await seen.clock.settle()

  // The design runs on its own while the editor's other edits go on.
  await seen.clock.settle()
  const agent = seen.agents.filter(a => a.name === 'subagent').at(-1)
  expect(agent?.model).toBe('opus')
  expect(agent?.prompt).toBe('DESIGNED: check the docs.')
  const last = seen.pushes.at(-1)
  expect(last?.rev).toBe(5)
  expect(last?.flow.edges).toContainEqual({ from: 'write', to: 'subagent', kind: 'next', when: '', max: 2, onLimit: 'ask', payload: '', askBack: true })

  // The server's stream has ended: the pane says the editor is gone.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /browser editor/ })).toBeUndefined()
  await ui.unmount()
})

test('a run from the editor submits the steps, their order, loop and gates', async ($, on) => {
  const seen = engine(on, { editorLines: [{ type: 'op', rev: 1, op: { op: 'run', task: 'Add a --verbose flag' } }] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The editor's server is read on its own, after the start.
  await seen.clock.settle()

  const sent = seen.prompts.at(-1) ?? ''
  expect(sent).toContain('Add a --verbose flag')
  expect(sent).toContain('subagent_type "agent-flow:sq-review-squad-1"')
  expect(sent).toContain('go back to step 2 (Review the code)')
  expect(sent).toContain('Comes after: step 2 (Review the code) if it failed or found bugs')
  expect(sent).toContain('when that limit is reached, stop and ask me')
  expect(sent).toContain('ask me for approval')
})

test('a discussion step registers one read-only agent per voice and is run round by round', async ($, on) => {
  const voices = [
    { name: 'Speed', model: 'haiku', role: 'ship the simplest thing now' },
    { name: 'Safety', model: 'opus', role: 'nothing ships without tests' },
    { name: 'Users', model: 'sonnet', role: '' },
  ]
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'add', kind: 'discussion', x: 320, y: 400 } },
      { type: 'op', rev: 2, op: { op: 'patch', id: 'discussion', set: { task: 'Pick the cache design', rounds: 3, participants: voices } } },
      { type: 'op', rev: 3, op: { op: 'link', from: 'write', to: 'discussion', kind: 'next' } },
      { type: 'op', rev: 4, op: { op: 'run', task: 'Speed up the API' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const talk = seen.agents.filter(a => a.name.startsWith('discussion-p'))
  const latest = ['discussion-p1', 'discussion-p2', 'discussion-p3'].map(name => talk.filter(a => a.name === name).at(-1))
  expect(latest.map(a => a?.model)).toEqual(['haiku', 'opus', 'sonnet'])
  expect(latest[1]?.prompt).toContain('nothing ships without tests')
  expect(latest[0]?.prompt).toContain('"Safety", "Users"')
  expect(latest.every(a => a?.disallowedTools?.includes('Edit'))).toBe(true)

  const sent = seen.prompts.at(-1) ?? ''
  expect(sent).toContain('a discussion between 3 agents, up to 3 rounds')
  expect(sent).toContain('Topic: Pick the cache design')
  expect(sent).toContain('subagent_type "agent-flow:discussion-p3"')
  expect(sent).toContain('VERDICT: PASS (a usable decision)')
})

test('a run for other sessions is handed to each with its own main-agent model', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      {
        type: 'op',
        rev: 1,
        op: { op: 'run', task: 'Add a --verbose flag', targets: [{ id: 'other-a', model: 'opus' }, { id: 'other-b', model: '' }] },
      },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  expect(seen.delivered.map(d => `${String(d.to)}:${String(d.model)}`)).toEqual(['other-a:opus', 'other-b:'])
  expect(String(seen.delivered[0]?.text)).toContain('Add a --verbose flag')
  expect(String(seen.delivered[0]?.text)).toContain('subagent_type "agent-flow:sq-review-squad-1"')
  // Not run here: no prompt was submitted in this session.
  expect(seen.prompts.some(p => p.includes('Add a --verbose flag'))).toBe(false)
})

test('a run another session sent is submitted here with the flow it came with', async ($, on) => {
  const flow = { ...defaultFlow(), nodes: defaultFlow().nodes.map(n => (n.id === 'ci' ? { ...n, model: 'opus' } : n)) }
  const seen = engine(on, { otherHost: true, inbox: [{ task: 'Fix the login bug', text: 'RUN: Fix the login bug', model: 'opus', flow }] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  // The session checks in on its timer and takes what waits for it.
  await seen.clock.advance(6_000)

  expect(seen.prompts).toContain('RUN: Fix the login bug')
  expect(seen.agents.filter(a => a.name === 'ci').at(-1)?.model).toBe('opus')
  // The other session hosts the editor: this one starts no server of its own.
  expect(seen.spawns).toEqual([])
})

test('squads are made and edited from the sidebar, and a squad step runs lead, members, then lead', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'squad', action: 'add', set: { name: 'Docs crew' } } },
      // A second core team from the template gets an id of its own.
      { type: 'op', rev: 1, op: { op: 'squad', action: 'add', set: { template: 'core-team' } } },
      { type: 'op', rev: 2, op: { op: 'squad-agent', action: 'patch', squad: 'docs-crew', index: 1, set: { name: 'Writer', model: 'haiku', role: 'Writes the README section.' } } },
      { type: 'op', rev: 3, op: { op: 'squad-agent', action: 'add', squad: 'docs-crew', set: { name: 'Checker', role: 'Runs every example.' } } },
      { type: 'op', rev: 4, op: { op: 'squad-agent', action: 'lead', squad: 'docs-crew', index: 2 } },
      { type: 'op', rev: 5, op: { op: 'add', kind: 'squad', squad: 'docs-crew', x: 640, y: 400 } },
      { type: 'op', rev: 6, op: { op: 'link', from: 'ci', to: 'squad', kind: 'next' } },
      { type: 'op', rev: 7, op: { op: 'run', task: 'Document the --verbose flag' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const latest = (name: string) => seen.agents.filter(a => a.name === name).at(-1)
  expect(latest('sq-docs-crew-2')?.model).toBe('haiku')
  expect(latest('sq-core-team-2-8')?.prompt).toContain('"Release ops" in the "Core team 2" squad')
  expect(latest('sq-docs-crew-3')?.prompt).toContain('You lead the squad')
  expect(latest('sq-docs-crew-2')?.prompt).toContain('led by "Checker"')
  // The new squad's builder may edit; the rest of its agents are read-only by default.
  expect(latest('sq-docs-crew-2')?.disallowedTools).toBeUndefined()
  expect(latest('sq-docs-crew-3')?.disallowedTools).toContain('Edit')

  const sent = seen.prompts.at(-1) ?? ''
  expect(sent).toContain('the "Docs crew" squad: Checker leads 2 members')
  expect(sent).toContain('subagent_type "agent-flow:sq-docs-crew-1"')
  expect(sent).toContain('Spawn Checker with the task')
})

test('the Rust editor server is started where it is built, told where the page lives', async ($, on) => {
  const seen = engine(on, { rustServer: true })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  expect(seen.spawns[0]).toHaveLength(1)
  expect(seen.spawns[0]?.[0]).toMatch(/app[\/]bin[\/]agent-flow-server.exe$/)
  expect(seen.pushes.length).toBeGreaterThan(0)
})

test('a session with newer code takes the editor over from one with older code', async ($, on) => {
  const seen = engine(on, { otherHost: true, hostVersion: 1 })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(6_000)

  expect(seen.quits.length).toBeGreaterThan(0)
  expect(seen.spawns[0]?.[1]).toMatch(/server[\/]server.mjs$/)
})

test('a session leaves the editor to the session that is starting it', async ($, on) => {
  // No server answers yet, and another session said a moment ago that it starts one.
  const seen = engine(on, { stored: { 'editor-host': { by: 'another-session', at: Date.now() } } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  await seen.clock.advance(4_000)

  // Before, each session that missed the server started its own, on the next free port.
  expect(seen.spawns).toHaveLength(0)
})

test('a session starts the editor once the one that was starting it has gone quiet', async ($, on) => {
  const seen = engine(on, { stored: { 'editor-host': { by: 'another-session', at: Date.now() - 60_000 } } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  expect(seen.spawns[0]?.[1]).toMatch(/server[\\/]server\.mjs$/)
})

test('each agent can be given an effort, and so can each session a run goes to', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'patch', id: 'ci', set: { effort: 'high' } } },
      { type: 'op', rev: 2, op: { op: 'squad-agent', action: 'patch', squad: 'review-squad', index: 1, set: { effort: 'enormous' } } },
      { type: 'op', rev: 3, op: { op: 'squad-agent', action: 'patch', squad: 'review-squad', index: 0, set: { effort: 'max' } } },
      { type: 'op', rev: 4, op: { op: 'run', task: 'Add a --verbose flag', targets: [{ id: 'other-a', model: 'opus', effort: 'xhigh' }] } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const latest = (name: string) => seen.agents.filter(a => a.name === name).at(-1) as { effort?: string } | undefined
  expect(latest('ci')?.effort).toBe('high')
  // A level that is none of the five is not kept.
  expect(latest('sq-review-squad-2')?.effort).toBeUndefined()
  expect(latest('sq-review-squad-1')?.effort).toBe('max')
  expect(seen.delivered[0]?.effort).toBe('xhigh')
  expect(String(seen.delivered[0]?.text)).toContain('(haiku, high effort, read-only)')
})

test('shell steps, wire payloads, a draft PR at the loop limit, and a run from a chosen step', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'add', kind: 'shell', x: 160, y: 300 } },
      { type: 'op', rev: 2, op: { op: 'patch', id: 'shell', set: { title: 'Run the tests', command: 'npm test' } } },
      { type: 'op', rev: 3, op: { op: 'link', from: 'write', to: 'shell', kind: 'next' } },
      { type: 'op', rev: 4, op: { op: 'edge', from: 'write', to: 'shell', set: { payload: 'diff' } } },
      { type: 'op', rev: 5, op: { op: 'run', task: 'Add a --verbose flag', from: 'review' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const sent = seen.prompts.at(-1) ?? ''
  expect(sent).toContain('Command: npm test')
  expect(sent).toContain('Its exit code is the verdict: 0 is PASS')
  expect(sent).toMatch(/From step 1, hand it only the git diff/)
  expect(sent).toContain('open a draft pull request')
  // A broken build goes back to be fixed, handed only what failed.
  expect(sent).toContain('handing it only what failed')
  expect(sent).toContain('Start at step 3 (Review the code) [review]')
})

test('agents dragged out of a squad do a step alone, or a few together', async ($, on) => {
  const seen = engine(on, {
    editorLines: [
      { type: 'op', rev: 1, op: { op: 'add', kind: 'squad', squad: 'core-team', members: [2], x: 0, y: 400 } },
      { type: 'op', rev: 2, op: { op: 'add', kind: 'squad', squad: 'core-team', members: [3, 4], x: 300, y: 400 } },
      { type: 'op', rev: 3, op: { op: 'link', from: 'write', to: 'squad', kind: 'next' } },
      { type: 'op', rev: 4, op: { op: 'link', from: 'write', to: 'squad-2', kind: 'next' } },
      { type: 'op', rev: 5, op: { op: 'edge', from: 'write', to: 'squad-2', set: { askBack: false } } },
      { type: 'op', rev: 6, op: { op: 'run', task: 'Add a --verbose flag' } },
    ],
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()

  const sent = seen.prompts.at(-1) ?? ''
  // A wire lets the step after ask back, unless it was switched off.
  const block = (id: string) => sent.split(/\n(?=\d+\. )/).find(b => b.includes(`[${id}]`)) ?? ''
  expect(block('squad')).toContain('Talks with earlier: step 1 (you, the main agent). Its agents get their messages and may ask them questions.')
  expect(block('squad-2')).not.toContain('Talks with')
  // A loop lets them talk too, each time it goes back.
  expect(block('fix')).toContain('Talks with on the loop: step')
  expect(sent).toContain('"Talking between steps" (tailored handoff notes)')
  // One agent: named for it, spawned alone.
  expect(sent).toContain('Worker [squad] — Worker of the "Core team" squad, alone')
  expect(sent).toContain('subagent_type "agent-flow:sq-core-team-3"')
  // Each agent has a fixed name, so later steps and runs resume it with what it knows.
  expect(sent).toContain('name "sq-core-team-3", subagent_type "agent-flow:sq-core-team-3"')
  expect(sent).toContain('"Rules for every run"')
  expect(sent).not.toContain('Native subagents keep their memory for this whole conversation')
  // Members report only to the lead unless the squad turns peer talk on.
  expect(sent).toContain('they do not message each other')
  expect(sent).not.toContain('message each other directly with SendMessage')
  // Two agents: the first chosen leads, since the squad's lead is not among them.
  expect(sent).toContain('Code reviewer + QA tester [squad-2] — 2 agents of the "Core team" squad: Code reviewer leads 1 member')
  expect(sent).toContain('tell Code reviewer it leads this time')
  expect(sent).not.toContain('subagent_type "agent-flow:sq-core-team-1" (opus, high effort, read-only) — Leads the team')
})

test('the progress tool lights up the chart and ends the run', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The editor's server is read on its own, after the start.
  await seen.clock.settle()
  const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop' })

  const ran = await $.tool.call({ tool: 'mcp__agent-flow__flow_step', step: 'review', status: 'running' })
  expect(ran.deny).toBeUndefined()
  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('#F5C542')

  const wrong = await $.tool.call({ tool: 'mcp__agent-flow__flow_step', step: 'nope', status: 'done' })
  expect(wrong.deny).toContain('No step')

  await $.tool.call({ tool: 'mcp__agent-flow__flow_step', status: 'done', note: 'All green' })
  const progress = await ui.findAll({ type: 'Text' })
  expect(progress.some(t => t.text.includes('All green'))).toBe(true)
  await ui.unmount()
})

test('a stored workflow from an earlier session is loaded, an older shape is not', async ($, on) => {
  const seen = engine(on, {
    stored: {
      flow: { everyPrompt: false, nodes: [{ id: 'only', title: 'Only step', kind: 'main' }], edges: [] },
    },
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await seen.clock.settle()
  const ui = await $.ui.mount({ ...WIDGET, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /1\. Only step/ })).toBeDefined()
  await ui.unmount()

  expect(normalizeFlow({ nodes: [{ id: 'x', title: 'X', kind: 'main' }] }).nodes.map(n => n.id)).toEqual(
    defaultFlow().nodes.map(n => n.id),
  )
})

test('the graph keeps next wires acyclic, wires carry conditions, and orders by wires', async () => {
  let flow = defaultFlow()
  // A next wire back from fix to write would close a cycle: dropped.
  flow = applyOp(flow, { op: 'link', from: 'fix', to: 'write', kind: 'next' }).flow
  expect(flow.edges.some(e => e.from === 'fix' && e.to === 'write')).toBe(false)
  // A loop may go anywhere back, beside the loop the step already has.
  flow = applyOp(flow, { op: 'link', from: 'fix', to: 'write', kind: 'loop' }).flow
  expect(flow.edges.filter(e => e.kind === 'loop' && e.from === 'fix').map(e => e.to)).toEqual(['review', 'write'])
  // A wire's condition and limit are edited in place, and clamped.
  flow = applyOp(flow, { op: 'edge', from: 'fix', to: 'write', set: { when: 'the tests fail', max: 99, onLimit: 'stop' } }).flow
  expect(flow.edges.find(e => e.from === 'fix' && e.to === 'write')).toMatchObject({ when: 'the tests fail', max: 10, onLimit: 'stop' })
  // Order follows the wires, not the positions.
  flow = applyOp(flow, { op: 'move', id: 'write', x: 2000, y: 0 }).flow
  expect(ordered(flow).map(n => n.id)).toEqual(['write', 'review', 'publish', 'fix', 'ci'])
  // A step switched off loses its number; the others close up.
  flow = applyOp(flow, { op: 'patch', id: 'review', set: { enabled: false } }).flow
  expect([...stepNumbers(flow).entries()]).toEqual([
    ['write', 1],
    ['publish', 2],
    ['fix', 3],
    ['ci', 4],
  ])
  // Arrange gives each step of the run a column; steps that run side by side stack in theirs.
  const laid = autoLayout(defaultFlow())
  expect(laid.nodes.map(n => [n.id, n.x, n.y])).toEqual([
    ['write', 0, 0],
    ['review', 340, 0],
    ['fix', 680, 312],
    ['publish', 680, 0],
    ['ci', 1020, 0],
  ])
})

test('the pane canvas selects, drags and wires steps', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seen.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.resize({ columns: 100, rows: 20, in: 'canvas' })

  // "Write the code" sits at canvas (0, 0): cell (2, 1) after the default pan.
  const drawn = await ui.findAll({ type: 'Text', in: 'canvas' })
  expect(drawn.some(t => t.text.includes('Write the code'))).toBe(true)
  expect(drawn.some(t => t.text.includes('if FAIL'))).toBe(true)

  await ui.pointer({ type: 'down', x: 6, y: 2, button: 'left', in: 'canvas' })
  await ui.pointer({ type: 'up', x: 6, y: 2, button: 'left', in: 'canvas' })
  expect((await ui.find({ key: 'title:write' }))?.props.value).toBe('Write the code')

  // Drag it four cells right and two down: 40 and 52 canvas pixels.
  await ui.pointer({ type: 'down', x: 6, y: 2, button: 'left', in: 'canvas' })
  await ui.pointer({ type: 'move', x: 10, y: 4, button: 'left', in: 'canvas' })
  await ui.pointer({ type: 'up', x: 10, y: 4, button: 'left', in: 'canvas' })
  const box = await ui.find({ key: 'n-write', in: 'canvas' })
  expect([box?.props.left, box?.props.top]).toEqual([6, 3])
  await ui.unmount()
})

test('memory across chats: off by default, a switch for team members, one for subagents, and one per agent', async () => {
  let flow = applyOp(defaultFlow(), { op: 'add', kind: 'subagent', x: 0, y: 0 }).flow
  const sub = flow.nodes.at(-1)?.id ?? ''
  expect(flow.nodes.at(-1)?.title).toBe('Subagent 1')
  expect(sharesMemory(flow, 'sq-core-team-1')).toBe(false)
  flow = applyOp(flow, { op: 'memory', team: true }).flow
  expect(sharesMemory(flow, 'sq-core-team-1')).toBe(true)
  expect(sharesMemory(flow, sub)).toBe(false)
  flow = applyOp(flow, { op: 'squad-agent', action: 'patch', squad: 'core-team', index: 0, set: { shareMemory: false } }).flow
  expect(sharesMemory(flow, 'sq-core-team-1')).toBe(false)
  expect(sharesMemory(flow, 'sq-core-team-2')).toBe(true)
  flow = applyOp(flow, { op: 'memory', subagents: true }).flow
  expect(sharesMemory(flow, sub)).toBe(true)
  flow = applyOp(flow, { op: 'patch', id: sub, set: { shareMemory: false } }).flow
  expect(sharesMemory(flow, sub)).toBe(false)
  // The switches are kept with the workflow.
  const back = normalizeFlow(JSON.parse(JSON.stringify(flow)))
  expect(back.memory).toEqual({ team: true, subagents: true })
  // Agents' TELL and ASK lines name who they are for.
  expect(talkLines('Done.\nTELL Docs checker: README is stale\n- ASK Worker: which flag?')).toEqual([
    { kind: 'tell', to: 'Docs checker', text: 'README is stale' },
    { kind: 'ask', to: 'Worker', text: 'which flag?' },
  ])
})

test('blocks: merged cards, saved to the sidebar and placed again with their wires', async () => {
  let flow = applyOp(defaultFlow(), { op: 'block', action: 'add', id: '', title: 'Review pair', nodes: ['review', 'fix'] }).flow
  expect(flow.blocks).toEqual([{ id: 'review-pair', title: 'Review pair', nodes: ['review', 'fix'] }])
  flow = applyOp(flow, { op: 'block', action: 'save', id: 'review-pair', title: '', nodes: [] }).flow
  expect(flow.library?.[0]?.nodes.map(n => n.id)).toEqual(['review', 'fix'])
  const placed = applyOp(flow, { op: 'library', action: 'insert', id: 'review-pair', title: '', x: 1000, y: 500 })
  flow = placed.flow
  expect(placed.added).toBe('review-2')
  expect(flow.blocks?.at(-1)?.nodes).toEqual(['review-2', 'fix-2'])
  expect(flow.edges.some(e => e.from === 'review-2' && e.to === 'fix-2')).toBe(true)
  // A card taken out of a block leaves it; deleting a block's cards removes the block.
  flow = applyOp(flow, { op: 'block', action: 'leave', id: 'review-pair', title: '', nodes: ['fix'] }).flow
  expect(flow.blocks?.[0]?.nodes).toEqual(['review'])
  flow = applyOp(flow, { op: 'remove-many', ids: ['review'] }).flow
  expect(flow.blocks?.map(b => b.id)).toEqual(['review-pair-2'])
  expect(normalizeFlow(JSON.parse(JSON.stringify(flow))).library?.length).toBe(1)
})

test('an advisor is not a step: steps wired to it may ask its agents, when the wire says', async () => {
  const made = applyOp(defaultFlow(), { op: 'add', kind: 'advisor', x: 0, y: 900 })
  const id = made.added ?? ''
  let flow = applyOp(made.flow, { op: 'patch', id, set: { participants: [{ name: 'CTO', model: 'opus', role: 'Knows the plan' }] } }).flow
  flow = applyOp(flow, { op: 'link', from: id, to: 'review', kind: 'advise' }).flow
  flow = applyOp(flow, { op: 'edge', from: id, to: 'review', set: { when: 'they are blocked' } }).flow
  // Only advise wires touch it.
  flow = applyOp(flow, { op: 'link', from: 'write', to: id, kind: 'next' }).flow
  expect(flow.edges.filter(e => e.from === id || e.to === id).map(e => e.kind)).toEqual(['advise'])
  expect(ordered(flow).some(n => n.id === id)).toBe(false)
  const review = flow.nodes.find(n => n.id === 'review')
  expect(review && advisorsOf(flow, review).map(a => [a.advisor.id, a.when])).toEqual([[id, 'they are blocked']])
  expect(talkLines('ADVISE CTO: who changed cli.ts?')).toEqual([{ kind: 'ask', to: 'CTO', text: 'who changed cli.ts?' }])
})

test('a subagent joins a squad as a member, or a new squad of its own, its step and wires kept', async () => {
  let flow = applyOp(defaultFlow(), { op: 'add', kind: 'subagent', x: 0, y: 900 }).flow
  const sub = flow.nodes.find(n => n.kind === 'subagent' && n.x === 0 && n.y === 900)
  if (sub === undefined) throw new Error('no subagent')
  flow = applyOp(flow, { op: 'link', from: 'write', to: sub.id, kind: 'next' }).flow
  const squad = flow.squads[0]
  if (squad === undefined) throw new Error('no squad')
  // A whole-squad step of that squad keeps the team it had.
  const whole = applyOp(flow, { op: 'add', kind: 'squad', x: 0, y: 1200 })
  flow = applyOp(whole.flow, { op: 'patch', id: whole.added ?? '', set: { squad: squad.id, members: [] } }).flow
  const was = squad.agents.length
  const joined = applyOp(flow, { op: 'squad-agent', action: 'add', squad: squad.id, index: -1, set: { name: 'Checker', model: 'haiku' }, step: sub.id }).flow
  const step = joined.nodes.find(n => n.id === sub.id)
  expect([step?.kind, step?.squad, step?.members]).toEqual(['squad', squad.id, [was]])
  expect(joined.squads[0]?.agents[was]?.name).toBe('Checker')
  expect(joined.nodes.find(n => n.id === whole.added)?.members).toEqual(squad.agents.map((_, i) => i))
  expect(joined.edges.some(e => e.from === 'write' && e.to === sub.id)).toBe(true)
  // A new squad made for it, with the id the editor asked for.
  const made = applyOp(flow, { op: 'squad', action: 'add', id: '', set: { id: 'checker-team', name: 'Checker team', agents: [{ name: 'Checker', model: 'haiku' }] }, step: sub.id }).flow
  expect(made.squads.at(-1)?.agents.map(a => a.name)).toEqual(['Checker'])
  expect(made.nodes.find(n => n.id === sub.id)?.squad).toBe('checker-team')
  // A full squad takes no one, and the step stays a subagent.
  const full = { ...flow, squads: flow.squads.map((q, i) => (i === 0 ? { ...q, agents: Array.from({ length: 8 }, (_, j) => ({ name: `A${j}`, model: 'sonnet', role: '', readOnly: true, effort: '' as const })) } : q)) }
  const refused = applyOp(full, { op: 'squad-agent', action: 'add', squad: squad.id, index: -1, set: { name: 'Checker' }, step: sub.id }).flow
  expect(refused.nodes.find(n => n.id === sub.id)?.kind).toBe('subagent')
})
