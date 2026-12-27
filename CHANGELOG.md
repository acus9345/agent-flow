# Changelog

## [0.1.36] - 2026-12-27

- Fixed: on Windows, dsh and Cursor steps got only the first line of their prompt, and Codex, OpenCode and Claude installed with npm did not start at all (`spawn EINVAL`). All of them are `.cmd` files there. The program inside is now started directly.
- Fixed: a prompt too long for a Windows command line ended the standalone server. The step now fails and says why.
- Fixed: the store file is replaced in one step. Before, a server, an MCP server and the Antigravity hook could read it half written, take it for empty and save that over every workflow. A store that can't be read is kept as `<file>.unreadable`.
- Fixed: a request for `//` ended the standalone server.
- Fixed: `cli/setup.mjs` replaced a config file with comments in it, such as `opencode.json`, by one that only held Agent Flow. It now leaves the file alone and prints what to add.

## [0.1.35] - 2026-12-26

- Fixed: copies of compacted chats stayed in the chat list when the chat was closed or still ran an older version of Agent Flow, because each chat marked only its own old ids. The chat that hosts the editor now marks them for every chat, from the Claude app's records, within a few seconds. One chat running this version is enough: the others can stay closed or on an older one.

## [0.1.34] - 2026-12-25

- Fixed: a chat could show up several times in the chat list after it was compacted. The Claude desktop app can give a compacted chat a new id, and each one stayed in the list as a chat of its own. The chat is now listed once, under its newest id, and the editor moves to that id if it was showing an older one. A fork is still listed beside the chat it came from. Older copies already in the list go away once their chat is open in the app. `flow_peek` and `af peek` list such a chat once too, and still read an older id when you name it.

## [0.1.33] - 2026-12-23

- Fixed: while a step was running, the desktop window used about half of one CPU core, even with other windows covering it. The step's glow and the moving wire were redrawn at the screen's full rate, 165 times a second on the PC where this was measured. They now move 12 times a second and stop while the window is covered or minimized. Measured with one running step and a moving wire: 45% of a core before, 6% now, and under 1% while covered. In a browser tab, too, they are slower and stop while the tab is hidden.

## [0.1.32] - 2026-12-22

- Fixed: Auto mode's rules and the chart guide used out-of-date plan-usage weights. They took Haiku 5.5 to weigh the same as Haiku 4.5 and said Haiku saves only about half against Opus. A new measurement puts Haiku 5.5 at about 1/21 of Opus per token, and Sonnet at about half of Opus, while Haiku requests over 100,000 tokens use about 5.5 times more per token. The advice now says to use Haiku freely for mechanical steps and keep its context small. Core work stays on Opus. `docs/plan-usage.md` has the new numbers, including Opus 5.6 and Sonnet 5.6, and keeps the September ones for Haiku 4.5. They are still one person's unofficial measurement.
- The model selector shows which version each Claude model is: Opus 5.6 and Sonnet 5.6 (both new), Haiku 5.5 and Fable 5.2. Saved charts need no change, because `opus` and `sonnet` already run the newest version once Claude Code is up to date (checked on 2.1.355). To keep an agent on an older version, add its ID, such as `claude-opus-5-5`, under Settings → Models → Add custom model.
- Fixed: with Auto mode on for every prompt, the agent got the last job's task as this one's instructions, because the chart still held it. It is now told that tasks on the chart may be left over and that the prompt is the task.
- Fixed: turning "Tailor handoffs" back on or removing the last extra model could be undone. In Antigravity and other agents outside Claude Code it was never saved; in Claude Code the old setting could come back when it was changed while the editor showed another chat.
- Fixed: in Antigravity, workflow prompts left out the templates you saved.
- Fixed: the desktop window kept its dark border, and its dark background while loading, in the light theme. It now follows the editor's theme and opens in the one it last showed.

## [0.1.31] - 2026-12-21

