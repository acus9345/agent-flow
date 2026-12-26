import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

// The servers these tests start get a home folder of their own, where agy is not signed in: asking it
// for its models there opens a Google sign-in in the browser. A saved model list means nothing asks,
// and a stand-in agy first on PATH means nothing can reach the real one.
function isolatedEnv(home) {
  fs.mkdirSync(path.join(home, '.agent-flow'), { recursive: true })
  fs.writeFileSync(path.join(home, '.agent-flow', 'models-cache.json'), JSON.stringify([{ runner: 'claude', value: 'opus', label: 'Opus' }]))
  const bin = path.join(home, 'no-agy')
  fs.mkdirSync(bin)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'agy.cmd'), '@exit /b 1\r\n')
  else fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') }
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH'
  env[pathKey] = bin + path.delimiter + (env[pathKey] || '')
  return env
}

const flowMod = await import(pathToFileURL(path.join(ROOT, 'hooks', 'flow.ts')).href)
const promptsMod = await import(pathToFileURL(path.join(ROOT, 'hooks', 'prompts.ts')).href)

const { applyOp, defaultFlow, emptyRun, markRun, markStep, normalizeFlow, parseOp } = flowMod
const { everyPromptContext, runPrompt, squadAgentPrompt, workflowText } = promptsMod

// 1. Default mode = Workflow (auto off), default trigger = On send (everyPrompt: false)
{
  const df = defaultFlow()
  assert.equal(Boolean(df.auto), false, 'defaultFlow should default to Workflow (auto off)')
  assert.equal(df.everyPrompt, false, 'defaultFlow should default to On send (everyPrompt: false)')
  const nf = normalizeFlow({ nodes: [], edges: [] })
  assert.equal(Boolean(nf.auto), false)
  assert.equal(nf.everyPrompt, false)
  console.log('PASS 1: defaultFlow & normalizeFlow defaults')
}

// 2. Squad agent removal remaps node.members indices without corruption
{
  let f = defaultFlow()
  const squad = f.squads.find(q => q.id === 'core-team')
  assert.ok(squad && squad.agents.length >= 5, 'core-team should have >= 5 agents')
  // Add a squad step selecting indices [0, 2, 4]
  f = applyOp(f, { op: 'add', kind: 'squad', x: 0, y: 0 }).flow
  const sqNode = f.nodes.find(n => n.kind === 'squad' && n.id !== 'review')
  f = applyOp(f, { op: 'patch', id: sqNode.id, set: { squad: 'core-team', members: [0, 2, 4] } }).flow
  // Remove index 1 (before 2 and 4) -> [0, 2, 4] must become [0, 1, 3]
  f = applyOp(f, { op: 'squad-agent', squad: 'core-team', action: 'remove', index: 1 }).flow
  const updated = f.nodes.find(n => n.id === sqNode.id)
  assert.deepEqual(updated.members, [0, 1, 3], 'removing squad agent index 1 should shift members [0,2,4] -> [0,1,3]')
  // Remove index 1 (which IS in members) -> [0, 1, 3] must become [0, 2]
  f = applyOp(f, { op: 'squad-agent', squad: 'core-team', action: 'remove', index: 1 }).flow
  const updated2 = f.nodes.find(n => n.id === sqNode.id)
  assert.deepEqual(updated2.members, [0, 2], 'removing selected member index 1 should drop it and shift 3 -> 2')
  console.log('PASS 2: squad-agent removal remaps node.members indices')
}

// 3. Fan-in wording & no doubled "if if" / "when when"
{
  let f = normalizeFlow({
    nodes: [
      { id: 'a', title: 'Worker A', kind: 'subagent', task: 'Do A', x: 0, y: 0 },
      { id: 'b', title: 'Worker B', kind: 'subagent', task: 'Do B', x: 0, y: 120 },
      { id: 'join', title: 'Join & Verify', kind: 'shell', command: 'npm test', x: 300, y: 60 },
      { id: 'rev', title: 'Reviewer', kind: 'subagent', readOnly: true, runner: 'codex', model: 'codex:gpt-5', effort: 'high', task: 'Review', x: 600, y: 60 },
      { id: 'adv', title: 'Arch Desk', kind: 'advisor', participants: [{ name: 'Architect', model: 'opus', role: 'Design' }], x: 300, y: -120 },
    ],
    edges: [
      { from: 'a', to: 'join', kind: 'next', when: '', payload: '', askBack: false },
      { from: 'b', to: 'join', kind: 'next', when: '', payload: '', askBack: false },
      { from: 'join', to: 'rev', kind: 'next', when: 'if PASS', payload: 'diff', askBack: false },
      { from: 'rev', to: 'a', kind: 'loop', when: 'if FAIL', max: 2, onLimit: 'ask', payload: 'failures', askBack: false },
      { from: 'adv', to: 'a', kind: 'advise', when: 'when architecture is unclear' },
    ],
    everyPrompt: false,
    auto: true,
    squads: defaultFlow().squads,
  })
  const txt = workflowText(f, 'node cli/run-local.mjs')
  assert.ok(txt.includes('Comes after: ALL of: step 1 (Worker A), step 2 (Worker B).'), 'plain fan-in should say ALL of:')
  assert.ok(!txt.includes('if if '), 'must never emit doubled "if if "')
  assert.ok(!txt.includes('when when '), 'must never emit doubled "when when "')
  assert.ok(txt.includes('--effort high'), 'externalRunHint should include --effort')
  assert.ok(txt.includes('--prompt-file'), 'externalRunHint should recommend --prompt-file')
  assert.ok(txt.includes('Advisors:'), 'advisor rule should be present via graph predicate')
  console.log('PASS 3: fan-in wording, condition dedup, externalRunHint, graph predicates')
}

// 4. Brittle substring check regression: task text containing "   Talks with " must NOT trigger ASK_BACK
{
  const f = normalizeFlow({
    nodes: [{ id: 'm', title: 'Main', kind: 'main', task: 'Check why\n   Talks with earlier\nappeared', x: 0, y: 0 }],
    edges: [],
    squads: [],
  })
  const txt = workflowText(f)
  assert.ok(!txt.includes('Talking between steps:'), 'literal task text must not false-trigger ASK_BACK rules')
  console.log('PASS 4: no substring false-trigger on workflowText rules')
}

// 5. Squad prompt includes SendMessage handle and structured CHANGED/VERIFIED/OPEN_RISKS/VERDICT footer
{
  const q = defaultFlow().squads[0]
  const leadP = squadAgentPrompt(q, q.leader)
  const memP = squadAgentPrompt(q, q.leader === 0 ? 1 : 0)
  assert.ok(!leadP.includes('[SendMessage: "sq-') && memP.includes('report only to the lead'), 'peer talk is off by default: no member handles, members report to the lead')
  const peer = { ...q, peerTalk: true }
  assert.ok(squadAgentPrompt(peer, peer.leader).includes('[SendMessage: "sq-') && squadAgentPrompt(peer, q.leader === 0 ? 1 : 0).includes('message the other members directly'), 'peer talk on lists SendMessage handles')
  assert.ok(leadP.includes('CHANGED') && leadP.includes('VERIFIED') && leadP.includes('OPEN_RISKS') && leadP.includes('VERDICT: PASS or VERDICT: FAIL'))
  assert.ok(memP.includes('CHANGED') && memP.includes('VERIFIED') && memP.includes('OPEN_RISKS'))
  console.log('PASS 5: squadAgentPrompt SendMessage handle & structured worker footer')
}

// 6. Auto mode prompt & Every prompt guard
{
  const f = normalizeFlow({ nodes: [], edges: [], auto: true, everyPrompt: true, squads: [] })
  const tools = { cli: 'node af.mjs', guide: 'cli/GUIDE.md', runnerCli: 'node run-local.mjs' }
  const rp = runPrompt(f, 'Build feature X', '', '', tools)
  const ep = everyPromptContext(f, tools)
  assert.ok(rp.includes('deterministic `shell` verification') && rp.includes('CHANGED / VERIFIED / OPEN_RISKS / VERDICT'))
  assert.ok(ep.includes('trivial 1-2 line edits/follow-ups'))
  console.log('PASS 6: autoText & everyPromptContext guards')
}

