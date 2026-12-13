// Injected at the very top of dist/main.js (runs before app ready).
// Tries to make the CDP endpoint permanent, so no CLI flag is needed.
try {
  const _p = process.env.AGY_CDP_PORT || '__CDP_PORT__';
  const _e = require('electron');
  if (!_e.app.commandLine.hasSwitch('remote-debugging-port')) {
    _e.app.commandLine.appendSwitch('remote-debugging-port', String(_p));
    // No remote-allow-origins: the bridge sends no Origin header, so Chromium accepts it and refuses every web page.
  }
} catch (_agyErr) { try { console.error('[agy-inject] cdp switch failed', _agyErr); } catch (_) { } }
