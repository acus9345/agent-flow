import type { AgentRunner, EdgeKind, Flow, FlowBlock, FlowEdge, FlowMessage, FlowNode, FlowTemplate, SavedBlock, FlowRun, LoopLimit, NodeKind, NodeStatus, Participant, Squad, SquadAgent, TraceEntry } from '../types'

export const RUNNERS: readonly { value: AgentRunner; label: string }[] = [
  { value: 'claude', label: 'Claude (built-in)' },
  { value: 'antigravity', label: 'Antigravity (agy)' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'dsh', label: 'dsh (DeepSeek Harness)' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'zcode', label: 'ZCode' },
]

export function runnerOf(value: unknown, fallback?: AgentRunner): AgentRunner | undefined {
  if (value === null || value === '' || value === 'claude') return undefined
  if (value === undefined) return fallback
  const raw = String(value).trim().toLowerCase()
  const norm = raw === 'agy' ? 'antigravity' : raw === 'open-code' || raw === 'open code' ? 'opencode' : raw
  if (norm === 'claude' || norm === '') return undefined
  const hit = RUNNERS.find(r => r.value === norm)
  return hit !== undefined ? hit.value : fallback
}

export function runnerLabel(runner?: AgentRunner): string {
  if (runner === undefined || runner === 'claude') return 'Claude'
  return RUNNERS.find(r => r.value === runner)?.label ?? runner
}

/**
 * The short names follow Claude Code to each family's newest model; the labels say which that is
 * (as of Claude Code 2.1.355). When a model comes out, change it here and in discoverLocalModels
 * (cli/run-local.mjs).
 */
export const MODELS: readonly { value: string; label: string }[] = [
  { value: 'inherit', label: 'Same as main agent' },
  { value: 'opus', label: 'Opus 5.6' },
  { value: 'sonnet', label: 'Sonnet 5.6' },
  { value: 'haiku', label: 'Haiku 5.5' },
  { value: 'fable', label: 'Fable 5.2' },
]

/** How hard an agent thinks; '' leaves it to the model's own default. */
export const EFFORTS: readonly { value: string; label: string }[] = [
  { value: '', label: 'default' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
]

export function effortOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' && EFFORTS.some(e => e.value === value) ? value : fallback
}

/**
 * The mode slider's stops, left to right. Workflow runs the steps as drawn; the others are
 * auto mode, going further on substantive tasks at each stop (and costing more).
 */
export type ModeLevel = 'workflow' | 'auto' | 'thorough' | 'max'
export const MODE_LEVELS: readonly ModeLevel[] = ['workflow', 'auto', 'thorough', 'max']

export function modeLevel(flow: Pick<Flow, 'auto' | 'depth'>): ModeLevel {
  return flow.auto !== true ? 'workflow' : flow.depth ?? 'auto'
}

/** The flow at a mode level: `auto` and `depth` set to match, nothing else changed. */
export function withModeLevel(flow: Flow, level: ModeLevel): Flow {
  const { auto: _a, depth: _d, ...rest } = flow
  if (level === 'workflow') return rest
  return level === 'auto' ? { ...rest, auto: true } : { ...rest, auto: true, depth: level }
}

export const MAX_LOOPS = 10
export const MAX_ROUNDS = 6
export const MAX_PARTICIPANTS = 12
export const MAX_SQUADS = 12
export const MAX_SQUAD_AGENTS = 8

/** The two voices a new discussion starts with. */
export function defaultParticipants(): Participant[] {
  return [
    { name: 'Advocate', model: 'sonnet', role: 'Argue for the strongest version of the proposal and how to make it work.', effort: '' },
    { name: 'Critic', model: 'opus', role: 'Look for the flaws, risks and better alternatives, and say plainly which matter most.', effort: '' },
  ]
}

/**
 * The wire conditions the editor offers, with the short label a wire shows
 * and its color. `when` is what the main agent reads; any other text is a
 * custom condition.
 */
export const WHEN_PRESETS: readonly { when: string; label: string; short: string; color: string }[] = [
  { when: '', label: 'Always', short: '', color: 'rgb(112,112,120)' },
  { when: 'it passed (its report ends with VERDICT: PASS)', label: 'If it passed (VERDICT: PASS)', short: 'if PASS', color: 'rgb(141,179,116)' },
  {
    when: 'it failed or found bugs (its report ends with VERDICT: FAIL)',
    label: 'If it failed or found bugs (VERDICT: FAIL)',
    short: 'if FAIL',
    color: 'rgb(229,99,111)',
  },
  { when: 'the tests fail', label: 'If the tests fail', short: 'tests fail', color: 'rgb(229,99,111)' },
  { when: 'the tests pass', label: 'If the tests pass', short: 'tests pass', color: 'rgb(141,179,116)' },
]
export const CUSTOM_WHEN_COLOR = 'rgb(169,156,248)'
export const LOOP_COLOR = 'rgb(226,176,74)'

export const LIMITS: readonly { value: LoopLimit; label: string }[] = [
  { value: 'ask', label: 'Ask me what to do' },
  { value: 'continue', label: 'Carry on with the next step' },
  { value: 'stop', label: 'Stop the workflow' },
  { value: 'draft-pr', label: 'Open a draft PR with what is left' },
]

/** What a wire hands the next step, besides the task. */
export const PAYLOADS: readonly { value: string; label: string; text: string }[] = [
  { value: '', label: 'Whatever it needs', text: '' },
  { value: 'diff', label: 'Only the git diff', text: 'only the git diff of the change (git diff)' },
  { value: 'failures', label: 'Only what failed', text: 'only what failed: the failing checks, their error output and the lines they point at' },
  { value: 'summary', label: 'A short summary', text: 'a short summary of what the step before did and found, not its whole transcript' },
  { value: 'verdict', label: 'Just the verdict', text: 'just the verdict line (VERDICT: PASS or FAIL) and the blocking issues, nothing else' },
]

/** A wire's payload in words for the run prompt; '' hands on whatever is needed. */
export function payloadText(payload: string): string {
  return PAYLOADS.find(p => p.value === payload)?.text ?? payload
}

/** A wire's short label: the preset's, or the custom text cut short. */
export function whenShort(when: string): string {
  const preset = WHEN_PRESETS.find(p => p.when === when)
  if (preset !== undefined) return preset.short
  return when.length > 22 ? `if ${when.slice(0, 21)}…` : `if ${when}`
}

export function whenColor(when: string): string {
  return WHEN_PRESETS.find(p => p.when === when)?.color ?? CUSTOM_WHEN_COLOR
}

/** A node's footprint on the canvas, as the editor and the mini chart draw it. */
export const NODE_W = 240
export const NODE_H = 104
const COL = 320
const ROW = 130


const CI_PROMPT = `You watch CI for a change that was just pushed or published.

Find the CI run for the latest pushed commit (on GitHub: \`gh run list --limit 5\`, then \`gh run watch <id> --exit-status\`). Wait until it finishes. Do not re-run, cancel or change anything.

If it passes, say so and give the run URL. If it fails, name the failing job and step and quote the most relevant ~30 log lines (\`gh run view <id> --log-failed\`).

End your report with exactly one line: VERDICT: PASS or VERDICT: FAIL.`

function node(fields: Partial<FlowNode> & Pick<FlowNode, 'id' | 'title' | 'kind'>): FlowNode {
  return {
    model: fields.kind === 'subagent' ? 'sonnet' : 'inherit',
    task: '',
    prompt: '',
    enabled: true,
    askFirst: false,
    readOnly: fields.kind === 'subagent',
    x: 0,
    y: 0,
    collapsed: false,
    participants: fields.kind === 'discussion' ? defaultParticipants() : [],
    rounds: 2,
    squad: '',
    effort: '',
    command: '',
    members: [],
    ...fields,
  }
}

function edge(from: string, to: string, kind: EdgeKind, fields: Partial<FlowEdge> = {}): FlowEdge {
  return { from, to, kind, when: '', max: 2, onLimit: 'ask', payload: '', askBack: true, ...fields }
}

export const PASS = WHEN_PRESETS[1]?.when ?? ''
export const FAIL = WHEN_PRESETS[2]?.when ?? ''

/** A wire's condition in words. A shell step writes no report, so its pass and fail are its exit code. */
export function whenWords(when: string, from?: { kind: NodeKind }): string {
  if (from?.kind !== 'shell') return when
  return when === PASS ? 'it passed (exit code 0)' : when === FAIL ? 'it failed (any other exit code than 0)' : when
}

/** The squad a new flow starts with, to show what one is. */
export function exampleSquad(): Squad {
  return {
    id: 'review-squad',
    name: 'Review squad',
    leader: 0,
    agents: [
      { name: 'Lead', model: 'opus', role: 'Plans the review, splits it between the others, and weighs their findings into one verdict.', readOnly: true, effort: '' },
      { name: 'Security', model: 'sonnet', role: 'Looks for injection, leaked secrets, unsafe input handling and permission mistakes.', readOnly: true, effort: '' },
      { name: 'Tests', model: 'haiku', role: 'Checks that the change is tested, runs the tests, and names what is not covered.', readOnly: true, effort: '' },
    ],
  }
}

/**
 * A full product team, one of each role (from a Multica roster: its numbered and
 * "fast" workers are the same role, so the lead runs the one Worker in parallel instead).
 */
export function coreTeam(): Squad {
  const a = (name: string, model: string, role: string, readOnly: boolean, effort = ''): SquadAgent => ({ name, model, role, readOnly, effort })
  return {
    id: 'core-team',
    name: 'Core team',
    leader: 0,
    agents: [
      a('CTO', 'opus', 'Leads the team: turns the task into a plan, decides the technical approach, splits the work between the others (the Worker can take several parts at once), and signs off on the result.', true, 'high'),
      a('Product manager', 'sonnet', 'Turns the task into a short spec: who it is for, what done looks like, acceptance criteria, and what is out of scope.', true),
      a('Worker', 'sonnet', 'Writes and changes the code for the part it is given, with tests, and reports what changed and where.', false),
      a('Code reviewer', 'opus', 'Reviews the changes for bugs, edge cases, security problems and missing tests; blocking issues first, each with file:line and a fix.', true),
      a('QA tester', 'sonnet', 'Tests the change end to end the way a user would: runs the app, tries the main paths and the edge cases, and reports what broke with steps to reproduce.', true),
      a('UI designer', 'sonnet', 'Designs and builds the interface parts: layout, states, spacing and accessibility, matching the look the project already has.', false),
      a('Copy & docs', 'haiku', 'Writes the words: UI copy, error messages, README and changelog entries, short and factual.', false),
      a('Release ops', 'sonnet', 'Ships it: versioning, changelog, commit, push, publish and watching CI, following how this project releases.', false),
    ],
  }
}

/** What the sidebar's + offers: an empty squad, or a ready team. */
export const SQUAD_TEMPLATES: readonly { id: string; label: string; make: () => Squad }[] = [
  { id: 'core-team', label: 'Core team (8 roles)', make: coreTeam },
  { id: 'review-squad', label: 'Review squad', make: exampleSquad },
]