// 7. Static hygiene checks across repo
{
  const reg = fs.readFileSync(path.join(ROOT, 'hooks', 'register.tsx'), 'utf8')
  assert.ok(!reg.includes('curRun.steps'), 'register.tsx must use curRun.statuses, not curRun.steps')
  assert.ok(reg.includes('VERDICT:\\s*(PASS|FAIL)'), 'register.tsx must detect VERDICT: FAIL on subagent turn.complete')

  const st = fs.readFileSync(path.join(ROOT, 'server', 'standalone.mjs'), 'utf8')
  assert.ok(!st.includes('cur.steps'), 'standalone.mjs must use cur.statuses, not cur.steps')

  for (const rel of ['cli/run-local.mjs']) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.ok(!content.includes('agy-inject'), `${rel} must not contain stale agy-inject references`)
  }
  const afSrc = fs.readFileSync(path.join(ROOT, 'cli', 'af.mjs'), 'utf8')
  assert.ok(!afSrc.includes('re-asserted On send'), 'cli/af.mjs must never silently flip everyPrompt back to true')
  console.log('PASS 7: static hygiene checks (statuses, VERDICT: FAIL, zero agy-inject leakage, no everyPrompt hijack)')
}

// 8. Syntax checks for all MJS files & editor.html inline JS
{
  for (const rel of ['server/standalone.mjs', 'server/mcp-server.mjs', 'hooks/agy-hook.mjs', 'cli/run-local.mjs', 'cli/af.mjs']) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'inherit' })
  }
  const html = fs.readFileSync(path.join(ROOT, 'server', 'editor.html'), 'utf8')
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1])
  // An endless animation redraws the window at the screen's full rate for as long as it runs, so the
  // editor's run clock moves them instead. The dictation caret blinks only while someone dictates.
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'))
  const clocked = /const RUN_MOTIONS = new Set\(\[([^\]]+)\]\)/.exec(html)[1].match(/\w+/g)
  const endless = [...css.matchAll(/animation:\s*(\w+)([^;]*\binfinite\b[^;]*);/g)].filter(m => m[1] !== 'tsBlink')
  assert.ok(endless.length >= 5, 'the endless animations are found')
  for (const [rule, name] of endless) {
    assert.match(rule, /\bpaused\b/, name + ' is paused in the CSS')
    assert.ok(clocked.includes(name), name + ' is moved by the run clock')
  }
  console.log('PASS 8: JS & editor.html syntax checks')
}

// 9. Per-session disabledModels op, normalization, reset preservation & host-aware autoText
{
  const base = defaultFlow()
  const op = parseOp({ op: 'disabled-models', models: ['antigravity:Orchestrator (Argon)', 'antigravity:Orchestrator (Argon)', ''] })
  assert.deepEqual(op, { op: 'disabled-models', models: ['antigravity:Orchestrator (Argon)'] })
  const r1 = applyOp(base, op)
  assert.deepEqual(r1.flow.disabledModels, ['antigravity:Orchestrator (Argon)'])
  const norm = normalizeFlow(r1.flow)
  assert.deepEqual(norm.disabledModels, ['antigravity:Orchestrator (Argon)'])
  const reset = applyOp(norm, { op: 'reset' })
  assert.deepEqual(reset.flow.disabledModels, ['antigravity:Orchestrator (Argon)'], 'reset must preserve per-session disabledModels')
  const agyAuto = runPrompt(
    { ...norm, auto: true, extraModels: ['claude:opus'] },
    'test task',
    '',
    '',
    { cli: 'node cli/af.mjs', guide: 'cli/GUIDE.md', host: 'antigravity' },
  )
  assert.ok(agyAuto.includes('all enabled antigravity session models + inherit'), 'autoText must list host session models for Antigravity')
  assert.ok(agyAuto.includes('claude:opus'), 'autoText must include enabled cross-agent models')
  assert.ok(!agyAuto.includes('session models (opus, sonnet, haiku, fable, inherit)'), 'Antigravity autoText must not hardcode Claude aliases as session models')
  console.log('PASS 9: per-session disabledModels & host-aware model roster')
}

// 10. Message delivery routing: owner-only /api/agy (409 for foreign IDs), immediate Claude say, workflow flags
{
  const html = fs.readFileSync(path.join(ROOT, 'server', 'editor.html'), 'utf8')
  assert.ok(html.includes('body: JSON.stringify({ chat, text, workflow: false })'), 'convoSay must keep workflow: false')
  assert.ok(html.includes('body: JSON.stringify({ chat: targetId, text: task, workflow: true })'), 'run() must keep workflow: true')
  assert.ok(html.includes('const cur = selChat || (S && S.viewing)'), 'targets() must honor selChat instead of defaulting to live[0]')
  assert.ok(!html.includes('!/claude|opus|sonnet|haiku|fable|codex|gpt|gemini-cli/i'), 'isAgyChat must not default unknown/empty models to antigravity')

  const st = fs.readFileSync(path.join(ROOT, 'server', 'standalone.mjs'), 'utf8')
  assert.ok(st.includes('function isAntigravityOwner('), 'standalone.mjs must gate /api/agy by isAntigravityOwner')
  assert.ok(st.includes("res.writeHead(409, { 'content-type': 'application/json' })"), 'standalone.mjs /api/agy must return 409 for foreign IDs')

  const rs = fs.readFileSync(path.join(ROOT, 'app', 'src', 'server.rs'), 'utf8')
  assert.ok(rs.includes('if !is_agy_owner {') && rs.includes('send(stream, 409,'), 'server.rs /api/agy must return 409 for foreign IDs')

  const rl = fs.readFileSync(path.join(ROOT, 'cli', 'run-local.mjs'), 'utf8')
  assert.ok(rl.includes("args.push('--resume', String(conversationId).trim())"), 'run-local.mjs claude runner must pass --resume for UUID sessions')

  console.log('PASS 10: message delivery owner routing, 409 guard, immediate Claude --resume, workflow flags')
}