- Auto mode now weighs models by how fast they use your plan's limits, not by API price. On a Claude plan, Opus uses only about 1.5 times what Sonnet does, so it gets the core work, Haiku gets mechanical steps, and Fable only the one step that needs it. When the session runs on Fable, subagents get Opus instead of inheriting Fable. In Antigravity, Neon gets the core work, Hydrogen side steps and Carbon only the step that needs it. Thorough's hunters now use Opus instead of Fable on a Claude plan. The numbers are unofficial community measurements: `docs/plan-usage.md` lists them with their sources and caveats.
- Fixed: running `tests/verify-collab.mjs` opened a Google sign-in tab for Antigravity. Its test servers asked agy for its models from a temporary home folder where agy isn't signed in. They no longer run agy, and the suite takes about 17 seconds instead of 2 minutes.
- The editor has a light theme. Settings → General → Theme picks Dark, Light or System; Dark stays the default. System follows your computer's setting (or the Claude app's when the editor is open in it) and switches when that changes. The light colors keep the contrast the dark ones have, so text, borders and wires are as easy to read in both. Dark is unchanged. Browsers too old for CSS `light-dark()` (Safari before 17.5) keep the dark theme.
- Leaner hunts in Build, then hunt, which Auto uses for anything built to match a reference. Hunters now make their cases with generators in a script, about 1,000 each, and keep every reply short. In our URL-parser benchmark, two Auto hunters each lost about 21 minutes to one reply that ran past the model's output limit and was thrown away: roughly 43 of the run's 65 minutes and $8 of its $15. Hunters also save their comparison scripts. After fixing, the builder reruns those scripts itself, and a second round of hunters runs only where they still fail or the first round found several separate causes in ordinary input. Thorough keeps its own numbers and rounds.

## [0.1.30] - 2026-12-21

- Fixed: when the shared editor server went away, each open session could start its own, so the editor showed one chat and the others sat on servers nobody looked at. Sessions now agree on which one starts it, and a session whose server is not the one in use shuts it and joins the other. A session with this fix also takes the editor over from one without it.
- New check `tests/verify-hosts.mjs` (run with Bun): several sessions at once against real servers, through a lost server, a taken port, an older server and a store that will not lock.
- Dictating now looks like the Claude desktop app: the text goes on top, with words that have settled (whole sentences two passes agree on) in normal text and the words still changing in muted italics, and the bottom row shows a waveform of the last few seconds with a stop button beside Send. Before, a style meant for another part of the editor pushed the mic button into the Send button while recording. Send is now a rounded square, like Claude's.
- Agents now also check for names they remember from the reference program, not only ones they read: before the final review they search the project for the internal names they know from its source and rename them. In our semver benchmark a Max run passed every case but scored 0 because a fixer wrote one such name from memory.

## [0.1.29] - 2026-12-21

- Dictation: a microphone button beside Send. Words appear while you speak, and when you stop (click the mic again or press Enter) the whole recording is read again for the final text; Esc throws it away. It runs on your computer with Whisper large-v3-turbo, on the graphics card when it can, with the words already in the box and the chart's step names as hints. Run `af dictation setup` once (about 3 GB with the graphics-card libraries, 1.7 GB without). The model unloads after 10 minutes unused.
- The task box looks like the Claude desktop app's: one row while the text fits on a line, with add, mic and send as round buttons; longer text or attached files put the text on top and the buttons under it.
- Sliding the mode up to Max shows "Uses your usage limits faster" where the title was for about a second and a half, then the title comes back. The box no longer grows.
- The Mode menu is now a slider with four stops: **Workflow** (steps as drawn), **Auto**, **Thorough** and **Max**. Thorough adds what made Claude Code's Ultracode score higher in our benchmark: the reference treated as the truth with every data table checked in full, one tester for each area of the spec plus one for limits, a list of what earlier rounds found, and `/simplify`, `/code-review high` and `/security-review` before the end, while one builder still does the fixing. Max adds a written design with builders in parallel, a fixer for each module and a test curator, test rounds until two in a row find nothing, a coverage check, and the strongest model at max effort. It costs the most. The CLI's `mode` command takes `workflow`, `auto`, `thorough` or `max`.
- Testers now run one process at a time with a memory cap. Several running at once could use up the computer's memory.
- `hard-tests` now says to check data tables (character properties, emoji sequences, keyword and error-message lists) against the reference in full rather than by sample, and to give the deepest nesting and the largest inputs their own cases.
- New template `build-and-hunt`, for building something that must behave exactly like an existing program or standard (an interpreter, parser, regex or query engine, file format). One agent builds it; then 3 to 6 fresh hunter agents, each with one or more areas of the spec, compare it with the reference, and the builder fixes what they report. A second round runs only for areas where the first found bugs in ordinary input. Hunters use a mid-tier model when the reference can be run, since the reference judges every case. Auto mode picks it for that kind of work; Thorough and Max hunt with more agents and rounds.
- Agents now use the reference program as a black box: they run it and compare the output, and copy none of its code, internal names or regexes into the project, comments included. In our semver benchmark a Max run passed every case but scored 0 because names from the real library ended up in its source. Testers also skip hostile objects such as proxies and throwing getters unless the spec names them.
- `hard-tests` now has comparisons include error types and messages, and allows a well-known library that does the same job as the reference, installed outside the project.
- The editor's sidebar can be resized by dragging its right edge, like the Messages panel. The width is kept for next time; drag it to the left edge to hide the sidebar, double-click the edge for the default width, or focus it and use the arrow keys.