export function defaultFlow(): Flow {
  return {
    everyPrompt: false,
    squads: [exampleSquad(), coreTeam()],
    checkpoint: false,
    nodes: [
      node({
        id: 'write',
        title: 'Write the code',
        kind: 'main',
        task: 'Implement the task. Keep the change focused and add or update tests for new behaviour.',
        x: 0,
        y: 0,
      }),
      node({
        id: 'review',
        title: 'Review the code',
        // The review squad: Lead splits the review between Security and Tests.
        kind: 'squad',
        squad: 'review-squad',
        model: 'sonnet',
        task: 'Review the changed code for bugs, edge cases, security problems and missing tests. Report blocking issues first.',
        x: COL,
        y: 0,
      }),
      node({
        id: 'fix',
        title: 'Fix bugs & test',
        kind: 'main',
        task: 'Fix every blocking issue the review found (and cheap non-blocking ones), then run the tests and linters and fix what fails.',
        x: 2 * COL,
        y: ROW,
      }),
      node({
        id: 'publish',
        title: 'Publish',
        kind: 'main',
        task: 'Commit, push and publish the change the way this project releases.',
        askFirst: true,
        x: 2 * COL,
        y: 0,
      }),
      node({
        id: 'ci',
        title: 'Watch CI',
        kind: 'subagent',
        model: 'haiku',
        task: 'Watch the CI run for the pushed commit until it finishes and report pass or fail, with the failing log lines.',
        prompt: CI_PROMPT,
        x: 3 * COL,
        y: 0,
      }),
    ],
    edges: [
      edge('write', 'review', 'next'),
      edge('review', 'publish', 'next', { when: PASS }),
      edge('review', 'fix', 'next', { when: FAIL }),
      // Past two rounds, stop looping and open a draft PR that lists what is left.
      edge('fix', 'review', 'loop', { max: 2, onLimit: 'draft-pr' }),
      edge('publish', 'ci', 'next'),
      // A broken build goes back to be fixed, with only what failed.
      edge('ci', 'fix', 'loop', { when: FAIL, max: 2, onLimit: 'ask', payload: 'failures' }),
    ],
  }
}

export function emptyRun(): FlowRun {
  return { task: '', isActive: false, current: null, statuses: {}, runs: {}, note: '', started: {}, ended: {}, tokens: {}, trace: {}, checkpoint: '', from: '', messages: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function clampLoops(n: number): number {
  return Math.min(MAX_LOOPS, Math.max(1, Math.round(n)))
}

/** An agent-type-safe id: lowercase letters, digits and hyphens, at most 40. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
}

function uniqueId(flow: Flow, wanted: string): string {
  const base = slug(wanted) || 'step'
  const taken = new Set(flow.nodes.map(n => n.id))
  if (!taken.has(base)) return base
  for (let i = 2; ; i += 1) {
    const id = `${base}-${i}`
    if (!taken.has(id)) return id
  }
}

/**
 * Whether an agent starts with skills already loaded. Off until skills are picked for it: every
 * preloaded skill is read in full on each spawn, and an agent can open a skill itself when it needs one.
 */
export function preloadSkillsOn(a: { preloadSkills?: boolean; skills?: string[] }): boolean {
  return a.preloadSkills ?? (a.skills !== undefined && a.skills.length > 0)
}

/** Validates an optional list of skill names (`null` clears back to undefined = none picked). */
function skillsFrom(raw: unknown, fallback?: string[]): string[] | undefined {
  if (raw === null) return undefined
  if (raw === undefined) return fallback
  if (!Array.isArray(raw)) return fallback
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= 200) break
    if (typeof item !== 'string') continue
    const name = item.trim().slice(0, 120)
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/** The fields a node may be given from outside (the editor), each checked. */
function participantsFrom(raw: unknown, fallback: Participant[]): Participant[] {
  if (!Array.isArray(raw)) return fallback
  return raw
    .filter(isRecord)
    .slice(0, MAX_PARTICIPANTS)
    .map((p, i) => {
      const skills = skillsFrom(p.skills)
      const runner = runnerOf(p.runner)
      return {
        name: str(p.name, '').trim().slice(0, 40) || `Agent ${i + 1}`,
        model: str(p.model, 'sonnet').slice(0, 80) || 'sonnet',
        role: str(p.role, '').slice(0, 2000),
        effort: effortOf(p.effort),
        ...(typeof p.preloadSkills === 'boolean' ? { preloadSkills: p.preloadSkills } : {}),
        ...(skills !== undefined ? { skills } : {}),
        ...(runner !== undefined ? { runner } : {}),
      }
    })
}

function squadAgentFrom(raw: unknown, i: number, base?: SquadAgent): SquadAgent | undefined {
  if (!isRecord(raw)) return base
  const preloadSkills = raw.preloadSkills === null ? undefined : typeof raw.preloadSkills === 'boolean' ? raw.preloadSkills : base?.preloadSkills
  const skills = skillsFrom(raw.skills, base?.skills)
  const runner = runnerOf(raw.runner, base?.runner)
  return {
    name: str(raw.name, base?.name ?? '').trim().slice(0, 40) || base?.name || `Agent ${i + 1}`,
    model: str(raw.model, base?.model ?? 'sonnet').slice(0, 80) || 'sonnet',
    role: str(raw.role, base?.role ?? '').slice(0, 2000),
    readOnly: bool(raw.readOnly, base?.readOnly ?? true),
    effort: effortOf(raw.effort, base?.effort ?? ''),
    ...(bool(raw.shareMemory, base?.shareMemory ?? true) ? {} : { shareMemory: false }),
    ...(preloadSkills !== undefined ? { preloadSkills } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(runner !== undefined ? { runner } : {}),
  }
}

/** A squad as the editor or the store gives it, each field checked. */
function squadFrom(raw: unknown, base: Squad): Squad {
  if (!isRecord(raw)) return base
  const agents = Array.isArray(raw.agents)
    ? raw.agents
        .slice(0, MAX_SQUAD_AGENTS)
        .map((a, i) => squadAgentFrom(a, i, base.agents[i]))
        .filter((a): a is SquadAgent => a !== undefined)
    : base.agents
  const leader = Math.round(num(raw.leader, base.leader))
  const peerTalk = typeof raw.peerTalk === 'boolean' ? raw.peerTalk : base.peerTalk === true
  return {
    id: base.id,
    name: str(raw.name, base.name).trim().slice(0, 60) || base.name,
    agents,
    leader: agents.length === 0 ? 0 : Math.min(agents.length - 1, Math.max(0, leader)),
    ...(peerTalk ? { peerTalk: true } : {}),
  }
}

function squadsFrom(raw: unknown): Squad[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const squads: Squad[] = []
  for (const item of raw.slice(0, MAX_SQUADS)) {
    if (!isRecord(item)) continue
    const id = slug(str(item.id, ''))
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    squads.push(squadFrom(item, { id, name: id, agents: [], leader: 0 }))
  }
  return squads
}

export function nodeFields(raw: Record<string, unknown>, base: FlowNode): FlowNode {
  const kind: NodeKind =
    raw.kind === 'subagent' || raw.kind === 'main' || raw.kind === 'discussion' || raw.kind === 'squad' || raw.kind === 'shell' || raw.kind === 'advisor' || raw.kind === 'report' ? raw.kind : base.kind
  // Turning a step into a discussion gives it two voices to start from.
  const participants = participantsFrom(
    raw.participants,
    kind === 'discussion' && base.participants.length === 0 ? defaultParticipants() : base.participants,
  )
  const preloadSkills = raw.preloadSkills === null ? undefined : typeof raw.preloadSkills === 'boolean' ? raw.preloadSkills : base.preloadSkills
  const skills = skillsFrom(raw.skills, base.skills)
  const runner = runnerOf(raw.runner, base.runner)
  const { preloadSkills: _oldPre, skills: _oldSk, runner: _oldRun, ...baseRest } = base
  return {
    ...baseRest,
    kind,
    title: str(raw.title, base.title).slice(0, 80) || base.title,
    model: str(raw.model, base.model).slice(0, 80) || base.model,
    task: str(raw.task, base.task).slice(0, 4000),
    prompt: str(raw.prompt, base.prompt).slice(0, 20000),
    enabled: bool(raw.enabled, base.enabled),
    askFirst: bool(raw.askFirst, base.askFirst),
    readOnly: bool(raw.readOnly, base.readOnly),
    x: Math.round(num(raw.x, base.x)),
    y: Math.round(num(raw.y, base.y)),
    collapsed: bool(raw.collapsed, base.collapsed),
    participants,
    rounds: Math.min(MAX_ROUNDS, Math.max(1, Math.round(num(raw.rounds, base.rounds)))),
    squad: slug(str(raw.squad, base.squad)),
    effort: effortOf(raw.effort, base.effort),
    command: str(raw.command, base.command).slice(0, 2000),
    members: membersFrom(raw.members, base.members),
    ...(raw.shareMemory !== undefined || base.shareMemory !== undefined ? { shareMemory: bool(raw.shareMemory, base.shareMemory ?? true) } : {}),
    ...(preloadSkills !== undefined ? { preloadSkills } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(runner !== undefined ? { runner } : {}),
  }
}

/** A squad step's chosen agents: places in the squad's list, each once, in order. */
function membersFrom(raw: unknown, fallback: number[]): number[] {
  if (!Array.isArray(raw)) return fallback
  const picked = raw.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < MAX_SQUAD_AGENTS)
  return [...new Set(picked)].slice(0, MAX_SQUAD_AGENTS)
}

/** The agents of the squad that do a squad step, by place: its chosen ones, else all. */
export function teamOf(q: Squad, n: FlowNode): number[] {
  const chosen = n.members.filter(i => i < q.agents.length)
  return chosen.length > 0 ? chosen : q.agents.map((_, i) => i)
}

/** Per-agent ask conditions on an advise wire, each checked. */
function whenByAgentFrom(raw: unknown, fallback?: Record<string, string>): Record<string, string> | undefined {
  if (raw === undefined) return fallback
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_PARTICIPANTS) break
    const name = k.trim().slice(0, 40)
    if (name === '' || typeof v !== 'string') continue
    out[name] = v.trim().slice(0, 300)
    count += 1
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** The fields a wire may be given from outside, each checked. */
export function edgeFields(raw: Record<string, unknown>, base: FlowEdge): FlowEdge {
  const limit = LIMITS.find(l => l.value === raw.onLimit)?.value
  const whenByAgent = whenByAgentFrom(raw.whenByAgent, base.whenByAgent)
  const { whenByAgent: _old, ...rest } = base
  return {
    ...rest,
    when: str(raw.when, base.when).trim().slice(0, 300),
    max: clampLoops(num(raw.max, base.max)),
    onLimit: limit ?? base.onLimit,
    payload: str(raw.payload, base.payload).trim().slice(0, 300),
    askBack: bool(raw.askBack, base.askBack),
    ...(whenByAgent !== undefined ? { whenByAgent } : {}),
  }
}

/**
 * Keeps the edges a graph can run: both ends present, one wire per pair of
 * steps, and no `next` wire that closes a cycle (that is what loop wires are for).
 */
function cleanEdges(nodes: readonly FlowNode[], edges: readonly FlowEdge[]): FlowEdge[] {
  const ids = new Set(nodes.map(n => n.id))
  const kindOf = new Map(nodes.map(n => [n.id, n.kind]))
  const kept: FlowEdge[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    // One wire per pair of steps: a next and a loop between the same two would contradict.
    const key = `${e.from}>${e.to}`
    if (!ids.has(e.from) || !ids.has(e.to) || seen.has(key)) continue
    if (e.kind === 'next' && (e.from === e.to || reaches(kept, e.to, e.from))) continue
    // Advisors and report cards are not steps: only advise/report wires touch them.
    const from = kindOf.get(e.from), to = kindOf.get(e.to)
    if (e.kind === 'advise') {
      if (from !== 'advisor' || to === 'advisor' || to === 'report' || to === 'shell') continue
    } else if (e.kind === 'report') {
      if (from !== 'report' || to === 'advisor' || to === 'report') continue
    } else if (from === 'advisor' || to === 'advisor' || from === 'report' || to === 'report') {
      continue
    }
    seen.add(key)
    kept.push({ ...e })
  }
  return kept
}

/** Whether `next` wires lead from `start` to `goal`. */
function reaches(edges: readonly FlowEdge[], start: string, goal: string): boolean {
  const stack = [start]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const at = stack.pop() as string
    if (at === goal) return true
    if (seen.has(at)) continue
    seen.add(at)
    for (const e of edges) if (e.kind === 'next' && e.from === at) stack.push(e.to)
  }
  return false
}

/** Reads a stored flow, filling in what an older version did not keep; a value that is no flow is the default. */
export function normalizeFlow(stored: unknown): Flow {
  if (!isRecord(stored) || !Array.isArray(stored.nodes) || !Array.isArray(stored.edges)) {
    return defaultFlow()
  }
  // A flow from before wires carried conditions kept its loop on the node: start from the new default.
  if (stored.nodes.some(n => isRecord(n) && 'loopMax' in n)) return defaultFlow()
  const nodes: FlowNode[] = []
  const seen = new Set<string>()
  for (const raw of stored.nodes) {
    if (!isRecord(raw)) continue
    const id = slug(str(raw.id, ''))
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const kind: NodeKind = raw.kind === 'subagent' || raw.kind === 'discussion' || raw.kind === 'squad' || raw.kind === 'shell' || raw.kind === 'advisor' || raw.kind === 'report' ? raw.kind : 'main'
    nodes.push(nodeFields(raw, node({ id, title: id, kind })))
  }
  const edges: FlowEdge[] = []
  for (const raw of stored.edges) {
    if (!isRecord(raw)) continue
    const kind: EdgeKind = raw.kind === 'loop' ? 'loop' : raw.kind === 'advise' ? 'advise' : raw.kind === 'report' ? 'report' : 'next'
    edges.push(edgeFields(raw, edge(slug(str(raw.from, '')), slug(str(raw.to, '')), kind)))
  }
  // A flow kept before squads came has none: it gets the example one to start from.
  const squads = Array.isArray(stored.squads) ? squadsFrom(stored.squads) : [exampleSquad()]
  const blocks = cleanBlocks(nodes, blocksFrom(stored.blocks))
  const library = libraryFrom(stored.library)
  const templates = templatesFrom(stored.templates)
  const extraModels = Array.isArray(stored.extraModels)
    ? [...new Set(stored.extraModels.filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 120)).filter(Boolean))].slice(0, 64)
    : []
  const disabledModels = Array.isArray(stored.disabledModels)
    ? [...new Set(stored.disabledModels.filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 120)).filter(Boolean))].slice(0, 64)
    : []
  return {
    nodes,
    edges: cleanEdges(nodes, edges),
    everyPrompt: bool(stored.everyPrompt, false),
    squads,
    checkpoint: bool(stored.checkpoint, false),
    ...(bool(stored.auto, false) ? { auto: true } : {}),
    ...(bool(stored.auto, false) && (stored.depth === 'thorough' || stored.depth === 'max') ? { depth: stored.depth } : {}),
    ...(stored.tailorHandoff === false ? { tailorHandoff: false } : {}),
    ...(extraModels.length > 0 ? { extraModels } : {}),
    ...(disabledModels.length > 0 ? { disabledModels } : {}),
    ...memoryFrom(stored.memory),
    ...(blocks.length > 0 ? { blocks } : {}),
    ...(library.length > 0 ? { library } : {}),
    ...(templates.length > 0 ? { templates } : {}),
  }
}

