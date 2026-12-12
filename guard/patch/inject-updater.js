// Injected at the end of dist/updater.js.
// An update overwrites app.asar, so this is the one place that runs BEFORE the
// installer replaces the files: arm a detached guard that waits for the app to
// exit, re-applies the patch to the new build, and relaunches.
//
// __AGY_ROOT__ / __NODE__ are substituted at patch time from config.json, so the
// toolkit can live anywhere on any machine.
;(function () {
  try {
    const { autoUpdater } = require('electron-updater');
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');

    const AGY_ROOT = '__AGY_ROOT__';
    const GUARD = path.join(AGY_ROOT, 'patch', 'guard.mjs');
    const NODE = ['__NODE__', process.env.AGY_NODE].filter(Boolean)
      .find((p) => { try { return p && fs.existsSync(p); } catch (_) { return false; } });

    const arm = (label) => {
      if (!fs.existsSync(GUARD)) return;
      const args = [GUARD, '--wait-exit', '--ttl', '5400', '--relaunch'];
      const opts = { detached: true, stdio: 'ignore', windowsHide: true };
      const spawnOne = (cmd, extraEnv) => {
        const child = spawn(cmd, args, { ...opts, env: { ...process.env, ...extraEnv, AGY_GUARD_REASON: label } });
        child.unref();
        return child.pid;
      };
      try {
        // Plain node when present; otherwise this binary re-executed as node.
        const pid = NODE
          ? spawnOne(NODE, {})
          : spawnOne(process.execPath, { ELECTRON_RUN_AS_NODE: '1' });
        console.log('[agy-inject] recovery guard armed (' + label + ') pid ' + pid);
      } catch (e) {
        console.error('[agy-inject] could not arm guard', e);
      }
    };

    autoUpdater.on('update-available', () => arm('update-available'));
    autoUpdater.on('update-downloaded', () => arm('update-downloaded'));
  } catch (e) {
    try { console.error('[agy-inject] updater hook failed', e); } catch (_) { }
  }
})();
