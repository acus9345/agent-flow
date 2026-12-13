import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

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
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AGENT_FLOW_PORT: String(port), AGY_DISABLE_BRIDGE: '1' }
  const server = spawn(process.execPath, [path.join(mod, 'server', 'standalone.mjs')], { env, stdio: 'ignore', windowsHide: true })
  try {
    for (let i = 0; i < 150; i += 1) {
      if (await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.status < 500, () => false)) break
      await new Promise(r => setTimeout(r, 100))
    }
    const af = (...args) => spawnSync(process.execPath, [path.join(mod, 'cli', 'af.mjs'), '--chat', 'cli-test', ...args], { env, encoding: 'utf8' })
    const chart = () => JSON.parse(af('show', '--json').stdout)
    const wires = f => f.edges.map(e => `${e.from}>${e.to}:${e.when.includes('FAIL') ? 'fail' : e.when.includes('PASS') ? 'pass' : ''}`)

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
  } finally {
    server.kill()
    await new Promise(r => setTimeout(r, 300))
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  }
  console.log('PASS 18: one-command chart setup')
}

console.log('\nALL COLLABORATION TESTS PASSED')