// ------------------------------------------------------ shared by every chat

/** What every chat shares: squads, saved blocks and templates, and a few settings. A setting at its default is left out. */
export function sharedPart(f: Flow) {
  return {
    squads: f.squads,
    ...(f.memory !== undefined ? { memory: f.memory } : {}),
    ...(f.tailorHandoff === false ? { tailorHandoff: false } : {}),
    ...(f.extraModels?.length ? { extraModels: f.extraModels } : {}),
    ...(f.library !== undefined ? { library: f.library } : {}),
    ...(f.templates !== undefined ? { templates: f.templates } : {}),
  }
}

/** What belongs to one chat: its steps, wires, mode and the rest that sharedPart leaves. */
export function ownPart<T extends object>(f: T) {
  const { squads: _squads, memory: _memory, tailorHandoff: _tailor, extraModels: _extra, library: _library, templates: _templates, ...own } = f as T & Partial<Flow>
  return own
}

/** A chat's flow as stored: its own part with the shared one. */
export function joinShared(own: Record<string, unknown>, shared: Record<string, unknown>): Flow {
  return normalizeFlow({
    ...own,
    squads: shared.squads,
    memory: shared.memory,
    tailorHandoff: shared.tailorHandoff,
    extraModels: shared.extraModels,
    library: shared.library,
    templates: shared.templates,
  })
}

// ------------------------------------------------------------------ blocks

export const MAX_LIBRARY = 24

function blocksFrom(raw: unknown): FlowBlock[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isRecord).map(b => ({
    id: slug(str(b.id, '')) || 'block',
    title: str(b.title, '').trim().slice(0, 60) || 'Block',
    nodes: Array.isArray(b.nodes) ? b.nodes.filter((x): x is string => typeof x === 'string') : [],
  }))
}

/** Blocks hold only cards that exist, each card in one block at most; an empty block goes. */
function cleanBlocks(nodes: readonly FlowNode[], blocks: readonly FlowBlock[]): FlowBlock[] {
  const ids = new Set(nodes.map(n => n.id))
  const taken = new Set<string>()
  const seenIds = new Set<string>()
  const out: FlowBlock[] = []
  for (const b of blocks) {
    if (seenIds.has(b.id)) continue
    const kept = b.nodes.filter(id => ids.has(id) && !taken.has(id))
    for (const id of kept) taken.add(id)
    if (kept.length === 0) continue
    seenIds.add(b.id)
    out.push({ ...b, nodes: kept })
  }
  return out
}

function libraryFrom(raw: unknown): SavedBlock[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRecord)
    .slice(0, MAX_LIBRARY)
    .map(b => {
      const nodes: FlowNode[] = (Array.isArray(b.nodes) ? b.nodes : []).filter(isRecord).map(n => {
        const kind = (['main', 'subagent', 'discussion', 'squad', 'shell', 'advisor', 'report'] as const).find(k => k === n.kind) ?? 'main'
        return nodeFields(n, node({ id: slug(str(n.id, '')) || 'step', title: str(n.title, 'Step'), kind }))
      })
      const edges: FlowEdge[] = (Array.isArray(b.edges) ? b.edges : []).filter(isRecord).map(e => {
        const kind: EdgeKind = e.kind === 'loop' ? 'loop' : e.kind === 'advise' ? 'advise' : e.kind === 'report' ? 'report' : 'next'
        return edgeFields(e, edge(slug(str(e.from, '')), slug(str(e.to, '')), kind))
      })
      return { id: slug(str(b.id, '')) || 'saved', title: str(b.title, '').trim().slice(0, 60) || 'Block', nodes, edges: cleanEdges(nodes, edges) }
    })
    .filter(b => b.nodes.length > 0)
}

// --------------------------------------------------------------- templates

export const MAX_TEMPLATES = 24

const REVIEW_PROMPT = `Review the changed code (git diff) for bugs, edge cases, security problems and missing tests. Do not change any files.

Then check test coverage: list every requirement and test area the task or its spec names, with the test that covers each. One with no test that would fail if it broke is a blocking issue; passing tests alone do not show this. Only note it as minor when the project has no tests or the change is not something a test can check, such as wording or styling.

Where timing, faults or recovery matter, look for work that gets stuck as well as wrong results: for each takeover, retry, timeout and restart, ask what was half done and who finishes it if no new request arrives. Run the tests' own scenarios over many seeds when you can; one passing seed is not evidence.

List blocking issues first, each with file:line and a fix; then minor ones.

When the code can be compared with a reference program or a simple model, do that before reading it line by line: run generated cases for every area the spec names, with input that must be refused, commands in unusual order and the largest sizes, and list the areas that fail or have no such cases first.

When you are asked to review a fix, check only the fix, the issues it answers and the code that calls what it changed. Say if it needs a full review again.

End your report with exactly one line: VERDICT: PASS (no blocking issues) or VERDICT: FAIL.`

const HUNT_TASK = `Find what the build's own tests missed. Spawn fresh hunter subagents in one message: one per area the spec names, with the small ones grouped so each hunter has about the same to check (3 to 6 hunters). When the reference can be run, it judges every case, so a mid-tier model is enough for them; without one, use the strongest. Give each only the spec, its area, the reference to compare with, how to run the product, and a scratch folder of its own outside the project: not your tests or notes, because fresh eyes are the point. Tell them to load the hard-tests skill, write many new cases for their area (every feature the spec lists there, mixed with the others, input that must be refused, the largest sizes; not hostile objects such as proxies or throwing getters unless the spec names them), run them on both, use the reference only by running it, never by reading its source, compare the output exactly, error types and messages included, change no project files, run one test process at a time with a time limit and a memory cap (for Node, \`--max-old-space-size=2048\`) and stop every process they start, since many hunters at once can use up the machine's memory, and report each difference as a minimal repro with the expected and actual output, grouped by cause. Ask for about 1,000 cases each, made by generators in the script rather than typed one by one, and tell them to think in code: each case they think of goes into the script they run, not into a long plan in their head, and every reply stays short (a reply that runs past the model's output limit is thrown away, often after many minutes). Each hunter saves its comparison script in its scratch folder and names it in its report.
Then fix every difference yourself, biggest cause first, from the spec and the reference's output, copying none of its code or internal names, remembered ones included: add each repro to the test suite, widen your generators so they would find that family of bugs, and rerun the whole suite. Then rerun every hunter's saved script yourself: that checks the fixes without new agents. Hunt a second round only in areas whose scripts still fail, or where the first round found several separate causes in input that a user or a test suite would plausibly write: resume those hunters with SendMessage (a one-shot runner starts them again with the causes already fixed) to rerun their cases, then look where they have not yet. When it found only rare corners, fix them and stop. At most 2 rounds. Report what each round found and what is still known to be wrong.`

/**
 * Whole workflows to start a task from. Auto mode picks the one whose `use` fits the
 * task and adapts it; the person can load one from the sidebar. Steps only use the
 * main agent and subagents, so they work without any particular squad.
 */
