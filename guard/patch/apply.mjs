// Apply / revert the agy-inject patch to the installed Antigravity app.asar.
//   node patch/apply.mjs                    # patch (baseline captured automatically)
//   node patch/apply.mjs --revert           # restore the pristine build
//   node patch/apply.mjs --dry-run          # build work/app-patched.asar only
//   node patch/apply.mjs --refresh-baseline # treat the installed build as pristine
//
// The same engine powers patch/guard.mjs, which replays this after every
// Antigravity auto-update.
import { applyPatch, revertPatch, health, log, GUARD_LOG } from './lib-apply.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

if (has('--revert')) {
  try {
    const b = revertPatch();
    log('reverted (manual) from ' + b);
    console.log('restored the pristine build from', b);
    process.exit(0);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

try {
  const before = health();
  console.log(`installed Antigravity ${before.version} | patched=${before.patched} | baseline=${before.baseline}`);
  const r = applyPatch({ dryRun: has('--dry-run'), refreshBaseline: has('--refresh-baseline') });
  console.log('patched dist/main.js', r.sizes.main, 'bytes | dist/preload.js', r.sizes.preload, 'bytes');
  console.log('repacked', r.info);
  if (has('--dry-run')) {
    console.log('\ndry run only — nothing installed.');
  } else {
    log(`applied (manual) version ${r.version}`);
    console.log('\nnext: relaunch Antigravity, then curl http://127.0.0.1:9335/windows');
    console.log('auto-recovery: node patch/guard.mjs --install-task');
    console.log('log:', GUARD_LOG);
  }
} catch (e) {
  console.error('apply failed:', e.message);
  process.exit(1);
}
