# Changelog

## [0.1.0] - 2026-12-03

- Node-based workflow editor with `main`, `subagent`, `discussion`, `squad`, `shell`, `advisor`, and `report` cards, live step telemetry, and undo/redo.
- Cross-agent support for Claude Code, Antigravity, Codex, OpenCode, dsh, Cursor, and ZCode via `cli/af.mjs`, `cli/run-local.mjs`, `cli/setup.mjs`, `server/standalone.mjs`, and `server/mcp-server.mjs`.
- Per-agent configuration for runtime, model, reasoning effort, tool access (`read-only` / `all`), preloaded skills, cross-chat memory, and system prompts.
- Cross-agent model picker in **Settings → Models** (default session-only; enable models from other runtimes one by one with automatic runtime routing).
- Tailored handoffs setting (default on) in **Settings → General**.
- Auto mode with full CLI control, team management playbook, and provider ToS boundaries.
- Windows frameless WebView2 desktop app (`app/`).
