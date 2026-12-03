# Changelog

## [0.1.1] - 2026-12-03

- Add native Antigravity MCP App side pane (`aux_pane` + `global` entrypoints on `flow_open`, app-only tools `flow_app_state` / `flow_app_op` / `flow_app_poll` / `flow_app_models`, and `ui/message` submission in `server/editor.html`) so running a task or sending a message from Agent Flow wakes up an **idle** Antigravity chat immediately and delivers straight into the real conversation (both inside Antigravity's side pane and from the desktop `agent-flow.exe` window while the side pane is open).
- Add native Antigravity lifecycle hooks (`hooks/agy-hook.mjs`, installed into `~/.gemini/config/hooks.json` by `cli/setup.mjs`) for `SessionStart`, `PreInvocation`, and `Stop` — auto-registering live Antigravity conversations, injecting **On send** workflows + Auto-mode rules directly into the open chat, claiming `/agent-flow`, and delivering queued tasks mid-turn without spawning separate headless runs.
- Add real Antigravity `transcript.jsonl` parsing in `hooks/transcript.ts`, `hooks/register.tsx`, `server/standalone.mjs`, and `app/src/server.rs` so live Antigravity conversations appear in Agent Flow's **Messages** panel and refresh automatically.
- Add confirmation warning when switching an agent's model or runtime across providers (explaining that preloaded skills switch to the target runtime and most in-chat context/resume history will not carry over), and clarify the composer placeholder for hook-controlled vs. headless MCP sessions.
- Add `block` (`list`, `merge`, `join`, `leave`, `rename`, `ungroup`, `save`) and `library` (`list`, `insert`, `rename`, `rm`) CLI commands to `cli/af.mjs`.
- Strengthen Auto-mode instructions in `hooks/prompts.ts` and `server/mcp-server.mjs` so the main agent actively reshapes workflows, teams, prompts, wires, and blocks.
- Dynamically discover real installed models from local CLIs (`agy`, `claude`, and Codex `models_cache.json`) for **Settings → Models** instead of using a static hardcoded list, with a **Refresh models** button and `GET /api/models` endpoint (with zero Windows console flashes).
- Register MCP client sessions (Antigravity, Codex, Cursor, OpenCode, dsh, ZCode) in the live Chats sidebar via `POST /api/hello` with a 3-second heartbeat, 30-second server TTL, `live.json` token priority, and automatic restore on MCP startup.

## [0.1.0] - 2026-12-03

- Node-based workflow editor with `main`, `subagent`, `discussion`, `squad`, `shell`, `advisor`, and `report` cards, live step telemetry, and undo/redo.
- Cross-agent support for Claude Code, Antigravity, Codex, OpenCode, dsh, Cursor, and ZCode via `cli/af.mjs`, `cli/run-local.mjs`, `cli/setup.mjs`, `server/standalone.mjs`, and `server/mcp-server.mjs`.
- Per-agent configuration for runtime, model, reasoning effort, tool access (`read-only` / `all`), preloaded skills, cross-chat memory, and system prompts.
- Cross-agent model picker in **Settings → Models** (default session-only; enable models from other runtimes one by one with automatic runtime routing).
- Tailored handoffs setting (default on) in **Settings → General**.
- Auto mode with full CLI control, team management playbook, and provider ToS boundaries.
- Windows frameless WebView2 desktop app (`app/`).
