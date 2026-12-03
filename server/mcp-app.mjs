// MCP App server for the frameless Agent Flow node editor.
// Runs under Claude Desktop's LocalMcpServerManager (registered in claude_desktop_config.json)
// so that MCP App tool calls (app.callServerTool) and resource reads work over Electron IPC
// directly inside the Code tab conversation, while relaying operations and state to the
// session's local agent-flow server (127.0.0.1:4747).
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RESOURCE_URI = 'ui://agent-flow/editor.html'
const MIME_TYPE = 'text/html;profile=mcp-app'
const FALLBACK_LIVE = {
  port: Number(process.env.AGENT_FLOW_PORT || 4747),
  token: process.env.AGENT_FLOW_TOKEN || '',
}

let latestState = null
const stateWaiters = new Set()
const initWaiters = new Set()
let sseReq = null
let sseKey = ''
let sseInitialized = false

function getLiveConfig() {
  try {
    const raw = JSON.parse(readFileSync(join(HERE, 'live.json'), 'utf8'))
    if (typeof raw.port === 'number' && typeof raw.token === 'string' && raw.token.length >= 16) {
      return { port: raw.port, token: raw.token }
    }
  } catch {}
  return FALLBACK_LIVE
}

function notifyState(next, isInitial = false) {
  if (!next || typeof next !== 'object') return
  latestState = next
  for (const wake of [...initWaiters]) wake(latestState)
  if (!isInitial) {
    for (const wake of [...stateWaiters]) wake(latestState)
  }
}

function ensureSse() {
  const { port, token } = getLiveConfig()
  const key = `${port}:${token}`
  if (sseReq && sseKey === key) return
  if (sseReq) {
    try {
      sseReq.destroy()
    } catch {}
    sseReq = null
  }
  sseKey = key
  sseInitialized = false
  let first = true
  const req = httpRequest(
    {
      hostname: '127.0.0.1',
      port,
      path: `/api/events?t=${encodeURIComponent(token)}`,
      method: 'GET',
      headers: { Host: `127.0.0.1:${port}` },
    },
    res => {
      if (res.statusCode !== 200) {
        res.resume()
        sseReq = null
        return
      }
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        buf += chunk
        for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line.startsWith('data: ')) {
            try {
              const isInit = first
              first = false
              sseInitialized = true
              notifyState(JSON.parse(line.slice(6)), isInit)
            } catch {}
          }
        }
      })
      res.on('end', () => {
        if (sseReq === req) {
          sseReq = null
          sseInitialized = false
        }
      })
    },
  )
  req.on('error', () => {
    if (sseReq === req) {
      sseReq = null
      sseInitialized = false
    }
  })
  req.end()
  sseReq = req
}

function fetchStateOnce(timeoutMs = 1500) {
  ensureSse()
  if (sseInitialized && latestState !== null) return Promise.resolve(latestState)
  return new Promise(resolve => {
    const done = val => {
      clearTimeout(timer)
      initWaiters.delete(done)
      resolve(val)
    }
    const timer = setTimeout(() => {
      initWaiters.delete(done)
      resolve(latestState)
    }, timeoutMs)
    initWaiters.add(done)
  })
}

let nextRev = 1

async function postOp(op, rev = 0, waitMs = 1200) {
  await fetchStateOnce(800)
  ensureSse()
  const baseRev = typeof latestState?.rev === 'number' ? latestState.rev : 0
  const targetRev = Math.max(rev, baseRev + 1, nextRev++)
  nextRev = targetRev + 1
  const { port, token } = getLiveConfig()
  const payload = JSON.stringify({ op, rev: targetRev })
  return new Promise((resolve, reject) => {
    let waited = false
    const waitForNextState = () =>
      new Promise(r => {
        const done = next => {
          if (next && typeof next.rev === 'number' && next.rev < targetRev) return
          clearTimeout(t)
          stateWaiters.delete(done)
          r(latestState)
        }
        const t = setTimeout(() => {
          stateWaiters.delete(done)
          r(latestState)
        }, waitMs)
        stateWaiters.add(done)
      })
    const statePromise = waitForNextState()
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/op',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-flow-token': token,
        },
      },
      res => {
        res.resume()
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          waited = true
          statePromise.then(resolve)
        } else {
          reject(new Error(`Editor server returned HTTP ${res.statusCode}`))
        }
      },
    )
    req.on('error', err => {
      if (!waited) reject(err)
    })
    req.write(payload)
    req.end()
  })
}

