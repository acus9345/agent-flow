# agent-flow
<img width="1280" height="800" alt="image" src="https://github.com/user-attachments/assets/1e0477b7-7eb0-4ab2-b67e-6246bf20ab33" />



A local node-based workflow editor for multi-agent coding sessions. Works with **Claude Code**, **Antigravity**, **Codex**, **OpenCode**, **dsh**, **Cursor**, and **ZCode** over a shared local server (`127.0.0.1:4747`), a desktop window, a CLI (`cli/af.mjs`), and an MCP server (`server/mcp-server.mjs`).

## What it does

- **Task bar and Messages panel:** Pick a chat in **Chats**. The task bar (left) sends a task to that chat's main agent as a workflow run; it starts on its own, without typing in the agent's own window. The **Messages** panel (right) shows the chat's raw messages from every agent, with who talks to whom, folds long ones behind **Show more**, and sends plain messages to the main agent or any agent of that chat.
- **Visual workflow graph:** Add steps (`main`, `subagent`, `discussion`, `squad`, `shell`, `advisor`, `report`), wire execution order (`next`) and retry loops (`loop`), and watch live step status, timing, and token counts update as a run progresses.
- **Persistent Chats sidebar & click-to-open:** Every session where `/agent-flow` was typed stays in the **Chats** sidebar even after closing or hibernating (until you delete it). Clicking a closed non-CLI session opens it via its native single-instance deep link (`claude://claude.ai/epitaxy/<id>`, `codex://threads/<id>`, `dsh://open?session=<id>`, `cursor://`, `zcode://`, `vscode://`, `opencode://`, `windsurf://`, `qoder://`, `kiro://`, `zed://`, `antigravity://`), keeping **Agent Flow** in front when switching sessions inside an already-running app and yielding focus when launching a closed app.
- **Native Antigravity hooks & live transcripts:** `cli/setup.mjs` installs `hooks/agy-hook.mjs` into `~/.gemini/config/hooks.json` (`SessionStart`, `PreInvocation`, `Stop`) for opt-in workflow attachment, queued follow-up delivery, and live `transcript.jsonl` streaming in the **Messages** panel.
- **Per-agent configuration:** Set each agent's runtime (`claude`, `antigravity`, `codex`, `opencode`, `dsh`, `cursor`, `zcode`), model, reasoning effort, tool access (`read-only` / `all`), preloaded skills, cross-chat memory, and system prompt.
- **Dynamic cross-agent models:** By default, model selectors show only the current session's models. Open **Settings → Models** to discover installed models from local CLIs (`agy`, `claude`, Codex `models_cache.json`) and enable cross-runtime models one by one with automatic CLI routing.
- **Auto mode & trigger modes:** Trigger defaults to **On send** (runs when you press Enter in Agent Flow). Switch to **Every prompt** to attach the workflow to substantive multi-step tasks typed in chat (ignoring questions and trivial 1–2 line edits, and resetting stale step badges on new turns). Drag the **Mode** slider from **Workflow** (steps as drawn) to **Auto** so the main agent plans and reshapes the workflow live through `cli/af.mjs` or MCP `flow_edit`, or further to **Thorough** (a tester per spec area, full reference checks and review passes) and **Max** (a written contract, builders and fixers in parallel, more test rounds; the most capable and the most expensive).
- **Dictation:** The mic beside Send turns speech into text on your own computer (Whisper large-v3-turbo; the graphics card when it can). Set it up once with `node cli/af.mjs dictation setup`.
- **Structured handoffs:** Wires support conditions (`if PASS`, `if FAIL`, custom text), loop limits (`--max`, `--on-limit`), agent-to-agent follow-up questions, and tailored handoffs (enabled by default in **Settings → General**).

## Benchmark

The task was to write a URL parser in plain JavaScript that behaves exactly like Node 24's built-in `URL`. Each result was graded on 6,668 generated cases that the agents never saw. Every run used Antigravity with Gemini 4 Neon (Medium) for all agents, on 21 December 2026.

