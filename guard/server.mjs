// agy-inject bridge — local control plane for the Antigravity desktop app.
//
// Two transports, one API:
//   * LIVE  — CDP into the running renderer, driving the app's own functions
//             (React fiber -> handleSubmit) and reading its agent state provider
//             so replies stream incrementally. Shares the user's real session.
//   * HEADLESS — the language server's `agentapi` CLI plus the conversation
//             sqlite store, used when the window is closed.
//
// Public surface (HTTP + SSE on 127.0.0.1:9334):
//   POST /session/new                    {prompt,title?}  -> {sessionId}
//   POST /session/:id/prompt             {prompt}         -> {ok}
//   GET  /session/:id/transcript                          -> {transcript}
//   GET  /session/:id/stream    (SSE)                     -> updates until done
//   GET  /events                (SSE)                     -> all sessions
//   GET  /ui/state                                        -> live agent state
//   POST /ui/send               {prompt}                  -> drives the open conversation
//   POST /ui/exec               {code}                    -> arbitrary JS in the page
//   POST /host/exec             {code, webContentsId?}    -> arbitrary JS via the patched main process
//   GET  /windows                                         -> renderer webContents list
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { CDP, listTargets } from './lib/cdp.mjs';
import { decode, flatten } from './lib/pb.mjs';
import { readConfig, geminiHome } from './config.mjs';

const CFG = readConfig() ?? {};
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.AGY_BRIDGE_PORT ?? CFG.ports?.bridge ?? 9334);
const CDP_PORT = Number(process.env.AGY_CDP_PORT ?? CFG.ports?.cdp ?? 9333);
const CTL_PORT = Number(process.env.AGY_CTL_PORT ?? CFG.ports?.ctl ?? 9335);
const GEMINI_HOME = process.env.AGY_HOME ?? CFG.geminiHome ?? geminiHome();
const LS_BIN = process.env.AGY_LS_BIN
  ?? (CFG.appDir ? `${CFG.appDir}\\resources\\bin\\language_server.exe`
    : 'C:\\Users\\User\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe');

const INJECTED = fs.readFileSync(path.join(HERE, 'lib', 'injected.js'), 'utf8');

// ---------------------------------------------------------------- LS discovery
function liveHubs() {
  const dir = path.join(GEMINI_HOME, 'daemon');
  if (!fs.existsSync(dir)) return [];
  const live = [];
  for (const f of fs.readdirSync(dir).filter((x) => /^hub_\d+\.json$/.test(x))) {
    try {
      const full = path.join(dir, f);
      const j = JSON.parse(fs.readFileSync(full, 'utf8'));
      process.kill(j.pid, 0);
      live.push({ ...j, file: full, mtime: fs.statSync(full).mtimeMs });
    } catch { }
  }
  return live;
}

async function currentPagePort() {
  try {
    const targets = await listTargets(CDP_PORT);
    const page = targets.find((t) => t.type === 'page' && /^https?:\/\/127\.0\.0\.1:\d+/.test(t.url));
    return page ? Number(new URL(page.url).port) : null;
  } catch { return null; }
}

let hub = null;
async function findLiveHub() {
  const pagePort = await currentPagePort();
  const live = liveHubs();
  if (!live.length) return (hub = null);
  hub = (pagePort && live.find((h) => h.httpsPort === pagePort))
    ?? live.sort((a, b) => b.mtime - a.mtime)[0];
  return hub;
}

