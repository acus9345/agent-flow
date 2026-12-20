/**
 * Who carries out a step: the session's own agent, a subagent it spawns, a
 * discussion between several subagents that the main agent runs and sums up, or
 * a squad, whose leader plans the work and hands parts to its members, or a
 * shell command whose exit code decides the result, with no model asked.
 */
export type NodeKind = 'main' | 'subagent' | 'discussion' | 'squad' | 'shell' | 'advisor' | 'report'

/** Which local coding agent runtime executes an agent: 'claude' (built-in default) or an external local CLI. */
export type AgentRunner = 'claude' | 'antigravity' | 'codex' | 'opencode' | 'dsh' | 'cursor' | 'zcode'

/** One agent of a squad: registered as the agent type `agent-flow:sq-<squad id>-<n>`. */
export type SquadAgent = {
  name: string
  /** `inherit`, `opus`, `sonnet`, `haiku`, `fable`, or a full id. */
  model: string
  /** What it does in the squad, in the person's words. */
  role: string
  /** No Edit, Write or NotebookEdit. */
  readOnly: boolean
  /** How hard it thinks: `low` … `max`, or '' for the model's own. */
  effort: string
  /** False: it keeps no memory across chats even when team members share theirs. */
  shareMemory?: boolean
  /** Preload Claude's skills before turn 1; undefined defaults to true except for haiku. */
  preloadSkills?: boolean
  /** Specific skill names to preload when preloadSkills is on; undefined means all available skills. */
  skills?: string[]
  /** Local agent runtime executing this agent; omitted / 'claude' uses Claude's built-in Agent tool. */
  runner?: AgentRunner
}

/** A team of agents kept beside the flow: a squad step gives its work to one. */
export type Squad = {
  /** Set once; names its agents' types. */
  id: string
  name: string
  agents: SquadAgent[]
  /** Which of `agents` leads: it plans the work and reviews what the others did. */
  leader: number
  /**
   * Members may message each other directly while they work, besides reporting
   * to the lead. Off unless set: a lead plus peer talk costs the most tokens
   * and coordination failures for no reliable gain.
   */
  peerTalk?: boolean
}

/** One voice in a discussion step: registered as the agent type `agent-flow:<step id>-p<n>`. */
export type Participant = {
  name: string
  /** `inherit`, `opus`, `sonnet`, `haiku`, `fable`, or a full id. */
  model: string
  /** The viewpoint or role it argues from, in the person's words. */
  role: string
  /** How hard it thinks: `low` … `max`, or '' for the model's own. */
  effort: string
  /** Preload Claude's skills before turn 1; undefined defaults to true except for haiku. */
  preloadSkills?: boolean
  /** Specific skill names to preload when preloadSkills is on; undefined means all available skills. */
  skills?: string[]
  /** Local agent runtime executing this participant; omitted / 'claude' uses built-in Agent tool. */
  runner?: AgentRunner
}

/** Where a step stands in the current run. */
export type NodeStatus = 'idle' | 'running' | 'done' | 'failed' | 'skipped'

/** One node of the graph. */
export type FlowNode = {
  /** Set once; a subagent step is registered as the agent type `agent-flow:<id>`. */
  id: string
  title: string
  kind: NodeKind
  /** For a subagent: `inherit`, `opus`, `sonnet`, `haiku`, `fable`, or a full id. */
  model: string
  /** How hard the agent thinks at this step: `low` … `max`, or '' for its model's own. */
  effort: string
  /** What the person wants the step to do, in their words. */
  task: string
  /** The prompt the main agent designed: a subagent's system prompt, or the main agent's instructions. */
  prompt: string
  enabled: boolean
  /** The main agent asks the person before this step. */
  askFirst: boolean
  /** For a subagent: no Edit, Write or NotebookEdit. */
  readOnly: boolean
  /** Its place on the canvas, in canvas pixels. */
  x: number
  y: number
  /** Drawn as its title bar alone. */
  collapsed: boolean
  /** For a discussion: who takes part, and how many rounds they go. */
  participants: Participant[]
  rounds: number
  /** For a squad step: the id of the squad that does it. */
  squad: string
  /**
   * For a squad step: which of the squad's agents take part, by place in its list;
   * empty for the whole squad. One agent does the step alone.
   */
  members: number[]
  /** For a shell step: the command; exit code 0 passes, anything else fails. */
  command: string
  /** For a subagent step: false keeps its agent's memory to each chat even when subagents share theirs. */
  shareMemory?: boolean
  /** For a subagent step: preload Claude's skills before turn 1; undefined defaults to true except for haiku. */
  preloadSkills?: boolean
  /** Specific skill names to preload when preloadSkills is on; undefined means all available skills. */
  skills?: string[]
  /** Local agent runtime executing this subagent step; omitted / 'claude' uses built-in Agent tool. */
  runner?: AgentRunner
}

/** `next`: runs after. `loop`: goes back to an earlier step. */
/** `advise`: from an advisor card to a step whose agents may ask its agents. */
/** `report`: from a report card to a step whose agents report what they did when it finishes. */
export type EdgeKind = 'next' | 'loop' | 'advise' | 'report'

/** Cards merged into one block on the canvas: they move together and can be saved for reuse. */
export type FlowBlock = { id: string; title: string; nodes: string[] }

