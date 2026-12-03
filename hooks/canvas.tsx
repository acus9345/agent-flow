// The node canvas drawn inside Claude Code's own pane: a Client surface
// module. It lays the steps out on the pane's character grid, draws the wires
// with box-drawing characters, and turns the pointer into posts the hooks
// module acts on (select, move, link, pick a wire). No `$` here: posts only.
import type { ClientModule, ClientPointerEvent, JsonValue, RenderElement } from 'claude-code'

/** One step as the canvas draws it, already worded by the hooks module. */
export type CanvasNode = {
  id: string
  title: string
  who: string
  num: string
  x: number
  y: number
  status: string
  enabled: boolean
}

export type CanvasWire = { from: string; to: string; kind: string; label: string; color: string }

export type CanvasProps = {
  nodes: CanvasNode[]
  wires: CanvasWire[]
  selected: string
  selectedWire: string
  /** The region's height in rows: a surface that lays the region out by its content needs it said. */
  rows: number
}

/** Canvas pixels per cell: the browser editor's positions, on the pane's grid. */
export const CELL_X = 14
export const CELL_Y = 26
const W = 20
const H = 4
// Claude Code's own theme colors, so the canvas reads as part of the app in any theme.
const WIRE = 'inactive'
const LOOP = 'warning'
const STATUS: Record<string, string> = { running: 'warning', done: 'success', failed: 'error', skipped: 'inactive' }

type Drag =
  | { kind: 'node'; id: string; sx: number; sy: number; dx: number; dy: number }
  | { kind: 'pan'; sx: number; sy: number; ox: number; oy: number; moved: boolean }
  | { kind: 'link'; from: string; edge: string; px: number; py: number }

type CanvasState = { panX: number; panY: number; drag: Drag | null }

type Cell = { ch: string; color: string }

function cellOf(n: CanvasNode, s: CanvasState, drag: Drag | null): { x: number; y: number } {
  const moved = drag?.kind === 'node' && drag.id === n.id
  return {
    x: Math.round(n.x / CELL_X) - s.panX + (moved ? drag.dx : 0),
    y: Math.round(n.y / CELL_Y) - s.panY + (moved ? drag.dy : 0),
  }
}

/** The corner where a line coming in one way leaves another. */
function corner(inDx: number, inDy: number, outDx: number, outDy: number): string {
  const from = inDx > 0 ? 'w' : inDx < 0 ? 'e' : inDy > 0 ? 'n' : 's'
  const to = outDx > 0 ? 'e' : outDx < 0 ? 'w' : outDy > 0 ? 's' : 'n'
  const pair = [from, to].sort().join('')
  return { en: '└', es: '┌', nw: '┘', sw: '┐', ns: '│', ew: '─' }[pair] ?? '┼'
}

/** Writes a path of axis-aligned points into the grid, with an arrowhead at its end. */
function trace(grid: Map<string, Cell>, points: { x: number; y: number }[], color: string, dashed: boolean) {
  const put = (x: number, y: number, ch: string) => grid.set(`${x},${y}`, { ch, color })
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    if (a === undefined || b === undefined) continue
    const dx = Math.sign(b.x - a.x)
    const dy = Math.sign(b.y - a.y)
    const along = dx !== 0 ? (dashed ? '╌' : '─') : dashed ? '╎' : '│'
    for (let x = a.x, y = a.y; x !== b.x || y !== b.y; x += dx, y += dy) {
      const prev = points[i - 1]
      if ((x !== a.x || y !== a.y) || prev === undefined) put(x, y, along)
      else put(x, y, corner(Math.sign(a.x - prev.x), Math.sign(a.y - prev.y), dx, dy))
    }
  }
  const end = points[points.length - 1]
  if (end !== undefined) put(end.x, end.y, '▸')
}

/** A wire's route: out of the right side, along, and into the target's left side. */
function route(a: { x: number; y: number }, b: { x: number; y: number }, below: number, isLoop: boolean) {
  if (!isLoop && b.x > a.x + 2) {
    const mid = a.x + Math.max(1, Math.floor((b.x - a.x) / 2))
    return [a, { x: mid, y: a.y }, { x: mid, y: b.y }, b]
  }
  // Backwards, or a loop: round the bottom of both steps.
  const out = a.x + 1
  const back = b.x - 2
  return [a, { x: out, y: a.y }, { x: out, y: below }, { x: back, y: below }, { x: back, y: b.y }, b]
}