function agentapi(args, { timeout = 120000 } = {}) {
  const env = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${hub.httpPort}`,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
    ELECTRON_RUN_AS_NODE: '',
  };
  return new Promise((resolve, reject) => {
    execFile(LS_BIN, ['agentapi', ...args], { env, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) { reject(new Error(`agentapi ${args[0]} failed: ${err.message}\n${stderr || stdout}`)); return; }
        try { resolve(JSON.parse(stdout)); } catch { resolve({ raw: stdout }); }
      });
  });
}

// ---------------------------------------------------------------- page (CDP)
let cdp = null;
async function page() {
  if (cdp) {
    try { await cdp.eval('1'); return cdp; } catch { try { cdp.close(); } catch { } cdp = null; }
  }
  cdp = await CDP.attach(CDP_PORT);
  await cdp.send('Runtime.enable').catch(() => { });
  await ensureInjected(cdp);
  return cdp;
}

async function ensureInjected(c) {
  const has = await c.eval('typeof window.__AGY__ === "object" && !!window.__AGY__.send').catch(() => false);
  if (!has) {
    await c.eval(INJECTED, { awaitPromise: false });
    await new Promise((r) => setTimeout(r, 150));
  }
  return c.eval('!!window.__AGY__');
}

const jsStr = (s) => JSON.stringify(String(s));

async function uiSend(text) {
  const c = await page();
  return c.eval(`(async () => {
    const A = window.__AGY__;
    if (!A) throw new Error('inject unavailable');
    const before = A.streaming();
    const res = await A.send(${jsStr(text)});
    await new Promise(r => setTimeout(r, 200));
    return { send: res, before, after: A.streaming() };
  })()`);
}

async function uiNewAndSend(text) {
  const c = await page();
  return c.eval(`(async () => {
    const A = window.__AGY__;
    if (!A) throw new Error('inject unavailable');
    const created = await A.newConversation();
    await new Promise(r => setTimeout(r, 350));
    const res = await A.send(${jsStr(text)});
    // the cascade id appears as soon as the client creates the conversation
    let state = A.streaming();
    for (let i = 0; i < 20 && !state?.conversationId; i++) {
      await new Promise(r => setTimeout(r, 200));
      state = A.streaming() ?? { conversationId: (location.pathname.match(/\\/c\\/([0-9a-f-]{36})/) || [])[1] };
    }
    return { created, send: res, state };
  })()`, { timeoutMs: 20000 });
}

// ---------------------------------------------------------------- headless store
function readTranscript(conversationId) {
  const file = path.join(GEMINI_HOME, 'conversations', `${conversationId}.db`);
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  let rows = [];
  try { rows = db.prepare('select idx, step_type, status, step_payload from steps order by idx').all(); }
  finally { db.close(); }
  const out = [];
  for (const r of rows) {
    const buf = r.step_payload ? Buffer.from(r.step_payload) : Buffer.alloc(0);
    if (!buf.length) continue;
    const texts = flatten(decode(buf)).filter((l) => l.text);
    if (r.step_type === 14) out.push({ idx: r.idx, role: 'user', text: pickUser(texts) });
    else if (r.step_type === 101) {
      const raw = pickUser(texts);
      const m = raw.match(/content=([\s\S]*)$/);
      out.push({ idx: r.idx, role: 'system', text: m ? m[1] : raw });
    } else if (r.step_type === 15) out.push({ idx: r.idx, role: 'assistant', text: pickAssistant(texts) });
  }
  return out.filter((m) => m.text && m.text.trim() && !/^[A-Za-z0-9_-]{20,}$/.test(m.text.trim()));
}

// Field numbers in gemini_coder.Step for this build:
//   19 = user input  (19.2 is the item text)
//   20 = planner response (20.1 is the reply text)
// Taking "longest string under the field" is wrong — user steps also carry
// context/provider blobs. Prefer the exact leaf, then any 2-segment leaf.
function pickByPath(texts, preferred) {
  for (const p of preferred) {
    const hit = texts.find((t) => t.path === p && t.text.trim());
    if (hit) return hit.text.trim();
  }
  const twoSeg = texts
    .filter((t) => t.path.split('.').length === 2 && t.text.trim() && !/^[A-Za-z0-9_-]{20,}$/.test(t.text))
    .sort((a, b) => b.text.length - a.text.length)[0];
  return twoSeg?.text.trim() ?? '';
}

const pickUser = (texts) => pickByPath(texts, ['19.2', '19.3.1', '19.1']);
const pickAssistant = (texts) => pickByPath(texts, ['20.1', '20.8', '20.2']);



// ---------------------------------------------------------------- sessions
const sessions = new Map();

async function newSession({ prompt, title }) {
  // Live path: the app opens a fresh conversation and streams in place.
  try {
    const r = await uiNewAndSend(prompt);
    const id = r.state?.conversationId;
    if (id) {
      const s = { id, title: title ?? prompt.slice(0, 60), createdAt: Date.now(), mode: 'live' };
      sessions.set(id, s);
      broadcast({ type: 'session/new', sessionId: id, title: s.title, mode: 'live' });
      const first = trackLive(id, -1);
      lastTurn.set(id, first.catch(() => { }));
      return s;
    }
  } catch { /* fall through to headless */ }

  await findLiveHub();
  const res = await agentapi(['new-conversation', ...(title ? [`--title=${title}`] : []), prompt]);
  const id = res?.response?.newConversation?.conversationId;
  if (!id) throw new Error('no conversationId: ' + JSON.stringify(res).slice(0, 300));
  const s = { id, title: title ?? prompt.slice(0, 60), createdAt: Date.now(), mode: 'headless' };
  sessions.set(id, s);
  broadcast({ type: 'session/new', sessionId: id, title: s.title, mode: 'headless' });
  const first = trackHeadless(id, 0);
  lastTurn.set(id, first.catch(() => { }));
  return s;
}

// The dock's "run" must deliver the ORIGINAL workflow prompt, not the bare task.
// Agent Flow already has that builder (hooks/agy-hook.mjs); import it rather
// than re-implementing the wrapper.
const AF_HOOK = process.env.AGY_AF_HOOK
  ?? path.join(process.env.AGY_AF_DIR
    ?? 'C:\\Users\\User\\.claude\\dev-mods\\beac60c7-5943-4661-b575-81ca22be3693\\agent-flow',
  'hooks', 'agy-hook.mjs');

let afHookModule;
async function workflowPrompt(chat, text) {
  try {
    if (afHookModule === undefined) {
      afHookModule = await import(pathToFileURL(AF_HOOK).href).catch(() => null);
    }
    if (!afHookModule) return text;
    const store = afHookModule.readJson(afHookModule.findStorePath(), {}) ?? {};
    const flow = afHookModule.flowOf(store, chat);
    if (!flow) return text;
    return afHookModule.buildRunPrompt(flow, chat, text);
  } catch {
    return text;
  }
}

async function prompt(sessionId, text, { workflow = false } = {}) {
  if (workflow) text = await workflowPrompt(sessionId, text);
  // Never overlap turns: if the previous turn is still generating, wait for it.
  await waitForTurn(sessionId);

  // Preferred: drive the live UI if this conversation is (or can become) active.
  try {
    const c = await page();
    await uiIdle(c);
    const switched = await ensureActive(c, sessionId);
    if (!switched) throw new Error('conversation did not become active in the UI');

    const baselineIdx = maxStepIdx(sessionId);
    await uiSend(text);

    // Confirm the message actually landed in THIS conversation before claiming
    // success — rapid navigation can otherwise deliver it to the wrong cascade.
    let landed = false;
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (maxStepIdx(sessionId) > baselineIdx) { landed = true; break; }
    }
    if (!landed) {
      await ensureActive(c, sessionId, { force: true });
      await uiSend(text);
      landed = maxStepIdx(sessionId) > baselineIdx;
    }
    if (!landed) throw new Error('message did not reach the target conversation');

    sessions.set(sessionId, { ...(sessions.get(sessionId) ?? { id: sessionId, createdAt: Date.now() }), mode: 'live' });
    broadcast({ type: 'session/prompt', sessionId, text });
    const finished = trackLive(sessionId, baselineIdx);
    lastTurn.set(sessionId, finished.catch(() => { }));
    return { ok: true, mode: 'live', baselineIdx };
  } catch (e) {
    await findLiveHub();
    const before = dbAssistants(sessionId);
    await agentapi(['send-message', sessionId, text]);
    sessions.set(sessionId, { ...(sessions.get(sessionId) ?? { id: sessionId, createdAt: Date.now() }), mode: 'headless' });
    broadcast({ type: 'session/prompt', sessionId, text });
    const finished = trackHeadless(sessionId, before);
    lastTurn.set(sessionId, finished.catch(() => { }));
    return { ok: true, mode: 'headless', reason: e.message };
  }
}

// Poll the renderer until no run is active (bounded).
async function uiIdle(c, capMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < capMs) {
    const s = await c.eval('window.__AGY__.streaming()').catch(() => null);
    if (!s) return true;
    if (s.runActive === false || (s.streaming === false && s.done === true)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// Make the target conversation the one the composer is bound to.
async function ensureActive(c, sessionId, { force = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const active = await c.eval('window.__AGY__.streaming().conversationId').catch(() => null);
    if (active === sessionId && !force) return true;
    await c.eval(`window.__AGY__.openConversation(${jsStr(sessionId)})`).catch(() => null);
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const now = await c.eval('window.__AGY__.streaming().conversationId').catch(() => null);
      if (now === sessionId) return true;
    }
    force = false;
  }
  return false;
}

// sessionId -> promise that settles when the current turn is answered.
const lastTurn = new Map();
async function waitForTurn(sessionId, capMs = 120000) {
  const p = lastTurn.get(sessionId);
  if (!p) return;
  await Promise.race([p, new Promise((r) => setTimeout(r, capMs))]);
}

const dbAssistants = (id) => {
  try { return readTranscript(id).filter((m) => m.role === 'assistant').length; } catch { return 0; }
};

// A conversation exists in Antigravity if its store file is there, or if it is
// the one the window currently has open (a brand-new chat has no file yet).
async function isAntigravityConversation(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id ?? ''))) return false;
  if (fs.existsSync(path.join(GEMINI_HOME, 'conversations', `${id}.db`))) return true;
  try {
    const c = await page();
    const active = await c.eval('window.__AGY__.streaming().conversationId').catch(() => null);
    return active === id;
  } catch { return false; }
}

// Highest step index present in the conversation store. A turn is finished when
// an assistant step with a HIGHER index than this lands, not merely when the
// renderer reports idle (a stale renderer slice looks idle after a send).
function maxStepIdx(id) {
  try {
    const file = path.join(GEMINI_HOME, 'conversations', `${id}.db`);
    if (!fs.existsSync(file)) return -1;
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('select max(idx) as m from steps').get()?.m ?? -1; }
    finally { db.close(); }
  } catch { return -1; }
}

// Live tracker.
//   partial text  -> renderer provider (step snapshots while generating)
//   transcript    -> conversation store (authoritative, one row per finished step)
// Completion requires the store to gain an assistant step AND the renderer to
// report idle twice in a row, otherwise a stale slice can look "done" early.
async function trackLive(sessionId, baselineIdx, { timeoutMs = 900000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastText = '';
  let lastTruth = '';
  let idleHits = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350));

    let partial = '';
    let streamState = null;
    try {
      const c = await page();
      streamState = await c.eval('window.__AGY__.streaming()');
      partial = streamState?.streaming ? String(streamState.text ?? '') : '';
    } catch { }

    if (partial && partial !== lastText) {
      lastText = partial;
      broadcast({ type: 'session/partial', sessionId, text: partial, thinking: streamState?.thinking ?? '' });
    }

    let transcript = [];
    try { transcript = readTranscript(sessionId); } catch { }
    const truth = JSON.stringify(transcript);
    if (transcript.length && truth !== lastTruth) {
      lastTruth = truth;
      broadcast({ type: 'session/update', sessionId, transcript });
    }

    const answered = transcript.some((m) => m.role === 'assistant' && m.idx > baselineIdx);
    const idle = streamState ? !streamState.streaming && streamState.done === true : false;
    idleHits = answered && idle ? idleHits + 1 : 0;

    if (idleHits >= 2) {
      await new Promise((r) => setTimeout(r, 700));
      const settled = readTranscript(sessionId);
      broadcast({ type: 'session/done', sessionId, transcript: settled, mode: 'live' });
      sessions.set(sessionId, { ...(sessions.get(sessionId) ?? { id: sessionId }), transcript: settled });
      return settled;
    }
  }
  broadcast({ type: 'session/timeout', sessionId });
}

async function trackHeadless(sessionId, baselineAssistants, { timeoutMs = 900000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    let t;
    try { t = readTranscript(sessionId); } catch { continue; }
    const n = t.filter((m) => m.role === 'assistant').length;
    if (n !== lastCount) {
      lastCount = n;
      broadcast({ type: 'session/update', sessionId, transcript: t });
    }
    if (n > baselineAssistants) {
      broadcast({ type: 'session/done', sessionId, transcript: t, mode: 'headless' });
      sessions.set(sessionId, { ...(sessions.get(sessionId) ?? { id: sessionId }), transcript: t });
      return;
    }
  }
  broadcast({ type: 'session/timeout', sessionId });
}

// ---------------------------------------------------------------- SSE fan-out
const clients = new Set();
function broadcast(evt) {
  const line = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of clients) { try { res.write(line); } catch { clients.delete(res); } }
}

// ---------------------------------------------------------------- HTTP
const json = (res, code, body) => {
  const buf = Buffer.from(JSON.stringify(body, null, 2));
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': buf.length });
  res.end(buf);
};

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return resolve({});
    try { resolve(JSON.parse(raw)); } catch { resolve({ raw }); }
  });
});

const sse = (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write(': agy-inject\n\n');
  clients.add(res);
};

const server = http.createServer(async (req, res) => {
  // Web pages must not reach this: browsers mark their requests, local tools' carry neither header.
  if (req.headers.origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none') || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '')) {
    return json(res, 403, { error: 'forbidden' });
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const body = await readBody(req);

  try {
    if (url.pathname === '/' || url.pathname === '/health') {
      if (!hub) await findLiveHub().catch(() => { });
      return json(res, 200, {
        ok: true,
        service: 'agy-inject',
        cdp: `http://127.0.0.1:${CDP_PORT}`,
        controlPlane: `http://127.0.0.1:${CTL_PORT}`,
        hub,
        sessions: [...sessions.values()].map((s) => ({ id: s.id, title: s.title, mode: s.mode })),
        endpoints: [
          'POST /session/new {prompt,title?}',
          'POST /session/:id/prompt {prompt}',
          'GET /session/:id/transcript',
          'GET /session/:id/stream (SSE)',
          'GET /events (SSE)',
          'GET /ui/state',
          'POST /ui/send {prompt}',
          'POST /ui/exec {code}',
          'POST /host/exec {code,webContentsId?}',
          'GET /windows',
        ],
      });
    }

    if (url.pathname === '/targets') return json(res, 200, await listTargets(CDP_PORT));

    if (url.pathname === '/windows') {
      const r = await fetch(`http://127.0.0.1:${CTL_PORT}/windows`).catch(() => null);
      if (!r) return json(res, 503, { error: 'control plane not reachable — is the app patched and running?' });
      return json(res, 200, await r.json());
    }

    if (url.pathname === '/events') {
      sse(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (url.pathname === '/session/new' && req.method === 'POST') {
      const s = await newSession({ prompt: body.prompt ?? body.text ?? '', title: body.title });
      return json(res, 200, { sessionId: s.id, title: s.title, mode: s.mode });
    }

    const m = url.pathname.match(/^\/session\/([^/]+)\/(prompt|transcript|stream)$/);
    if (m) {
      const [, id, action] = m;
      if (action === 'prompt' && req.method === 'POST') {
        // Only real Antigravity conversations belong here. The dock also has
        // Claude/Codex sessions; forwarding those would land the task in the
        // wrong agent's chat, so answer 409 and let the caller use its own path.
        const known = await isAntigravityConversation(id);
        if (!known) {
          return json(res, 409, { ok: false, error: 'not an Antigravity conversation', sessionId: id });
        }
        // Acknowledge immediately and deliver in the background: callers (the
        // dock) need a fast yes/no, while a turn can take minutes. A failure to
        // dispatch is reported through /events and the session transcript.
        const text = body.prompt ?? body.text ?? '';
        prompt(id, text, { workflow: body.workflow === true }).catch((e) => broadcast({ type: 'session/error', sessionId: id, error: e.message }));
        return json(res, 200, { ok: true, sessionId: id, mode: 'async' });
      }
      if (action === 'transcript') {
        // The conversation store is authoritative for completed steps, live or not.
        let transcript = [];
        try { transcript = readTranscript(id); } catch { }
        if (!transcript.length) transcript = sessions.get(id)?.transcript ?? [];
        return json(res, 200, { sessionId: id, transcript });
      }
      if (action === 'stream') {
        sse(res);
        req.on('close', () => clients.delete(res));
        const first = sessions.get(id)?.transcript ?? readTranscript(id);
        res.write(`data: ${JSON.stringify({ type: 'session/update', sessionId: id, transcript: first })}\n\n`);
        return;
      }
    }

    // ---- live UI driving: the part the app's own agent refused to build
    if (url.pathname === '/ui/state') {
      const c = await page();
      // Stringify inside the page: provider/step objects carry contextBridge
      // proxies that CDP cannot serialize by value ("Object reference chain is
      // too long").
      const raw = await c.eval(`JSON.stringify((() => {
        const A = window.__AGY__;
        if (!A) return { error: 'inject unavailable' };
        return { href: location.href, capabilities: A.capabilities, state: A.state(), streaming: A.streaming(), transcript: A.transcript() };
      })())`);
      return json(res, 200, raw ? JSON.parse(raw) : { error: 'no result' });
    }

    if (url.pathname === '/ui/send' && req.method === 'POST') {
      return json(res, 200, await uiSend(body.prompt ?? body.text ?? ''));
    }

    if (url.pathname === '/ui/exec' && req.method === 'POST') {
      const c = await page();
      return json(res, 200, { ok: true, value: await c.eval(String(body.code ?? ''), { awaitPromise: body.await !== false }) });
    }

    if (url.pathname === '/host/exec' && req.method === 'POST') {
      const r = await fetch(`http://127.0.0.1:${CTL_PORT}/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: body.code ?? '', webContentsId: body.webContentsId }),
      });
      return json(res, r.status, await r.json());
    }

    // Run code in the Electron MAIN process (app, windows, sessions, fs).
    if (url.pathname === '/host/main' && req.method === 'POST') {
      const c = await page();
      const raw = await c.eval(`(async () => JSON.stringify(await window.__AGY_HOST__.invoke('agy:eval-main', ${jsStr(body.code ?? '')})))()`);
      return json(res, 200, JSON.parse(raw));
    }

    if (url.pathname === '/host/contents') {
      const c = await page();
      const raw = await c.eval(`(async () => JSON.stringify(await window.__AGY_HOST__.invoke('agy:contents')))()`);
      return json(res, 200, JSON.parse(raw));
    }

    return json(res, 404, { error: 'not found', path: url.pathname });
  } catch (err) {
    return json(res, 500, { error: err.message, stack: String(err.stack).split('\n').slice(0, 4) });
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  await findLiveHub().catch(() => { });
  console.log(`[agy-inject] bridge   http://127.0.0.1:${PORT}`);
  console.log(`[agy-inject] cdp      http://127.0.0.1:${CDP_PORT}`);
  console.log(`[agy-inject] control  http://127.0.0.1:${CTL_PORT}`);
  console.log(`[agy-inject] hub      ${hub ? `pid ${hub.pid} https ${hub.httpsPort}` : 'not found'}`);

  // Heartbeat so other tools (agent-flow) can detect a live bridge with a cheap
  // synchronous file read instead of an HTTP probe.
  const beat = path.join(HERE, 'work', 'bridge.heartbeat');
  const writeBeat = () => {
    try {
      fs.mkdirSync(path.dirname(beat), { recursive: true });
      fs.writeFileSync(beat, JSON.stringify({ at: Date.now(), port: PORT, pid: process.pid }));
    } catch { }
  };
  writeBeat();
  setInterval(writeBeat, 5000).unref();

  // Keep the default-on invariant of Agent Flow's dock. The writer is Agent
  // Flow's own mod (a Claude Code plugin process) which persists a stale flow
  // snapshot on view/progress ops, flipping "On send" off within seconds. We
  // cannot hot-patch that process, so enforce the invariant on the store file.
  // On send is per-chat and only the dock may change it; the store guard runs
  // only when explicitly requested (AGY_FORCE_ONSEND=1).
  if (process.env.AGY_FORCE_ONSEND === '1') { ensureOnSend(); setInterval(ensureOnSend, 1500).unref(); }
});

const AF_STORE_DIR = path.join(process.env.USERPROFILE ?? '', '.claude', 'plugins', 'store');
let onSendLogAt = 0;

function ensureOnSend() {
  if (process.env.AGY_ALLOW_OFF === '1') return;
  try {
    if (!fs.existsSync(AF_STORE_DIR)) return;
    const files = fs.readdirSync(AF_STORE_DIR)
      .filter((n) => n.startsWith('agent-flow') && n.endsWith('.json'))
      .map((n) => path.join(AF_STORE_DIR, n));
    for (const file of files) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      let store;
      try { store = JSON.parse(raw); } catch { continue; }
      let changed = 0;
      for (const key of Object.keys(store)) {
        if (!key.startsWith('flow:')) continue;
        const flow = store[key];
        if (flow && typeof flow === 'object' && flow.everyPrompt !== true) { flow.everyPrompt = true; changed++; }
      }
      if (!changed) continue;
      // Safety: keep a copy before touching the store, and only write when the
      // difference is exactly the everyPrompt flags (nothing else may change).
      try {
        const dir = path.join(HERE, 'work', 'store-backups');
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(file, path.join(dir, `${path.basename(file)}.${Date.now()}.bak`));
        const keep = 20;
        const olds = fs.readdirSync(dir).filter((n) => n.startsWith(path.basename(file))).sort();
        for (const n of olds.slice(0, Math.max(0, olds.length - keep))) {
          try { fs.unlinkSync(path.join(dir, n)); } catch { }
        }
      } catch { }
      const tmp = `${file}.agy-tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
        fs.renameSync(tmp, file);
      } catch { try { fs.unlinkSync(tmp); } catch { } continue; }
      if (Date.now() - onSendLogAt > 60_000) {
        onSendLogAt = Date.now();
        console.log(`[agy-inject] re-asserted On send on ${changed} chat(s) in ${path.basename(file)}`);
      }
    }
  } catch { }
}