| Run | Score | Cases passed | Time | Cost at API prices | Agent sessions |
|---|---|---|---|---|---|
| Agent Flow, **Auto** | 99.3 | 6,664 | 19 min | $5.97 | 6 |
| Agent Flow, **Thorough** | 100 | 6,668 | 43 min | $16.75 | 23 |
| Antigravity `/swarm` | 99.3 | 6,664 | 18 min | $9.46 | 7 |

- **Auto and `/swarm` tied on quality.** Auto cost 37% less and took about a minute and a half longer.
- **Thorough was the only run with every case right,** at 2.8 times Auto's cost and 2.2 times its time. The four cases the others missed are URLs such as `file:/C:x/%2e.`, where Node differs from the URL Standard. The task named Node as the reference; the other two gave the standard's answer.
- **This is Auto's second run.** The first, on v0.1.30, got the same score but took 65 minutes and $15.06, mostly because two replies ran past the model's output limit. v0.1.31 changed Auto's rules to prevent that, and the table shows the rerun on the same task. Thorough ran on v0.1.30.
- **Read it as one example.** It is our own test, with one task and one counted run each, so small differences may be chance. **Max** and a single agent with no workflow were not run on it. Costs are estimates from Agent HUD; on a plan, a run uses your limits instead.

## Quick start

### 1. Install skills and MCP server across local coding agents

Requires Node.js 22+ (23.6+ recommended for TypeScript CLI usage).

```bash
node cli/setup.mjs
```

This installs the `agent-flow` skill and registers the `agent-flow` MCP server for detected local agents (creating `.bak-agent-flow` backups before modifying existing configs).

### 2. Open the editor

Run `/agent-flow` inside a supported coding agent, or launch the standalone server and desktop window directly:

```bash
node cli/af.mjs open
```

On Windows, `app/bin/agent-flow.exe` opens a frameless WebView2 window connected to `127.0.0.1:4747` (built from Rust sources in `app/`). On macOS/Linux, `open` starts `server/standalone.mjs` and opens the editor URL in your browser.

## Canvas controls

- **Move a card:** Left-drag the card.
- **Multi-select cards:** Left-drag a selection box on empty canvas, or `Shift+Click`.
- **Pan canvas:** Right-drag (or middle-drag) on the canvas. Plain right-click opens the context menu.
- **Add a step:** Double-click empty canvas, right-click the canvas, or click/drag from the left palette.
- **Wire steps:** Drag from a card's grey **next** dot to the following step, or from its orange **loop** dot back to an earlier step (or itself). Click a wire label to edit conditions, payloads, and loop limits.
- **Advisors and report cards:** Drag from an Advisor's blue dot or a Report card's green dot to any step.
- **Blocks:** Select multiple cards, right-click → **Merge into a block**, and save reusable blocks to the sidebar.
- **Shortcuts:** `Ctrl+Z` / `Ctrl+Shift+Z` undo/redo, `Ctrl+F` find step, `F` fit view, `Delete` remove selection, `F5` reload UI.

## CLI and MCP tools

```bash
node cli/af.mjs show
node cli/af.mjs runners
node cli/af.mjs add subagent --title "Security review" --model opus --effort high --read-only --after review
node cli/af.mjs set "Security review" --runner antigravity --model gemini-3.1-pro
node cli/af.mjs wire review fix --when "if FAIL" --max 3 --on-limit ask
node cli/af.mjs settings --tailor-handoff on --extra-models antigravity:gemini-3.1-pro,antigravity:gemini-3-flash
node cli/af.mjs arrange
node cli/af.mjs help
```

MCP tools exposed by `server/mcp-server.mjs`: `flow_open`, `flow_show`, `flow_edit`, `flow_step`, `flow_runners`, `flow_run_agent`, `flow_run_result`.

## Building the Windows desktop binaries (optional)

```bash
cargo build --release --manifest-path app/Cargo.toml
```

Copy `app/target/release/agent-flow.exe` and `app/target/release/agent-flow-server.exe` to `app/bin/`.

## Security and ToS boundaries

- The local server binds to `127.0.0.1` only, rejects non-localhost `Host` / `Origin` headers, and requires a per-session random access token on every API request.
- Cross-agent execution (`cli/run-local.mjs`) invokes only official, unmodified local CLIs authenticated with your own credentials or API keys. It never extracts, copies, or proxies OAuth tokens between providers.