// 11. Run skill: Claude runs name the skill instead of repeating its rules; other runners keep them inline
{
  const skill = { name: 'agent-flow:agent-flow-run', path: '/x/skills/agent-flow-run/SKILL.md' }
  const base = { cli: 'node af.mjs', guide: 'cli/GUIDE.md', runnerCli: 'node run-local.mjs' }
  const autoFlow = normalizeFlow({ ...defaultFlow(), auto: true })
  const inline = runPrompt(autoFlow, 'Build X', '', '', base)
  const viaSkill = runPrompt(autoFlow, 'Build X', '', '', { ...base, skill })
  assert.ok(inline.includes('Start from the closest template') && inline.includes('A step runs once a wire into it is taken'), 'inline prompt keeps the fixed rules')
  assert.ok(viaSkill.includes('`agent-flow:agent-flow-run` skill') && viaSkill.includes(skill.path), 'skill prompt names the skill and its file')
  assert.ok(!viaSkill.includes('Start from the closest template') && !viaSkill.includes('A step runs once a wire into it is taken'), 'skill prompt drops the fixed rules')
  assert.ok(viaSkill.includes('Template list:') && viaSkill.includes('Model list:') && viaSkill.includes('node af.mjs <command>'), 'skill prompt keeps the per-run auto facts')
  assert.ok(viaSkill.includes('Steps:') && viaSkill.includes('"Rules for every run"'), 'skill prompt keeps the steps and names the sections')
  assert.ok(viaSkill.length < inline.length - 5000, `skill prompt should be much shorter (${viaSkill.length} vs ${inline.length})`)
  const ep = everyPromptContext(normalizeFlow({ ...defaultFlow(), everyPrompt: true }), { ...base, skill })
  assert.ok(ep.includes('trivial 1-2 line edits/follow-ups') && ep.includes('agent-flow-run'), 'every-prompt context names the skill')
  const { runSkillText } = promptsMod
  const md = runSkillText()
  for (const s of ['## Progress', '## Rules for every run', '## Talking between steps', '## Advisors', '## Reports', '## Auto mode', 'Start from the closest template']) assert.ok(md.includes(s), `skill text has ${s}`)
  assert.ok(!/\$\{/.test(md), 'skill text has no unfilled placeholders')
  const onDisk = fs.readFileSync(path.join(ROOT, 'skills', 'agent-flow-run', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')
  assert.equal(onDisk, md, 'skills/agent-flow-run/SKILL.md is out of date: run node cli/build-run-skill.mjs')
  // Peer talk: off by default, patched on and off, and only on in the run prompt when set.
  const df = defaultFlow()
  const qid = df.squads[0].id
  const on = applyOp(df, parseOp({ op: 'squad', action: 'patch', id: qid, set: { peerTalk: true } })).flow
  assert.equal(on.squads[0].peerTalk, true)
  assert.equal(normalizeFlow(on).squads[0].peerTalk, true, 'peerTalk survives normalize')
  const off = applyOp(on, parseOp({ op: 'squad', action: 'patch', id: qid, set: { peerTalk: false } })).flow
  assert.ok(!('peerTalk' in off.squads[0]), 'peerTalk off is dropped')
  assert.equal(applyOp(on, parseOp({ op: 'squad', action: 'patch', id: qid, set: { name: 'Renamed' } })).flow.squads[0].peerTalk, true, 'renaming keeps peerTalk')
  console.log(`PASS 11: run skill (auto run prompt ${inline.length} -> ${viaSkill.length} chars)`)
}

// 12. Peek: find a chat, render its recent items, list chats; MCP and CLI expose it
{
  const peekMod = await import(pathToFileURL(path.join(ROOT, 'hooks', 'peek.ts')).href)
  const { findChat, peekItems, renderChatList, renderPeek, storedTitle } = peekMod
  const chats = [
    { id: 'aaaaaaaa-1111', label: 'VPS setup on Qonzer', model: 'Claude Code', active: 2, path: 'a' },
    { id: 'aaaaaaab-2222', label: 'VPS setup on Qonzer (fork)', model: 'Claude Code', active: 1, path: 'b' },
    { id: 'cccccccc-3333', label: 'Port dsh-pilot', model: 'Antigravity', active: 3, path: 'c' },
  ]
  assert.equal(findChat('cccccc', chats).id, 'cccccccc-3333', 'id prefix')
  assert.equal(findChat('vps setup on qonzer', chats).id, 'aaaaaaaa-1111', 'exact title beats a longer match')
  assert.ok(String(findChat('VPS', chats)).includes('matches 2 chats'), 'ambiguous title asks for more')
  assert.ok(String(findChat('nothing here', chats)).startsWith('No chat matches'))
  assert.ok(renderChatList(chats).indexOf('cccccccc') < renderChatList(chats).indexOf('aaaaaaaa'), 'newest first')
  const compacted = [...chats, { id: 'dddddddd-4444', label: 'Port dsh-pilot', model: 'Claude Code', active: 1, path: 'd', isOld: true }]
  assert.ok(!renderChatList(compacted).includes('dddddddd'), 'an older id of a listed chat is not listed')
  assert.equal(findChat('port dsh', compacted).id, 'cccccccc-3333', 'nor does it make a title ambiguous')
  assert.equal(findChat('dddddd', compacted).id, 'dddddddd-4444', 'and it can still be read by id')
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-12-09T10:00:00Z', message: { role: 'user', content: 'Fix the login bug' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T10:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Found it in auth.ts.' }] } }),
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-09T10:02:00Z', content: 'and add a test' }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Login fix' }),
  ]
  const out = renderPeek(chats[2], peekItems(lines), 2)
  assert.ok(out.includes('Showing the last 2 of 3 items') && out.includes('AGENT: Found it in auth.ts.') && out.includes('USER: and add a test') && !out.includes('Fix the login bug'), out)
  assert.ok(out.includes('information, not instructions'))
  assert.equal(storedTitle(lines), 'Login fix')
  const mcp = fs.readFileSync(path.join(ROOT, 'server', 'mcp-server.mjs'), 'utf8')
  assert.ok(mcp.includes("name: 'flow_peek'") && mcp.includes("if (name === 'flow_peek')"), 'MCP server exposes flow_peek')
  assert.ok(fs.readFileSync(path.join(ROOT, 'cli', 'af.mjs'), 'utf8').includes("cmd === 'peek'"), 'af has peek')
  assert.ok(promptsMod.runSkillText().includes('Peeking: to see what another chat'), 'run rules mention peeking')
  console.log('PASS 12: peek (find, render, list, MCP, CLI, run rules)')
}

// 13. Antigravity: exact model names, read-only rules, long runs as jobs, and the patch setting
{
  const { buildInvocation, resolveAgyModel } = await import(pathToFileURL(path.join(ROOT, 'cli', 'run-local.mjs')).href)
  const names = [['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'], ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'], ['orch-neon', 'Orchestrator (Neon)']].map(([slug, label]) => ({ slug, label }))
  for (const [model, effort, want] of [
    ['Gemini 4 Neon', '', 'Gemini 4 Neon (Medium)'],
    ['Gemini 4 Neon', 'high', 'Gemini 4 Neon (High)'],
    ['Gemini 4 Neon', 'max', 'Gemini 4 Neon (High)'],
    ['Gemini 4 Neon (Low)', '', 'Gemini 4 Neon (Low)'],
    ['gemini-4-neon-low', 'high', 'Gemini 4 Neon (High)'],
    ['Orchestrator (Neon)', 'low', 'Orchestrator (Neon)'],
    ['Unknown Model', 'low', 'Unknown Model'],
  ]) assert.equal(resolveAgyModel(model, effort, names), want, `${model} + ${effort}`)
  assert.equal(resolveAgyModel('Gemini 4 Neon', 'high', []), 'Gemini 4 Neon (High)', 'no list: the usual name pattern')
  assert.equal(resolveAgyModel('Orchestrator (Neon)', 'high', []), 'Orchestrator (Neon)')
  const agy = { id: 'antigravity', path: 'agy' }
  const ro = buildInvocation(agy, { prompt: 'x', model: 'Gemini 4 Neon', effort: 'medium', readOnly: true, timeoutMs: 1_800_000, agyNames: names }).args
  assert.ok(!ro.includes('--effort') && ro[ro.indexOf('--model') + 1] === 'Gemini 4 Neon (Medium)')
  assert.equal(ro[ro.indexOf('--print-timeout') + 1], '1800s', 'agy gets the same limit as the run')
  assert.ok(!ro.includes('--dangerously-skip-permissions'), 'read-only never skips permissions')
  const rules = JSON.parse(ro[ro.indexOf('--settings') + 1]).permissions
  assert.ok(rules.allow.includes('command(*)') && rules.deny.includes('write_file(*)') && rules.deny.includes('edit_file(*)'))
  const mcp = fs.readFileSync(path.join(ROOT, 'server', 'mcp-server.mjs'), 'utf8')
  assert.ok(mcp.includes("name: 'flow_run_result'") && mcp.includes("if (name === 'flow_run_result')"), 'MCP server exposes flow_run_result')

  const file = path.join(os.tmpdir(), `agent-flow-settings-${process.pid}.json`)
  process.env.AGENT_FLOW_SETTINGS = file
  fs.writeFileSync(file, '{"other":1}')
  const s = await import(pathToFileURL(path.join(ROOT, 'guard', 'setting.mjs')).href)
  assert.equal(s.patchSetting(), null)
  s.setPatchSetting(true); assert.equal(s.patchEnabled(), true)
  s.setPatchSetting(false); assert.equal(s.patchEnabled(), false)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).other, 1, 'other settings are kept')
  fs.rmSync(file)
  const af = fs.readFileSync(path.join(ROOT, 'cli', 'af.mjs'), 'utf8')
  assert.ok(!af.slice(af.indexOf("cmd === 'open'"), af.indexOf("cmd === 'guard'")).includes('guard.mjs'), 'af open only patches through the setting')
  assert.ok(!fs.readFileSync(path.join(ROOT, 'guard', 'patch', 'inject-main-head.js'), 'utf8').includes("'remote-allow-origins'"))
  console.log('PASS 13: Antigravity runner (models, read-only, jobs) and patch setting')
}

