/**
 * The anima reverse-tunnel relay server (Bun.serve based).
 *
 * Browser side (HTTP+SSE, TLS+CORS terminated here in prod):
 *   GET/POST /a/:agentId/<gateway-path>   → tunneled to the agent's daemon
 *   GET      /healthz                      → relay liveness + connected agents
 *
 * Daemon side (outbound WebSocket — the agent dials OUT, so it works behind
 * NAT from a laptop or from a sandbox TEE without any inbound port):
 *   ws://relay/link?agentId=<id>&token=<t>
 *
 * The relay holds no keys and verifies no signatures; it only routes by
 * agentId and pipes bytes. Per-request auth is the daemon's own EIP-191 check
 * at the far end (see protocol.ts).
 *
 * SECURITY (v0.26 hardening):
 *  - Per-agent link credential: production `bin/relay.ts` verifies an HMAC token
 *    BOUND to the agentId (`relayAgentToken(secret, agentId)`), so one agent's
 *    token can no longer register under a different agentId (the old shared
 *    RELAY_TOKEN authorized ANY agentId, last-wins). Deny-by-default unless a
 *    secret (or ANIMA_RELAY_DEV=1) is set. The library default below stays
 *    dev-permissive and is used only by tests + explicit dev mode.
 *  - Frame ownership: `onDaemonFrame` rejects any res/sse frame whose reqId is
 *    owned by a DIFFERENT agentId than the sending socket, blocking cross-agent
 *    response injection.
 *  - Read-auth (SSE/sessions/history) is enforced at the DAEMON (server.ts
 *    `readSecret`), not here — the relay stays a dumb pipe.
 *  - The path allowlist (`isAllowedGatewayPath`) narrows the exposed surface
 *    (no /admin/*).
 */

import type { DaemonToRelay, RelayToDaemon } from './protocol'
import {
  FORWARDED_REQUEST_HEADERS,
  FORWARDED_RESPONSE_HEADERS,
  RELAY_REQUEST_TIMEOUT_MS,
  RELAY_SSE_HEAD_TIMEOUT_MS,
  isAllowedGatewayPath,
  isSsePath,
} from './protocol'

type Server = ReturnType<typeof Bun.serve>
type ServerWebSocket = Parameters<NonNullable<Bun.WebSocketHandler<WsData>['open']>>[0]

interface WsData {
  agentId: string
}

interface PendingHttp {
  kind: 'http'
  /** Owning agentId, so a daemon disconnect can fail only its own in-flight requests. */
  agentId: string
  resolve: (r: { status: number; headers: Record<string, string>; body: string }) => void
  timer: ReturnType<typeof setTimeout>
}

interface PendingSse {
  kind: 'sse'
  agentId: string
  /** Resolves once the daemon sends `sse-head` so the relay can build the Response. */
  resolveHead: (init: { status: number; headers: Record<string, string> }) => void
  rejectHead: (err: Error) => void
  headTimer: ReturnType<typeof setTimeout>
  /** Buffer chunks that arrive before the ReadableStream's controller exists. */
  queue: string[]
  controller: ReadableStreamDefaultController<Uint8Array> | null
  ended: boolean
  closed: boolean
}

type Pending = PendingHttp | PendingSse

export interface RelayOptions {
  /** TCP port. 0 picks a free port (test-friendly); read it back from `.port`. */
  port?: number
  hostname?: string
  /**
   * Validate a daemon's (agentId, token) on WS connect. Return false to reject
   * the registration. Default accepts any non-empty token (dev) and logs.
   * In production, back this with an allowlist or an HMAC of agentId.
   */
  verifyToken?: (agentId: string, token: string) => boolean | Promise<boolean>
  /**
   * Allowed CORS origin. Default `*` (the daemon sig is the real auth boundary,
   * so a permissive relay CORS does not weaken security). Pass a concrete
   * origin (e.g. the apps/web URL) to tighten.
   */
  corsOrigin?: string
  logger?: (line: string) => void
  requestTimeoutMs?: number
  /** Bun.serve idleTimeout (seconds) for the browser-facing HTTP server.
   * Default 120. Tunneled requests override this to 0 per-request (the relay's
   * own requestTimeoutMs is the real bound); configurable only so tests can
   * drive the override path fast. */
  idleTimeout?: number
}

export interface RelayHandle {
  port: number
  hostname: string
  /** Count of currently-linked agent daemons. */
  agentCount(): number
  isAgentOnline(agentId: string): boolean
  stop(): void
}

const TEXT_ENCODER = new TextEncoder()

