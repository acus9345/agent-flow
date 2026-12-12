#!/usr/bin/env node
// af-patch.mjs — re-applies the agy-inject integration to Agent Flow.
//
// Agent Flow updates replace its files (dev-mod copy, plugin files, compiled
// server), which wipes the dock wiring and the release command. This script is
// idempotent: each integration point is detected by a marker string and only
// re-inserted when missing; the Rust server is rebuilt when its source changes.
//
//   node patch/af-patch.mjs            # check + repair
//   node patch/af-patch.mjs --check    # report only
//   node patch/af-patch.mjs --quiet    # silent unless something fails
//
// Exit 0 = everything in place (or repaired), 1 = an anchor no longer matches.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const check = argv.includes('--check');
const quiet = argv.includes('--quiet');
const say = (...a) => { if (!quiet) console.log(...a); };

function findAgentFlow() {
  if (process.env.AGY_AF_DIR && fs.existsSync(process.env.AGY_AF_DIR)) return process.env.AGY_AF_DIR;
  // Bundled inside Agent Flow (guard/patch): the app is two levels up.
  const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (fs.existsSync(path.join(bundled, 'cli', 'af.mjs'))) return bundled;
  const devMods = path.join(homedir(), '.claude', 'dev-mods');
  const cands = [];
  try {
    for (const d of fs.readdirSync(devMods)) {
      const p = path.join(devMods, d, 'agent-flow');
      if (fs.existsSync(path.join(p, 'cli', 'af.mjs'))) cands.push({ p, at: fs.statSync(p).mtimeMs });
    }
  } catch { }
  cands.sort((a, b) => b.at - a.at);
  if (cands.length) return cands[0].p;
  const fallback = path.join(homedir(), '.claude', 'dev-mods', 'beac60c7-5943-4661-b575-81ca22be3693', 'agent-flow');
  return fs.existsSync(fallback) ? fallback : null;
}

const AF = findAgentFlow();
if (!AF) {
  console.error('af-patch: Agent Flow not found (set AGY_AF_DIR)');
  process.exit(1);
}

const rows = [];
function record(file, state, note = '') { rows.push({ file, state, note }); }

/**
 * Ensure `file` contains `marker`. When missing, `repair(src)` must return the
 * patched source (or the same string when it cannot). Never writes in --check.
 */
function ensure(rel, marker, repair) {
  const full = path.join(AF, rel);
  if (!fs.existsSync(full)) { record(rel, 'missing', 'file not found'); return false; }
  const src = fs.readFileSync(full, 'utf8');
  if (src.includes(marker)) { record(rel, 'ok'); return false; }
  let out = src;
  try { out = repair(src); } catch (e) { record(rel, 'anchor-miss', e.message); return false; }
  if (!out.includes(marker)) { record(rel, 'anchor-miss', 'repair did not produce the marker'); return false; }
  if (check) { record(rel, 'needs-patch'); return false; }
  fs.writeFileSync(full, out);
  record(rel, 'patched');
  return true;
}

// ------------------------------------------------------------------ af.mjs
ensure('cli/af.mjs', "case 'release'", (s) => {
  let out = s;
  if (!out.includes('spawnSync')) {
    out = out.replace("import { spawn } from 'node:child_process'", "import { spawn, spawnSync } from 'node:child_process'");
  }
  const anchor = '    default:\n      fail(`unknown command "${cmd}". Run "help".`)';
  if (!out.includes(anchor)) throw new Error('default: anchor not found');
  out = out.replace(anchor, `    // Release the agy-inject toolkit (gated: checks, pack, checksums, notes).
    case 'release': {
      const dir = opt.dir || process.env.AGY_INJECT_DIR || join(homedir(), 'Downloads', 'nothing', 'agy-inject')
      const script = join(dir, 'bin', 'release.mjs')
      if (!existsSync(script)) fail(\`no release pipeline at \${script} (pass --dir)\`)
      const flags = []
      if (opt.bump) flags.push('--bump', String(opt.bump))
      if (opt.commit) flags.push('--commit')
      if (opt['dry-run']) flags.push('--dry-run')
      const res = spawnSync(process.execPath, [script, ...flags], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 600000 })
      process.stdout.write(res.stdout ?? '')
      process.stderr.write(res.stderr ?? '')
      process.exit(res.status ?? 1)
    }

` + anchor);
  return out;
});

