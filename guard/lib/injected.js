/*
 * injected.js — Antigravity renderer internals bridge (single self-contained IIFE).
 *
 * Evaluate in the Antigravity page via CDP Runtime.evaluate.
 * Installs window.__AGY__ = { version, capabilities, send, transcript, streaming,
 *                             openConversation, newConversation, listConversations, raw }
 *
 * Idempotent: a second evaluation is a no-op. Never throws if a hook is missing —
 * each capability is probed and reported in `capabilities`.
 *
 * Verified against the live app (2026-12-03, Antigravity + connect-websocket transport).
 */
(() => {
  'use strict';
  const VERSION = '1.5.0';
  if (window.__AGY__ && window.__AGY__.version === VERSION) return;

  /* ------------------------------------------------------------------ util */
  const safe = (fn, dflt) => { try { return fn(); } catch (e) { return dflt; } };
  const fiberKey = (el) => Object.keys(el).filter((k) => k.startsWith('__reactFiber$'))[0] || null;
  const propsKey = (el) => Object.keys(el).filter((k) => k.startsWith('__reactProps$'))[0] || null;

  const fiberOf = (el) => {
    if (!el) return null;
    const k = fiberKey(el);
    return k ? el[k] : null;
  };

  const climb = (f, n) => { let x = f; for (let i = 0; i < n && x; i++) x = x.return; return x; };

  const compName = (f) => {
    if (!f) return null;
    const t = f.type || f.elementType;
    if (typeof t === 'string') return t;
    if (typeof t === 'function') return t.displayName || t.name || 'anon';
    if (t && typeof t === 'object') return t.displayName || (t.render && t.render.name) || 'obj';
    return 'tag' + f.tag;
  };

  const composerEl = () =>
    document.querySelector('[data-testid="agent-input-box"]') ||
    document.querySelector('[role="combobox"][contenteditable="true"][aria-label="Message input"]') ||
    document.querySelector('[contenteditable="true"]');

  /* ------------------------------------------------- agent state provider
   * Verified path: composer element -> fiber -> climb up -> Context.Provider whose
   * props.value.cascadeContext.state.agentStateProvider is the live agent-state store.
   * Shape: { getState(), setState(), onDidChange(), dispose(), requestPageUpdate() }
   * getState() => { conversationId, status, fullyIdle, turns, trajectorySlice:
   *                  { stepsInSlice, stepsSlice, totalStepsLength }, ... }
   */
  const findAgentProvider = () => {
    const el = composerEl();
    if (!el) return null;
    let f = fiberOf(el);
    for (let i = 0; i < 120 && f; i++, f = f.return) {
      const v = f.memoizedProps && f.memoizedProps.value;
      const p = v && v.cascadeContext && v.cascadeContext.state && v.cascadeContext.state.agentStateProvider;
      if (p && typeof p.getState === 'function') return p;
    }
    return null;
  };

  // Fallback: hunt the whole fiber tree from the root for the same provider.
  const findAgentProviderDeep = () => {
    const el = composerEl() || document.body;
    let root = fiberOf(el);
    if (!root) return null;
    while (root.return) root = root.return;
    const stack = [root];
    let n = 0;
    while (stack.length && n < 60000) {
      const f = stack.pop(); n++;
      const v = f && f.memoizedProps && f.memoizedProps.value;
      const p = v && v.cascadeContext && v.cascadeContext.state && v.cascadeContext.state.agentStateProvider;
      if (p && typeof p.getState === 'function') return p;
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return null;
  };

  const agentState = () => {
    const p = findAgentProvider() || findAgentProviderDeep();
    if (!p) return null;
    let s = null;
    try { s = p.getState(); } catch (e) { return null; }
    return s;
  };

  /* ------------------------------------------------------ composer submit
   * Verified: AgentInputBox fiber (2 ancestors above the input-box div) carries
   *   props.handleSubmit(items, selectedMedia, clearEditor, triggerEvent, deliveryStrategyOverride)
   * where items is an array of protobuf TextOrScopeItem:
   *   [{ chunk: { case: 'text', value: 'your prompt' } }]
   * handleSubmit is the exact function the composer's Enter handler calls
   * (it runs slash-command hooks, then `return ng(...)` = the real submit).
   */
  const findInputBoxFiber = () => {
    const el = composerEl();
    if (!el) return null;
    let f = fiberOf(el);
    for (let i = 0; i < 12 && f; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p.handleSubmit === 'function') return f;
      if (compName(f) === 'AgentInputBox') return f;
    }
    return null;
  };

  const makeItems = (text) => [{ chunk: { case: 'text', value: String(text) } }];

  /* --------------------------------------------------------- transcripts */
  // CORTEX_STEP_STATUS_* (proto enum observed live): 3 === DONE. GENERATING/other => not done.
  const STEP_DONE = 3;

  const stepText = (st) => {
    const c = st && st.step;
    if (!c) return '';
    const v = c.value || {};
    switch (c.case) {
      case 'userInput': {
        if (typeof v.userResponse === 'string' && v.userResponse) return v.userResponse;
        const items = Array.isArray(v.items) ? v.items : [];
        return items.map((it) => {
          const ch = it && it.chunk;
          if (!ch) return '';
          if (ch.case === 'text') return String(ch.value || '');
          if (ch.case === 'item') {
            const si = ch.value && ch.value.scopeItem;
            const val = si && si.value;
            return String((val && (val.text || val.filePath || val.path || val.name)) || '');
          }
          return '';
        }).filter(Boolean).join(' ');
      }
      case 'plannerResponse':
        return String(v.response || v.modifiedResponse || '');
      case 'systemMessage': {
        // renderInfo.contentBlocks[].block = { case: 'markdown'|'text', value }
        const blocks = (v.renderInfo && Array.isArray(v.renderInfo.contentBlocks)) ? v.renderInfo.contentBlocks : [];
        const fromBlocks = blocks
          .map((b) => {
            const blk = b && b.block;
            if (!blk) return '';
            return typeof blk.value === 'string' ? blk.value : '';
          })
          .filter(Boolean)
          .join('\n');
        if (fromBlocks) return fromBlocks;
        if (v.renderInfo && v.renderInfo.markdown) return String(v.renderInfo.markdown);
        // "[Message] timestamp=… sender=system priority=… content=<body>"
        const m = /content=([\s\S]*)$/.exec(String(v.message || ''));
        if (m) return m[1];
        return String((v.renderInfo && v.renderInfo.title) || v.message || '');
      }
      case 'toolUse':
      case 'toolResult':
      case 'runCommand':
      case 'commandStatus':
      case 'viewFile':
      case 'listDirectory':
      case 'find':
      case 'grepSearch':
      case 'mcpTool':
      case 'browserAction':
      case 'errorMessage':
        return safe(() => JSON.stringify(v).slice(0, 4000), '');
      default:
        return safe(() => {
          for (const k of ['response', 'text', 'message', 'markdown', 'output', 'result', 'content']) {
            if (typeof v[k] === 'string' && v[k]) return v[k];
          }
          return '';
        }, '');
    }
  };

  const roleOf = (st) => {
    const c = st && st.step && st.step.case;
    if (c === 'userInput') return 'user';
    if (c === 'plannerResponse') return 'assistant';
    return 'tool';
  };

  const isDone = (st) => {
    if (!st) return false;
    if (st.status === STEP_DONE) return true;
    const md = st.metadata;
    return !!(md && (md.completedAt || md.finishedGeneratingAt));
  };

  const stepsOf = () => {
    const s = agentState();
    const ts = s && s.trajectorySlice;
    return ts && Array.isArray(ts.stepsInSlice) ? ts.stepsInSlice : null;
  };

  const thinkingOf = (st) => {
    const v = st && st.step && st.step.value;
    return v && typeof v.thinking === 'string' ? v.thinking : '';
  };

  /* ------------------------------------------------- scenario / actions */
  const sendViaHandleSubmit = async (text) => {
    const f = findInputBoxFiber();
    if (!f) return { ok: false, error: 'AgentInputBox fiber not found' };
    const props = f.memoizedProps;
    if (!props || typeof props.handleSubmit !== 'function') return { ok: false, error: 'handleSubmit unavailable' };
    const items = makeItems(text);
    try {
      // (items, selectedMedia, clearEditor, triggerEvent, deliveryStrategyOverride)
      const p = props.handleSubmit(items, [], () => {}, undefined, undefined);
      if (p && typeof p.then === 'function') await p;
      return { ok: true, via: 'handleSubmit(fiber.props)', items };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), via: 'handleSubmit(fiber.props)' };
    }
  };

  // Fallback only: native-event typing into the Lexical editor + Enter keydown.
  const sendViaDom = async (text) => {
    const ed = composerEl();
    if (!ed) return { ok: false, error: 'composer not found' };
    ed.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(ed);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, String(text));
    } catch (e) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 120));
    const kb = (type) => new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true,
    });
    ed.dispatchEvent(kb('keydown'));
    ed.dispatchEvent(kb('keypress'));
    ed.dispatchEvent(kb('keyup'));
    return { ok: true, via: 'execCommand+Enter', warning: 'synthetic input path; unverified against this build' };
  };

  const openConversation = (id) => {
    if (!id) return { ok: false, error: 'id required' };
    const sel = `[data-testid="conversation-row-sidebar"][data-cascade-id="${id}"]`;
    const row = document.querySelector(sel);
    if (row) {
      const a = row.querySelector('a') || row;
      a.click();
      return { ok: true, via: 'sidebar row anchor click', id };
    }
    const a2 = document.querySelector(`a[href="/c/${id}"]`);
    if (a2) { a2.click(); return { ok: true, via: 'anchor[href]', id }; }
    // last resort: internal handler exposed on the stepHandler context
    const el = composerEl();
    if (el) {
      let f = fiberOf(el);
      for (let i = 0; i < 120 && f; i++, f = f.return) {
        const v = f.memoizedProps && f.memoizedProps.value;
        const h = v && v.stepHandler && v.stepHandler.openConversation;
        if (typeof h === 'function') { safe(() => h(id)); return { ok: true, via: 'stepHandler.openConversation', id }; }
      }
    }
    return { ok: false, error: 'conversation not in sidebar and no anchor/handler', id };
  };

  const newConversation = () => {
    const btn = document.querySelector('[data-testid="new-conversation-button"]');
    if (!btn) return { ok: false, error: 'new-conversation-button not found' };
    (btn.closest('button') || btn).click();
    return { ok: true, via: 'new-conversation-button click' };
  };

  const parseRow = (row) => {
    const raw = (row.innerText || '').trim();
    const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
    let title = lines[0] || '';
    let age = '';
    if (lines.length > 1 && /^\d+[a-z]+$/.test(lines[lines.length - 1])) age = lines[lines.length - 1];
    const anchor = row.querySelector('a');
    return {
      id: row.getAttribute('data-cascade-id'),
      title: title.replace(/\s*\|\s*$/, ''),
      age,
      selected: row.getAttribute('data-selected') === 'true',
      pinned: row.getAttribute('data-pinned') === 'true',
      href: anchor ? anchor.getAttribute('href') : null,
    };
  };

  const listConversations = () => {
    const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'));
    return rows.map(parseRow).filter((r) => r.id);
  };

  /* -------------------------------------------------- transport sniffer
   * Live transport (verified): wss://127.0.0.1:54770/connect-websocket,
   * JSON envelope {streamId, type: start|data|end|cancel|ping|pong, ...}.
   * Existing sockets are found with Runtime.queryObjects at install time by the
   * caller; here we merely expose the recorder.
   */
  const sniff = (window.__AGYSNIFF = window.__AGYSNIFF || { frames: [], sent: [], err: [] });
  if (!sniff.attach) {
    sniff.attach = (w) => {
      if (!w || w.__agyHooked) return false;
      w.__agyHooked = true;
      try {
        w.addEventListener('message', (ev) => {
          const d = ev.data;
          const rec = { t: Date.now(), kind: typeof d };
          if (typeof d === 'string') rec.data = d.slice(0, 4000);
          else if (d && d.byteLength) rec.bytes = d.byteLength;
          sniff.frames.push(rec);
          if (sniff.frames.length > 500) sniff.frames.shift();
        });
        const orig = w.send && w.send.bind(w);
        if (orig) {
          w.send = function (payload) {
            try {
              sniff.sent.push({ t: Date.now(), data: typeof payload === 'string' ? payload.slice(0, 4000) : Object.prototype.toString.call(payload) });
              if (sniff.sent.length > 500) sniff.sent.shift();
            } catch (e) { sniff.err.push(String(e)); }
            return orig(payload);
          };
        }
      } catch (e) { sniff.err.push(String(e)); }
      return true;
    };
  }

  /* ------------------------------------------------------------ public API */
  const transcriptOf = () => {
    const steps = stepsOf();
    if (!steps) return null;
    return steps.map((st) => ({
      role: roleOf(st),
      text: stepText(st),
      done: isDone(st),
      case: st && st.step && st.step.case,
      thinking: thinkingOf(st) || undefined,
    }));
  };

  const api = {
    version: VERSION,

    async send(text) {
      if (typeof text !== 'string' || !text) return { ok: false, error: 'text required' };
      const r = await sendViaHandleSubmit(text);
      if (r.ok) return r;
      const d = await sendViaDom(text);
      return { ok: d.ok, via: d.via, primaryError: r.error, warning: d.warning };
    },

    transcript() {
      return transcriptOf();
    },

    streaming() {      const s = agentState();
      if (!s) return null;
      const steps = (s.trajectorySlice && s.trajectorySlice.stepsInSlice) || [];
      // CASCADE_RUN_STATUS: 0=UNSPECIFIED, 1=IDLE, 2=RUNNING (observed on the wire)
      const runActive = s.status === 2 || s.fullyIdle === false;
      // newest plannerResponse step = the assistant turn being written
      let idx = -1;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i] && steps[i].step && steps[i].step.case === 'plannerResponse') { idx = i; break; }
      }
      const base = {
        conversationId: s.conversationId,
        status: s.status,
        fullyIdle: !!s.fullyIdle,
        runActive,
        stepIndex: idx >= 0 ? idx : steps.length - 1,
      };
      if (idx >= 0) {
        const st = steps[idx];
        const done = isDone(st);
        const text = stepText(st);
        // an older, finished plannerResponse while a new run is pending -> still "streaming" (awaiting text)
        const isTail = idx === steps.length - 1;
        if (!done && isTail) return { ...base, streaming: true, text, thinking: thinkingOf(st) || undefined, done: false };
        if (isTail) return { ...base, streaming: false, text: '', done: true };
        if (runActive) return { ...base, streaming: true, text: '', done: false, awaiting: 'new planner step' };
        return { ...base, streaming: false, text: '', done: true };
      }
      if (runActive) return { ...base, streaming: true, text: '', done: false, awaiting: 'first planner step' };
      return { ...base, streaming: false, text: '', done: true };
    },

    /*
     * waitForTurn([conversationId], { baseline, timeoutMs, pollMs })
     * Waits until a NEW plannerResponse step exists AND is DONE for the conversation.
     *
     * Why this exists: after a send, `stepsInSlice` lags behind the DOM/store.
     * `status` flipping to IDLE (1) with `fullyIdle:true` but no new plannerResponse step is NOT
     * proof the turn finished — the run can be idle-transient, and the step patch can land after.
     * So the condition requires BOTH (a new assistant step) AND (that step is DONE) AND
     * (not runActive on two consecutive polls, a small lag guard).
     *
     * `baseline` = number of assistant (plannerResponse) steps already present before the send.
     * The store is used as an event source (provider.onDidChange) instead of blind polling when
     * available; polling remains the fallback. Never calls provider.dispose().
     */
    async waitForTurn(id, opts) {
      const o = Object.assign(
        { baseline: null, timeoutMs: 300000, pollMs: 250, settlePolls: 2, reopen: false, reopenMs: 5000 },
        opts || {},
      );
      const s0 = agentState();
      if (!s0) return { ok: false, error: 'agent state provider unavailable' };
      const targetId = id || s0.conversationId || null;
      const assistants = (s) => {
        const st = (s && s.trajectorySlice && s.trajectorySlice.stepsInSlice) || [];
        return st.filter((x) => x && x.step && x.step.case === 'plannerResponse');
      };
      const baseline = o.baseline == null ? assistants(s0).length : Number(o.baseline);

      // Nudge-only event source: a fired event makes the next check immediate, but the loop always
      // re-reads state anyway (an event source that silently stops firing must not stall the wait).
      // We only detach our own listener — never provider.dispose(), which would kill the app feed.
      const provider = findAgentProvider() || findAgentProviderDeep();
      let dirty = false;
      let detach = null;
      let events = 0;
      if (provider && typeof provider.onDidChange === 'function') {
        const h = () => { dirty = true; events += 1; };
        const ret = safe(() => provider.onDidChange(h), null);
        if (typeof ret === 'function') detach = ret;
      }

      const t0 = Date.now();
      let stableIdle = 0;
      let last = null;
      let navigatedTo = null;
      let lastReopen = 0;
      let sawTarget = false;
      try {
        while (Date.now() - t0 < o.timeoutMs) {
          const s = agentState();
          if (s && (!targetId || s.conversationId === targetId)) {
            sawTarget = true;
            const list = assistants(s);
            const lastA = list[list.length - 1] || null;
            const runActive = s.status === 2 || s.fullyIdle === false;
            stableIdle = runActive ? 0 : stableIdle + 1;
            last = {
              conversationId: s.conversationId,
              status: s.status,
              fullyIdle: !!s.fullyIdle,
              runActive,
              assistantSteps: list.length,
              totalSteps: s.trajectorySlice && s.trajectorySlice.totalStepsLength,
              lastAssistantStatus: lastA ? lastA.status : null,
              lastAssistantDone: lastA ? isDone(lastA) : null,
              lastAssistantText: lastA ? stepText(lastA).slice(0, 200) : null,
              events,
            };
            if (list.length > baseline && lastA && isDone(lastA) && stableIdle >= o.settlePolls) {
              return {
                ok: true,
                conversationId: s.conversationId,
                baseline,
                assistantSteps: list.length,
                waitedMs: Date.now() - t0,
                text: stepText(lastA),
                transcript: transcriptOf(),
              };
            }
          } else if (s) {
            // someone/something switched the open conversation (other automation, user click, fork)
            navigatedTo = s.conversationId;
            if (o.reopen && targetId && Date.now() - lastReopen > o.reopenMs) {
              lastReopen = Date.now();
              safe(() => openConversation(targetId), null);
            }
          }
          if (dirty) {
            dirty = false;
            continue; // a change event arrived: check again immediately
          }
          await new Promise((r) => setTimeout(r, o.pollMs));
        }
      } finally {
        if (detach) safe(() => detach(), null);
      }
      return {
        ok: false,
        reason: 'timeout after ' + o.timeoutMs + 'ms',
        conversationId: targetId,
        baseline,
        last,
        events,
        sawTarget,
        navigatedTo,
        note:
          (sawTarget ? '' : 'target conversation was never the open one (navigated to ' + navigatedTo + '); pass {reopen:true} to re-open it. ') +
          'stepsInSlice lags the DOM/store; re-check transcript(), waitForTurn last.lastAssistantStatus, or the sqlite store before concluding the turn failed',
      };
    },

    openConversation,

    newConversation,

    listConversations,

    state() {
      const s = agentState();
      if (!s) return null;
      return {
        conversationId: s.conversationId,
        status: s.status,
        fullyIdle: s.fullyIdle,
        totalSteps: s.trajectorySlice && s.trajectorySlice.totalStepsLength,
        turns: (s.turns || []).length,
      };
    },

    capabilities: {},

    raw: {
      get agentProvider() { return findAgentProvider() || findAgentProviderDeep(); },
      get agentState() { return agentState(); },
      get composer() { return composerEl(); },
      get inputBoxFiber() { return findInputBoxFiber(); },
      get handleSubmit() { const f = findInputBoxFiber(); return f && f.memoizedProps && f.memoizedProps.handleSubmit; },
      stepsOf,
      sniff,
      socketUrls() {
        return safe(() => Array.from(document.querySelectorAll('*')).length && [], []);
      },
    },
  };

  // capability report (never throws) — describes HOOK availability, not a stale snapshot.
  // Exposed as a getter so every read reflects the CURRENT page (conversation opened later, etc.).
  const reportCapabilities = () => {
    const providerProbe = safe(() => findAgentProvider() || findAgentProviderDeep(), null);
    const providerState = safe(() => (providerProbe ? providerProbe.getState() : null), null);
    return {
      page: safe(() => location.origin, null),
      composer: !!safe(composerEl, null),
      agentStateProvider: !!providerProbe,
      providerApi: providerProbe ? Object.keys(providerProbe) : [],
      handleSubmit: !!safe(() => {
        const f = findInputBoxFiber();
        return f && f.memoizedProps && typeof f.memoizedProps.handleSubmit === 'function';
      }, false),
      // `transcript` = the hook resolves (state provider reachable). It no longer depends on a
      // conversation being open; `transcriptNow` says whether rows exist right now.
      transcript: !!providerState,
      transcriptHook: !!(providerState && providerState.trajectorySlice),
      transcriptNow: !!(providerState && providerState.trajectorySlice && Array.isArray(providerState.trajectorySlice.stepsInSlice)),
      waitForTurn: true,
      conversationOpen: !!(providerState && providerState.conversationId),
      conversationId: (providerState && providerState.conversationId) || null,
      streaming: !!providerState,
      conversationRows: safe(() => document.querySelectorAll('[data-testid="conversation-row-sidebar"]').length, 0),
      newConversation: !!document.querySelector('[data-testid="new-conversation-button"]'),
      sniffedFrames: safe(() => (window.__AGYSNIFF ? window.__AGYSNIFF.frames.length : 0), 0),
      transport: 'wss://<origin-host>/connect-websocket (connect-es JSON envelope)',
      installedAt: window.__AGY__ ? window.__AGY__._installedAt : null,
      checkedAt: new Date().toISOString(),
    };
  };
  Object.defineProperty(api, 'capabilities', { get: reportCapabilities, enumerable: true });
  api._installedAt = new Date().toISOString();

  window.__AGY__ = api;
  return api;
})();
