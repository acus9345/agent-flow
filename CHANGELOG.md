# Changelog

## [Unreleased]

## [0.1.4] - 2026-12-05

- Keep **Workflow** as the default mode and **On send** as the default trigger across new chats and reloads.
- Fix UI engineering invariants: raise offline chat label contrast to WCAG AA (`4.91:1`), keep sidebar delete controls persistently visible with `44px` coarse-pointer hit targets, prevent `.chat` focus-ring clipping, and add `overscroll-behavior: contain` to prompt textareas.
- Update README documentation for v0.1.3+ features.

## [0.1.3] - 2026-12-05

- Persist every session where `/agent-flow` was typed in the **Chats** sidebar so closed or hibernated sessions never disappear until explicitly deleted.
- Click closed non-CLI sessions in the sidebar to open them via single-instance deep links (`claude://claude.ai/epitaxy/<id>`, `codex://threads/<id>`, `dsh://open?session=<id>`, `cursor://`, `zcode://`, `vscode://`, `opencode://`, `windsurf://`, `qoder://`, `kiro://`, `zed://`, `antigravity://`), keeping **Agent Flow** in front when switching sessions inside an already-running app while yielding focus when launching a closed app.
- Embed the multi-size Agent Flow app icon (`icon.ico`) into both `agent-flow.exe` and `agent-flow-server.exe` plus matching window icon and browser favicon.
- Fix camera fitting when switching between workflow charts (instant snap, dock-aware centering, empty-chart reset, wider zoom-out range) and set **On send** as the default trigger mode.
- Refine **Auto + Every prompt** mode: ignore trivial 1–2 line edits/questions, reset stale step badges on new turns, and align `"On send"` vs `"Every prompt"` labels across Claude Code and Antigravity.
- Polish node card & wire pill UI: unified global `<select>` styling, concentric participant pills, port dots inside card edges, and memoized wire pills with `200ms` highlight delay (no zoom) and `400ms` clipped-text expand delay.

## [0.1.2] - 2026-12-04

- Update server.rs, agent-flow-server.exe, editor.html, mcp-server.mjs, standalone.mjs, agy-hook.mjs, flow.ts, register.tsx, af.mjs, run-local.mjs, and GUIDE.md.

## [0.1.1] - 2026-12-03

- Add native Antigravity lifecycle hooks (`hooks/agy-hook.mjs`, installed into `~/.gemini/config/hooks.json` by `cli/setup.mjs`) for `SessionStart`, `PreInvocation`, and `Stop` — auto-registering live Antigravity conversations in `agent-flow.exe`, injecting **On send** workflows + Auto-mode rules directly into the open Antigravity chat, claiming `/agent-flow`, and delivering queued mid-turn follow-ups without spawning separate headless runs.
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
