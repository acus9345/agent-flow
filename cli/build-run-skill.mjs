#!/usr/bin/env node
// Writes skills/agent-flow-run/SKILL.md from the run rules in hooks/prompts.ts,
// so the skill and the inline prompt other runners get never drift apart.
// Run with --check to fail instead of writing when the file is out of date.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { runSkillText } = await import('../hooks/prompts.ts')
const file = path.join(ROOT, 'skills', 'agent-flow-run', 'SKILL.md')
const text = runSkillText()
const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : ''
if (process.argv.includes('--check')) {
  if (now !== text) {
    console.error('skills/agent-flow-run/SKILL.md is out of date: run node cli/build-run-skill.mjs')
    process.exit(1)
  }
  console.log('skills/agent-flow-run/SKILL.md is up to date')
} else {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  console.log(`wrote ${path.relative(ROOT, file)} (${text.length} chars)`)
}
