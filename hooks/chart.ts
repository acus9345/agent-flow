import type { Flow, FlowNode, FlowRun, NodeStatus } from '../types'
import { incoming, LOOP_COLOR, loopsOf, NODE_H, NODE_W, nodeTags, ordered, stepList, stepNumbers, whenColor, whenShort, whoLabel } from './flow'

// Drawn as an image on a light or a dark pane: grey nodes with light text, mid-grey lines.
const LINE = '#8A8F98'
const LOOP = LOOP_COLOR
const STATUS_STROKE: Record<NodeStatus, string> = {
  idle: 'none',
  running: '#F5C542',
  done: '#3FB950',
  failed: '#F85149',
  skipped: '#8A8F98',
}
const STATUS_MARK: Record<NodeStatus, string> = {
  idle: '',
  running: '●',
  done: '✓',
  failed: '✕',
  skipped: '–',
}

const W = 460
const PAD = 16
const FONT = "system-ui, -apple-system, 'Segoe UI', sans-serif"

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function fit(text: string, width: number, size: number): string {
  const room = Math.max(4, Math.floor(width / (size * 0.56)))
  return text.length <= room ? text : `${text.slice(0, room - 1)}…`
}

/** Every title bar is the same dark grey: who runs a step is written on it, not colored. */
export function fillOf(_n: FlowNode): string {
  return '#222222'
}