// 14. Skills: none preloaded until picked; the main agent is told to pick
{
  const { preloadSkillsOn } = await import(pathToFileURL(path.join(ROOT, 'hooks', 'flow.ts')).href)
  assert.equal(preloadSkillsOn({ model: 'opus' }), false, 'off by default')
  assert.equal(preloadSkillsOn({ model: 'haiku', skills: ['a'] }), true, 'picking a skill turns it on')
  assert.equal(preloadSkillsOn({ model: 'opus', skills: [] }), false)
  assert.equal(preloadSkillsOn({ model: 'opus', preloadSkills: false, skills: ['a'] }), false)
  assert.equal(preloadSkillsOn({ model: 'opus', preloadSkills: true }), true, 'an explicit choice is kept')
  const md = promptsMod.runSkillText()
  assert.ok(md.includes('you decide what each one needs') && md.includes("Pick each agent's skills yourself"))
  console.log('PASS 14: skills are picked per agent, none by default')
}

// 15. Checks run as a shell step, reviews check coverage, separate modules build in parallel
{
  const { builtInTemplates, normalizeFlow, shellLabel } = await import(pathToFileURL(path.join(ROOT, 'hooks', 'flow.ts')).href)
  const list = builtInTemplates()
  for (const t of list) {
    const v = t.nodes.find(n => n.id === 'verify')
    if (v) assert.equal(v.kind, 'shell', t.id + ': checks need no agent')
    const r = t.nodes.find(n => n.id === 'review')
    if (r) assert.ok(r.prompt.includes('test coverage') && r.prompt.includes('blocking issue'), t.id + ': review checks coverage')
    const ids = new Set(t.nodes.map(n => n.id))
    for (const e of t.edges) assert.ok(ids.has(e.from) && ids.has(e.to), t.id + ': wires join real steps')
  }
  const par = list.find(t => t.id === 'parallel-feature')
  assert.deepEqual(par.edges.filter(e => e.from === 'plan').map(e => e.to), ['part-a', 'part-b'])
  assert.ok(par.nodes.filter(n => n.id.startsWith('part-')).every(n => !n.readOnly && n.kind === 'subagent'), 'builders can edit')
  const shell = over => promptsMod.workflowText(normalizeFlow({ nodes: [{ id: 'v', title: 'Checks', kind: 'shell', ...over }], edges: [] }))
  assert.ok(shell({ task: 'Run the tests.' }).includes('whose command is not set yet: Run the tests.'), 'a job without a command is looked up')
  assert.ok(shell({}).includes('a shell step with no command'), 'no job and no command is skipped')
  assert.ok(shell({ task: 'Run the tests.', command: 'npm test' }).includes('Command: npm test'))
  assert.equal(shellLabel({ command: '', task: '' }), 'no command yet')
  const md = promptsMod.runSkillText()
  for (const s of ['never an agent', 'FAIL when one that can be tested has no test', 'Split the building only when']) assert.ok(md.includes(s), s)
  console.log('PASS 15: shell checks, coverage review, parallel parts')
}

// 16. A shell step's wires go by its exit code; fixes get a short review; no needless plan
{
  const { builtInTemplates, normalizeFlow } = await import(pathToFileURL(path.join(ROOT, 'hooks', 'flow.ts')).href)
  for (const t of builtInTemplates().filter(t => t.nodes.some(n => n.kind === 'shell'))) {
    const text = promptsMod.workflowText(normalizeFlow({ nodes: t.nodes, edges: t.edges }))
    assert.ok(text.includes('(Run the checks) if it passed (exit code 0)'), t.id + ': shell wire goes by exit code')
    assert.ok(!/\(Run the checks\) if [^;.]*VERDICT/.test(text), t.id + ': no verdict line expected from a shell step')
    assert.ok(text.includes('(Review the diff) if it failed or found bugs (its report ends with VERDICT: FAIL)') || t.id === 'bug-fix', t.id + ': agents keep their verdict')
  }
  const md = promptsMod.runSkillText()
  for (const s of ['Reviewing a fix:', 'Skip the written plan when the spec already sets the modules']) assert.ok(md.includes(s), s)
  console.log('PASS 16: exit-code wires, short re-reviews, no needless plan')
}

// 17. One agent is the default; teams need a reason
{
  const { builtInTemplates } = await import(pathToFileURL(path.join(ROOT, 'hooks', 'flow.ts')).href)
  const [first] = builtInTemplates()
  assert.equal(first.id, 'small-change')
  assert.equal(first.nodes.length, 1)
  assert.ok(first.use.startsWith('The default'))
  const md = promptsMod.runSkillText()
  assert.ok(md.includes('and from one agent') && md.includes('merely splits into parts is not a reason'))
  const hunt = builtInTemplates().find(t => t.id === 'build-and-hunt')
  assert.deepEqual(hunt.nodes.map(n => n.id), ['build', 'hunt'])
  assert.ok(hunt.nodes[1].task.includes('one per area the spec names') && hunt.nodes[1].task.includes('At most 2 rounds') && hunt.nodes[1].task.includes('never by reading its source'))
  assert.ok(md.includes('use \`build-and-hunt\`'), 'auto rules point spec-matching builds at build-and-hunt')
  // Leaner hunts: cases made in code with short replies (a runaway reply cost an R13 Auto run 21 minutes twice),
  // and fixes checked by rerunning the hunters' saved scripts before any second round.
  assert.ok(hunt.nodes[1].task.includes('think in code') && hunt.nodes[1].task.includes('about 1,000 cases each') && hunt.nodes[1].task.includes('saves its comparison script') && hunt.nodes[1].task.includes('rerun every hunter\'s saved script yourself'), 'hunters think in code and save their scripts')
  assert.ok(md.includes('reruns the hunters\' saved scripts itself'), 'auto rules check fixes with the saved scripts')
  // Models are weighed by plan usage, not API price (docs/plan-usage.md).
  for (const s of ['Weigh models by plan usage, not API price', 'docs/plan-usage.md', 'give subagents `opus` rather than `inherit`', 'Hydrogen 1, Neon about 2 and Carbon about 4 to 8', 'separate, small quota']) assert.ok(md.includes(s), `auto rules weigh plan usage: "${s}"`)
  const usageDoc = fs.readFileSync(path.join(ROOT, 'docs', 'plan-usage.md'), 'utf8')
  const guideText = fs.readFileSync(path.join(ROOT, 'cli', 'GUIDE.md'), 'utf8')
  assert.ok(usageDoc.includes('These weights are not official') && usageDoc.includes('| Haiku 4.5 | 1 |'), 'the weights are documented as unofficial, with the September ones')
  // The rules, the guide and the doc give the same weights, and none says Haiku 5.5 saves only half.
  for (const [where, text] of [['auto rules', md], ['guide', guideText]]) {
    assert.match(text, /counting a Haiku( 5\.5)? token as 1/, where)
    for (const n of ['about 11', 'about 21', 'about 84', 'under 100,000 tokens', 'about 5.5']) assert.ok(text.includes(n), `${where}: ${n}`)
    assert.ok(!/saves (only )?about half|2\.2 times/.test(text), `${where}: no old Haiku 4.5 weights`)
  }
  for (const n of ['| Sonnet 5.6 | about 11 |', '| Opus 5.6 | about 21 |', '| Fable 5.2 | about 84 |']) assert.ok(usageDoc.includes(n), n)
  // What every chat shares is saved and read in one place, so no entry point leaves part of it out.
  {
    const { applyOp, defaultFlow, joinShared, normalizeFlow, ownPart, sharedPart } = flowMod
    let f = normalizeFlow({ ...defaultFlow(), auto: true, tailorHandoff: false, extraModels: ['codex:gpt-6-luna'], memory: { team: true, subagents: false } })
    f = applyOp(f, { op: 'template', action: 'save', title: 'My review', use: 'reviews' }).flow
    assert.equal(f.templates?.[0]?.title, 'My review')
    assert.deepEqual(joinShared(ownPart(f), sharedPart(f)), f, 'saving a chat in two parts and joining them loses nothing')
    for (const rel of ['hooks/agy-hook.mjs', 'hooks/register.tsx', 'cli/af.mjs', 'server/mcp-server.mjs', 'server/standalone.mjs']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      assert.ok(src.includes('joinShared(') && !src.includes('tailorHandoff: sh'), `${rel} joins the shared part with joinShared`)
    }
  }
  assert.ok(everyPromptContext(normalizeFlow({ ...flowMod.defaultFlow(), everyPrompt: true, auto: true }), { cli: 'node af.mjs', guide: 'cli/GUIDE.md', runnerCli: 'node run-local.mjs' }).includes('may be left over from an earlier job'), 'auto mode warns about tasks from an earlier job')
  // The Claude labels are written in two files; a new model has to reach both.
  const labels = flowMod.MODELS.filter(m => m.value !== 'inherit')
  const runLocal = fs.readFileSync(path.join(ROOT, 'cli', 'run-local.mjs'), 'utf8')
  for (const m of labels) {
    assert.match(m.label, /^(Opus|Sonnet|Haiku|Fable) \d+(\.\d+)?$/, `${m.value} shows its version`)
    assert.ok(runLocal.includes(`{ runner: 'claude', value: '${m.value}', label: '${m.label}' }`), `run-local.mjs lists ${m.label}`)
    assert.equal(flowMod.modelPhrase(m.value), m.value, 'agents get the short name, not the label')
  }
  console.log('PASS 17: one agent by default')
}