/** A block saved to the sidebar: copies of its cards and the wires between them, placed anew. */
export type SavedBlock = { id: string; title: string; nodes: FlowNode[]; edges: FlowEdge[] }

/** A whole workflow to start a task from: its steps, wires and blocks, and the kind of task it fits. */
export type FlowTemplate = { id: string; title: string; use: string; nodes: FlowNode[]; edges: FlowEdge[]; blocks?: FlowBlock[]; builtIn?: boolean }

/** What a loop does once it has gone back `max` times. */
export type LoopLimit = 'continue' | 'stop' | 'ask' | 'draft-pr'

export type FlowEdge = {
  from: string
  to: string
  kind: EdgeKind
  /** The condition under which the wire is taken, in words; empty for always. */
  when: string
  /** For a loop: how many times at most it goes back. */
  max: number
  /** For a loop: what happens once the limit is reached. */
  onLimit: LoopLimit
  /**
   * What the step after it is handed: '' everything it needs, or `diff`, `failures`,
   * `summary`, `verdict`, or the person's own words.
   */
  payload: string
  /** For a plain wire: the later step's agents may ask this step's agents questions. */
  askBack: boolean
  /** For an advise wire with multiple advisor agents: per-agent ask condition by agent name ('__off' skips that agent on this wire). */
  whenByAgent?: Record<string, string>
}

export type Flow = {
  nodes: FlowNode[]
  edges: FlowEdge[]
  /** Attach the workflow to every prompt the person types. */
  everyPrompt: boolean
  /** The squads the sidebar lists, for squad steps to use. */
  squads: Squad[]
  /** Before each run, keep a git checkpoint of the work tree to roll back to. */
  checkpoint: boolean
  /**
   * Auto mode: the main agent may change the workflow as it runs (with the agent-flow
   * CLI) and spawn squads and subagents as it sees fit. Off: it runs the steps as drawn.
   */
  auto?: boolean
  /**
   * How far auto mode goes on substantive tasks, set with the mode slider: omitted is
   * Auto, `thorough` adds a tester per area, full reference checks and review passes,
   * `max` adds parallel builders from a written contract, a fixer per module and more
   * rounds. Only kept while `auto` is on.
   */
  depth?: 'thorough' | 'max'
  /**
   * Whether agents carry what they did from one chat to the next: squad members
   * (`team`) and subagent steps (`subagents`). Off: each chat's agents start fresh.
   */
  memory?: { team: boolean; subagents: boolean }
  /**
   * Whether earlier-step agents are explicitly instructed to tailor their TELL handoff
   * details to each next agent's specific job. Default true (omitted = on); false turns it off.
   */
  tailorHandoff?: boolean
  /**
   * Extra cross-agent models selected in Settings (stored as `<runner>:<modelId>`,
   * e.g. `antigravity:Gemini 4 Neon` or `claude:opus`) so they appear in every model
   * selector alongside the active session's own models. Empty/omitted = session models only.
   */
  extraModels?: string[]
  /**
   * Session-level disabled models (stored as `<runner>:<modelId>`). Models belonging to
   * the active session's runtime are shown by default and can be turned off per session here.
   */
  disabledModels?: string[]
  /** Blocks of merged cards. */
  blocks?: FlowBlock[]
  /** Blocks saved to the sidebar to place again. */
  library?: SavedBlock[]
  /** Whole workflows the person (or Auto mode) saved to start tasks from; the built-in ones are not stored. */
  templates?: FlowTemplate[]
}

export type FlowRun = {
  task: string
  isActive: boolean
  current: string | null
  statuses: Record<string, NodeStatus>
  /** How many times each step has started in this run. */
  runs: Record<string, number>
  note: string
  /** When each step last started and ended, in ms since the epoch. */
  started: Record<string, number>
  ended: Record<string, number>
  /** Tokens the step's agents used, as their turns reported them. */
  tokens: Record<string, number>
  /** What happened at each step: notes, what agents were asked, what they answered. */
  trace: Record<string, TraceEntry[]>
  /** The git checkpoint taken before the run, if any: a commit id to roll back to. */
  checkpoint: string
  /** The step the run started from, when it did not start at the top. */
  from: string
  /** What the agents said to each other in this run, oldest first. */
  messages?: FlowMessage[]
}

/** One message between agents in a run, or between an agent and Claude passing it on. */
export type FlowMessage = {
  at: number
  /** Who sent it and who it is for, by name; 'Claude' is the main agent. */
  from: string
  to: string
  /** tell: left for a later step; ask: a question; sent: a message on its way; reply: an answer back. */
  kind: 'tell' | 'ask' | 'sent' | 'reply'
  /** The step it belongs to, if any. */
  step: string
  text: string
}

export type TraceEntry = {
  at: number
  kind: 'note' | 'asked' | 'answered'
  /** The agent it concerns, by name, if any. */
  who: string
  text: string
}

declare module 'claude-code' {
  interface PluginState {
    'agent-flow': {
      flow: Shaped<Flow>
      run: Shaped<FlowRun>
      designing: string | null
      notice: string
      /** The editor's address while its server runs. */
      editorUrl: string
      /** What the pane's canvas has selected: a step id, or a wire as `from>to`. */
      selected: string
      selectedWire: string
      /** The pane shows the selected step's prompt field. */
      showPrompt: boolean
      /** A press waiting for its confirming second press. */
      confirm: string
    }
  }
}