// ------------------------------------------------------------------ MCP tool
ensure('server/mcp-server.mjs', "name === 'flow_release'", (s) => {
  let out = s;
  if (!out.includes('spawnSync')) {
    out = out.replace("import { spawn } from 'node:child_process'", "import { spawn, spawnSync } from 'node:child_process'");
  }
  if (!out.includes("name: 'flow_release'")) {
    const anchor = "  {\n    name: 'flow_runners',";
    if (!out.includes(anchor)) throw new Error("flow_runners tool anchor not found");
    out = out.replace(anchor, `  {
    name: 'flow_release',
    description: 'Release the agy-inject toolkit: gated pipeline (install --check, ship --check), optional version bump, pack dist zip + SHA256SUMS + notes, optional git commit/tag. Use when the user says "release it".',
    inputSchema: {
      type: 'object',
      properties: {
        bump: { type: 'string', enum: ['patch', 'minor', 'major'] },
        commit: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        dir: { type: 'string' },
      },
    },
  },
` + anchor);
  }
  const handlerAnchor = "    if (name === 'flow_runners') {";
  if (!out.includes(handlerAnchor)) throw new Error('flow_runners handler anchor not found');
  out = out.replace(handlerAnchor, `    if (name === 'flow_release') {
      const dir = typeof args.dir === 'string' && args.dir.trim()
        ? args.dir.trim()
        : (process.env.AGY_INJECT_DIR || 'C:\\\\Users\\\\User\\\\Downloads\\\\nothing\\\\agy-inject')
      const script = join(dir, 'bin', 'release.mjs')
      if (!existsSync(script)) {
        return respond(id, { isError: true, content: [{ type: 'text', text: \`no release pipeline at \${script}\` }] })
      }
      const flags = []
      if (args.bump) flags.push('--bump', String(args.bump))
      if (args.commit === true) flags.push('--commit')
      if (args.dryRun === true) flags.push('--dry-run')
      const res = spawnSync(process.execPath, [script, ...flags], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 600000 })
      const out = \`\${res.stdout ?? ''}\${res.stderr ?? ''}\`.trim()
      const ok = res.status === 0
      return respond(id, {
        isError: !ok,
        content: [{ type: 'text', text: (ok ? 'RELEASED\\n\\n' : \`release failed (exit \${res.status})\\n\\n\`) + out.slice(-4000) }],
        structuredContent: { ok, exitCode: res.status, output: out.slice(-8000), dir },
      })
    }

` + handlerAnchor);
  return out;
});

// ------------------------------------------------------------------ hook note
ensure('hooks/agy-hook.mjs', 'release it', (s) => {
  // Anchor on the last known note line and append after it, so CRLF/LF and any
  // trailing refactor of the array literal do not matter.
  const marker = '- To reshape the canvas live in Auto mode';
  const at = s.indexOf(marker);
  if (at === -1) throw new Error('runtime note anchor not found');
  const lineEnd = s.indexOf('\n', at);
  if (lineEnd === -1) throw new Error('runtime note line end not found');
  const crlf = s[lineEnd - 1] === '\r';
  const nl = crlf ? '\r\n' : '\n';
  const line = '    `- When the user says "release it" / "ship it", run \\`node "${rootPosix}/cli/af.mjs" release\\` (add \\`--bump patch\\` or \\`--commit\\` if asked). It gates on install --check + ship --check and never packs or publishes by hand.`,' + nl;
  return s.slice(0, lineEnd + 1) + line + s.slice(lineEnd + 1);
});

