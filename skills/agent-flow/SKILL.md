---
name: agent-flow
description: Open, inspect, edit, and run Agent Flow visual multi-agent workflows from any local coding agent (Antigravity, Codex, OpenCode, dsh, Cursor, ZCode, or Claude Code), including editing subagent prompts, reporting live step progress, and delegating steps to other local agents.
---

# Agent Flow (Cross-Agent Skill)

Use Agent Flow to view, edit, and execute node-based multi-agent workflows with a live visual canvas (`http://127.0.0.1:4747`). It shares the same live chart and store across **Claude Code**, **Antigravity**, **Codex**, **OpenCode**, **dsh**, **Cursor**, and **ZCode**.

## Preferred: MCP Tools (when the `agent-flow` MCP server is connected)

- `flow_open`: Launch/ensure the Agent Flow window and server, register this chat in **Chats**, and read the active workflow. Always pass `chat` (current conversation ID if known), `label` (a concise session title like `"<project>: <short topic>"`), and `cwd` (current workspace folder) so this conversation appears by its real session name instead of just the app name.
- `flow_show`: Inspect all steps, prompts, models, local agent runtimes (`runner`), wires, advisors, report cards, and squads.
- `flow_edit`: Reshape the graph live (add/patch/remove steps, edit subagent prompts & squad agent roles, assign local agent runtimes, wire next/loop/advise/report edges, toggle auto mode, or arrange).
- `flow_step`: Report live progress (`running`, `done`, `failed`, `skipped`) for each step ID so the canvas lights up as you work.
- `flow_peek`: Read another chat's recent messages, tool calls and subagents (Claude Code or Antigravity) to see what it is doing; leave `chat` out to list recent chats. CLI: `node cli/af.mjs peek [<chat>] [--last N]`.
- `flow_runners`: Check which local coding agents are installed and ready on this machine.
- `flow_run_agent`: Delegate a step to another local agent (`claude`, `antigravity`, `codex`, `opencode`, `dsh`, `cursor`, `zcode`). A run longer than about 2 minutes returns a job id and keeps going.
- `flow_run_result`: Wait for that job's output (call again while it is still running), or stop it with `cancel: true`. Never start the same run twice.

## CLI Fallback (works in every agent shell, no MCP required)

Replace `<AF>` with `<AGENT_FLOW_DIR>`:

```bash
# Open the Agent Flow desktop window (auto-starts standalone server if no session is hosting it)
node "<AF>/cli/af.mjs" open

# Inspect the active workflow and installed local agents
node "<AF>/cli/af.mjs" show
node "<AF>/cli/af.mjs" runners

# Edit workflow & subagent prompts live
node "<AF>/cli/af.mjs" set <step> --prompt "You are a strict reviewer..." --runner codex --preload-skills on
node "<AF>/cli/af.mjs" squad set-agent core-team Worker --role "Implement changes..." --runner antigravity
node "<AF>/cli/af.mjs" agents <step> set <name> --role "..." --runner dsh
node "<AF>/cli/af.mjs" arrange

# Report live step progress to the canvas
node "<AF>/cli/af.mjs" step <step-id> running --note "Starting review"
node "<AF>/cli/af.mjs" step <step-id> done --note "VERDICT: PASS"
node "<AF>/cli/af.mjs" step done --note "Workflow complete"

# Run any step on another local agent directly
node "<AF>/cli/run-local.mjs" --runner codex --prompt "Review git diff" --read-only
```

## Auto-Mode Editing Rules
- Always run `flow_show` (or `af.mjs show`) before editing so you know existing step IDs and wires.
- When running a workflow, report `running` before each step and `done`/`failed`/`skipped` when it finishes, then report whole-workflow `done` (no step ID) at the end.
- If a step or squad member has a `runner` set (e.g., `codex`, `antigravity`, `opencode`, `dsh`, `cursor`, `zcode`), execute it with `flow_run_agent` (or `run-local.mjs --runner <runner>`), passing its role/prompt, task, and read-only flag.