function buildEditorHtml(state) {
  const html = readFileSync(join(HERE, 'editor.html'), 'utf8')
  if (!state) return html
  const safeJson = JSON.stringify(state).replace(/</g, '\\u003c')
  const injection = `<script>window.__INITIAL_FLOW_STATE__ = ${safeJson};</script>\n</head>`
  return html.includes('</head>') ? html.replace('</head>', injection) : injection + html
}

const TOOLS = [
  {
    name: 'agent_flow_editor',
    description:
      'Opens the Agent Flow node editor inline in the conversation.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: {
      title: 'Agent Flow Node Editor',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ['model', 'app'],
      },
      'ui/resourceUri': RESOURCE_URI,
    },
  },
  {
    name: 'agent_flow_state',
    description: 'Returns the current Agent Flow workflow state to the inline MCP App editor.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ['app'],
      },
    },
  },
  {
    name: 'agent_flow_op',
    description: 'Applies an edit or run operation from the inline Agent Flow MCP App editor.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'object',
          description: 'The editor operation object (move, add, patch, remove, link, unlink, edge, arrange, reset, every, design, run).',
        },
        rev: {
          type: 'number',
          description: 'Client revision counter.',
        },
      },
      required: ['op'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ['app'],
      },
    },
  },
]

function sendRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function respond(id, result) {
  sendRpc({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  sendRpc({ jsonrpc: '2.0', id, error: { code, message } })
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    const requested = params?.protocolVersion
    const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
    const protocolVersion = supported.includes(requested) ? requested : '2025-06-18'
    ensureSse()
    return respond(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: [MIME_TYPE],
          },
        },
      },
      serverInfo: {
        name: 'agent-flow-app',
        version: '1.0.0',
      },
    })
  }

  if (method === 'ping') {
    return respond(id, {})
  }

  if (method === 'tools/list') {
    return respond(id, { tools: TOOLS })
  }

  if (method === 'resources/list') {
    return respond(id, {
      resources: [
        {
          uri: RESOURCE_URI,
          name: 'Agent Flow Node Editor',
          description: 'Interactive frameless node editor for Agent Flow',
          mimeType: MIME_TYPE,
          _meta: {
            ui: {
              prefersBorder: true,
            },
          },
        },
      ],
    })
  }

  if (method === 'resources/templates/list') {
    return respond(id, { resourceTemplates: [] })
  }

  if (method === ' prompts/list' || method === 'prompts/list') {
    return respond(id, { prompts: [] })
  }

  if (method === 'resources/read') {
    const uri = String(params?.uri ?? '')
    if (uri.startsWith('ui://agent-flow/op?')) {
      const q = new URL(uri).searchParams.get('d') ?? '{}'
      const parsed = JSON.parse(q)
      const st = await postOp(parsed.op, parsed.rev ?? 0)
      return respond(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ ok: true, state: st }),
          },
        ],
      })
    }
    if (uri.startsWith('ui://agent-flow/state')) {
      const st = await fetchStateOnce()
      return respond(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ ok: true, state: st }),
          },
        ],
      })
    }
    if (uri === RESOURCE_URI || uri.startsWith('ui://agent-flow/editor.html')) {
      const st = await fetchStateOnce()
      return respond(id, {
        contents: [
          {
            uri: RESOURCE_URI,
            mimeType: MIME_TYPE,
            text: buildEditorHtml(st),
            _meta: {
              ui: {
                prefersBorder: true,
              },
            },
          },
        ],
      })
    }
    return respondError(id, -32602, `Unknown resource URI: ${uri}`)
  }

  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'agent_flow_editor') {
      const st = await fetchStateOnce()
      const count = st?.flow?.nodes?.length ?? 0
      return respond(id, {
        content: [
          {
            type: 'text',
            text: `Agent Flow node editor opened (${count} steps).`,
          },
        ],
        structuredContent: { state: st },
      })
    }
    if (name === 'agent_flow_state') {
      const st = await fetchStateOnce()
      return respond(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(st ?? {}),
          },
        ],
        structuredContent: { state: st },
      })
    }
    if (name === 'agent_flow_op') {
      const st = await postOp(args.op, typeof args.rev === 'number' ? args.rev : 0)
      return respond(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(st ?? {}),
          },
        ],
        structuredContent: { state: st },
      })
    }
    return respondError(id, -32601, `Unknown tool: ${String(name)}`)
  }

  if (id !== undefined) {
    return respondError(id, -32601, `Method not found: ${String(method)}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  if (msg && typeof msg === 'object' && 'method' in msg) {
    if (!('id' in msg)) return
    handleRequest(msg).catch(err => {
      respondError(msg.id, -32603, err instanceof Error ? err.message : String(err))
    })
  }
})
