# Changelog

## [0.1.1] - 2026-12-03

- Add `block` (`list`, `merge`, `join`, `leave`, `rename`, `ungroup`, `save`) and `library` (`list`, `insert`, `rename`, `rm`) CLI commands to `cli/af.mjs`.
- Strengthen Auto-mode instructions in `hooks/prompts.ts` and `server/mcp-server.mjs` so the main agent actively reshapes workflows, teams, prompts, wires, and blocks.
- Register MCP client sessions (Antigravity, Codex, Cursor, OpenCode, dsh, ZCode) in the live Chats sidebar via `POST /api/hello` with a 3-second heartbeat, 30-second server TTL, live.json token priority, and end-to-end Run/Send task execution via local CLIs.
- Dynamically discover real installed models from local CLIs (`agy`, `claude`, and Codex `models_cache.json`) for **Settings → Models** instead of using a static hardcoded list, with a **Refresh models** button.

## [0.1.0] - 2026-12-03

- Node-based workflow editor with `main`, `subagent`, `discussion`, `squad`, `shell`, `advisor`, and `report` cards, live step telemetry, and undo/redo.
- Cross-agent support for Claude Code, Antigravity, Codex, OpenCode, dsh, Cursor, and ZCode via `cli/af.mjs`, `cli/run-local.mjs`, `cli/setup.mjs`, `server/standalone.mjs`, and `server/mcp-server.mjs`.
- Per-agent configuration for runtime, model, reasoning effort, tool access (`read-only` / `all`), preloaded skills, cross-chat memory, and system prompts.
- Cross-agent model picker in **Settings → Models** (default session-only; enable models from other runtimes one by one with automatic runtime routing).
- Tailored handoffs setting (default on) in **Settings → General**.
- Auto mode with full CLI control, team management playbook, and provider ToS boundaries.
- Windows frameless WebView2 desktop app (`app/`).