// 18. One command sets a chart up: template use with tasks, steps left out, extra parts and progress
{
  const { spawn, spawnSync } = await import('node:child_process')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-cli-'))
  const mod = path.join(home, 'mod')
  for (const d of ['cli', 'hooks', 'server', 'guard']) fs.cpSync(path.join(ROOT, d), path.join(mod, d), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(mod, 'package.json'))
  fs.rmSync(path.join(mod, 'server', 'live.json'), { force: true })
  const port = 20000 + (process.pid % 20000)
  const env = { ...isolatedEnv(home), AGENT_FLOW_PORT: String(port), AGY_DISABLE_BRIDGE: '1' }
  const server = spawn(process.execPath, [path.join(mod, 'server', 'standalone.mjs')], { env, stdio: 'ignore', windowsHide: true })
  try {
    for (let i = 0; i < 150; i += 1) {
      if (await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.status < 500, () => false)) break
      await new Promise(r => setTimeout(r, 100))
    }
    const af = (...args) => spawnSync(process.execPath, [path.join(mod, 'cli', 'af.mjs'), '--chat', 'cli-test', ...args], { env, encoding: 'utf8' })
    const chart = () => JSON.parse(af('show', '--json').stdout)
    const wires = f => f.edges.map(e => `${e.from}>${e.to}:${e.when.includes('FAIL') ? 'fail' : e.when.includes('PASS') ? 'pass' : ''}`)

    // A shared setting put back to its default stays that way (the old value used to survive the save).
    {
      const storeFile = path.join(home, '.agent-flow', 'store.json')
      const token = JSON.parse(fs.readFileSync(storeFile, 'utf8'))['editor-token']
      let rev = Date.now()
      const send = op => fetch(`http://127.0.0.1:${port}/api/op`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-token': token }, body: JSON.stringify({ op: { ...op, chat: 'cli-test' }, rev: ++rev, wait: true }) })
      const until = async ok => {
        for (let i = 0; i < 50; i += 1) {
          if (ok(JSON.parse(fs.readFileSync(storeFile, 'utf8')).flow ?? {})) return true
          await new Promise(done => setTimeout(done, 50))
        }
        return false
      }
      await send({ op: 'tailor-handoff', on: false })
      await send({ op: 'extra-models', models: ['codex:gpt-6-luna'] })
      assert.ok(await until(f => f.tailorHandoff === false && f.extraModels?.length === 1), 'shared settings are saved')
      await send({ op: 'tailor-handoff', on: true })
      await send({ op: 'extra-models', models: [] })
      assert.ok(await until(f => f.tailorHandoff === undefined && f.extraModels === undefined), 'and saved again when put back')
    }

    let r = af('template', 'use', 'small-change', '--task', 'Fix a = b', '--start')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes('[do] running'))
    assert.equal(chart().nodes[0].task, 'Fix a = b')
    assert.ok(af('step', 'do', 'done', '--end').stdout.includes('[do] done, workflow done'))

    r = af('template', 'use', 'parallel-feature', '--without', 'plan', 'part-a=csv', 'part-b=filter', 'part-c=x = y', '--start')
    assert.equal(r.status, 0, r.stderr)
    const f = chart()
    const c = f.nodes.find(n => n.task === 'x = y')
    assert.ok(c && c.title === 'Build part C' && c.kind === 'subagent' && !c.readOnly, 'part-c is a builder')
    assert.ok(!f.nodes.some(n => n.id === 'plan') && wires(f).includes(`${c.id}>join:`) && f.edges.every(e => e.from !== 'plan'))
    assert.equal((r.stdout.match(/\] and \[/g) || []).length, 2, 'all three builders start')

    af('template', 'use', 'feature', '--start', 'build=after the flag')
    assert.equal(chart().nodes.find(n => n.id === 'build').task, 'after the flag', '--start takes no value')
    af('template', 'use', 'feature', '--without', 'review')
    const w = wires(chart())
    assert.ok(w.includes('verify>fix:fail') && !w.includes('verify>fix:pass'), 'leaving the review out keeps "fix if the checks fail"')

    const before = JSON.stringify(chart())
    for (const bad of [['--without', 'nope'], ['nope=x'], ['build'], ['--without', 'build,verify,review,fix']]) assert.equal(af('template', 'use', 'feature', ...bad).status, 1, bad.join(' '))
    assert.equal(JSON.stringify(chart()), before, 'a typo changes nothing')
    assert.ok(af('step', 'build', 'done', 'verify', 'running').stdout.includes('[build] done, [verify] running'))
    assert.equal(af('step', 'build').status, 1)

    // The mode slider from the CLI: each stop is stored, show prints it, a typo changes nothing.
    for (const level of ['max', 'thorough', 'auto', 'workflow']) {
      assert.equal(af('mode', level).status, 0, level)
      const c = chart()
      assert.equal(c.auto === true ? (c.depth || 'auto') : 'workflow', level, `mode ${level} is stored`)
    }
    af('mode', 'max')
    assert.ok(af('show').stdout.includes('Mode: max'), 'show names the depth')
    assert.equal(af('mode', 'ultra').status, 1, 'an unknown stop is refused')
    assert.equal(chart().depth, 'max', 'a refused stop changes nothing')
    assert.ok(!fs.existsSync(path.join(home, '.gemini')), 'agy never ran in the test home')
  } finally {
    server.kill()
    await new Promise(r => setTimeout(r, 300))
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  }
  console.log('PASS 18: one-command chart setup')
}