## [0.1.28] - 2026-12-16

- New skill `hard-tests`, for code whose bugs hide from example tests: concurrency, recovery, parsers, query engines and anything that must match an existing program. It has agents compare against a reference or a simple model, run hundreds of seeds, and check that the system recovers by itself after a fault. Auto mode loads it only for that kind of work.
- For that kind of work, every area the spec names now gets generated cases before the first review, including input that must be refused, commands in any order and full-size data. Reviewers check those areas first.
- Fix loops stop once a re-review finds only rare corners of the last fix. Before, a run could spend three reviews on one small feature.
- Build and review: the builder runs timing and fault tests over many seeds, and the reviewer also looks for work that gets stuck, not only wrong results.
- `hard-tests` also says to give each kind of state change (a takeover, a restart, a handover) its own seeded test: accept one last request, force the change straight after it, stop the faults and send nothing more. A random run that goes quiet once at the end rarely lands on that moment.
- `hard-tests` also says to generate recursive input (expressions, patterns, queries, nested formats) as trees two to four levels deep, and, with a reference, to count the inputs it accepts and yours refuses and get that to zero first. One wrong refusal loses the whole input.
- Fixed: a chat continued under a new id (after compacting, forking or resuming) lost its workflow, and "Every prompt" stopped working in it. It now keeps the workflow and settings of the chat it came from, and the editor follows it.
- Fixed: "Every prompt" turned on for a chat in the editor did nothing until `/agent-flow` was typed in that chat.

## [0.1.27] - 2026-12-14

- Agents no longer preload every installed skill. Before, each step and squad agent (except Haiku) started with all of them in full, about 145k extra tokens per agent on a PC with many skills. Now none are preloaded, the run rules tell the main agent to pick the few a job needs (`--skills a,b`), and an agent can still open any skill itself. Skills or a preload switch you set yourself on an agent are kept.
- `af ... --skills a,b|all` also turns preloading on, and `--skills none` turns it off. `af show` and `flow_show` list preloaded skills only where there are some.
- Reviews now check test coverage: builders write a test for each requirement and say which test covers what, and the reviewer fails the step when a requirement has none. Before, a step could pass with tests missing.
- Auto mode now starts from one agent and adds more only for a named reason: a costly mistake the tests could miss, an unclear cause, or work too big for one agent. In our benchmark, one agent got the same full marks as bigger charts in less time and for less than half the cost. The Small change template is now called One agent, and Feature is called Build and review.
- New template: Feature in parallel parts (`parallel-feature`), for work too big for one agent.
- The built-in templates run their checks with a shell step instead of an agent. A shell step with a job but no command finds the project's own test commands when it runs, and its pass and fail wires are described by exit code.
- After a fix, the reviewer checks the fix and the issues it answers instead of every file again. The full test suite still runs first.
- The main agent skips the written plan when the spec already sets the modules, and Build and review no longer has a separate plan step.
- `af template use` sets a whole chart up in one command: `--task` or `<step>="<its task>"` fill in the tasks, `--without` drops steps, `part-c="..."` adds a parallel builder, `--start` reports the first steps as running. It prints the chart, so no `show` is needed. `af step` takes several steps at once, and `--end` also ends the run. Before, an agent could spend two minutes on this.
- Fixed: `af rm` on a review step could rewire "the checks passed" to the fix step.

## [0.1.26] - 2026-12-13

- Fixed: the Patch Antigravity switch slid to on by itself each time Settings opened. It now shows its real state without animating.

## [0.1.25] - 2026-12-13