export function builtInTemplates(): FlowTemplate[] {
  // No command yet: auto mode sets it, and otherwise the run finds the project's own (stepLines in prompts.ts).
  const verify = () => node({ id: 'verify', title: 'Run the checks', kind: 'shell', task: "Run the project's tests, linters and type-check." })
  const review = () => node({ id: 'review', title: 'Review the diff', kind: 'subagent', model: 'opus', effort: 'high', task: 'Given the task and its spec, review the diff for bugs, edge cases and security problems, and check that every requirement has a test.', prompt: REVIEW_PROMPT })
  const t = (id: string, title: string, use: string, nodes: FlowNode[], edges: FlowEdge[]): FlowTemplate => ({ id, title, use, nodes, edges, builtIn: true })
  return [
    t('small-change', 'One agent', 'The default: any fix, feature or small project one agent can finish in a session, even across several files or modules.', [
      node({ id: 'do', title: 'Do it and check it', kind: 'main', task: 'Do the whole task, with a test for each requirement a test can check. Run the checks until they pass, then read the result once against the task and fix what is missing. Report what changed and how it was verified.' }),
    ], []),
    t('bug-fix', 'Bug fix', 'A bug whose cause is unclear or that came back after a fix. A bug with a clear report needs only one agent.', [
      node({ id: 'reproduce', title: 'Reproduce & find the cause', kind: 'main', task: 'Reproduce the bug: find the failing case, add a test that fails because of it, and name the root cause with file:line.' }),
      node({ id: 'fix', title: 'Fix the root cause', kind: 'main', task: 'Fix the root cause, not the symptom. Keep the change small and make the new test pass.' }),
      verify(),
      review(),
    ], [
      edge('reproduce', 'fix', 'next'),
      edge('fix', 'verify', 'next', { payload: 'diff' }),
      edge('verify', 'review', 'next', { when: PASS, payload: 'diff' }),
      edge('verify', 'fix', 'loop', { when: FAIL, max: 2, onLimit: 'ask', payload: 'failures' }),
      edge('review', 'fix', 'loop', { when: FAIL, max: 2, onLimit: 'ask', payload: 'failures' }),
    ]),
    t('feature', 'Build and review', 'Work where a mistake would be costly and hard to show with a test, such as concurrency, data loss, security or a migration: one agent builds, another reviews.', [
      node({ id: 'build', title: 'Build it', kind: 'main', task: 'Read the relevant code and settle the approach and the acceptance criteria, then build it with a test for each criterion and each area the task names. Run anything with timing, faults or generated input over hundreds of seeds, and check that it recovers by itself once the faults stop, with no new request. List which test covers what.' }),
      verify(),
      review(),
      node({ id: 'fix', title: 'Fix what failed', kind: 'main', task: 'Fix every blocking issue the checks or the review found, then rerun the checks.' }),
    ], [
      edge('build', 'verify', 'next', { payload: 'diff' }),
      edge('verify', 'review', 'next', { when: PASS, payload: 'diff' }),
      edge('verify', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('review', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('fix', 'verify', 'loop', { max: 2, onLimit: 'ask', payload: 'diff' }),
    ]),
    t('build-and-hunt', 'Build, then hunt', 'Building something that must behave exactly like an existing program, language or standard (an interpreter, a parser, a regex or query engine, a file format, an emulator) when quality matters more than cost: one agent builds it, then fresh hunters, one per area of the spec, compare it with the reference and the builder fixes what they find.', [
      node({ id: 'build', title: 'Build it', kind: 'main', task: 'Load the hard-tests skill, then build the whole thing from the spec. As soon as the first version runs, write a harness that compares it with the reference on seeded cases for every area the spec names, and fix until it runs clean. Keep the test suite green.' }),
      node({ id: 'hunt', title: 'Hunt and fix', kind: 'main', task: HUNT_TASK }),
    ], [
      edge('build', 'hunt', 'next'),
    ]),
    t('parallel-feature', 'Feature in parallel parts', 'Work too big for one agent to hold: separate modules that would each fill a session of their own.', [
      node({ id: 'plan', title: 'Plan the parts', kind: 'main', task: 'Split the work into 2–3 parts that can each be built and tested without the others, each with its own files, interface and requirements. When the spec already sets the modules and their interfaces, just assign them and start the builders: no written plan. Keep shared files and whatever joins the parts for yourself.' }),
      node({ id: 'part-a', title: 'Build part A', kind: 'subagent', model: 'inherit', readOnly: false, task: 'Build the part you are given, in its own files only, with a test for each of its requirements. Report the interface and which test covers what.' }),
      node({ id: 'part-b', title: 'Build part B', kind: 'subagent', model: 'inherit', readOnly: false, task: 'Build the part you are given, in its own files only, with a test for each of its requirements. Report the interface and which test covers what.' }),
      node({ id: 'join', title: 'Join the parts', kind: 'main', task: 'Write the shared files that join the parts and tests for how they work together. Start on them while the parts are being built when their interfaces are set, then check each part against its requirements. When a reference program or a simple model can give the right answers, compare every area the spec names against it on generated cases, and fix what differs, before the review.' }),
      verify(),
      review(),
      node({ id: 'fix', title: 'Fix what failed', kind: 'main', task: 'Fix every blocking issue the checks or the review found, then rerun the checks.' }),
    ], [
      edge('plan', 'part-a', 'next'),
      edge('plan', 'part-b', 'next'),
      edge('part-a', 'join', 'next', { payload: 'summary' }),
      edge('part-b', 'join', 'next', { payload: 'summary' }),
      edge('join', 'verify', 'next', { payload: 'diff' }),
      edge('verify', 'review', 'next', { when: PASS, payload: 'diff' }),
      edge('verify', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('review', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('fix', 'verify', 'loop', { max: 2, onLimit: 'ask', payload: 'diff' }),
    ]),
    t('ui-change', 'UI change', 'Interface work: a new screen or component, layout, styling, or interaction changes to check by using the app.', [
      node({ id: 'build', title: 'Build the UI', kind: 'main', task: "Make the interface change, matching the project's existing look. Cover the empty, loading and error states and keyboard use." }),
      node({ id: 'try', title: 'Use it like a user', kind: 'subagent', model: 'sonnet', task: 'Open the app and use the changed screen: the main path, edge cases, a narrow window and the keyboard. Report what broke with steps to reproduce, and end with VERDICT: PASS or VERDICT: FAIL.' }),
      node({ id: 'fix', title: 'Fix what broke', kind: 'main', task: 'Fix what the user test found, then check those paths again yourself.' }),
    ], [
      edge('build', 'try', 'next'),
      edge('try', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('fix', 'try', 'loop', { max: 2, onLimit: 'ask' }),
    ]),
    t('research', 'Research', 'A question to answer or options to compare, with no code change; the parts can be looked into in parallel.', [
      node({ id: 'split', title: 'Split the question', kind: 'main', task: 'Split the question into 2–3 independent parts (separate sources, files or questions) and give one to each researcher.' }),
      node({ id: 'part-a', title: 'Research part A', kind: 'subagent', model: 'sonnet', task: 'Look into the part of the question you are given. Report findings with their sources (file paths or URLs) and how sure you are.' }),
      node({ id: 'part-b', title: 'Research part B', kind: 'subagent', model: 'sonnet', task: 'Look into the part of the question you are given. Report findings with their sources (file paths or URLs) and how sure you are.' }),
      node({ id: 'answer', title: 'Check & answer', kind: 'main', task: 'Check the findings against each other and their sources, then answer the question and say what is still unsure.' }),
    ], [
      edge('split', 'part-a', 'next'),
      edge('split', 'part-b', 'next'),
      edge('part-a', 'answer', 'next', { payload: 'summary' }),
      edge('part-b', 'answer', 'next', { payload: 'summary' }),
    ]),
    t('release', 'Release', 'A finished change to ship: version, changelog, commit, push, publish and watch CI.', [
      node({ id: 'prep', title: 'Prepare the release', kind: 'main', task: 'Run the tests, bump the version and write the changelog entry the way this project does.' }),
      node({ id: 'publish', title: 'Publish', kind: 'main', task: 'Commit, push, tag and publish the way this project releases.', askFirst: true }),
      node({ id: 'ci', title: 'Watch CI', kind: 'subagent', model: 'haiku', task: 'Watch the CI run for the pushed commit until it finishes and report pass or fail, with the failing log lines.', prompt: CI_PROMPT }),
      node({ id: 'fix', title: 'Fix CI', kind: 'main', task: 'Fix what failed in CI and push the fix.' }),
    ], [
      edge('prep', 'publish', 'next'),
      edge('publish', 'ci', 'next'),
      edge('ci', 'fix', 'next', { when: FAIL, payload: 'failures' }),
      edge('fix', 'ci', 'loop', { max: 2, onLimit: 'ask' }),
    ]),
  ]
}

function templatesFrom(raw: unknown): FlowTemplate[] {
  if (!Array.isArray(raw)) return []
  const out: FlowTemplate[] = []
  for (const t of raw.filter(isRecord).slice(0, MAX_TEMPLATES)) {
    const shape = normalizeFlow({ nodes: Array.isArray(t.nodes) ? t.nodes : [], edges: Array.isArray(t.edges) ? t.edges : [], blocks: t.blocks, squads: [] })
    if (shape.nodes.length === 0) continue
    const id = slug(str(t.id, '')) || 'template'
    if (out.some(x => x.id === id)) continue
    out.push({
      id,
      title: str(t.title, '').trim().slice(0, 60) || 'Template',
      use: str(t.use, '').trim().slice(0, 300),
      nodes: shape.nodes,
      edges: shape.edges,
      ...(shape.blocks?.length ? { blocks: shape.blocks } : {}),
    })
  }
  return out
}

/** Every template: the person's saved ones first (one may replace a built-in of the same id), then the built-in ones. */
export function allTemplates(flow: Flow): FlowTemplate[] {
  const own = flow.templates ?? []
  return [...own, ...builtInTemplates().filter(b => !own.some(t => t.id === b.id))]
}

/** A template's steps and wires, as little as the editor needs to draw it. */
export interface TemplateShape {
  nodes: { id: string; title: string; kind: string }[]
  edges: { from: string; to: string; kind: string; when: string }[]
}

/** What the editor and the prompt show of each template. */
export function templateList(flow: Flow): { id: string; title: string; use: string; steps: number; builtIn: boolean; shape: TemplateShape }[] {
  return allTemplates(flow).map(t => ({
    id: t.id,
    title: t.title,
    use: t.use,
    steps: t.nodes.filter(n => n.kind !== 'advisor' && n.kind !== 'report').length,
    builtIn: t.builtIn === true,
    shape: {
      nodes: t.nodes.map(n => ({ id: n.id, title: n.title, kind: n.kind })),
      edges: t.edges.map(e => ({ from: e.from, to: e.to, kind: e.kind, when: e.when ?? '' })),
    },
  }))
}

/** Loads a template as the chart (the squads and settings stay), saves the chart as one, or edits or removes a saved one. */
function templateOp(flow: Flow, op: Extract<FlowOp, { op: 'template' }>): Flow {
  const own = flow.templates ?? []
  const withTemplates = (list: FlowTemplate[]): Flow => {
    const { templates: _old, ...rest } = flow
    return list.length > 0 ? { ...rest, templates: list } : rest
  }
  switch (op.action) {
    case 'apply': {
      const t = allTemplates(flow).find(x => x.id === op.id)
      if (t === undefined) return flow
      const { blocks: _old, ...rest } = flow
      const nodes = t.nodes.map(n => ({ ...n, participants: n.participants.map(p => ({ ...p })), members: [...n.members] }))
      const shaped: Flow = { ...rest, nodes, edges: cleanEdges(nodes, t.edges.map(e => ({ ...e }))), ...(t.blocks?.length ? { blocks: cleanBlocks(nodes, t.blocks) } : {}) }
      return autoLayout(shaped)
    }
    case 'save': {
      if (op.title === '' || flow.nodes.length === 0) return flow
      const x0 = Math.min(...flow.nodes.map(n => n.x)), y0 = Math.min(...flow.nodes.map(n => n.y))
      const same = own.find(t => t.title.toLowerCase() === op.title.toLowerCase())
      const saved: FlowTemplate = {
        id: same?.id ?? uniqueBlockId([...own, ...builtInTemplates()], op.title),
        title: op.title,
        use: op.use || same?.use || '',
        nodes: flow.nodes.map(n => ({ ...n, x: n.x - x0, y: n.y - y0 })),
        edges: flow.edges.map(e => ({ ...e })),
        ...(flow.blocks?.length ? { blocks: flow.blocks.map(b => ({ ...b, nodes: [...b.nodes] })) } : {}),
      }
      return withTemplates(same ? own.map(t => (t.id === same.id ? saved : t)) : [...own, saved].slice(-MAX_TEMPLATES))
    }
    case 'rename':
      return withTemplates(own.map(t => (t.id === op.id ? { ...t, ...(op.title ? { title: op.title } : {}), ...(op.use ? { use: op.use } : {}) } : t)))
    case 'remove':
      return withTemplates(own.filter(t => t.id !== op.id))
  }
}

function uniqueBlockId(taken: readonly { id: string }[], wanted: string): string {
  const base = slug(wanted) || 'block'
  const ids = new Set(taken.map(b => b.id))
  if (!ids.has(base)) return base
  for (let i = 2; ; i += 1) if (!ids.has(`${base}-${i}`)) return `${base}-${i}`
}

/** The advisor cards a step's agents may ask, with when they may ask (optionally per advisor agent). */
export function advisorsOf(flow: Flow, n: FlowNode): { advisor: FlowNode; when: string; whenByAgent?: Record<string, string> }[] {
  if (n.kind === 'advisor' || n.kind === 'report' || n.kind === 'shell') return []
  return flow.edges.flatMap(e => {
    if (e.kind !== 'advise' || e.to !== n.id) return []
    const advisor = flow.nodes.find(x => x.id === e.from)
    return advisor !== undefined && advisor.kind === 'advisor' && advisor.enabled && advisor.participants.length > 0
      ? [{ advisor, when: e.when, ...(e.whenByAgent !== undefined ? { whenByAgent: e.whenByAgent } : {}) }]
      : []
  })
}

/** The report cards a step reports to when it finishes, with when and what to report. */
export function reportsOf(flow: Flow, n: FlowNode): { report: FlowNode; when: string; payload: string }[] {
  if (n.kind === 'advisor' || n.kind === 'report') return []
  return flow.edges.flatMap(e => {
    if (e.kind !== 'report' || e.to !== n.id) return []
    const report = flow.nodes.find(x => x.id === e.from)
    return report !== undefined && report.kind === 'report' && report.enabled && report.participants.length > 0
      ? [{ report, when: e.when, payload: e.payload }]
      : []
  })
}

// ---------------------------------------------------------------- the graph

/** Every node, in the order the workflow runs them: `next` wires first, then left to right, top to bottom. */
export function ordered(flow: Flow): FlowNode[] {
  // Advisors and report cards are not steps: they never run in order.
  const steps = flow.nodes.filter(n => n.kind !== 'advisor' && n.kind !== 'report')
  const indegree = new Map(steps.map(n => [n.id, 0]))
  for (const e of flow.edges) if (e.kind === 'next') indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1)
  const byPlace = (a: FlowNode, b: FlowNode) => a.x - b.x || a.y - b.y
  const ready = steps.filter(n => indegree.get(n.id) === 0).sort(byPlace)
  const out: FlowNode[] = []
  while (ready.length > 0) {
    const n = ready.shift() as FlowNode
    out.push(n)
    for (const e of flow.edges) {
      if (e.kind !== 'next' || e.from !== n.id) continue
      const left = (indegree.get(e.to) ?? 0) - 1
      indegree.set(e.to, left)
      const to = flow.nodes.find(x => x.id === e.to)
      if (left === 0 && to !== undefined) {
        ready.push(to)
        ready.sort(byPlace)
      }
    }
  }
  // A cycle cleanEdges let through (none should): keep its nodes all the same.
  for (const n of steps) if (!out.includes(n)) out.push(n)
  return out
}

/** The number each enabled step has in the editor, the chart and the run prompt. */
export function stepNumbers(flow: Flow): Map<string, number> {
  return new Map(
    ordered(flow)
      .filter(n => n.enabled)
      .map((n, i) => [n.id, i + 1]),
  )
}

/**
 * The wires into a step from enabled steps, passing through any step that is
 * switched off; a wire keeps the first condition met on the way.
 */
export function incoming(flow: Flow, id: string): { from: FlowNode; when: string; payload: string; askBack: boolean }[] {
  const found = new Map<string, { from: FlowNode; when: string; payload: string; askBack: boolean }>()
  const seen = new Set<string>()
  const walk = (to: string, when: string, payload: string, askBack: boolean) => {
    for (const e of flow.edges) {
      if (e.kind !== 'next' || e.to !== to || seen.has(e.from)) continue
      seen.add(e.from)
      const from = flow.nodes.find(n => n.id === e.from)
      if (from === undefined) continue
      const cond = when || e.when
      const hand = payload || e.payload
      const ask = askBack && e.askBack
      if (from.enabled) found.set(from.id, { from, when: cond, payload: hand, askBack: ask })
      else walk(from.id, cond, hand, ask)
    }
  }
  walk(id, '', '', true)
  return [...found.values()]
}

/** The loop wires out of a step whose both ends are switched on, with their targets. */
export function loopsOf(flow: Flow, n: FlowNode): { wire: FlowEdge; to: FlowNode }[] {
  if (!n.enabled) return []
  return flow.edges.flatMap(wire => {
    if (wire.kind !== 'loop' || wire.from !== n.id) return []
    const to = flow.nodes.find(x => x.id === wire.to)
    return to?.enabled === true ? [{ wire, to }] : []
  })
}

// Arrange: cards read left to right like a sentence: one column per step of the run,
// steps that run side by side stacked in their column, a long run wrapping onto the
// next line, and each advisor just above the steps it answers.
const LAYOUT = { col: 340, gapY: 56, line: 140, perLine: 6, advisorGap: 80 }

/** About how tall a card draws, by what it shows: its header, its agents and its settings rows. */
function cardHeight(n: FlowNode): number {
  if (n.collapsed) return 60
  const rows = { main: 4, subagent: 6, discussion: 4, squad: 4, shell: 3, advisor: 2, report: 2 }[n.kind]
  const chips = n.kind === 'squad' || n.kind === 'advisor' || n.kind === 'report' || n.kind === 'discussion' || n.kind === 'main' ? 30 : 0
  return 110 + chips + rows * 29
}

export function autoLayout(flow: Flow): Flow {
  const order = ordered(flow)
  const depth = new Map<string, number>()
  for (const n of order) {
    const before = flow.edges.filter(e => e.kind === 'next' && e.to === n.id).map(e => depth.get(e.from) ?? 0)
    depth.set(n.id, before.length === 0 ? 0 : Math.max(...before) + 1)
  }
  // Columns, then lines of LAYOUT.perLine columns each.
  const cols = new Map<number, FlowNode[]>()
  for (const n of order) {
    const d = depth.get(n.id) ?? 0
    cols.set(d, [...(cols.get(d) ?? []), n])
  }
  const place = new Map<string, { x: number; y: number }>()
  const colHeight = (list: FlowNode[]) => list.reduce((h, n) => h + cardHeight(n) + LAYOUT.gapY, -LAYOUT.gapY)
  const lines = Math.ceil((Math.max(-1, ...cols.keys()) + 1) / LAYOUT.perLine)
  // Room above the first line for the advisors.
  const advisors = flow.nodes.filter(n => n.kind === 'advisor')
  const advisorRoom = advisors.length ? Math.max(...advisors.map(cardHeight)) + LAYOUT.advisorGap : 0
  let top = advisorRoom
  for (let line = 0; line < lines; line += 1) {
    let tallest = 0
    for (let c = 0; c < LAYOUT.perLine; c += 1) {
      const list = cols.get(line * LAYOUT.perLine + c) ?? []
      let y = top
      for (const n of list) {
        place.set(n.id, { x: c * LAYOUT.col, y })
        y += cardHeight(n) + LAYOUT.gapY
      }
      tallest = Math.max(tallest, colHeight(list))
    }
    top += tallest + LAYOUT.line
  }
  // Each advisor over the middle of the steps it answers, shifted right past another.
  const taken: number[] = []
  for (const a of advisors) {
    const xs = flow.edges.filter(e => e.kind === 'advise' && e.from === a.id).map(e => place.get(e.to)?.x).filter((x): x is number => x !== undefined)
    let x = xs.length ? Math.round((Math.min(...xs) + Math.max(...xs)) / 2 / 10) * 10 : 0
    while (taken.some(t => Math.abs(t - x) < LAYOUT.col)) x += LAYOUT.col
    taken.push(x)
    place.set(a.id, { x, y: advisorRoom - LAYOUT.advisorGap - cardHeight(a) })
  }
  // Report cards sit neatly below the steps they collect reports from.
  const reports = flow.nodes.filter(n => n.kind === 'report')
  const takenRep: number[] = []
  for (const r of reports) {
    const xs = flow.edges.filter(e => e.kind === 'report' && e.from === r.id).map(e => place.get(e.to)?.x).filter((x): x is number => x !== undefined)
    let x = xs.length ? Math.round((Math.min(...xs) + Math.max(...xs)) / 2 / 10) * 10 : 0
    while (takenRep.some(t => Math.abs(t - x) < LAYOUT.col)) x += LAYOUT.col
    takenRep.push(x)
    place.set(r.id, { x, y: top - LAYOUT.line + LAYOUT.advisorGap })
  }
  return { ...flow, nodes: flow.nodes.map(n => ({ ...n, ...(place.get(n.id) ?? {}) })) }
}

// -------------------------------------------------------------- editor ops

/** One change the editor asks for. */
export type FlowOp =
  | { op: 'move'; id: string; x: number; y: number }
  | { op: 'patch'; id: string; set: Record<string, unknown> }
  | { op: 'add'; kind: NodeKind; x: number; y: number; squad?: string; members?: number[] }
  | { op: 'remove'; id: string }
  | { op: 'link'; from: string; to: string; kind: EdgeKind }
  | { op: 'unlink'; from: string; to: string; kind: EdgeKind }
  | { op: 'edge'; from: string; to: string; set: Record<string, unknown> }
  | { op: 'arrange' }
  | { op: 'reset' }
  | { op: 'every'; on: boolean }
  | { op: 'checkpoint'; on: boolean }
  | { op: 'auto'; on: boolean }
  | { op: 'mode'; level: ModeLevel }
  | { op: 'tailor-handoff'; on: boolean }
  | { op: 'extra-models'; models: string[] }
  | { op: 'disabled-models'; models: string[] }
  | { op: 'memory'; team?: boolean; subagents?: boolean }
  | { op: 'squad'; action: 'add' | 'patch' | 'remove'; id: string; set: Record<string, unknown>; step?: string }
  | { op: 'squad-agent'; action: 'add' | 'patch' | 'remove' | 'lead'; squad: string; index: number; set: Record<string, unknown>; step?: string }
  | { op: 'move-many'; moves: { id: string; x: number; y: number }[] }
  | { op: 'remove-many'; ids: string[] }
  | { op: 'block'; action: 'add' | 'rename' | 'ungroup' | 'leave' | 'join' | 'save'; id: string; title: string; nodes: string[] }
  | { op: 'library'; action: 'insert' | 'rename' | 'remove'; id: string; title: string; x: number; y: number }
  | { op: 'template'; action: 'apply' | 'save' | 'rename' | 'remove'; id: string; title: string; use: string }

/** Reads an op the editor sent; undefined for anything else. */
export function parseOp(raw: unknown): FlowOp | undefined {
  if (!isRecord(raw)) return undefined
  const id = str(raw.id, '')
  const kind: EdgeKind = raw.kind === 'loop' ? 'loop' : raw.kind === 'advise' ? 'advise' : raw.kind === 'report' ? 'report' : 'next'
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200) : [])
  switch (raw.op) {
    case 'move-many':
      return {
        op: 'move-many',
        moves: (Array.isArray(raw.moves) ? raw.moves : []).filter(isRecord).slice(0, 200).map(m => ({ id: str(m.id, ''), x: num(m.x, 0), y: num(m.y, 0) })),
      }
    case 'remove-many':
      return { op: 'remove-many', ids: ids(raw.ids) }
    case 'block': {
      const actions = ['add', 'rename', 'ungroup', 'leave', 'join', 'save'] as const
      const action = actions.find(a => a === raw.action)
      return action === undefined ? undefined : { op: 'block', action, id: str(raw.id, ''), title: str(raw.title, '').trim().slice(0, 60), nodes: ids(raw.nodes) }
    }
    case 'library': {
      const actions = ['insert', 'rename', 'remove'] as const
      const action = actions.find(a => a === raw.action)
      return action === undefined ? undefined : { op: 'library', action, id: str(raw.id, ''), title: str(raw.title, '').trim().slice(0, 60), x: num(raw.x, 0), y: num(raw.y, 0) }
    }
    case 'template': {
      const actions = ['apply', 'save', 'rename', 'remove'] as const
      const action = actions.find(a => a === raw.action)
      return action === undefined ? undefined : { op: 'template', action, id: str(raw.id, ''), title: str(raw.title, '').trim().slice(0, 60), use: str(raw.use, '').trim().slice(0, 300) }
    }
    case 'move':
      return { op: 'move', id, x: num(raw.x, 0), y: num(raw.y, 0) }
    case 'patch':
      return isRecord(raw.set) ? { op: 'patch', id, set: raw.set } : undefined
    case 'add':
      return {
        op: 'add',
        kind: raw.kind === 'main' || raw.kind === 'discussion' || raw.kind === 'squad' || raw.kind === 'shell' || raw.kind === 'advisor' || raw.kind === 'report' ? raw.kind : 'subagent',
        x: num(raw.x, 0),
        y: num(raw.y, 0),
        squad: str(raw.squad, ''),
        members: membersFrom(raw.members, []),
      }
    case 'remove':
      return { op: 'remove', id }
    case 'link':
    case 'unlink':
      return { op: raw.op, from: str(raw.from, ''), to: str(raw.to, ''), kind }
    case 'edge':
      return isRecord(raw.set) ? { op: 'edge', from: str(raw.from, ''), to: str(raw.to, ''), set: raw.set } : undefined
    case 'arrange':
    case 'reset':
      return { op: raw.op }
    case 'every':
      return { op: 'every', on: raw.on === true }
    case 'checkpoint':
      return { op: 'checkpoint', on: raw.on === true }
    case 'auto':
      return { op: 'auto', on: raw.on === true }
    case 'mode':
      return MODE_LEVELS.includes(raw.level as ModeLevel) ? { op: 'mode', level: raw.level as ModeLevel } : undefined
    case 'tailor-handoff':
      return { op: 'tailor-handoff', on: raw.on !== false }
    case 'extra-models': {
      const models = Array.isArray(raw.models)
        ? [...new Set(raw.models.filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 120)).filter(Boolean))].slice(0, 64)
        : []
      return { op: 'extra-models', models }
    }
    case 'disabled-models': {
      const models = Array.isArray(raw.models)
        ? [...new Set(raw.models.filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 120)).filter(Boolean))].slice(0, 64)
        : []
      return { op: 'disabled-models', models }
    }
    case 'memory':
      return { op: 'memory', ...(typeof raw.team === 'boolean' ? { team: raw.team } : {}), ...(typeof raw.subagents === 'boolean' ? { subagents: raw.subagents } : {}) }
    case 'squad': {
      const action = raw.action === 'add' || raw.action === 'remove' ? raw.action : 'patch'
      return { op: 'squad', action, id: slug(id), set: isRecord(raw.set) ? raw.set : {}, ...(typeof raw.step === 'string' && raw.step !== '' ? { step: raw.step.slice(0, 80) } : {}) }
    }
    case 'squad-agent': {
      const action = raw.action === 'add' || raw.action === 'remove' || raw.action === 'lead' ? raw.action : 'patch'
      return { op: 'squad-agent', action, squad: slug(str(raw.squad, '')), index: Math.round(num(raw.index, -1)), set: isRecord(raw.set) ? raw.set : {}, ...(typeof raw.step === 'string' && raw.step !== '' ? { step: raw.step.slice(0, 80) } : {}) }
    }
    default:
      return undefined
  }
}