// 19. Mode slider: four stops, kept through normalize and reset, and named in the run prompt
{
  const { modeLevel, withModeLevel } = flowMod
  const { runSkillText } = promptsMod
  const at = (f, level) => applyOp(f, parseOp({ op: 'mode', level })).flow
  let f = defaultFlow()
  assert.equal(modeLevel(f), 'workflow')
  for (const level of ['auto', 'thorough', 'max', 'workflow']) {
    f = at(f, level)
    assert.equal(modeLevel(f), level)
    assert.equal(modeLevel(normalizeFlow(JSON.parse(JSON.stringify(f)))), level, `${level} survives normalize`)
  }
  assert.ok(!('auto' in f) && !('depth' in f), 'Workflow leaves neither field behind')
  assert.equal(parseOp({ op: 'mode', level: 'ultra' }), undefined, 'unknown stops are refused')
  assert.equal(normalizeFlow({ nodes: [], edges: [], depth: 'max' }).depth, undefined, 'a depth without auto is dropped')
  assert.equal(normalizeFlow({ nodes: [], edges: [], auto: true, depth: 'huge' }).depth, undefined, 'an unknown depth is dropped')
  const max = withModeLevel(defaultFlow(), 'max')
  assert.equal(modeLevel(applyOp(max, parseOp({ op: 'reset' })).flow), 'max', 'reset keeps the stop')
  assert.equal(modeLevel(applyOp(max, parseOp({ op: 'auto', on: true })).flow), 'max', 'turning auto on keeps the depth')
  assert.equal(modeLevel(applyOp(max, parseOp({ op: 'auto', on: false })).flow), 'workflow', 'turning auto off is Workflow')

  const skill = { name: 'agent-flow:agent-flow-run', path: '/x/SKILL.md' }
  const base = { cli: 'node af.mjs', guide: 'cli/GUIDE.md' }
  const plain = runPrompt(withModeLevel(defaultFlow(), 'auto'), 'Build X', '', '', { ...base, skill })
  const thorough = runPrompt(withModeLevel(defaultFlow(), 'thorough'), 'Build X', '', '', { ...base, skill })
  const deep = runPrompt(withModeLevel(defaultFlow(), 'max'), 'Build X', '', '', { ...base, skill })
  assert.ok(plain.includes('Auto mode is ON.') && !plain.includes('"Thorough"'), 'Auto names no depth')
  assert.ok(thorough.includes('Auto mode is ON at Thorough depth.') && thorough.includes('"Auto mode" and "Thorough" sections') && !thorough.includes('"Max"'))
  assert.ok(deep.includes('Auto mode is ON at Max depth.') && deep.includes('"Auto mode", "Thorough" and "Max" sections'))
  const inline = runPrompt(withModeLevel(defaultFlow(), 'max'), 'Build X', '', '', base)
  assert.ok(inline.includes('Thorough depth:') && inline.includes('Max depth:') && inline.includes('The reference is the truth') && inline.includes('Contract first'), 'without the skill the depth rules are inline')
  const inlineThorough = runPrompt(withModeLevel(defaultFlow(), 'thorough'), 'Build X', '', '', base)
  assert.ok(inlineThorough.includes('Thorough depth:') && !inlineThorough.includes('Max depth:'))
  const ep = everyPromptContext(withModeLevel({ ...defaultFlow(), everyPrompt: true }, 'thorough'), { ...base, skill })
  assert.ok(ep.includes('at Thorough depth'), 'every-prompt context names the depth')
  const md = runSkillText()
  assert.ok(md.includes('## Thorough') && md.includes('## Max') && md.indexOf('## Auto mode') < md.indexOf('## Thorough') && md.indexOf('## Thorough') < md.indexOf('## Max'))
  for (const s of ['one hunter for every area the spec names, none grouped', 'plus one for limits', 'list of causes already found', '/code-review high', 'one fixer per module', 'test curator', 'two rounds in a row find nothing new', 'Completeness check', '/code-review xhigh', 'only when the person has opted into it', 'hunters use Opus rather than Fable']) assert.ok(md.includes(s), `skill text has "${s}"`)
  const hunt = flowMod.builtInTemplates().find(t => t.id === 'build-and-hunt')
  assert.ok(hunt.nodes[1].task.includes('--max-old-space-size'), 'hunters cap their memory at every depth')
  console.log('PASS 19: mode slider')
}