- The Antigravity patch is now a setting, off by default: Settings → General → Antigravity → Patch Antigravity (or `af guard on|off`). While it is off, opening Agent Flow changes nothing in Antigravity and adds no scheduled task. Turning it off restores Antigravity's original files and removes the task. If Antigravity is open, the change waits until you quit it.
- When a task can't go straight into Antigravity because the patch is off, a popup says what the patch changes and offers to turn it on. "Not now" holds until the editor reloads.
- If v0.1.24 already patched Antigravity on your PC, the switch shows on and the patch stays until you turn it off.
- Turning the patch on also starts the bridge that carries tasks into Antigravity. Before, it had to be started by hand.
- Security: the patch no longer sets `remote-allow-origins=*` on Antigravity's debugging port, and the bridge and control ports refuse requests from web pages. Programs on this PC can still use them. An app that is already patched gets this the next time it quits.
- Fixed: Antigravity steps with a model set failed, because `agy` wants the exact name ("Gemini 4 Neon (Medium)") and refuses a separate effort. The model and effort now map to that name.
- Fixed: read-only Antigravity steps could not run commands such as `npm test`. They can now, and Antigravity's file-writing tools are denied. A shell command can still write files; the prompt tells the agent not to.
- Fixed: `flow_run_agent` runs longer than 3 minutes were dropped by Antigravity while the agent kept working unseen. After 2 minutes the tool now returns a job id, and the new `flow_run_result` tool waits for the output or cancels the run. The default limit is 30 minutes, up from 5.
- `HOST_VERSION` 27.

## [0.1.24] - 2026-12-13

- The Antigravity patch guard ships inside Agent Flow (`guard/`). `af open` patches Antigravity and adds a scheduled task that repairs the patch after updates; `af guard` runs the guard directly. 0.1.25 makes this a setting that is off by default.

## [0.1.23] - 2026-12-10

- Smooth zoom: mouse-wheel zoom eases toward its target around the pointer (about 90% of the way in 160 ms) instead of jumping about 14% per notch. Quick notches add up, and the +/− buttons ease the same way around the center. Trackpad pinches still zoom directly, and reduced motion keeps zoom instant.

## [0.1.22] - 2026-12-09

- Peek: any agent in a workflow can read another chat's recent messages, tool calls and subagents, for both Claude Code and Antigravity chats. Use `flow_peek` (built into Claude Code and on the `agent-flow` MCP server for Antigravity, Codex and the others) or `af peek [<chat>] [--last N]`. With no chat it lists recent chats by title. The run rules tell the main agent about it and to pass it on to the agents it spawns.

## [0.1.21] - 2026-12-09

- Fixed: the squad switch under Settings → Teams turned itself off again. A chat still running pre-0.1.19 code was hosting the editor and dropped `peerTalk` when saving. `HOST_VERSION` is now 26, so a chat with the new code takes the editor over.

## [0.1.20] - 2026-12-09

- Member-to-member messaging for each squad is now a switch under Settings → General → Teams, replacing the squad ⋯ menu item.

## [0.1.19] - 2026-12-09

- Runs in Claude Code no longer repeat the workflow's fixed rules in every run prompt. Those rules now live in a new `agent-flow-run` skill, which the agent loads once per conversation. They cover progress reports, wires and loops, talking between steps, advisors, reports and the Auto mode guide. The prompt keeps the task, the steps, the CLI command, the template list and the model list. An Auto run prompt drops from about 13.9k to 6.4k characters, and every-prompt mode saves the same amount on each message. Antigravity and the standalone server still send the rules inline. The skill is generated from `hooks/prompts.ts` by `cli/build-run-skill.mjs`, and a test fails if the two drift apart.
- The team advice in `cli/GUIDE.md` and the Auto mode rules has been checked against the full text of "Towards a Science of Scaling Agent Systems" (arXiv 2512.08296). The 3–5× token figure is now about 4× the turns with a lead. Tool-heavy steps are described as gaining little from a team, rather than always doing worse. The guide now also gives the error-reduction figure for checked teams and warns against putting cheap models on the core work.
- Squad members now report only to their lead by default, instead of also messaging each other directly. In the scaling study, a lead plus peer-to-peer talk had the most overhead (515%) and the most coordination failures. To turn peer talk back on for a squad, use the squad's ⋯ menu (Let members message each other) or run `af squad peer-talk <squad> on`. This also applies to existing squads, which switch to lead-only until you turn it back on.