/** Applies one op; `added` names the node an `add` made. */
export function applyOp(flow: Flow, op: FlowOp): { flow: Flow; added?: string } {
  const withNodes = (nodes: FlowNode[], edges = flow.edges, blocks = flow.blocks ?? []): Flow => {
    const kept = cleanBlocks(nodes, blocks)
    const { blocks: _old, ...rest } = flow
    return { ...rest, nodes, edges: cleanEdges(nodes, edges), ...(kept.length > 0 ? { blocks: kept } : {}) }
  }
  switch (op.op) {
    case 'move-many': {
      const at = new Map(op.moves.map(m => [m.id, m]))
      return { flow: withNodes(flow.nodes.map(n => { const m = at.get(n.id); return m === undefined ? n : nodeFields({ x: m.x, y: m.y }, n) })) }
    }
    case 'remove-many': {
      const gone = new Set(op.ids)
      return { flow: withNodes(flow.nodes.filter(n => !gone.has(n.id))) }
    }
    case 'block':
      return { flow: blockOp(flow, op, withNodes) }
    case 'library':
      return libraryOp(flow, op, withNodes)
    case 'template':
      return { flow: templateOp(flow, op) }
    case 'move':
      return { flow: withNodes(flow.nodes.map(n => (n.id === op.id ? nodeFields({ x: op.x, y: op.y }, n) : n))) }
    case 'patch':
      return { flow: withNodes(flow.nodes.map(n => (n.id === op.id ? nodeFields(op.set, n) : n))) }
    case 'add': {
      const id = uniqueId(flow, op.kind === 'main' ? 'main-step' : op.kind)
      const squad = flow.squads.find(q => q.id === op.squad) ?? flow.squads[0]
      const members = op.kind === 'squad' && squad !== undefined ? (op.members ?? []).filter(i => i < squad.agents.length) : []
      const title =
        op.kind === 'squad' && squad !== undefined && members.length > 0
          ? members.map(i => squad.agents[i]?.name ?? '').join(' + ')
          : op.kind === 'squad' && squad !== undefined
          ? squad.name
          : op.kind === 'subagent'
          ? nextSubagentName(flow)
          : { main: 'New main-agent step', subagent: 'New subagent', discussion: 'Discussion', squad: 'Squad', shell: 'Run a command', advisor: 'Advisor', report: 'Report' }[op.kind]
      const added = node({ id, title, kind: op.kind, x: Math.round(op.x), y: Math.round(op.y), squad: op.kind === 'squad' ? (squad?.id ?? '') : '', members })
      return { flow: withNodes([...flow.nodes, added]), added: id }
    }
    case 'remove':
      return { flow: withNodes(flow.nodes.filter(n => n.id !== op.id)) }
    case 'link': {
      // A new wire between the same two steps replaces the old one.
      const edges = flow.edges.filter(e => !(e.from === op.from && e.to === op.to))
      return { flow: withNodes(flow.nodes, [...edges, edge(op.from, op.to, op.kind)]) }
    }
    case 'edge':
      return {
        flow: withNodes(
          flow.nodes,
          flow.edges.map(e => (e.from === op.from && e.to === op.to ? edgeFields(op.set, e) : e)),
        ),
      }
    case 'unlink':
      return {
        flow: withNodes(
          flow.nodes,
          flow.edges.filter(e => !(e.from === op.from && e.to === op.to && e.kind === op.kind)),
        ),
      }
    case 'arrange':
      return { flow: autoLayout(flow) }
    case 'reset':
      // The squads are the person's: a reset of the steps keeps them.
      return { flow: { ...defaultFlow(), everyPrompt: flow.everyPrompt, squads: flow.squads, checkpoint: flow.checkpoint, ...(flow.auto ? { auto: true } : {}), ...(flow.auto && flow.depth ? { depth: flow.depth } : {}), ...(flow.tailorHandoff === false ? { tailorHandoff: false } : {}), ...(flow.extraModels?.length ? { extraModels: flow.extraModels } : {}), ...(flow.disabledModels?.length ? { disabledModels: flow.disabledModels } : {}), ...(flow.memory ? { memory: flow.memory } : {}), ...(flow.library ? { library: flow.library } : {}), ...(flow.templates ? { templates: flow.templates } : {}) } }
    case 'every':
      return { flow: { ...flow, everyPrompt: op.on } }
    case 'checkpoint':
      return { flow: { ...flow, checkpoint: op.on } }
    case 'auto':
      // Turning auto on keeps the depth it had; turning it off is the Workflow stop.
      return { flow: op.on ? { ...flow, auto: true } : withModeLevel(flow, 'workflow') }
    case 'mode':
      return { flow: withModeLevel(flow, op.level) }
    case 'tailor-handoff': {
      const { tailorHandoff: _was, ...rest } = flow
      return { flow: op.on ? rest : { ...rest, tailorHandoff: false } }
    }
    case 'extra-models': {
      const { extraModels: _was, ...rest } = flow
      return { flow: op.models.length > 0 ? { ...rest, extraModels: op.models } : rest }
    }
    case 'disabled-models': {
      const { disabledModels: _was, ...rest } = flow
      return { flow: op.models.length > 0 ? { ...rest, disabledModels: op.models } : rest }
    }
    case 'memory': {
      const was = flow.memory ?? { team: false, subagents: false }
      return { flow: { ...flow, memory: { team: op.team ?? was.team, subagents: op.subagents ?? was.subagents } } }
    }
    case 'squad': {
      const squads = squadOp(flow.squads, op)
      // A subagent step given with a new squad becomes that squad's step, once the squad is made.
      const made = op.action === 'add' && squads.length > flow.squads.length ? squads[squads.length - 1] : undefined
      return { flow: stepJoins({ ...flow, squads }, op.step, made?.id, []) }
    }
    case 'squad-agent': {
      const nextSquads = flow.squads.map(q => (q.id === op.squad ? agentOp(q, op) : q))
      if (op.action === 'add' && op.step !== undefined) {
        // A subagent step joining as the agent just added: it runs that agent alone, and the
        // squad's whole-squad steps keep the team they had. Nothing changes if the squad was full.
        const was = flow.squads.find(q => q.id === op.squad)
        const now = nextSquads.find(q => q.id === op.squad)
        if (was === undefined || now === undefined || now.agents.length <= was.agents.length) return { flow }
        const kept = flow.nodes.map(n => (n.kind === 'squad' && n.squad === was.id && n.members.length === 0 ? nodeFields({ members: was.agents.map((_, i) => i) }, n) : n))
        return { flow: stepJoins({ ...flow, nodes: kept, squads: nextSquads }, op.step, now.id, [now.agents.length - 1]) }
      }
      if (op.action !== 'remove') return { flow: { ...flow, squads: nextSquads } }
      const target = flow.squads.find(q => q.id === op.squad)
      if (target === undefined || target.agents.length <= 1 || op.index < 0 || op.index >= target.agents.length) {
        return { flow: { ...flow, squads: nextSquads } }
      }
      const remappedNodes = flow.nodes.map(n => {
        if (n.kind !== 'squad' || n.squad !== op.squad || !Array.isArray(n.members) || n.members.length === 0) return n
        const members = n.members
          .filter(m => m !== op.index)
          .map(m => (m > op.index ? m - 1 : m))
        return { ...n, members }
      })
      return { flow: { ...flow, squads: nextSquads, nodes: remappedNodes } }
    }
  }
}