// ------------------------------------------------------------------ guide
ensure('cli/GUIDE.md', 'Releasing the agy-inject toolkit', (s) =>
  s + '\n\n## Releasing the agy-inject toolkit\n\nWhen the user says "release it" (or "ship it"):\n\n```bash\nnode cli/af.mjs release              # gates -> pack -> SHA256SUMS -> notes\nnode cli/af.mjs release --dry-run    # gates only\nnode cli/af.mjs release --bump patch # bump first\n```\n\nGates are `install --check` + `ship --check`; a failure aborts before packing. Never pack or publish by hand.\n');

// ------------------------------------------------------------------ editor page
ensure('server/editor.html', '/api/agy', (s) => {
  const sayAnchor = "  send({ op: 'say', session: S && S.viewing, text, files,";
  if (!s.includes(sayAnchor)) throw new Error('convoSay anchor not found');
  return s.replace(sayAnchor, `  const chat = S && S.viewing
  el('cvTask').value = ''
  el('cvTask').style.height = 'auto'
  if (!files.length && chat) {
    fetch('/api/agy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flow-token': token },
      body: JSON.stringify({ chat, text, workflow: true }),
    }).then(r => r.json()).then(j => { if (!(j && j.ok)) send({ op: 'say', session: chat, text, files, to: cvTo.kind === 'claude' ? {} : { name: cvTo.name, type: cvTo.type || '', agentId: cvTo.agentId || '' } }) })
      .catch(() => send({ op: 'say', session: chat, text, files, to: cvTo.kind === 'claude' ? {} : { name: cvTo.name, type: cvTo.type || '', agentId: cvTo.agentId || '' } }))
    return
  }
  send({ op: 'say', session: S && S.viewing, text, files,`);
});

ensure('server/editor.html', 'workflow: true', (s) => s
  .replace(/workflow: false/g, 'workflow: true')
  .replace('body: JSON.stringify({ chat: targetId, text: task }),',
    'body: JSON.stringify({ chat: targetId, text: task, workflow: true }),'));

ensure('server/editor.html', 'selChat', (s) => {
  let out = s
  if (!out.includes('let selChat')) {
    out = out.replace('let shownChat = null',
      "let shownChat = null\n"
      + "// The chat the user actually clicked; the server's `viewing` can lag behind.\n"
      + "let selChat = (() => { try { return localStorage.getItem('agy-sel') || null } catch { return null } })()")
  }
  if (!out.includes("localStorage.setItem('agy-sel'")) {
    out = out.replace('  const id = typeof s === \'string\' ? s : s.id\n  if (!id) return',
      "  const id = typeof s === 'string' ? s : s.id\n  if (!id) return\n  selChat = id\n  try { localStorage.setItem('agy-sel', id) } catch {}")
  }
  out = out.replace("const targetId = (t[0] && t[0].id) || (S && S.viewing) || ''",
    "const targetId = (t[0] && t[0].id) || selChat || (S && S.viewing) || ''")
  out = out.replace('const chat = S && S.viewing', 'const chat = selChat || (S && S.viewing)')
  return out
})
// ------------------------------------------------------------------ rust server
const rustPatched = ensure('app/src/server.rs', '/api/agy', (s) => {
  let out = s.replace('("/api/hello" | "/api/deliver" | "/api/progress" | "/api/op" | "/api/state")',
    '("/api/hello" | "/api/deliver" | "/api/progress" | "/api/op" | "/api/state" | "/api/agy")');
  out = out.replace('            "/api/op" => {', `            "/api/agy" => {
                let chat = text(body.get("chat"), 200);
                let msg = text(body.get("text"), 12_000);
                let workflow = body.get("workflow").and_then(Value::as_bool).unwrap_or(false);
                let ok = !chat.is_empty() && !msg.trim().is_empty() && forward_to_agent(&chat, msg.trim(), workflow);
                return send_json(stream, &json!({ "ok": ok }));
            }
            "/api/op" => {`);
  out += `

/// agy-inject: hand a dock submission to the Antigravity conversation.
fn forward_to_agent(chat: &str, text: &str, workflow: bool) -> bool {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;
    let safe_chat: String = chat.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if safe_chat.is_empty() { return false; }
    let payload = serde_json::json!({ "prompt": text, "workflow": workflow }).to_string();
    let req = format!("POST /session/{}/prompt HTTP/1.1\\r\\nHost: 127.0.0.1:9334\\r\\nContent-Type: application/json\\r\\nContent-Length: {}\\r\\nConnection: close\\r\\n\\r\\n{}", safe_chat, payload.len(), payload);
    let addr = match ("127.0.0.1", 9334u16).to_socket_addrs() { Ok(mut it) => match it.next() { Some(a) => a, None => return false }, Err(_) => return false };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(600)) { Ok(s) => s, Err(_) => return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(20)));
    if stream.write_all(req.as_bytes()).is_err() { return false; }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
}
`;
  return out;
});