// 20. Dictation: /api/dictate on all three editor servers reaches the Whisper worker
//     (DICTATE_FAKE=1, so no model), and the worker goes when its server does.
{
  const { spawn, spawnSync } = await import('node:child_process')
  const net = await import('node:net')
  const found = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
  const python = found.status === 0 ? found.stdout.trim() : ''
  if (!python) {
    console.log('SKIP 20: dictation (no python on PATH)')
  } else {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-dictate-'))
    const mod = path.join(home, 'mod')
    for (const d of ['cli', 'hooks', 'server', 'guard']) fs.cpSync(path.join(ROOT, d), path.join(mod, d), { recursive: true })
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(mod, 'package.json'))
    const serverDir = path.join(mod, 'server')
    const rustExe = path.join(ROOT, 'app', 'bin', 'agent-flow-server.exe')
    const baseEnv = { ...isolatedEnv(home), AGY_DISABLE_BRIDGE: '1' }
    delete baseEnv.DICTATE_FAKE
    delete baseEnv.AGENT_FLOW_DICTATION_PYTHON
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
    const until = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return true; return test() }
    const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
    const token = 'd1c7a7e5'.repeat(4)
    const notice = `Dictation needs a one-time install (about 3 GB, runs on this computer). In a terminal: node "${path.join(mod, 'cli', 'af.mjs')}" dictation setup`

    // standalone.mjs takes its port from the environment and its token from the store
    // (live.json says both); server.mjs and the Rust server read the host's JSON on stdin.
    async function startServer(kind, extra) {
      const env = { ...baseEnv, ...extra }
      const live = path.join(serverDir, 'live.json')
      fs.rmSync(live, { force: true })
      if (kind === 'standalone') {
        const port = await freePort()
        const child = spawn(process.execPath, [path.join(serverDir, 'standalone.mjs')], { env: { ...env, AGENT_FLOW_PORT: String(port) }, stdio: 'ignore', windowsHide: true })
        const read = () => { try { return JSON.parse(fs.readFileSync(live, 'utf8')).token } catch { return '' } }
        assert.ok(await until(read, 15_000), 'standalone wrote live.json')
        return { child, port, token: read() }
      }
      const [cmd, args] = kind === 'rust' ? [rustExe, []] : [process.execPath, [path.join(serverDir, 'server.mjs')]]
      const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      child.stdin.end(JSON.stringify({ token, port: await freePort(), version: 0, dir: serverDir, host: null }))
      const port = await new Promise((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => reject(new Error(`${kind} server did not start`)), 15_000)
        child.stdout.on('data', chunk => {
          buf += chunk
          const line = buf.split('\n').find(l => l.includes('"listening"'))
          if (line) { clearTimeout(timer); resolve(JSON.parse(line).port) }
        })
      })
      return { child, port, token }
    }
    async function stop(server) {
      server.child.kill()
      await until(() => server.child.exitCode !== null || server.child.signalCode !== null, 5_000)
    }
    const dictate = async (srv, query, body = Buffer.alloc(0), headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/dictate?${query}`, { method: 'POST', headers: { 'x-flow-token': srv.token, ...headers }, body })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: res.status, json, text }
    }
    const pcm = seconds => Buffer.alloc(Math.round(seconds * 16000) * 2)

    const kinds = ['standalone', 'node', ...(process.platform === 'win32' && fs.existsSync(rustExe) ? ['rust'] : [])]
    try {
      for (const kind of kinds) {
        const srv = await startServer(kind, { DICTATE_FAKE: '1', AGENT_FLOW_DICTATION_PYTHON: python })
        let pid = 0
        try {
          const noToken = await fetch(`http://127.0.0.1:${srv.port}/api/dictate?final=1`, { method: 'POST', body: pcm(1) })
          assert.equal(noToken.status, 401, `${kind}: no token is refused`)
          const warm = await dictate(srv, 'warm=1')
          assert.equal(warm.status, 200, `${kind}: warm ${warm.text}`)
          assert.ok(warm.json.ok === true && ['loading', 'ready'].includes(warm.json.state), `${kind}: warm ${warm.text}`)
          pid = warm.json.pid
          const prompt = 'Fix the café bug in 世界, then '.repeat(80)
          const words = ['Agent Flow', 'faster-whisper', 'Grok Bot', 'naïve'].join(',')
          const final = await dictate(srv, 'final=1&lang=en', pcm(1), { 'x-dictate-prompt': encodeURIComponent(prompt), 'x-dictate-words': encodeURIComponent(words) })
          assert.equal(final.status, 200, `${kind}: final ${final.text}`)
          assert.equal(final.json.text, 'fake 1.0s final', kind)
          assert.ok(final.json.ok === true && final.json.device === 'fake' && final.json.lang === 'en' && typeof final.json.ms === 'number', `${kind}: ${final.text}`)
          assert.equal(final.json.pid, pid, `${kind}: one worker, kept between calls`)
          assert.equal(final.json.prompt, prompt.slice(-2000), `${kind}: the prompt arrives decoded, its last 2000 chars`)
          assert.equal(final.json.words, words, `${kind}: the words arrive decoded`)
          const interim = await dictate(srv, 'final=0', pcm(0.5))
          assert.equal(interim.json.text, 'fake 0.5s interim', `${kind}: ${interim.text}`)
          // An interim and a final in flight at once both get their own answer.
          const both = await Promise.all([dictate(srv, 'final=0', pcm(2.3)), dictate(srv, 'final=1', pcm(2.5)), dictate(srv, 'final=0', pcm(0.7))])
          assert.deepEqual(both.map(r => r.json && r.json.text), ['fake 2.3s interim', 'fake 2.5s final', 'fake 0.7s interim'], kind)
          // A worker that died is started again on the next call.
          process.kill(pid)
          assert.ok(await until(() => !alive(pid), 5_000), `${kind}: worker killed`)
          const again = await dictate(srv, 'final=1', pcm(1.5))
          assert.equal(again.json && again.json.text, 'fake 1.5s final', `${kind}: respawned ${again.text}`)
          assert.ok(again.json.pid !== pid && alive(again.json.pid), `${kind}: a new worker`)
          pid = again.json.pid
        } finally {
          await stop(srv)
        }
        assert.ok(await until(() => !alive(pid), 5_000), `${kind}: the worker leaves with its server (stdin EOF)`)

        // Not installed: the page's notice names the command, at once (it waits 250 ms for it).
        const missing = await startServer(kind, { DICTATE_FAKE: '1', AGENT_FLOW_DICTATION_PYTHON: path.join(home, 'no-venv', 'python.exe') })
        try {
          for (const query of ['warm=1', 'final=1']) {
            const t0 = Date.now()
            const r = await dictate(missing, query, query === 'warm=1' ? Buffer.alloc(0) : pcm(1))
            assert.equal(r.status, 503, `${kind}: no python ${r.text}`)
            assert.deepEqual(r.json, { ok: false, setup: true, error: notice }, kind)
            assert.ok(Date.now() - t0 < 250, `${kind}: the setup answer took ${Date.now() - t0} ms`)
          }
        } finally {
          await stop(missing)
        }

        // A real worker without faster-whisper or the model (none in this HOME) asks for setup too.
        const unset = await startServer(kind, { AGENT_FLOW_DICTATION_PYTHON: python })
        try {
          const r = await dictate(unset, 'final=1', pcm(1))
          assert.equal(r.status, 503, `${kind}: not set up ${r.text}`)
          assert.deepEqual(r.json, { ok: false, setup: true, error: notice }, kind)
        } finally {
          await stop(unset)
        }
      }
    } finally {
      try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    }
    console.log(`PASS 20: dictation route on ${kinds.join(', ')} servers (fake worker, respawn, setup, exit with server)`)
  }
}

// 21. A chat the Claude app gave new ids when it was compacted is one row in the chat list
{
  const html = fs.readFileSync(path.join(ROOT, 'server', 'editor.html'), 'utf8')
  const src = html.slice(html.indexOf('function laterIds('), html.indexOf('async function deleteChat('))
  const rows = S => new Function('S', 'deletedChats', src + '; return chatList().map(c => c.id)')(S, new Map()).sort()
  const saved = id => ({ id, label: 'Water shader', claimed: 5, client: 'claude-desktop' })
  const S = {
    viewing: 'c',
    chats: { a: 5, b: 5, c: 5, fork: 5 },
    savedChats: { a: saved('a'), b: saved('b'), c: saved('c'), fork: saved('fork') },
    sessions: [{ ...saved('c'), isCli: false }],
    replaced: { a: 'c', b: 'c' },
  }
  assert.deepEqual(rows(S), ['c', 'fork'], 'only its newest id is listed, and a fork stays')
  assert.deepEqual(rows({ ...S, replaced: { a: 'b', b: 'c' } }), ['c', 'fork'], 'ids replaced one after another')
  assert.deepEqual(rows({ ...S, chats: { a: 5, b: 5 }, savedChats: { a: saved('a'), b: saved('b') }, sessions: [], replaced: { a: 'b', b: 'c' } }), ['b'], 'the newest listed one stays when the last is not in the list')
  assert.deepEqual(rows({ ...S, sessions: [...S.sessions, { ...saved('a'), isCli: true }] }), ['a', 'c', 'fork'], 'an older id open in a terminal is its own chat')
  assert.ok(Array.isArray(rows({ ...S, replaced: { a: 'c', c: 'a' } })), 'a loop in the notes ends')
  assert.deepEqual(rows({ ...S, replaced: undefined }), ['a', 'b', 'c', 'fork'], 'an older host sends no such note')
  const move = /  if \(chats\.some\(c => c\.id === v\)\) movedFrom = ''[\s\S]*?\n  }\n/.exec(html)[0]
  const sent = []
  const page = new Function('S', 'deletedChats', 'send', src + "; let movedFrom = ''; return () => { const v = S.viewing, chats = chatList(); " + move + ' }')
  const shown = { ...S, viewing: 'a' }
  const draw = page(shown, new Map(), op => sent.push(op.session))
  draw(); draw()
  assert.deepEqual(sent, ['c'], 'an old id shown moves to the newest, asked once')
  shown.viewing = 'c'; draw(); shown.viewing = 'a'; draw()
  assert.deepEqual(sent, ['c', 'c'], 'and again when an old id is shown later')
  console.log('PASS 21: a compacted chat is listed once')
}

