#!/usr/bin/env node
// release.mjs — turn the current state into a release artifact.
//
//   node bin/release.mjs                 # verify + pack + checksums + notes
//   node bin/release.mjs --bump patch    # bump version first (patch|minor|major)
//   node bin/release.mjs --commit        # also git commit + tag (only in a repo)
//   node bin/release.mjs --dry-run       # verify only
//
// It refuses to build a release that does not pass `install --check` and
// `ship --check`, so "release" can never ship a broken patch.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i !== -1 && argv[i + 1] ? argv[i + 1] : d; };

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, ...opts });
const say = (s = '') => console.log(s);

// ---------------------------------------------------------------- version
if (has('--bump')) {
  const kind = val('--bump', 'patch');
  const pkgPath = path.join(ROOT, 'package.json');
  const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const [major, minor, patch] = String(pkgJson.version).split('.').map((n) => Number(n) || 0);
  const next = kind === 'major' ? `${major + 1}.0.0`
    : kind === 'minor' ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`;
  pkgJson.version = next;
  fs.writeFileSync(pkgPath, JSON.stringify(pkgJson, null, 2) + '\n');
  say(`bumped: ${next} (${kind})`);
}
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
say(`\nrelease ${pkg.name}@${version}`);

// ---------------------------------------------------------------- gates
say('\n[1] gates');
// Repair first: "On send" is per-chat config that Agent Flow's own mod rewrites
// from time to time; ship.mjs (without --check) re-asserts it. Then verify.
if (!has('--skip-repair')) {
  const repair = run(process.execPath, [path.join(ROOT, 'bin', 'ship.mjs')], { timeout: 240000 });
  say(`  ${repair.status === 0 ? 'repair ok' : 'repair reported issues (see logs)'}`);
}
const gates = [
  ['install --check', [process.execPath, [path.join(ROOT, 'install.mjs'), '--check']]],
  ['ship --check', [process.execPath, [path.join(ROOT, 'bin', 'ship.mjs'), '--check']]],
];
let failed = 0;
for (const [label, [cmd, args]] of gates) {
  const r = run(cmd, args, { timeout: 180000 });
  const ok = r.status === 0;
  if (!ok) failed++;
  say(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) say((r.stdout || r.stderr || '').split('\n').filter((l) => /FAIL|error/i.test(l)).slice(0, 5).map((l) => '        ' + l.trim()).join('\n'));
}
if (failed) { say(`\nABORTED — ${failed} gate(s) failed. Nothing was packed.`); process.exit(1); }
if (has('--dry-run')) { say('\ndry run: gates only, nothing packed.'); process.exit(0); }

// ---------------------------------------------------------------- pack
say('\n[2] package');
const p = run(process.execPath, [path.join(ROOT, 'pack.mjs')], { timeout: 180000 });
if (p.status !== 0) { console.error('pack failed:', p.stderr || p.stdout); process.exit(1); }
const zip = path.join(DIST, `${pkg.name}-${version}.zip`);
if (!fs.existsSync(zip)) { console.error('expected zip missing:', zip); process.exit(1); }
const bytes = fs.statSync(zip).size;
const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
say(`  ${path.basename(zip)}  ${(bytes / 1024).toFixed(1)} KB`);
say(`  sha256 ${sha}`);

fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), `${sha}  ${path.basename(zip)}\n`);

// ---------------------------------------------------------------- notes
const notes = [
  `# ${pkg.name} ${version}`,
  '',
  `Built ${new Date().toISOString()} from ${ROOT}`,
  '',
  `* artifact: \`dist/${path.basename(zip)}\` (${(bytes / 1024).toFixed(1)} KB)`,
  `* sha256: \`${sha}\``,
  `* verified: \`install.mjs --check\` and \`bin/ship.mjs --check\` both green on the build machine`,
  '',
  '## Install',
  '',
  '```powershell',
  'unzip agy-inject-<version>.zip',
  'install.cmd            # or: node install.mjs',
  '```',
  '',
  '## What it does',
  '',
  '* patches Antigravity `app.asar` (CDP always on, control plane, preload bridge, updater hook)',
  '* auto-repairs itself after every Antigravity update (updater hook + scheduled guard + launch shim)',
  '* loopback bridge on 127.0.0.1:9334: sessions, transcripts, SSE, main-process eval',
  '* Agent Flow dock submissions are handed straight to the Antigravity conversation',
  '',
  '## Uninstall',
  '',
  '```powershell',
  'node install.mjs --uninstall',
  '```',
].join('\n');
fs.writeFileSync(path.join(DIST, `RELEASE-${version}.md`), notes);
say(`\n[3] notes: dist/RELEASE-${version}.md`);

// ---------------------------------------------------------------- git (opt-in)
const inRepo = fs.existsSync(path.join(ROOT, '..', '.git')) || fs.existsSync(path.join(ROOT, '.git'));
if (has('--commit')) {
  if (!inRepo) { say('\n[4] --commit skipped: not a git repository'); }
  else {
    const add = run('git', ['add', '-A']);
    const commit = run('git', ['commit', '-m', `release ${pkg.name} ${version}`]);
    const tag = run('git', ['tag', '-a', `v${version}`, '-m', `v${version}`]);
    say(`\n[4] git: add=${add.status === 0} commit=${commit.status === 0} tag=${tag.status === 0}`);
  }
} else {
  say('\n[4] git: not touched (pass --commit to commit+tag)');
}

say(`\nRELEASED ${pkg.name}@${version}`);
say(`  dist/${path.basename(zip)}`);
say(`  dist/SHA256SUMS  dist/RELEASE-${version}.md`);
process.exitCode = 0;