/** The memory settings as stored, each switch checked; nothing when never set. */
function memoryFrom(raw: unknown): { memory?: { team: boolean; subagents: boolean } } {
  return isRecord(raw) ? { memory: { team: bool(raw.team, false), subagents: bool(raw.subagents, false) } } : {}
}

/**
 * Whether an agent of the workflow carries its memory from chat to chat: a squad
 * member when team members share and its own switch is on; a subagent step's agent
 * when subagents share and its step's switch is on. `name` is its agent type without
 * the plugin's prefix.
 */
export function sharesMemory(flow: Flow, name: string): boolean {
  const m = flow.memory
  if (m === undefined) return false
  const squad = /^sq-(.+)-(\d+)$/.exec(name)
  if (squad !== null) {
    const a = flow.squads.find(q => q.id === squad[1])?.agents[Number(squad[2]) - 1]
    return m.team && a !== undefined && a.shareMemory !== false
  }
  const n = flow.nodes.find(x => x.id === name)
  return m.subagents && n !== undefined && n.kind === 'subagent' && n.shareMemory !== false
}

type WithNodes = (nodes: FlowNode[], edges?: FlowEdge[], blocks?: FlowBlock[]) => Flow

function blockOp(flow: Flow, op: Extract<FlowOp, { op: 'block' }>, withNodes: WithNodes): Flow {
  const blocks = flow.blocks ?? []
  const block = blocks.find(b => b.id === op.id)
  switch (op.action) {
    case 'add': {
      // The cards leave any block they were in for the new one.
      const members = op.nodes.filter(id => flow.nodes.some(n => n.id === id))
      if (members.length === 0) return flow
      const id = uniqueBlockId(blocks, op.title || 'block')
      const others = blocks.map(b => ({ ...b, nodes: b.nodes.filter(x => !members.includes(x)) }))
      return withNodes(flow.nodes, flow.edges, [...others, { id, title: op.title || 'Block', nodes: members }])
    }
    case 'join': {
      if (block === undefined) return flow
      const others = blocks.map(b => (b.id === block.id ? b : { ...b, nodes: b.nodes.filter(x => !op.nodes.includes(x)) }))
      return withNodes(flow.nodes, flow.edges, others.map(b => (b.id === block.id ? { ...b, nodes: [...new Set([...b.nodes, ...op.nodes])] } : b)))
    }
    case 'rename':
      return block === undefined || op.title === '' ? flow : withNodes(flow.nodes, flow.edges, blocks.map(b => (b.id === block.id ? { ...b, title: op.title } : b)))
    case 'ungroup':
      return withNodes(flow.nodes, flow.edges, blocks.filter(b => b.id !== op.id))
    case 'leave':
      return withNodes(flow.nodes, flow.edges, blocks.map(b => (b.id === op.id ? { ...b, nodes: b.nodes.filter(x => !op.nodes.includes(x)) } : b)))
    case 'save': {
      if (block === undefined) return flow
      const nodes = flow.nodes.filter(n => block.nodes.includes(n.id))
      const x0 = Math.min(...nodes.map(n => n.x)), y0 = Math.min(...nodes.map(n => n.y))
      const inside = new Set(block.nodes)
      const saved: SavedBlock = {
        id: uniqueBlockId(flow.library ?? [], block.title),
        title: block.title,
        nodes: nodes.map(n => ({ ...n, x: n.x - x0, y: n.y - y0 })),
        edges: flow.edges.filter(e => inside.has(e.from) && inside.has(e.to)).map(e => ({ ...e })),
      }
      return { ...flow, library: [...(flow.library ?? []), saved].slice(-MAX_LIBRARY) }
    }
  }
}