export function startRelay(opts: RelayOptions = {}): RelayHandle {
  const log = opts.logger ?? (() => {})
  const corsOrigin = opts.corsOrigin ?? '*'
  const requestTimeoutMs = opts.requestTimeoutMs ?? RELAY_REQUEST_TIMEOUT_MS
  const httpIdleTimeout = opts.idleTimeout ?? 120
  // SSE head should arrive immediately; cap it short (but never longer than the
  // request timeout, so a test passing a tiny requestTimeoutMs still wins).
  const sseHeadTimeoutMs = Math.min(RELAY_SSE_HEAD_TIMEOUT_MS, requestTimeoutMs)
  const verifyToken =
    opts.verifyToken ??
    ((agentId: string, token: string) => {
      if (!token) return false
      log(`[relay] WARN accepting agent=${agentId} with unverified token (dev default)`)
      return true
    })

  /** agentId → its outbound daemon socket. One daemon per agentId (last wins). */
  const agents = new Map<string, ServerWebSocket>()
  /** reqId → pending response handler (per relay, ids are globally unique). */
  const pending = new Map<string, Pending>()
  let seq = 0

  const newReqId = (): string => `r${++seq}-${crypto.randomUUID().slice(0, 8)}`

  const corsHeaders = (): Record<string, string> => ({
    'access-control-allow-origin': corsOrigin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, accept, last-event-id, authorization',
    'access-control-expose-headers': 'content-type, cache-control',
    'access-control-max-age': '86400',
    vary: 'origin',
  })

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...corsHeaders() },
    })

  function sendToDaemon(ws: ServerWebSocket, frame: RelayToDaemon): void {
    try {
      ws.send(JSON.stringify(frame))
    } catch (e) {
      log(`[relay] send-to-daemon failed: ${(e as Error).message}`)
    }
  }

  function settlePending(reqId: string): Pending | undefined {
    const p = pending.get(reqId)
    if (p) pending.delete(reqId)
    return p
  }

  function pickForwardHeaders(req: Request): Record<string, string> {
    const out: Record<string, string> = {}
    for (const h of FORWARDED_REQUEST_HEADERS) {
      const v = req.headers.get(h)
      if (v) out[h] = v
    }
    return out
  }

  /** Surface only the allowlisted daemon response headers back to the browser. */
  function forwardResponseHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {
      'content-type': headers['content-type'] ?? 'application/json',
    }
    for (const h of FORWARDED_RESPONSE_HEADERS) {
      if (headers[h]) out[h] = headers[h]
    }
    return out
  }

  // --- browser-facing HTTP handler ---------------------------------------

  async function handleBrowserRequest(
    agentId: string,
    gatewayPath: string,
    req: Request,
    srv: Server,
  ): Promise<Response> {
    const ws = agents.get(agentId)
    if (!ws) return json(502, { error: 'agent-offline', agentId })

    // Disable Bun's per-connection idleTimeout for this TUNNELED request. The
    // non-SSE /chat path buffers the whole response and writes ZERO bytes to the
    // browser until the daemon's `res` frame arrives, so without this Bun would
    // reset the browser at idleTimeout (120s) — below the 5-min approval TTL and
    // the relay's own requestTimeoutMs, which stays the real bound. 0 = no idle
    // cap (a positive idleTimeout is clamped to 255s by Bun, still under 300s).
    // SSE is independently kept alive by its chunks + the daemon's 15s heartbeat.
    srv.timeout(req, 0)

    const reqId = newReqId()
    const headers = pickForwardHeaders(req)
    // SSE is determined by the gateway PATH only. Do NOT infer it from an
    // `accept: text/event-stream` header — a POST carrying that header would be
    // forced to a GET below and silently drop its body.
    const sse = isSsePath(gatewayPath)
    const body =
      req.method === 'POST' || req.method === 'PUT' ? await req.text().catch(() => '') : undefined

    if (!sse) {
      // Plain request/response. Await the single `res` frame.
      const responsePromise = new Promise<{
        status: number
        headers: Record<string, string>
        body: string
      }>(resolve => {
        const timer = setTimeout(() => {
          if (settlePending(reqId)) {
            resolve({
              status: 504,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'relay-timeout' }),
            })
          }
        }, requestTimeoutMs)
        timer.unref?.()
        pending.set(reqId, { kind: 'http', agentId, resolve, timer })
      })
      sendToDaemon(ws, { t: 'req', reqId, method: req.method, path: gatewayPath, headers, body })
      const r = await responsePromise
      return new Response(r.body, {
        status: r.status,
        headers: { ...forwardResponseHeaders(r.headers), ...corsHeaders() },
      })
    }

    // SSE: await the head frame, then stream chunks until sse-end / browser abort.
    const headInit = await new Promise<{ status: number; headers: Record<string, string> } | null>(
      resolve => {
        const headTimer = setTimeout(() => {
          const p = pending.get(reqId)
          if (p && p.kind === 'sse') {
            pending.delete(reqId)
            resolve(null)
          }
        }, sseHeadTimeoutMs)
        headTimer.unref?.()
        pending.set(reqId, {
          kind: 'sse',
          agentId,
          resolveHead: init => {
            clearTimeout(headTimer)
            resolve(init)
          },
          rejectHead: () => {
            clearTimeout(headTimer)
            resolve(null)
          },
          headTimer,
          queue: [],
          controller: null,
          ended: false,
          closed: false,
        })
        sendToDaemon(ws, { t: 'req', reqId, method: 'GET', path: gatewayPath, headers, sse: true })
      },
    )

    if (!headInit) {
      settlePending(reqId)
      return json(504, { error: 'sse-open-timeout', agentId })
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const p = pending.get(reqId)
        if (!p || p.kind !== 'sse') {
          controller.close()
          return
        }
        p.controller = controller
        for (const chunk of p.queue) controller.enqueue(TEXT_ENCODER.encode(chunk))
        p.queue = []
        if (p.ended) {
          p.closed = true
          pending.delete(reqId)
          controller.close()
        }
      },
      cancel() {
        // Browser closed the SSE stream → tell the daemon to stop.
        if (settlePending(reqId)) sendToDaemon(ws, { t: 'cancel', reqId })
      },
    })

    // Abort path: client navigated away / fetch aborted.
    req.signal?.addEventListener('abort', () => {
      const p = settlePending(reqId)
      if (p && p.kind === 'sse' && !p.closed) {
        try {
          p.controller?.close()
        } catch {
          /* already closed */
        }
        sendToDaemon(ws, { t: 'cancel', reqId })
      }
    })

    return new Response(stream, {
      status: headInit.status,
      headers: {
        'content-type': headInit.headers['content-type'] ?? 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        ...corsHeaders(),
      },
    })
  }

  // --- daemon-frame dispatch ---------------------------------------------

  function onDaemonFrame(raw: string, senderAgentId: string): void {
    let frame: DaemonToRelay
    try {
      frame = JSON.parse(raw) as DaemonToRelay
    } catch {
      return
    }
    // SECURITY (v0.26): a daemon may only settle requests it owns. Without this
    // a daemon registered as agent-B could send a res/sse frame carrying
    // agent-A's reqId and inject an attacker-controlled response into A's
    // browser. Every reqId-bearing frame is checked against the pending
    // entry's owning agentId before it is allowed to resolve.
    if ('reqId' in frame && frame.reqId) {
      const owner = pending.get(frame.reqId)
      if (owner && owner.agentId !== senderAgentId) {
        log(
          `[relay] SECURITY dropped cross-agent frame t=${frame.t} reqId=${frame.reqId} sender=${senderAgentId} owner=${owner.agentId}`,
        )
        return
      }
    }
    switch (frame.t) {
      case 'hello':
        // Re-affirm registration (the agentId is already set from the upgrade).
        log(`[relay] hello agent=${frame.agentId} version=${frame.version ?? '?'}`)
        return
      case 'pong':
        return
      case 'res': {
        const p = settlePending(frame.reqId)
        if (p && p.kind === 'http') {
          clearTimeout(p.timer)
          p.resolve({ status: frame.status, headers: frame.headers, body: frame.body })
        }
        return
      }
      case 'error': {
        const p = settlePending(frame.reqId)
        if (p && p.kind === 'http') {
          clearTimeout(p.timer)
          p.resolve({
            status: frame.status,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'daemon-error', message: frame.message }),
          })
        } else if (p && p.kind === 'sse') {
          // rejectHead is a no-op once the head already resolved; if the stream
          // is live, also tear down the browser's ReadableStream so it doesn't
          // hang open until the client aborts.
          p.rejectHead(new Error(frame.message))
          if (p.controller && !p.closed) {
            p.closed = true
            try {
              p.controller.error(new Error(frame.message))
            } catch {
              /* already closed */
            }
          }
        }
        return
      }
      case 'sse-head': {
        const p = pending.get(frame.reqId)
        if (p && p.kind === 'sse') p.resolveHead({ status: frame.status, headers: frame.headers })
        return
      }
      case 'sse-data': {
        const p = pending.get(frame.reqId)
        if (p && p.kind === 'sse') {
          if (p.controller) {
            try {
              p.controller.enqueue(TEXT_ENCODER.encode(frame.chunk))
            } catch {
              /* stream closed */
            }
          } else {
            p.queue.push(frame.chunk)
          }
        }
        return
      }
      case 'sse-end': {
        const p = pending.get(frame.reqId)
        if (p && p.kind === 'sse') {
          pending.delete(frame.reqId)
          if (p.controller && !p.closed) {
            p.closed = true
            try {
              p.controller.close()
            } catch {
              /* already closed */
            }
          } else {
            p.ended = true
          }
        }
        return
      }
    }
  }

  // --- server ------------------------------------------------------------

  const server: Server = Bun.serve<WsData>({
    port: opts.port ?? 0,
    hostname: opts.hostname ?? '0.0.0.0',
    idleTimeout: httpIdleTimeout,
    async fetch(req, srv) {
      const url = new URL(req.url)
      const path = url.pathname

      // Daemon WS upgrade.
      if (path === '/link') {
        const agentId = url.searchParams.get('agentId') ?? ''
        const token =
          url.searchParams.get('token') ??
          (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
        if (!agentId) return new Response('missing agentId', { status: 400 })
        const ok = await verifyToken(agentId, token)
        if (!ok) return new Response('unauthorized', { status: 401 })
        if (srv.upgrade(req, { data: { agentId } })) return undefined as unknown as Response
        return new Response('upgrade-failed', { status: 426 })
      }

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() })
      }

      if (path === '/healthz' || path === '/') {
        return json(200, {
          ok: true,
          service: 'anima-relay',
          agents: agents.size,
          pending: pending.size,
        })
      }

      // /a/:agentId/<gateway-path...>
      const m = path.match(/^\/a\/([^/]+)(\/.*)?$/)
      if (m?.[1]) {
        const agentId = m[1]
        const tail = m[2] ?? '/'
        // Narrow the public edge: only operator-facing gateway routes tunnel
        // through. Blocks /admin/* and anything else from facing the internet.
        if (!isAllowedGatewayPath(tail)) {
          return json(404, { error: 'route-not-exposed', path: tail })
        }
        const gatewayPath = tail + (url.search ?? '')
        return handleBrowserRequest(agentId, gatewayPath, req, srv)
      }

      return json(404, { error: 'not-found', path })
    },
    websocket: {
      idleTimeout: 120,
      open(ws) {
        const { agentId } = ws.data
        const prev = agents.get(agentId)
        if (prev && prev !== ws) {
          // A newer daemon for the same agent took over; drop the stale one.
          try {
            prev.close(1012, 'superseded')
          } catch {
            /* ignore */
          }
        }
        agents.set(agentId, ws)
        log(`[relay] agent linked: ${agentId} (total=${agents.size})`)
      },
      message(ws, message) {
        onDaemonFrame(typeof message === 'string' ? message : message.toString(), ws.data.agentId)
      },
      close(ws) {
        const { agentId } = ws.data
        if (agents.get(agentId) === ws) {
          agents.delete(agentId)
          log(`[relay] agent unlinked: ${agentId} (total=${agents.size})`)
        }
        // Fail this agent's in-flight requests rather than letting them hang
        // until their own timeout (SSE streams whose headTimer was already
        // cleared have no remaining timer at all).
        for (const [reqId, p] of pending) {
          if (p.agentId !== agentId) continue
          pending.delete(reqId)
          if (p.kind === 'http') {
            clearTimeout(p.timer)
            p.resolve({
              status: 502,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'agent-disconnected' }),
            })
          } else {
            clearTimeout(p.headTimer)
            if (p.controller && !p.closed) {
              p.closed = true
              try {
                p.controller.close()
              } catch {
                /* already closed */
              }
            } else {
              p.rejectHead(new Error('agent-disconnected'))
            }
          }
        }
      },
    },
  })

  return {
    port: server.port ?? 0,
    hostname: opts.hostname ?? '0.0.0.0',
    agentCount: () => agents.size,
    isAgentOnline: (agentId: string) => agents.has(agentId),
    stop: () => {
      for (const p of pending.values()) {
        if (p.kind === 'http') {
          clearTimeout(p.timer)
        } else {
          clearTimeout(p.headTimer)
          try {
            p.controller?.close()
          } catch {
            /* ignore */
          }
        }
      }
      pending.clear()
      server.stop(true)
    },
  }
}