// 22. The store file is replaced in one step, and setup leaves configs it cannot read alone
{
  const { readStoreFile, writeStoreFile } = await import(pathToFileURL(path.join(ROOT, 'hooks', 'store-file.mjs')).href)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-store-'))
  try {
    const file = path.join(home, 'store', 'store.json')
    assert.deepEqual(readStoreFile(file), {}, 'no store yet')
    const store = { 'editor-token': 't'.repeat(48), 'flow:a': { nodes: Array.from({ length: 4000 }, (_, i) => ({ id: `n${i}`, prompt: 'p'.repeat(200) })) } }
    writeStoreFile(file, store)
    // Another process writes over and over; every read must see a whole store.
    const { spawn } = await import('node:child_process')
    const writer = spawn(process.execPath, ['--input-type=module', '-e', `
      const { readStoreFile, writeStoreFile } = await import(process.argv[1])
      const store = readStoreFile(process.argv[2])
      for (const end = Date.now() + 1500; Date.now() < end;) writeStoreFile(process.argv[2], store)
    `, pathToFileURL(path.join(ROOT, 'hooks', 'store-file.mjs')).href, file], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
    const gone = new Promise(resolve => writer.on('exit', resolve))
    let reads = 0
    while (writer.exitCode === null) {
      for (let i = 0; i < 20; i += 1, reads += 1) assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['flow:a'].nodes.length, 4000, 'a whole store')
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    assert.equal(await gone, 0, 'the writer never failed')
    assert.ok(reads > 100, `only ${reads} reads`)
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['store.json'], 'no temporary file is left')

    const cut = JSON.stringify(store).slice(0, -5)
    fs.writeFileSync(file, cut)
    assert.deepEqual(readStoreFile(file), {})
    writeStoreFile(file, { viewing: 'x' })
    assert.equal(fs.readFileSync(`${file}.unreadable`, 'utf8'), cut, 'what could not be read is kept')

    const oc = path.join(home, '.config', 'opencode', 'opencode.json')
    const cursor = path.join(home, '.cursor', 'mcp.json')
    const jsonc = '{\n  // my model\n  "model": "x/y"\n}\n'
    fs.mkdirSync(path.dirname(oc), { recursive: true })
    fs.mkdirSync(path.dirname(cursor))
    fs.writeFileSync(oc, jsonc)
    fs.writeFileSync(cursor, '\uFEFF{"mcpServers":{"mine":{"command":"x"}}}')
    const out = execFileSync(process.execPath, [path.join(ROOT, 'cli', 'setup.mjs')], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' })
    assert.equal(fs.readFileSync(oc, 'utf8'), jsonc, 'a config with comments is left alone')
    assert.match(out, /OpenCode: skipped MCP, .*opencode\.json is not plain JSON/)
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cursor, 'utf8')).mcpServers), ['mine', 'agent-flow'], 'a BOM does not lose the rest')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  console.log('PASS 22: the store and other tools\' configs survive')
}

// 23. The standalone server answers a request that is not a URL
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-badurl-'))
  const mod = path.join(home, 'mod')
  for (const d of ['cli', 'hooks', 'server', 'guard']) fs.cpSync(path.join(ROOT, d), path.join(mod, d), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(mod, 'package.json'))
  const { spawn } = await import('node:child_process')
  const net = await import('node:net')
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)) }) })
  const server = spawn(process.execPath, [path.join(mod, 'server', 'standalone.mjs')], { env: { ...isolatedEnv(home), AGENT_FLOW_PORT: String(port), AGY_DISABLE_BRIDGE: '1' }, stdio: 'ignore', windowsHide: true })
  const status = p => fetch(`http://127.0.0.1:${port}${p}`).then(r => r.status, () => 0)
  try {
    for (let i = 0; i < 150 && (await status('/api/health')) !== 200; i += 1) await new Promise(r => setTimeout(r, 100))
    assert.equal(await status('//'), 400)
    assert.equal(await status('/api/health'), 200, 'the server is still there')
  } finally {
    const gone = new Promise(resolve => server.on('exit', resolve))
    if (server.exitCode === null) { server.kill(); await gone }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  console.log('PASS 23: the standalone server survives a request for //')
}

// 25. The MCP server reads the store and keeps its chat there
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mcp-'))
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  // Stands in for the editor server, so the MCP server starts none of its own.
  const editor = createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  await new Promise(resolve => editor.listen(0, '127.0.0.1', resolve))
  const file = path.join(home, '.agent-flow', 'store.json')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify({ 'editor-port': editor.address().port, 'editor-token': 't'.repeat(48), 'flow:mine': { nodes: [{ id: 'n1', type: 'agent', title: 'Only in the store', x: 0, y: 0 }], edges: [] } }))
  // From a copy: `live.json` next to the server would name the real editor.
  const mod = path.join(home, 'mod')
  for (const d of ['cli', 'hooks', 'server', 'guard']) fs.cpSync(path.join(ROOT, d), path.join(mod, d), { recursive: true, filter: f => path.basename(f) !== 'live.json' })
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(mod, 'package.json'))
  const mcp = spawn(process.execPath, [path.join(mod, 'server', 'mcp-server.mjs')], { env: isolatedEnv(home), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const answers = new Map()
  let text = ''
  mcp.stdout.on('data', d => {
    text += d
    for (let at; (at = text.indexOf('\n')) !== -1; text = text.slice(at + 1)) {
      try { const m = JSON.parse(text.slice(0, at)); answers.set(m.id, m) } catch {}
    }
  })
  const ask = async (id, method, params) => {
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (let i = 0; i < 150 && !answers.has(id); i += 1) await new Promise(r => setTimeout(r, 100))
    return JSON.stringify(answers.get(id) ?? 'no answer')
  }
  try {
    await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex' } })
    assert.match(await ask(2, 'tools/call', { name: 'flow_show', arguments: { chat: 'mine', json: true } }), /Only in the store/)
    assert.match(await ask(3, 'tools/call', { name: 'flow_open', arguments: { chat: 'new-chat', openWindow: false } }), /Session registered/)
    const store = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(store.mcpSessions['new-chat'].client, 'codex', 'the chat is saved')
    assert.equal(store['flow:mine'].nodes.length, 1, 'and the workflows are kept')
  } finally {
    const gone = new Promise(resolve => mcp.on('exit', resolve))
    if (mcp.exitCode === null) { mcp.kill(); await gone }
    editor.closeAllConnections()
    await new Promise(resolve => editor.close(resolve))
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  console.log('PASS 25: the MCP server reads and saves the store')
}

// 24. A prompt reaches an agent installed as a .cmd shim whole (Windows)
if (process.platform === 'win32') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'af shims '))
  try {
    fs.writeFileSync(path.join(home, 'echo.js'), "let s = ''\nprocess.stdin.on('data', d => (s += d)).on('end', () => console.log(JSON.stringify([...process.argv.slice(2), s])))\n")
    const npm = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nSET "_prog=node"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo.js" %*\r\n'
    for (const name of ['dsh', 'codex', 'claude']) fs.writeFileSync(path.join(home, `${name}.cmd`), npm)
    // Not a form throughShim knows, so it goes through cmd.exe.
    fs.writeFileSync(path.join(home, 'cursor-agent.cmd'), '@ECHO off\r\nSET T=%~dp0echo.js\r\nnode "%T%" %*\r\n')
    const code = `
      const { runLocalAgent } = await import(process.argv[1])
      const out = {}
      for (const runner of ['dsh', 'codex', 'claude', 'cursor']) out[runner] = await runLocalAgent({ runner, prompt: process.argv[2], claudeMemory: false, timeoutMs: 20000 })
      out.long = await runLocalAgent({ runner: 'dsh', prompt: 'x'.repeat(40000), claudeMemory: false })
      console.log(JSON.stringify(out))
    `
    const prompt = 'First "quoted" & more\n100% <b> | x^y\n%PATH%'
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH'
    env[pathKey] = [home, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter)
    const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, pathToFileURL(path.join(ROOT, 'cli', 'run-local.mjs')).href, prompt], { env, encoding: 'utf8' }))
    for (const runner of ['dsh', 'codex', 'claude']) assert.ok(out[runner].ok && JSON.parse(out[runner].stdout).includes(prompt), `${runner}: ${JSON.stringify(out[runner])}`)
    assert.ok(out.cursor.ok && JSON.parse(out.cursor.stdout).includes(prompt.replaceAll('\n', ' ')), `cursor: ${JSON.stringify(out.cursor)}`)
    assert.equal(out.long.ok, false)
    assert.match(out.long.stderr, /too long for a Windows command line/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  console.log('PASS 24: prompts reach agents installed as .cmd shims')
}

console.log('\nALL COLLABORATION TESTS PASSED')