/** Places a saved block again (fresh ids, the same wires between its cards), renames or removes one. */
function libraryOp(flow: Flow, op: Extract<FlowOp, { op: 'library' }>, withNodes: WithNodes): { flow: Flow; added?: string } {
  const library = flow.library ?? []
  const saved = library.find(b => b.id === op.id)
  if (op.action === 'remove') {
    const left = library.filter(b => b.id !== op.id)
    const { library: _old, ...rest } = flow
    return { flow: left.length > 0 ? { ...rest, library: left } : rest }
  }
  if (op.action === 'rename') {
    return { flow: saved === undefined || op.title === '' ? flow : { ...flow, library: library.map(b => (b.id === saved.id ? { ...b, title: op.title } : b)) } }
  }
  if (saved === undefined) return { flow }
  let grown: Flow = flow
  const fresh = new Map<string, string>()
  const added: FlowNode[] = []
  for (const n of saved.nodes) {
    const id = uniqueId(grown, n.id)
    fresh.set(n.id, id)
    const copy = { ...n, id, x: Math.round(op.x + n.x), y: Math.round(op.y + n.y) }
    added.push(copy)
    grown = { ...grown, nodes: [...grown.nodes, copy] }
  }
  const edges = saved.edges.flatMap(e => {
    const from = fresh.get(e.from), to = fresh.get(e.to)
    return from === undefined || to === undefined ? [] : [{ ...e, from, to }]
  })
  const blocks = flow.blocks ?? []
  const block: FlowBlock = { id: uniqueBlockId(blocks, saved.title), title: saved.title, nodes: added.map(n => n.id) }
  return { flow: withNodes(grown.nodes, [...flow.edges, ...edges], [...blocks, block]), added: added[0]?.id }
}

/** A new subagent's name: "Subagent 1", "Subagent 2"..., the first one free. */
function nextSubagentName(flow: Flow): string {
  const taken = new Set(flow.nodes.map(n => n.title))
  let i = 1
  while (taken.has(`Subagent ${i}`)) i += 1
  return `Subagent ${i}`
}

/** A subagent step turned into a step of the squad it joined, run by the given members (none: all). */
function stepJoins(flow: Flow, step: string | undefined, squad: string | undefined, members: number[]): Flow {
  if (step === undefined || squad === undefined) return flow
  if (!flow.nodes.some(n => n.id === step && n.kind === 'subagent')) return flow
  return { ...flow, nodes: flow.nodes.map(n => (n.id === step ? nodeFields({ kind: 'squad', squad, members }, n) : n)) }
}

function squadOp(squads: Squad[], op: Extract<FlowOp, { op: 'squad' }>): Squad[] {
  if (op.action === 'remove') return squads.filter(q => q.id !== op.id)
  if (op.action === 'patch') return squads.map(q => (q.id === op.id ? squadFrom({ ...op.set, id: q.id }, q) : q))
  if (squads.length >= MAX_SQUADS) return squads
  const taken = new Set(squads.map(q => q.id))
  // From a template: a ready team, under a fresh id when one of that name is there.
  const template = SQUAD_TEMPLATES.find(t => t.id === op.set.template)
  if (template !== undefined) {
    const made = template.make()
    let tid = made.id
    for (let i = 2; taken.has(tid); i += 1) tid = `${made.id}-${i}`
    return [...squads, { ...made, id: tid, name: tid === made.id ? made.name : `${made.name} ${tid.slice(made.id.length + 1)}` }]
  }
  const name = str(op.set.name, '').trim().slice(0, 60) || 'New squad'
  // The editor may pick the id, so it can give the new squad a step at once.
  const asked = slug(str(op.set.id, ''))
  let id = asked !== '' && !taken.has(asked) ? asked : slug(name) || 'squad'
  for (let i = 2; taken.has(id); i += 1) id = `${slug(name) || 'squad'}-${i}`
  // Agents given with it (a subagent moved into a squad of its own), or a lead and a builder.
  const given = Array.isArray(op.set.agents)
    ? op.set.agents.slice(0, MAX_SQUAD_AGENTS).map((a, i) => squadAgentFrom(a, i)).filter((a): a is SquadAgent => a !== undefined)
    : []
  const fresh: Squad = {
    id,
    name,
    leader: 0,
    agents: given.length > 0 ? given : [
      { name: 'Lead', model: 'opus', role: 'Plans the work, splits it between the others, and reviews what they did.', readOnly: true, effort: '' },
      { name: 'Builder', model: 'sonnet', role: 'Does the part the lead gives it.', readOnly: false, effort: '' },
    ],
  }
  return [...squads, fresh]
}

function agentOp(q: Squad, op: Extract<FlowOp, { op: 'squad-agent' }>): Squad {
  const i = op.index
  if (op.action === 'add') {
    if (q.agents.length >= MAX_SQUAD_AGENTS) return q
    const added = squadAgentFrom(op.set, q.agents.length, { name: `Agent ${q.agents.length + 1}`, model: 'sonnet', role: '', readOnly: true, effort: '' })
    return added === undefined ? q : { ...q, agents: [...q.agents, added] }
  }
  if (i < 0 || i >= q.agents.length) return q
  if (op.action === 'lead') return { ...q, leader: i }
  if (op.action === 'remove') {
    if (q.agents.length <= 1) return q
    const agents = q.agents.filter((_, j) => j !== i)
    const leader = i === q.leader ? 0 : i < q.leader ? q.leader - 1 : q.leader
    return { ...q, agents, leader }
  }
  const patched = squadAgentFrom(op.set, i, q.agents[i])
  return patched === undefined ? q : { ...q, agents: q.agents.map((a, j) => (j === i ? patched : a)) }
}

