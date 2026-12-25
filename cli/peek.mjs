#!/usr/bin/env node
// Peek at another chat's recent conversation (Claude Code or Antigravity), for any agent:
//   node cli/peek.mjs                 list recent chats
//   node cli/peek.mjs <chat> [--last N]
// Also used by `af peek` and the MCP server's flow_peek tool.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const { findChat, peekItems, renderChatList, renderPeek, storedTitle, titleFrom } = await import('../hooks/peek.ts')
const { splitBack } = await import('../hooks/transcript.ts')

const HOME = homedir()
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude')
const RECENT_MS = 7 * 24 * 3600 * 1000
const TAIL_BYTES = 2_000_000

function readSlice(path, start, len) {
  if (len <= 0) return ''
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    const got = readSync(fd, buf, 0, len, start)
    return buf.subarray(0, got).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** The last lines of a transcript, whole lines only. */
function tailLines(path) {
  const size = statSync(path).size
  const start = Math.max(0, size - TAIL_BYTES)
  return splitBack(readSlice(path, start, size - start), '', start === 0).lines
}

/** The first lines of a transcript, for a title. */
function headLines(path) {
  const text = readSlice(path, 0, Math.min(statSync(path).size, 300_000))
  const lines = text.split('\n')
  if (text.length >= 300_000) lines.pop()
  return lines.filter(Boolean)
}

function storeData() {
  const dir = join(CLAUDE_DIR, 'plugins', 'store')
  let best
  try {
    for (const f of readdirSync(dir)) {
      if (!/^agent-flow_.*\.json$/.test(f)) continue
      const p = join(dir, f)
      const m = statSync(p).mtimeMs
      if (!best || m > best.m) best = { p, m }
    }
  } catch {}
  if (!best) return {}
  try {
    const raw = JSON.parse(readFileSync(best.p, 'utf8'))
    const get = k => {
      let v = raw[k]
      if (typeof v === 'string') try { v = JSON.parse(v) } catch {}
      return v && typeof v === 'object' && 'value' in v ? v.value : v
    }
    return { saved: get('savedChats') || {}, transcripts: get('transcripts') || {}, replaced: get('replacedChats') || {} }
  } catch {
    return {}
  }
}

function mtime(p) {
  try { return statSync(p).mtimeMs } catch { return 0 }
}

/** Every chat worth listing: the ones Agent Flow knows, and transcripts touched this week. */
export function peekChats() {
  const { saved = {}, transcripts = {}, replaced = {} } = storeData()
  const byId = new Map()
  const add = (id, path, extra = {}) => {
    if (!id || !path || !existsSync(path)) return
    const prev = byId.get(id)
    byId.set(id, { id, label: '', model: '', active: mtime(path), path, ...prev, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v)) })
  }
  const now = Date.now()
  const projects = join(CLAUDE_DIR, 'projects')
  try {
    for (const d of readdirSync(projects)) {
      let files = []
      try { files = readdirSync(join(projects, d)) } catch { continue }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue
        const p = join(projects, d, f)
        if (now - mtime(p) < RECENT_MS) add(f.slice(0, -6), p, { model: 'Claude Code' })
      }
    }
  } catch {}
  const brain = join(HOME, '.gemini', 'antigravity', 'brain')
  try {
    for (const id of readdirSync(brain)) {
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const p = join(brain, id, '.system_generated', 'logs', name)
        if (existsSync(p)) {
          if (now - mtime(p) < RECENT_MS) add(id, p, { model: 'Antigravity' })
          break
        }
      }
    }
  } catch {}
  for (const [id, p] of Object.entries(transcripts)) if (typeof p === 'string') add(id, p)
  for (const [id, c] of Object.entries(saved)) {
    if (!c || typeof c !== 'object') continue
    const p = (typeof c.transcriptPath === 'string' && c.transcriptPath) || byId.get(id)?.path || transcripts[id]
    add(id, p, { label: typeof c.label === 'string' ? c.label : '', model: typeof c.model === 'string' ? c.model : '' })
  }
  for (const c of byId.values()) {
    // A title the chat was given beats the label Agent Flow made from its first prompt.
    try {
      const size = statSync(c.path).size
      const start = Math.max(0, size - 64_000)
      const named = storedTitle(splitBack(readSlice(c.path, start, size - start), '', start === 0).lines)
      if (named) { c.label = named; continue }
    } catch {}
    if (c.label) continue
    try { c.label = titleFrom(peekItems(headLines(c.path))) } catch {}
  }
  // A chat the Claude app gave a new id: its older ids stay readable by id, and are not listed.
  for (const c of byId.values()) {
    const newer = byId.get(replaced[c.id])
    if (newer && newer !== c && newer.active >= c.active) c.isOld = true
  }
  return [...byId.values()]
}

/** A peek at one chat, or the chat list when `ref` is empty. */
export function peek(ref = '', last = 20) {
  const chats = peekChats()
  if (!String(ref).trim()) return renderChatList(chats)
  const chat = findChat(String(ref), chats)
  if (typeof chat === 'string') return chat
  return renderPeek(chat, peekItems(tailLines(chat.path)), last)
}

/** The chat and item count in `[chat words…] [--last N]`. */
export function peekArgs(args) {
  const i = args.indexOf('--last')
  const last = i >= 0 ? Number(args[i + 1]) || 20 : 20
  const ref = args.filter((_, j) => i < 0 || (j !== i && j !== i + 1)).join(' ')
  return { ref, last }
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
if (isMain) {
  const { ref, last } = peekArgs(process.argv.slice(2))
  console.log(peek(ref, last))
}