const Canvas: ClientModule<JsonValue, CanvasState> = (raw, surface) => {
  const props = raw as unknown as CanvasProps
  const { Box, Text } = surface.elements
  const s: CanvasState = surface.state ?? { panX: -2, panY: -1, drag: null }
  const drag = s.drag
  const at = new Map(props.nodes.map(n => [n.id, cellOf(n, s, drag)]))

  // ---------------------------------------------------------------- input
  const hitNode = (x: number, y: number) =>
    [...props.nodes].reverse().find(n => {
      const c = at.get(n.id)
      return c !== undefined && x >= c.x && x < c.x + W && y >= c.y && y < c.y + H
    })
  const labels: { x: number; y: number; w: number; wire: CanvasWire }[] = []

  surface.onPointer((e: ClientPointerEvent) => {
    const now = surface.state ?? s
    if (e.type === 'down' && e.button === 'left') {
      const label = labels.find(l => e.y === l.y && e.x >= l.x && e.x < l.x + l.w)
      if (label !== undefined) {
        surface.post({ type: 'wire', from: label.wire.from, to: label.wire.to })
        return
      }
      const n = hitNode(e.x, e.y)
      const c = n === undefined ? undefined : at.get(n.id)
      if (n !== undefined && c !== undefined && e.x >= c.x + W - 2 && (e.y === c.y + 1 || e.y === c.y + 2)) {
        surface.setState({ ...now, drag: { kind: 'link', from: n.id, edge: e.y === c.y + 1 ? 'next' : 'loop', px: e.x, py: e.y } })
      } else if (n !== undefined) {
        surface.post({ type: 'select', id: n.id })
        surface.setState({ ...now, drag: { kind: 'node', id: n.id, sx: e.x, sy: e.y, dx: 0, dy: 0 } })
      } else {
        surface.setState({ ...now, drag: { kind: 'pan', sx: e.x, sy: e.y, ox: now.panX, oy: now.panY, moved: false } })
      }
    } else if (e.type === 'move' && now.drag !== null) {
      const d = now.drag
      if (d.kind === 'node') surface.setState({ ...now, drag: { ...d, dx: e.x - d.sx, dy: e.y - d.sy } })
      else if (d.kind === 'pan') {
        surface.setState({ ...now, panX: d.ox - (e.x - d.sx), panY: d.oy - (e.y - d.sy), drag: { ...d, moved: d.moved || e.x !== d.sx || e.y !== d.sy } })
      } else surface.setState({ ...now, drag: { ...d, px: e.x, py: e.y } })
    } else if (e.type === 'up' && now.drag !== null) {
      const d = now.drag
      if (d.kind === 'node' && (d.dx !== 0 || d.dy !== 0)) {
        const n = props.nodes.find(x => x.id === d.id)
        if (n !== undefined) {
          surface.post({ type: 'move', id: n.id, x: (Math.round(n.x / CELL_X) + d.dx) * CELL_X, y: (Math.round(n.y / CELL_Y) + d.dy) * CELL_Y })
        }
      } else if (d.kind === 'pan' && !d.moved) {
        surface.post({ type: 'select', id: '' })
      } else if (d.kind === 'link') {
        const to = hitNode(e.x, e.y)
        if (to !== undefined && !(d.edge === 'next' && to.id === d.from)) surface.post({ type: 'link', from: d.from, to: to.id, kind: d.edge })
      }
      // The moved step stays where it was dropped until the new props arrive.
      surface.setState({ ...now, drag: null })
    }
  })
  surface.onKey(e => {
    const now = surface.state ?? s
    const step = { left: [-4, 0], right: [4, 0], up: [0, -2], down: [0, 2] }[e.key]
    if (step !== undefined) surface.setState({ ...now, panX: now.panX + (step[0] ?? 0), panY: now.panY + (step[1] ?? 0) })
  })

  // ---------------------------------------------------------------- wires
  const grid = new Map<string, Cell>()
  const below = Math.max(0, ...[...at.values()].map(c => c.y + H))
  props.wires.forEach((w, i) => {
    const a = at.get(w.from)
    const b = at.get(w.to)
    if (a === undefined || b === undefined) return
    const isLoop = w.kind === 'loop'
    const start = { x: a.x + W, y: a.y + (isLoop ? 2 : 1) }
    const end = { x: b.x - 1, y: b.y + 1 }
    const points = route(start, end, below + (i % 3), isLoop || end.x <= start.x + 2)
    trace(grid, points, w.color, isLoop)
    if (w.label !== '') {
      // On the longest flat stretch, so it reads clearly.
      let best = { x: start.x, y: start.y, len: 0 }
      for (let k = 0; k + 1 < points.length; k += 1) {
        const p = points[k]
        const q = points[k + 1]
        if (p !== undefined && q !== undefined && p.y === q.y && Math.abs(q.x - p.x) > best.len) {
          best = { x: Math.min(p.x, q.x), y: p.y, len: Math.abs(q.x - p.x) }
        }
      }
      const text = ` ${w.label} `
      const x = best.x + Math.max(0, Math.floor((best.len - text.length) / 2))
      labels.push({ x, y: best.y, w: text.length, wire: w })
    }
  })
  if (drag?.kind === 'link') {
    const a = at.get(drag.from)
    if (a !== undefined) trace(grid, [{ x: a.x + W, y: a.y + (drag.edge === 'next' ? 1 : 2) }, { x: drag.px, y: a.y + (drag.edge === 'next' ? 1 : 2) }, { x: drag.px, y: drag.py }], 'claude', drag.edge === 'loop')
  }

  // Each row's runs of one color become one Text.
  const runs: RenderElement[] = []
  const byRow = new Map<number, { x: number; cell: Cell }[]>()
  for (const [key, cell] of grid) {
    const [x, y] = key.split(',').map(Number) as [number, number]
    // A surface that has not measured the region yet reports 0: keep everything then.
    if (x < 0 || y < 0 || (surface.columns > 0 && x >= surface.columns) || y >= (surface.rows || props.rows)) continue
    byRow.set(y, [...(byRow.get(y) ?? []), { x, cell }])
  }
  for (const [y, cells] of byRow) {
    cells.sort((p, q) => p.x - q.x)
    let i = 0
    while (i < cells.length) {
      const first = cells[i] as { x: number; cell: Cell }
      let text = first.cell.ch
      let j = i + 1
      while (j < cells.length) {
        const next = cells[j] as { x: number; cell: Cell }
        if (next.x !== first.x + text.length || next.cell.color !== first.cell.color) break
        text += next.cell.ch
        j += 1
      }
      runs.push(
        <Box position="absolute" left={first.x} top={y}>
          <Text color={first.cell.color}>{text}</Text>
        </Box>,
      )
      i = j
    }
  }

  // ---------------------------------------------------------------- steps
  const steps = props.nodes.map(n => {
    const c = at.get(n.id) ?? { x: 0, y: 0 }
    const isSel = props.selected === n.id
    const border = STATUS[n.status] ?? (isSel ? 'claude' : 'subtle')
    const room = W - 4 - n.num.length
    const title = n.title.length > room ? `${n.title.slice(0, room - 1)}…` : n.title
    const who = n.who.length > W - 4 ? `${n.who.slice(0, W - 5)}…` : n.who
    return (
      <Box key={`n-${n.id}`} position="absolute" left={c.x} top={c.y} width={W} height={H} borderStyle="round" borderColor={border} flexDirection="column" paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold={isSel} dimColor={!n.enabled}>{title}</Text>
          <Text dimColor>{n.num}</Text>
        </Box>
        <Text dimColor>{who}</Text>
      </Box>
    )
  })
  const ports = props.nodes.flatMap(n => {
    const c = at.get(n.id) ?? { x: 0, y: 0 }
    return [
      <Box position="absolute" left={c.x} top={c.y + 1}><Text color={WIRE}>●</Text></Box>,
      <Box position="absolute" left={c.x + W - 1} top={c.y + 1}><Text color={WIRE}>●</Text></Box>,
      <Box position="absolute" left={c.x + W - 1} top={c.y + 2}><Text color={LOOP}>●</Text></Box>,
    ]
  })
  const tags = labels.map(l => {
    const isSel = props.selectedWire === `${l.wire.from}>${l.wire.to}`
    return (
      <Box position="absolute" left={l.x} top={l.y}>
        <Text color={l.wire.color} inverse={isSel}>{` ${l.wire.label} `}</Text>
      </Box>
    )
  })

  return (
    <Box width="100%" height={props.rows} minHeight={props.rows} overflow="hidden" position="relative">
      {runs}
      {steps}
      {ports}
      {tags}
      {props.nodes.length === 0 ? (
        <Box position="absolute" left={2} top={1}><Text dimColor>No steps. Use + Subagent below.</Text></Box>
      ) : null}
    </Box>
  )
}

export default Canvas
