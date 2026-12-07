#!/usr/bin/env node
// Installs a skill into the shared skills folder (~/.agents/skills), which every
// local agent Agent Flow knows reads, so any team member can be given it.
//
//   node import-skill.mjs <file.skill | file.zip | SKILL.md | skill folder> [--replace]
//
// A .skill file is a zip holding one skill folder (or SKILL.md at its top). Prints
// one JSON line: {"ok":true,"name":"…","path":"…/SKILL.md"} or {"ok":false,"error":"…"}.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'

const SHARED = join(homedir(), '.agents', 'skills')
/** A temp folder an archive is unpacked into; removed on every way out. */
let staging = ''

function done(result) {
  if (staging) rmSync(staging, { recursive: true, force: true })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exit(result.ok ? 0 : 1)
}

/** The skill's name: `name:` in SKILL.md's frontmatter, else the folder's name, made safe for a folder. */
function skillName(skillMd, fallback) {
  let name = ''
  try {
    const head = readFileSync(skillMd, 'utf8').slice(0, 4000)
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head)
    name = (fm && /^name:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(fm[1])?.[1]) || ''
  } catch {}
  return (name || fallback).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64)
}

/** The folder holding SKILL.md: the root itself, or one folder down. */
function findSkillDir(root) {
  if (existsSync(join(root, 'SKILL.md'))) return root
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (ent.isDirectory() && existsSync(join(root, ent.name, 'SKILL.md'))) return join(root, ent.name)
  }
  return ''
}

function extract(archive, into) {
  // bsdtar (Windows 10+, macOS) reads zip; elsewhere fall back to unzip.
  const tar = spawnSync('tar', ['-xf', archive, '-C', into], { stdio: 'pipe', windowsHide: true })
  if (tar.status === 0) return true
  const unzip = spawnSync('unzip', ['-q', '-o', archive, '-d', into], { stdio: 'pipe', windowsHide: true })
  return unzip.status === 0
}

const args = process.argv.slice(2)
const replace = args.includes('--replace')
const input = args.find(a => !a.startsWith('--'))
if (!input || !existsSync(input)) done({ ok: false, error: `No such file: ${input || '(none)'}` })

try {
  let source = ''
  if (statSync(input).isDirectory()) {
    source = findSkillDir(input)
  } else if (basename(input).toLowerCase() === 'skill.md' || extname(input).toLowerCase() === '.md') {
    staging = mkdtempSync(join(tmpdir(), 'af-skill-'))
    const folder = join(staging, skillName(input, basename(dirname(input)) || 'skill'))
    cpSync(input, join(folder, 'SKILL.md'))
    source = folder
  } else {
    staging = mkdtempSync(join(tmpdir(), 'af-skill-'))
    if (!extract(input, staging)) done({ ok: false, error: `Couldn't unpack ${basename(input)}: it is not a .skill or zip file.` })
    source = findSkillDir(staging)
  }
  if (!source) done({ ok: false, error: `${basename(input)} has no SKILL.md (at its top or one folder down).` })
  const fallback = basename(source).startsWith('af-skill-') ? basename(input, extname(input)) : basename(source)
  const name = skillName(join(source, 'SKILL.md'), fallback)
  if (!name) done({ ok: false, error: 'The skill has no usable name.' })
  const dest = join(SHARED, name)
  if (existsSync(dest)) {
    if (!replace) done({ ok: false, exists: true, name, error: `A shared skill named "${name}" is already installed.` })
    rmSync(dest, { recursive: true, force: true })
  }
  cpSync(source, dest, { recursive: true })
  done({ ok: true, name, path: join(dest, 'SKILL.md').replace(/\\/g, '/') })
} catch (err) {
  done({ ok: false, error: err instanceof Error ? err.message : String(err) })
}
