#!/usr/bin/env node
// agy-acp — drop-in prompt runner over the agy-inject bridge.
//
// Same shape as the `agy` CLI that agent-flow already shells out to:
//   agy-acp -p "review this diff" --conversation <uuid>
//   agy-acp -p "start a new session"
// Prints only the assistant text on stdout, machine-readable with --json.
import { setTimeout as sleep } from 'node:timers/promises';

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (inline !== undefined) opt[k] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { opt[k] = argv[i + 1]; i++; }
    else opt[k] = true;
  } else if (a === '-p') { opt.prompt = argv[++i]; }
  else if (a === '-c') { opt.conversation = argv[++i]; }
  else if (!opt.prompt) opt.prompt = a;
  else if (!opt.conversation) opt.conversation = a;
}

const BRIDGE = process.env.AGY_BRIDGE_URL ?? `http://127.0.0.1:${process.env.AGY_BRIDGE_PORT ?? 9334}`;
const timeoutMs = Number(opt.timeout ?? 300) * 1000;
const prompt = opt.prompt ?? opt._?.[0] ?? (typeof opt.positional === 'string' ? opt.positional : '');

if (!prompt) {
  console.error('usage: agy-acp -p "<prompt>" [--conversation <id>] [--json] [--timeout 300]');
  process.exit(2);
}

const post = async (path, body) => {
  const r = await fetch(BRIDGE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `${path} -> HTTP ${r.status}`);
  return j;
};
const get = async (path) => {
  const r = await fetch(BRIDGE + path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `${path} -> HTTP ${r.status}`);
  return j;
};

const countAssistant = (t) => t.filter((m) => m.role === 'assistant').length;

try {
  let sessionId = typeof opt.conversation === 'string' ? opt.conversation : null;
  let baseline = 0;

  if (!sessionId) {
    const s = await post('/session/new', { prompt, title: opt.title });
    sessionId = s.sessionId;
    baseline = 0;
    process.stderr.write(`[agy-acp] new session ${sessionId}\n`);
  } else {
    const before = await get(`/session/${sessionId}/transcript`);
    baseline = countAssistant(before.transcript ?? []);
    await post(`/session/${sessionId}/prompt`, { prompt });
    process.stderr.write(`[agy-acp] session ${sessionId} turn ${baseline + 1}\n`);
  }

  const deadline = Date.now() + timeoutMs;
  let transcript = [];
  while (Date.now() < deadline) {
    await sleep(600);
    transcript = (await get(`/session/${sessionId}/transcript`)).transcript ?? [];
    if (countAssistant(transcript) > baseline) break;
  }

  const assistants = transcript.filter((m) => m.role === 'assistant');
  if (assistants.length <= baseline) {
    console.error(`[agy-acp] timeout after ${timeoutMs / 1000}s without a reply`);
    process.exit(124);
  }
  const answer = assistants[assistants.length - 1].text;
  if (opt.json) process.stdout.write(JSON.stringify({ sessionId, answer, transcript }, null, 2));
  else process.stdout.write(answer + '\n');
  process.exit(0);
} catch (err) {
  console.error('[agy-acp] ' + err.message);
  process.exit(1);
}