## [0.1.18] - 2026-12-08

- A chat with no workflow of its own starts in the mode last picked (Auto or Workflow), stored as `auto-default`. Before, a new chat started in Workflow mode with no steps even when you used Auto everywhere else.
- Sending to another chat whose workflow is in Workflow mode with no step on is refused with "Turn on at least one step first." (and the prompt goes back in the box), instead of sending a run with an empty step list. `HOST_VERSION` 25.
- A refused run (no step turned on, no task, or the run could not start) puts its prompt back in the task box instead of losing it. Notices carry a count (`noticeSeq`), so the same refusal twice still shows, and an old notice from another chat's host is not shown again.

## [0.1.17] - 2026-12-08

- Auto mode no longer shows "Turn on at least one step first.": switching to Auto or starting a run clears it, and the page never shows it while Auto is on. `HOST_VERSION` 23.

## [0.1.16] - 2026-12-08

- Settings → Discover says what a skill needs beyond its `SKILL.md`: the command it runs (`ship`, `deskcrew`, `ego-browser`) and whether that is on PATH here, or the plugin it comes from, whose hooks a copied skill leaves behind (`needs` and `plugin` in `cli/discover-skills.json`). `HOST_VERSION` 22.

## [0.1.15] - 2026-12-08

- Sidebar section arrows (Steps, Chats, Templates, Saved blocks) fold their section; folded sections stay folded (`server/editor.html`).
- Hovering or focusing a template shows its workflow as a small flowchart: steps, branches, `if` wires and loops (`templateList` sends each template's shape, `hooks/flow.ts`).
- A subagent can become a squad member: right-click it (in Subagents or on its card) and pick a squad or a new squad, or drag it onto Squad in the sidebar and click a squad, a member, + Add agent or +. Its step becomes that squad's step with the same place, wires and task. The squad change and the step change are one op (`step` on `squad` / `squad-agent` add). `HOST_VERSION` 21.
- `af unlink` with no kind flag removes the one wire between two steps whatever its kind, and fails when there is none or several.

## [0.1.14] - 2026-12-07

- Settings pages drop their intro paragraphs and helper lines; Discover cards show a title and one short line (`server/editor.html`, `cli/discover-skills.json`). A session running this version takes over the editor from sessions running older code, so the new skill lists, Discover and templates show up (`hooks/register.tsx`).

- Workflow templates: whole charts for a kind of task. Six are built in (Small change, Bug fix, Feature, UI change, Research, Release), and any chart can be saved as one with a note on the tasks it fits. Auto mode now starts by loading the template that fits the task, then adapts it, and saves a new one when it builds a workflow no template covers. Loading a template replaces only the steps and wires; squads and settings stay, and Undo brings the old chart back. They are in the sidebar under **Templates** (**+** saves the chart), the CLI (`templates`, `template use | save | set | rm`) and the MCP server's `flow_edit` (`hooks/flow.ts`, `hooks/prompts.ts`, `cli/af.mjs`, `server/editor.html`, `server/mcp-server.mjs`, `server/standalone.mjs`, `hooks/register.tsx`, `cli/GUIDE.md`).

- Any skill for any team member: Preloaded Skills lists the installed skills of every local agent (Antigravity, Claude, Codex, OpenCode, dsh, Cursor, ZCode and the shared `~/.agents/skills`), and an agent's skill picker offers skills from other agents too. A skill the agent doesn't load natively goes into its prompt as a file to read before it starts (`hooks/register.tsx`, `server/editor.html`).
- **Import .skill…** (in Preloaded Skills and in each agent's picker) installs a `.skill` or `.zip` file, a `SKILL.md`, or a skill folder into `~/.agents/skills`, asking before it replaces a skill of the same name (`cli/import-skill.mjs`, `hooks/register.tsx`, `server/editor.html`).
- Settings → **Discover** lists recommended skills (`cli/discover-skills.json`), each with **Install for every agent** and **Add to…** a squad member or subagent step (`hooks/register.tsx`, `server/editor.html`).

## [0.1.13] - 2026-12-07

- Auto mode and `cli/GUIDE.md` size teams by the findings of "Towards a Science of Scaling Agent Systems" (Kim et al., arXiv 2512.08296): start from one agent; keep sequential work, tool-heavy steps and tasks one strong agent already handles with a single agent; use 2–4 parallel agents only for independent parts (separate sources, files or questions); and always have a lead, a `shell` step or a read-only reviewer check parallel results. The guide's topology table now separates sequential features from features that split into disjoint parts, and adds research across many sources (`cli/GUIDE.md`, `hooks/prompts.ts`).

## [0.1.12] - 2026-12-06

- Only Claude Code chats are resumed with `claude --resume`: the check matched any client name containing `cli` (such as `gemini-cli`), so a run or message for another agent's chat could start Claude on that chat's id. It now matches Claude's own client names only (`hooks/register.tsx`, `app/src/server.rs`, `server/standalone.mjs`). In the standalone server, a chat of an agent with no local runner now fails with a clear note instead of falling back to Claude, and a chat is only ever run by its own agent's CLI, never by another agent's in an unrelated conversation (`server/standalone.mjs`). A chat saved with no client name counts as Claude's only when a Claude Code transcript exists for it (`hooks/register.tsx`, `app/src/server.rs`, `server/standalone.mjs`), and the MCP server now says which agent owns each chat it registers (`server/mcp-server.mjs`).
- A run sent to an agent the MCP server has no local runner for fails with a clear note instead of running on Claude (`server/mcp-server.mjs`).
- The local runner's `claude` invocation also ends its options with `--` and runs without the parent session's markers (`cli/run-local.mjs`).
- `claude --resume` calls end their options with `--`, so a message starting with `-` is never read as a flag; `--model` / `--effort` come before it (`hooks/register.tsx`, `app/src/server.rs`).
- A resume that fails or times out marks that chat's run as failed instead of leaving it on "Running via claude --resume…" (`hooks/register.tsx`).
- The Rust server's Messages `say` path keeps attachments and the chosen agent, like the standalone server, and its temp files are unique per call (`app/src/server.rs`).

## [0.1.11] - 2026-12-06

- A task sent from the app's task bar now starts in Claude Desktop by itself. When a user skill named `agent-flow` owns `/agent-flow`, the mod's own command registration is refused; that error used to stop the mod at startup, so the timer that picks up runs never started and a run waited until the person typed in Claude Desktop. The refusal is now ignored, and runs arrive as the person's own message (`asUser`), so the main agent takes them as a request (`hooks/register.tsx`).
- Messages panel: long messages fold after about 15 lines with **Show more / Show less** (also inside subagent cards and after resizing), a workflow run shows only the task that was typed, tagged **Workflow run** (`hooks/transcript.ts`, `server/editor.html`).
- Messages panel and chats: only chats where `/agent-flow` was used are listed; the clicked chat, the canvas and the panel stay on the same chat after reloads and switches made elsewhere; Escape closes only the menu on top; a panel that lost its messages asks for them again; messages for a subagent in an Antigravity chat keep their recipient; bold with code and links to local files render; no stale "Editor stopped" popup on load (`server/editor.html`, `hooks/register.tsx`).
- Standalone server: the Messages box keeps its recipient and attachments on the `say` path (`server/standalone.mjs`).
- Auto mode sizes the chart to the task instead of asking for every step kind and wire type (`hooks/prompts.ts`).
- Tests: the plugin tests were stale against earlier releases (13 of 21 failed); all 21 pass again, the type-check is clean (`agent-flow.test.tsx`, `tsconfig.json`).
- `claude --resume` delivery reads the exit code correctly, recognizes `sdk-cli` Claude sessions, avoids Windows pipe-inheritance hangs via temp-file stdout/stderr capture with stripped nested env vars, and merges/deduplicates replies live into `convo.items` (`app/src/server.rs`, `hooks/register.tsx`, `server/standalone.mjs`).

## [0.1.10] - 2026-12-06

- Fix `targets()` in `server/editor.html` to always target the clicked chat (`selChat || S.viewing`) instead of defaulting to `live[0]` (which routed offline Claude chat tasks to Antigravity), and show offline selected chats in the session chip (`renderSess()`).
- Enforce strict owner routing on `POST /api/agy` in `app/src/server.rs` (returning HTTP `409` for foreign/non-Antigravity chat IDs and propagating bridge `409`), and add immediate offline Claude delivery for both `op: 'say'` and `op: 'run'` via `claude --resume <session-id> -p "<prompt>"` in `app/src/server.rs`, `hooks/register.tsx`, and `cli/run-local.mjs`.
- Ignore runtime `server/saved-chats.json` in `.gitignore` and expand `tests/verify-collab.mjs` to 10 test groups covering owner routing, `409` guards, `targets()` selection, and `--resume`.

## [0.1.9] - 2026-12-06

- Per-chat owner routing via `selChat`, Messages side tab raw (`workflow: false`) vs. workflow task bar (`workflow: true`), clicked chat remembered across reloads, and **On send** default restored without forcing `everyPrompt`.

## [0.1.8] - 2026-12-06

- Keep **On send** stable across progress/edit ops and document the release pipeline in the runtime note.

## [0.1.7] - 2026-12-06

- Discover and list preloaded skills per agent in `server/standalone.mjs` and **Settings → Preloaded Skills** (`server/editor.html`): scans Antigravity (user, plugin, and built-in skills), Claude Code (user and plugin skills), Codex, OpenCode, dsh, Cursor (user and built-in skills), ZCode, and shared (`~/.agents/skills`), grouped by agent with live search and runtime-aware per-agent skill pickers.
- Update Auto-mode and `cli/GUIDE.md` cross-agent guidance (`hooks/prompts.ts`, `cli/GUIDE.md`) so main agents freely choose between native subagents and enabled cross-agent models in **Settings → Models** based on role fit without forcing cross-agent switches, and make MCP `summarizeFlow` (`server/mcp-server.mjs`) report host-aware session models + `disabledModels` filtering.

## [0.1.6] - 2026-12-06

- Discover real local models for all installed agents in `cli/run-local.mjs`: added discovery for **dsh** (`~/.dsh/profiles/*/*.yml` / `dsh headless --dump-config`), **ZCode** (`~/.zcode/v2/provider_config.json`), **OpenCode** (`~/.config/opencode/opencode.json` / `opencode models`), and **Cursor** (`cursor-agent --list-models` or `auto` fallback) alongside Antigravity, Claude, and Codex.
- Remove the stale `cli/af.mjs` post-command guard that silently flipped `On send` (`everyPrompt: false`) back to `Every prompt`, fix the `editor.html` trigger menu checkmark for fresh flows, and add a regression check in `tests/verify-collab.mjs`.

## [0.1.5] - 2026-12-06

- Fix multi-agent runtime bugs: `curRun.statuses` reset crash in `hooks/register.tsx` & `server/standalone.mjs`, `VERDICT: FAIL` auto-settling on subagent `turn.complete`, squad-agent removal `node.members` index remapping in `hooks/flow.ts`, process-tree cleanup on timeout in `cli/run-local.mjs`, target chat `cwd` in standalone fallback, and `effort`/`timeoutMs` forwarding in MCP `flow_run_agent`.
- Unify workflow prompt generation across Claude Code, Antigravity (`hooks/agy-hook.mjs`), and standalone (`server/standalone.mjs`) via shared `hooks/prompts.ts` with host-aware native subagent routing, clean fan-in (`ALL of:`) wording, deduplicated `if`/`when` prefixes, graph-based rule predicates, `[SendMessage: "sq-..."]` peer handles, structured `CHANGED / VERIFIED / OPEN_RISKS / VERDICT` footers, and removal of stale `agy-inject` prompt leakage.
- Upgrade `cli/GUIDE.md` and Auto-mode prompts with Task-to-Topology blueprints, a 6-point solo-agent anti-pattern playbook, copy-paste subagent handoff contract, wire decision guide, and preference for creating new task-specific squads instead of mutating saved squads.
- Show all discovered models belonging to the active session's agent runtime (Antigravity, Claude, Codex, OpenCode, dsh, Cursor, ZCode) plus enabled cross-session models in every model selector, with per-session toggle-off controls in **Settings → Models** (`disabledModels`) and host-aware model rosters in `cli/af.mjs` and Auto-mode prompts.
- Default new subagents added via `cli/af.mjs` in non-Claude chats to the active session's runtime, align stacked dropdown widths (`Runtime`, `Model`, `Effort`) in the Squad/Agent editor and settings popovers, restore hover-only sidebar trash icons, and add `tests/verify-collab.mjs`.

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
