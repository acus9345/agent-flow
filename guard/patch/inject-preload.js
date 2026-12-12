// Injected at the end of dist/preload.js.
// Gives page-side code (the app's own renderer, or anything evaluating JS in it
// through CDP) direct access to the main process: raw IPC plus JS execution.
;(function () {
  try {
    const { ipcRenderer, contextBridge } = require('electron');
    const api = {
      version: '1.0.0',
      invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
      send: (channel, ...args) => ipcRenderer.send(channel, ...args),
      on: (channel, cb) => {
        const fn = (_event, data) => { try { cb(data); } catch (_) { } };
        ipcRenderer.on(channel, fn);
        return () => ipcRenderer.removeListener(channel, fn);
      },
      exec: (code) => ipcRenderer.invoke('agy:exec', String(code)),
    };
    contextBridge.exposeInMainWorld('__AGY_HOST__', api);
    console.log('[agy-inject] preload bridge exposed as window.__AGY_HOST__');
  } catch (e) {
    try { console.error('[agy-inject] preload hook failed', e); } catch (_) { }
  }
})();
