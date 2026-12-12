// Minimal Chrome DevTools Protocol client for the running Antigravity app.
// No dependencies: Node >= 22 ships a global WebSocket.
import { setTimeout as sleep } from 'node:timers/promises';

export async function listTargets(port = 9333) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`);
  return r.json();
}

export async function pickTarget(port = 9333, match = /^https?:\/\/(127\.0\.0\.1|localhost)/) {
  const targets = await listTargets(port);
  const pages = targets.filter((t) => t.type === 'page' && !String(t.url).startsWith('data:'));
  return pages.find((t) => match.test(t.url)) ?? pages[0];
}

export class CDP {
  static async attach(port = 9333, match) {
    const target = await pickTarget(port, match);
    if (!target) throw new Error('no page target found — is Antigravity running with --remote-debugging-port?');
    const c = new CDP(target.webSocketDebuggerUrl);
    await c.ready;
    c.target = target;
    return c;
  }

  constructor(wsUrl) {
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.log = [];
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(this));
      this.ws.addEventListener('error', (e) => reject(new Error('ws error: ' + (e.message ?? 'unknown'))));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message + ' ' + JSON.stringify(msg.error.data ?? ''))) : resolve(msg.result);
        return;
      }
      if (msg.method) {
        this.log.push(msg);
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async eval(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 30000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
      includeCommandLineAPI: true,
      timeout: timeoutMs,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('eval: ' + (d.exception?.description ?? d.text));
    }
    return res.result?.value;
  }

  async json(expression) {
    const raw = await this.eval(`JSON.stringify((()=>{ return (${expression}); })())`);
    return raw == null ? null : JSON.parse(raw);
  }

  close() { try { this.ws.close(); } catch {} }
}

export { sleep };
