// Injected at the end of dist/main.js (main process).
// Loopback control plane: enumerate renderer webContents, execute JS inside any
// of them, and answer 'agy:exec' ipc calls from the preload bridge.
// Antigravity builds its UI in BaseWindow + WebContentsView, so BrowserWindow
// enumeration alone returns nothing — everything here works off webContents.
;(function () {
  try {
    const electron = require('electron');
    const http = require('http');
    const fs = require('fs');
    const path = require('path');
    const { app, webContents } = electron;
    const PORT = Number(process.env.AGY_CTL_PORT || __CTL_PORT__);
    const HUB_URL = /^https?:\/\/(127\.0\.0\.1|localhost):\d+/;

    // Renderer hooks live in lib/injected.js. Ship them on every page load so
    // window.__AGY__ exists even when no CDP client is attached.
    const AGY_ROOT = '__AGY_ROOT__';
    const INJECTED_SRC = (() => {
      try { return fs.readFileSync(path.join(AGY_ROOT, 'lib', 'injected.js'), 'utf8'); }
      catch (e) { console.error('[agy-inject] injected.js missing at ' + AGY_ROOT + ': ' + e.message); return ''; }
    })();
    const installHooks = (wc) => {
      if (!INJECTED_SRC || wc.isDestroyed()) return;
      if (!HUB_URL.test(wc.getURL())) return;
      wc.executeJavaScript(INJECTED_SRC, false)
        .then(() => console.log('[agy-inject] renderer hooks installed in ' + wc.id))
        .catch((e) => console.error('[agy-inject] hook install failed: ' + (e && e.message)));
    };
    app.on('web-contents-created', (_event, wc) => {
      wc.on('did-finish-load', () => setTimeout(() => installHooks(wc), 300));
    });
    app.whenReady().then(() => {
      for (const wc of webContents.getAllWebContents()) installHooks(wc);
    });

    const describe = (wc) => ({
      id: wc.id, type: wc.getType(), url: wc.getURL(), title: wc.getTitle(), destroyed: wc.isDestroyed(),
    });

    const allContents = () => webContents.getAllWebContents().filter((wc) => !wc.isDestroyed());

    const pickContents = (id) => {
      const all = allContents();
      if (id != null) return all.find((wc) => wc.id === Number(id)) || null;
      return all.find((wc) => HUB_URL.test(wc.getURL())) || all.find((wc) => wc.getType() === 'window') || all[0] || null;
    };

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const reply = (code, obj) => {
          try {
            res.writeHead(code, { 'content-type': 'application/json' });
            res.end(JSON.stringify(obj));
          } catch (_) { }
        };
        // Web pages must not reach this: browsers mark their requests, the bridge's carry neither header.
        if (req.headers.origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none') || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '')) {
          return reply(403, { ok: false, error: 'forbidden' });
        }
        try {
          if (req.method === 'GET' && req.url.startsWith('/windows')) {
            return reply(200, allContents().map(describe));
          }
          if (req.method === 'POST' && req.url.startsWith('/exec')) {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { }
            const wc = pickContents(body.webContentsId ?? body.id);
            if (!wc) return reply(500, { ok: false, error: 'no webContents' });
            const value = await wc.executeJavaScript(String(body.code ?? ''), true);
            return reply(200, { ok: true, id: wc.id, value });
          }
          return reply(404, { error: 'not found' });
        } catch (e) {
          return reply(500, { ok: false, error: String((e && e.message) || e) });
        }
      });
    });
    server.on('error', () => { });
    app.whenReady().then(() => {
      try { server.listen(PORT, '127.0.0.1', () => console.log('[agy-inject] control plane on 127.0.0.1:' + PORT)); }
      catch (e) { console.error('[agy-inject] control plane failed', e); }
    });
    app.on('will-quit', () => { try { server.close(); } catch (_) { } });

    electron.ipcMain.handle('agy:exec', async (event, code) => {
      try {
        const value = await event.sender.executeJavaScript(String(code ?? ''), true);
        return { ok: true, value };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    });
    // Run code inside the main process itself (app, windows, sessions, fs).
    // Direct eval so `require` and the electron bindings of this module are in
    // scope; the code is wrapped in an async IIFE so top-level await works.
    electron.ipcMain.handle('agy:eval-main', async (_event, code) => {
      const src = String(code ?? '');
      const normalize = (v) => {
        try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch { return String(v); }
      };
      try {
        let value;
        try { value = await eval(`(async () => (${src}))()`); }
        catch { value = await eval(`(async () => { ${src} })()`); }
        return { ok: true, value: normalize(value) };
      } catch (e) {
        return { ok: false, error: String((e && e.stack) || e) };
      }
    });
    electron.ipcMain.handle('agy:contents', async () => allContents().map(describe));
    console.log('[agy-inject] main hook installed');
  } catch (e) {
    try { console.error('[agy-inject] main hook failed', e); } catch (_) { }
  }
})();