/** The graph as the editor lays it out, scaled down to fit the pane. */
export function chartSvg(flow: Flow, run: FlowRun): string {
  if (flow.nodes.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} 60" width="${W}" height="60" font-family="${FONT}"><text x="${W / 2}" y="34" text-anchor="middle" font-size="13" fill="${LINE}">No steps yet</text></svg>`
  }
  const minX = Math.min(...flow.nodes.map(n => n.x))
  const minY = Math.min(...flow.nodes.map(n => n.y))
  const maxX = Math.max(...flow.nodes.map(n => n.x + NODE_W))
  const maxY = Math.max(...flow.nodes.map(n => n.y + NODE_H))
  // Room for loop wires that bow out below.
  const span = { w: maxX - minX + 2 * PAD, h: maxY - minY + 2 * PAD + 40 }
  const scale = Math.min(1, W / span.w)
  const H = Math.ceil(span.h * scale)
  const at = (n: FlowNode) => ({ x: n.x - minX + PAD, y: n.y - minY + PAD })
  const number = stepNumbers(flow)
  const parts: string[] = []

  for (const e of flow.edges) {
    const from = flow.nodes.find(n => n.id === e.from)
    const to = flow.nodes.find(n => n.id === e.to)
    if (from === undefined || to === undefined) continue
    const a = at(from)
    const b = at(to)
    const isOff = !from.enabled || !to.enabled
    const pill = (mx: number, my: number, label: string, color: string) => {
      const w = Math.max(44, label.length * 7.4 + 16)
      return (
        `<rect x="${mx - w / 2}" y="${my - 11}" width="${w}" height="22" rx="11" fill="${color}"/>` +
        `<text x="${mx}" y="${my + 4.5}" font-size="12.5" font-weight="700" text-anchor="middle" fill="#fff">${esc(label)}</text>`
      )
    }
    if (e.kind === 'next') {
      const x1 = a.x + NODE_W
      const y1 = a.y + 36
      const x2 = b.x
      const y2 = b.y + 22
      const dx = Math.min(200, Math.max(80, Math.abs(x2 - x1) / 2))
      const color = whenColor(e.when)
      parts.push(
        `<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="${e.when === '' ? LINE : color}" stroke-width="3" opacity="${isOff ? 0.35 : 1}"/>`,
        e.when === '' ? '' : pill((x1 + x2) / 2, (y1 + y2) / 2, whenShort(e.when), color),
      )
    } else if (e.kind === 'loop') {
      // A loop leaves from the bottom and comes back into the target's bottom.
      const x1 = a.x + NODE_W - 30
      const y1 = a.y + NODE_H
      const x2 = b.x + 30
      const y2 = b.y + NODE_H
      const low = Math.max(y1, y2) + 40
      const used = Math.max(0, (run.runs[to.id] ?? 0) - 1)
      const count = run.isActive || used > 0 ? `${Math.min(used, e.max)}/${e.max}` : `max ${e.max}`
      const label = `↺ ${e.when === '' ? '' : `${whenShort(e.when)} · `}${count}`
      parts.push(
        `<path d="M ${x1} ${y1} C ${x1} ${low}, ${x2} ${low}, ${x2} ${y2 + 4}" fill="none" stroke="${LOOP}" stroke-width="3" stroke-dasharray="7 5" opacity="${isOff ? 0.35 : 1}" marker-end="url(#loop)"/>`,
        pill((x1 + x2) / 2, low - 8, label, LOOP),
      )
    }
  }

  for (const n of flow.nodes) {
    const { x, y } = at(n)
    const status: NodeStatus = run.statuses[n.id] ?? 'idle'
    const stroke = STATUS_STROKE[status]
    const pulse =
      status === 'running'
        ? '<animate attributeName="stroke-opacity" values="1;0.25;1" dur="1.2s" repeatCount="indefinite"/>'
        : ''
    const no = number.get(n.id)
    const title = `${no === undefined ? '' : `${no}. `}${n.title}`
    const mark = STATUS_MARK[status]
    const tags = [...nodeTags(n), (run.runs[n.id] ?? 0) > 1 ? `ran ×${run.runs[n.id]}` : ''].filter(t => t !== '').join(' · ')
    parts.push(
      `<g opacity="${n.enabled ? 1 : 0.4}">`,
      `<rect x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="12" fill="#353535"/>`,
      `<path d="M ${x} ${y + 12} a 12 12 0 0 1 12 -12 h ${NODE_W - 24} a 12 12 0 0 1 12 12 v 22 h -${NODE_W} z" fill="${fillOf(n)}"/>`,
      `<rect x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="12" fill="none" stroke="${status === 'idle' ? '#44474F' : stroke}" stroke-width="${status === 'idle' ? 1.5 : 4}">${pulse}</rect>`,
      `<text x="${x + 12}" y="${y + 23}" font-size="15" font-weight="600" fill="#fff">${esc(fit(title, NODE_W - 40, 15))}</text>`,
      mark === '' ? '' : `<text x="${x + NODE_W - 12}" y="${y + 23}" font-size="15" font-weight="700" text-anchor="end" fill="#fff">${mark}</text>`,
      `<text x="${x + 12}" y="${y + 56}" font-size="13" fill="#D7D9DE">${esc(fit(whoLabel(n), NODE_W - 24, 13))}</text>`,
      tags === '' ? '' : `<text x="${x + 12}" y="${y + 80}" font-size="12" fill="#A4A8B0">${esc(fit(tags, NODE_W - 24, 12))}</text>`,
      '</g>',
    )
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${span.w} ${span.h}" width="${Math.round(span.w * scale)}" height="${H}" font-family="${FONT}">
<defs><marker id="loop" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${LOOP}"/></marker></defs>
${parts.filter(p => p !== '').join('\n')}
</svg>`
}

/** What the chart says, for a reader that cannot see it. */
export function chartAlt(flow: Flow): string {
  const steps = stepList(flow)
  return steps.length === 0 ? 'Agent workflow with no steps switched on.' : `Agent workflow: ${steps.join(', then ')}.`
}

/** The workflow as text lines, for a surface that draws no SVG. */
export function chartLines(flow: Flow, run: FlowRun): string[] {
  const number = stepNumbers(flow)
  const lines: string[] = []
  for (const n of ordered(flow)) {
    const no = number.get(n.id)
    const mark = STATUS_MARK[run.statuses[n.id] ?? 'idle'] || '□'
    const after = incoming(flow, n.id).map(i => `${number.get(i.from.id)}${i.when === '' ? '' : ` ${whenShort(i.when)}`}`)
    lines.push(`${mark} ${no === undefined ? 'off' : `${no}.`} ${n.title} · ${whoLabel(n)}${after.length > 0 ? ` (after ${after.join(', ')})` : ''}`)
    for (const { wire, to } of loopsOf(flow, n)) {
      lines.push(`   ↺ back to "${to.title}"${wire.when === '' ? '' : ` ${whenShort(wire.when)}`}, at most ${wire.max}×`)
    }
  }
  return lines
}