// ------------------------------------------------------------------ standalone server
ensure('server/standalone.mjs', "pathname === '/api/upload'", (s) => {
  const anchor = "  if (u.pathname === '/api/agy' && req.method === 'POST') {";
  if (!s.includes(anchor)) throw new Error('standalone agy route anchor not found');
  return s.replace(anchor, `  // Clipboard/drag uploads: the page POSTs the raw body and expects { path }.
  if (u.pathname === '/api/upload' && req.method === 'POST') {
    const name = u.searchParams.get('name') || 'file'
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const dir = join(homedir(), 'AppData', 'Local', 'Temp', 'agent-flow-files')
        mkdirSync(dir, { recursive: true })
        const clean = String(name).replace(/[^A-Za-z0-9._-]/g, '').replace(/^\\.+/, '').slice(0, 80) || 'file'
        const file = join(dir, \`\${Date.now()}-\${clean}\`)
        writeFileSync(file, Buffer.concat(chunks))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: file }))
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      }
    })
    return
  }
` + anchor);
});

ensure('server/standalone.mjs', "pathname === '/api/agy'", (s) => {
  const anchor = "  if (u.pathname === '/api/op' && req.method === 'POST') {";
  if (!s.includes(anchor)) throw new Error('standalone op route anchor not found');
  return s.replace(anchor, `  if (u.pathname === '/api/agy' && req.method === 'POST') {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      let chat = ''; let text = ''; let workflow = false
      try { const p = JSON.parse(body || '{}'); chat = p.chat || ''; text = p.text || ''; workflow = p.workflow === true } catch {}
      const ok = Boolean(chat.trim() && text.trim()) && await deliverViaBridge(chat, text, { workflow })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok }))
    })
    return
  }
` + anchor);
});

// ------------------------------------------------------------------ rebuild rust
if (rustPatched && !check) {
  say('af-patch: rebuilding agent-flow-server…');
  const app = path.join(AF, 'app');
  const build = spawnSync('cargo', ['build', '--release', '--bin', 'agent-flow-server', '--offline'],
    { cwd: app, encoding: 'utf8', windowsHide: true, timeout: 900000 });
  if (build.status === 0) {
    try {
      fs.copyFileSync(path.join(app, 'target', 'release', 'agent-flow-server.exe'),
        path.join(app, 'bin', 'agent-flow-server.exe'));
      say('af-patch: build ok, binary copied');
    } catch (e) { say('af-patch: copy failed — ' + e.message); }
  } else {
    say('af-patch: build FAILED\n' + String(build.stderr ?? '').slice(-600));
  }
}

// ------------------------------------------------------------------ report
if (!quiet) {
  say(`af-patch: ${AF}`);
  for (const r of rows) say(`  ${r.state.padEnd(12)} ${r.file}${r.note ? '  — ' + r.note : ''}`);
}
const bad = rows.filter((r) => r.state === 'anchor-miss' || r.state === 'missing');
process.exit(bad.length ? 1 : 0);