/** The squad a squad step uses, if it still exists. */
export function squadOf(flow: Flow, n: FlowNode): Squad | undefined {
  return n.kind === 'squad' ? flow.squads.find(q => q.id === n.squad) : undefined
}

// ----------------------------------------------------------------- wording

/** A subagent's model in words: "same model as main", "sonnet". No version: agents pass this name on. */
export function modelPhrase(model: string): string {
  return model === 'inherit' ? 'same model as main' : model.toLowerCase()
}

/** A shell step's command, or what it will look for when only its job is set. */
export function shellLabel(n: { command: string; task: string }): string {
  return n.command.trim() || (n.task.trim() === '' ? 'no command yet' : `finds the command: ${n.task.trim()}`)
}

export function whoLabel(n: FlowNode, flow?: Flow): string {
  if (n.kind === 'shell') return `Shell · ${shellLabel(n)}`
  if (n.kind === 'advisor') return `Advisor · ${n.participants.length} agent${n.participants.length === 1 ? '' : 's'}`
  if (n.kind === 'report') return `Report · ${n.participants.length} agent${n.participants.length === 1 ? '' : 's'}`
  if (n.kind === 'squad') {
    const q = flow === undefined ? undefined : squadOf(flow, n)
    if (q === undefined) return 'Squad · none chosen'
    const team = teamOf(q, n)
    if (team.length < q.agents.length) return `${q.name} · ${team.map(i => q.agents[i]?.name ?? '').join(', ')}`
    return `Squad · ${q.name} · ${q.agents.length} agent${q.agents.length === 1 ? '' : 's'}`
  }
  if (n.kind === 'discussion') {
    return `Discussion · ${n.participants.length} agents · ${n.rounds} round${n.rounds === 1 ? '' : 's'}`
  }
  return n.kind === 'main'
    ? 'Main agent'
    : `Subagent · ${n.runner !== undefined && n.runner !== 'claude' ? `${runnerLabel(n.runner)} · ` : ''}${modelPhrase(n.model)}`
}

/** "1. Write the code (main agent)" for each enabled step, in run order. */
export function stepList(flow: Flow): string[] {
  return ordered(flow)
    .filter(n => n.enabled)
    .map((n, i) => `${i + 1}. ${n.title} (${whoLabel(n, flow).toLowerCase()})`)
}

/** The short facts the chart and the editor show for a step. */
export function nodeTags(n: FlowNode): string[] {
  return [
    n.enabled ? '' : 'off',
    n.askFirst ? 'asks first' : '',
    n.kind === 'subagent' && n.readOnly ? 'read-only' : '',
  ].filter(tag => tag !== '')
}

// --------------------------------------------------------------------- runs

/** Applies a progress report about the whole run. */
export function markRun(run: FlowRun, status: NodeStatus, note?: string): FlowRun {
  const isActive = status === 'running'
  return {
    ...run,
    isActive,
    current: isActive ? run.current : null,
    note: note ?? (isActive ? 'Running' : `Workflow ${status}`),
  }
}

/** Applies a progress report about one step. */
export function markStep(run: FlowRun, step: string, status: NodeStatus, note?: string, at = Date.now()): FlowRun {
  // A step reported while nothing runs starts a fresh run (the every-prompt mode).
  const base = run.isActive ? run : { ...emptyRun(), task: run.task, isActive: true }
  const isStart = status === 'running' && base.statuses[step] !== 'running'
  const withNote = note === undefined ? base : addTrace(base, step, { at, kind: 'note', who: '', text: `${status}: ${note}` })
  return {
    ...withNote,
    started: isStart ? { ...base.started, [step]: at } : base.started,
    ended: status === 'running' ? base.ended : { ...base.ended, [step]: at },
    current: status === 'running' ? step : base.current === step ? null : base.current,
    statuses: { ...base.statuses, [step]: status },
    runs: isStart ? { ...base.runs, [step]: (base.runs[step] ?? 0) + 1 } : base.runs,
    note: note ?? base.note,
  }
}

/** Adds tokens an agent of the step used. */
export function addTokens(run: FlowRun, step: string, tokens: number): FlowRun {
  return { ...run, tokens: { ...run.tokens, [step]: (run.tokens[step] ?? 0) + Math.max(0, Math.round(tokens)) } }
}

const TRACE_MAX = 40
const TRACE_TEXT = 6000

const MESSAGES_MAX = 200
const MESSAGE_TEXT = 4000

/** Adds a message between agents to the run, keeping the newest ones and each one short. */
export function addMessage(run: FlowRun, m: FlowMessage): FlowRun {
  const kept = { ...m, text: m.text.length > MESSAGE_TEXT ? `${m.text.slice(0, MESSAGE_TEXT)}…` : m.text }
  return { ...run, messages: [...(run.messages ?? []), kept].slice(-MESSAGES_MAX) }
}

/** The TELL and ASK lines an agent ended its answer with, for the agents they name. */
export function talkLines(answer: string): { kind: 'tell' | 'ask'; to: string; text: string }[] {
  const out: { kind: 'tell' | 'ask'; to: string; text: string }[] = []
  for (const m of answer.matchAll(/^[ \t>*-]*(TELL|ASK|ADVISE)\s+([^:\n]{1,60}):\s*(.+)$/gm)) {
    out.push({ kind: m[1] === 'TELL' ? 'tell' : 'ask', to: (m[2] ?? '').trim(), text: (m[3] ?? '').trim() })
  }
  return out
}

/** Adds one line to a step's trace, keeping the newest few and each one short. */
export function addTrace(run: FlowRun, step: string, entry: TraceEntry): FlowRun {
  const kept = { ...entry, text: entry.text.length > TRACE_TEXT ? `${entry.text.slice(0, TRACE_TEXT)}…` : entry.text }
  const list = [...(run.trace[step] ?? []), kept].slice(-TRACE_MAX)
  return { ...run, trace: { ...run.trace, [step]: list } }
}

// ---------------------------------------------------------------- the team roster

const ROSTER_JOB = 140

/** A job in one line: the first line of what it was given, cut short. */
function jobLine(...texts: string[]): string {
  const text = texts.map(t => t.trim()).find(t => t !== '') ?? ''
  const line = (text.split('\n').find(l => l.trim() !== '') ?? '').trim()
  return line.length > ROSTER_JOB ? `${line.slice(0, ROSTER_JOB - 1)}…` : line || 'nothing written yet'
}

/**
 * Everyone in the workflow with their job, handed to each of its agents when it starts,
 * so they know who does what and which advisor to ask. `self` is the agent's own name
 * (`stepOfAgentType` of its type): its line is marked "(you)".
 */
export function rosterText(flow: Flow, self = ''): string {
  const number = stepNumbers(flow)
  const you = (name: string) => (name === self ? ' (you)' : '')
  const steps: string[] = []
  const advisors: string[] = []
  const reports: string[] = []
  for (const n of ordered(flow)) {
    if (!n.enabled) continue
    const no = number.get(n.id)
    const head = `#${no ?? '?'} "${n.title}"`
    if (n.kind === 'subagent') steps.push(`- ${head}, a subagent${you(n.id)}: ${jobLine(n.task, n.prompt)}`)
    else if (n.kind === 'main') steps.push(`- ${head}, done by the main agent: ${jobLine(n.task)}`)
    else if (n.kind === 'shell') steps.push(`- ${head}, a command: ${shellLabel(n)}`)
    else if (n.kind === 'discussion') {
      steps.push(`- ${head}, a discussion: ${jobLine(n.task)}`)
      n.participants.forEach((p, i) => steps.push(`  - ${p.name}${you(`${n.id}-p${i + 1}`)}: ${jobLine(p.role)}`))
    } else if (n.kind === 'squad') {
      const q = flow.squads.find(x => x.id === n.squad)
      steps.push(`- ${head}, the squad "${q?.name ?? n.squad}": ${jobLine(n.task)}`)
      if (q !== undefined) {
        for (const i of teamOf(q, n)) {
          const a = q.agents[i]
          if (a !== undefined) steps.push(`  - ${a.name}${i === q.leader ? ' (lead)' : ''}${you(`sq-${q.id}-${i + 1}`)}: ${jobLine(a.role)}`)
        }
      }
    }
  }
  for (const n of flow.nodes) {
    if (n.kind !== 'advisor' || !n.enabled || n.participants.length === 0) continue
    const asks = flow.edges
      .filter(e => e.kind === 'advise' && e.from === n.id)
      .map(e => {
        const to = flow.nodes.find(x => x.id === e.to)
        return to === undefined || !to.enabled ? '' : `#${number.get(to.id) ?? '?'} "${to.title}"${e.when.trim() ? ` (when ${e.when.trim()})` : ''}`
      })
      .filter(Boolean)
    advisors.push(`- "${n.title}"${n.task.trim() ? `: ${jobLine(n.task)}` : ''}. Asked by ${asks.length ? asks.join(', ') : 'no step yet'}.`)
    n.participants.forEach((p, i) => advisors.push(`  - ${p.name}${you(`${n.id}-p${i + 1}`)}: ${jobLine(p.role)}`))
  }
  for (const n of flow.nodes) {
    if (n.kind !== 'report' || !n.enabled || n.participants.length === 0) continue
    const froms = flow.edges
      .filter(e => e.kind === 'report' && e.from === n.id)
      .map(e => {
        const to = flow.nodes.find(x => x.id === e.to)
        return to === undefined || !to.enabled ? '' : `#${number.get(to.id) ?? '?'} "${to.title}"`
      })
      .filter(Boolean)
    reports.push(`- "${n.title}"${n.task.trim() ? `: ${jobLine(n.task)}` : ''}. Receives step reports from ${froms.length ? froms.join(', ') : 'no step yet'}.`)
    n.participants.forEach((p, i) => reports.push(`  - ${p.name}${you(`${n.id}-p${i + 1}`)}: ${jobLine(p.role)}`))
  }
  if (steps.length === 0 && advisors.length === 0 && reports.length === 0) return ''
  return [
    '<workflow-team>',
    "Everyone in this workflow and their job, so you know who does what. It is not your task: your task follows.",
    ...(steps.length ? ['Steps, in order:', ...steps] : []),
    ...(advisors.length
      ? [
          'Advisors: each advisor answers questions related to their job/role and knows what the other agents are doing. If your step may ask an advisor, name ONLY the specific advisor whose job matches your question with "ADVISE <advisor name>: <question>" and stop; only that named advisor is woken up and the main agent brings their answer.',
          ...advisors,
        ]
      : []),
    ...(reports.length
      ? [
          'Reports: when a connected step finishes, what its agents did in that step is reported to the report card\'s agents below (each knows the team\'s jobs).',
          ...reports,
        ]
      : []),
    '</workflow-team>',
    '',
    '',
  ].join('\n')
}
