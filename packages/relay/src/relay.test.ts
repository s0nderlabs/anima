import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type DaemonToRelay, type RelayToDaemon, relayAgentToken } from './protocol'
import { type RelayHandle, startRelay } from './relay'

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('waitFor timeout')
}

/**
 * Spin up a mock agent daemon: connect the outbound WS and answer `req` frames.
 * - GET /healthz       → res 200 {ok,echoPath}
 * - GET /events (sse)  → sse-head + two sse-data chunks + sse-end
 * - POST /chat         → res 200 echoing the posted body
 */
function mockDaemon(port: number, agentId: string, token = 'dev', resDelayMs = 0): WebSocket {
  const ws = new WebSocket(`ws://localhost:${port}/link?agentId=${agentId}&token=${token}`)
  const send = (f: DaemonToRelay) => ws.send(JSON.stringify(f))
  ws.addEventListener('open', () => send({ t: 'hello', agentId, version: 'test' }))
  ws.addEventListener('message', ev => {
    const frame = JSON.parse(String((ev as MessageEvent).data)) as RelayToDaemon
    if (frame.t !== 'req') return
    const { reqId, method, path, body } = frame
    if (frame.sse) {
      send({ t: 'sse-head', reqId, status: 200, headers: { 'content-type': 'text/event-stream' } })
      send({
        t: 'sse-data',
        reqId,
        chunk: 'id: 1\nevent: turn-start\ndata: {"ts":1,"data":{}}\n\n',
      })
      send({ t: 'sse-data', reqId, chunk: 'id: 2\nevent: turn-end\ndata: {"ts":2,"data":{}}\n\n' })
      send({ t: 'sse-end', reqId })
      return
    }
    const sendRes = () =>
      send({
        t: 'res',
        reqId,
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, method, echoPath: path, echoBody: body ?? null }),
      })
    // resDelayMs simulates a slow turn (long inference / approval round-trip) so
    // the buffered non-SSE response arrives AFTER the server idleTimeout.
    if (resDelayMs > 0) setTimeout(sendRes, resDelayMs)
    else sendRes()
  })
  return ws
}

describe('relay reverse-tunnel', () => {
  let relay: RelayHandle
  let port: number

  beforeEach(() => {
    relay = startRelay({ port: 0, hostname: '127.0.0.1' })
    port = relay.port
  })
  afterEach(() => {
    relay.stop()
  })

  test('relay /healthz reports liveness', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`)
    expect(r.status).toBe(200)
    const j = (await r.json()) as { ok: boolean; service: string; agents: number }
    expect(j.ok).toBe(true)
    expect(j.service).toBe('anima-relay')
    expect(j.agents).toBe(0)
  })

  test('browser request to offline agent → 502', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/a/ghost/healthz`)
    expect(r.status).toBe(502)
    const j = (await r.json()) as { error: string }
    expect(j.error).toBe('agent-offline')
  })

  test('CORS preflight (OPTIONS) → 204 with allow headers', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/a/x/chat`, { method: 'OPTIONS' })
    expect(r.status).toBe(204)
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
    expect(r.headers.get('access-control-allow-methods')).toContain('POST')
  })

  test('tunnels a GET request/response through a linked daemon', async () => {
    const ws = mockDaemon(port, 'alpha')
    await waitFor(() => relay.isAgentOnline('alpha'))
    const r = await fetch(`http://127.0.0.1:${port}/a/alpha/healthz`)
    expect(r.status).toBe(200)
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
    const j = (await r.json()) as { ok: boolean; echoPath: string }
    expect(j.ok).toBe(true)
    expect(j.echoPath).toBe('/healthz')
    ws.close()
  })

  test('tunnels a POST body through to the daemon', async () => {
    const ws = mockDaemon(port, 'beta')
    await waitFor(() => relay.isAgentOnline('beta'))
    const r = await fetch(`http://127.0.0.1:${port}/a/beta/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi', ts: 123 }),
    })
    const j = (await r.json()) as { echoBody: string; method: string }
    expect(j.method).toBe('POST')
    expect(JSON.parse(j.echoBody)).toEqual({ message: 'hi', ts: 123 })
    ws.close()
  })

  test('non-SSE response slower than idleTimeout still returns 200 (srv.timeout override)', async () => {
    // Regression guard for the relay idleTimeout blocker: the buffered /chat path
    // writes ZERO bytes to the browser until the daemon replies, so without
    // srv.timeout(req, 0) Bun resets the connection at idleTimeout — below the
    // 5-min approval TTL. Drive it fast: idleTimeout 1s + a daemon that delays
    // its res frame ~2.5s. Without the fix the fetch rejects (reset); with it, 200.
    const slow = startRelay({ port: 0, hostname: '127.0.0.1', idleTimeout: 1 })
    try {
      const ws = mockDaemon(slow.port, 'slowpoke', 'dev', 2500)
      await waitFor(() => slow.isAgentOnline('slowpoke'))
      const r = await fetch(`http://127.0.0.1:${slow.port}/a/slowpoke/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'slow', ts: 1 }),
      })
      expect(r.status).toBe(200)
      const j = (await r.json()) as { ok: boolean }
      expect(j.ok).toBe(true)
      ws.close()
    } finally {
      slow.stop()
    }
  })

  test('streams SSE events through the tunnel', async () => {
    const ws = mockDaemon(port, 'gamma')
    await waitFor(() => relay.isAgentOnline('gamma'))
    const r = await fetch(`http://127.0.0.1:${port}/a/gamma/events?client=tui`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('text/event-stream')
    const text = await r.text()
    expect(text).toContain('event: turn-start')
    expect(text).toContain('event: turn-end')
    ws.close()
  })

  test('forwards the gateway path + query verbatim', async () => {
    const ws = mockDaemon(port, 'delta')
    await waitFor(() => relay.isAgentOnline('delta'))
    const r = await fetch(`http://127.0.0.1:${port}/a/delta/healthz?foo=bar`)
    const j = (await r.json()) as { echoPath: string }
    expect(j.echoPath).toBe('/healthz?foo=bar')
    ws.close()
  })

  test('rejects daemon link with empty token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/link?agentId=notoken&token=`)
    let closed = false
    let opened = false
    ws.addEventListener('open', () => {
      opened = true
    })
    ws.addEventListener('close', () => {
      closed = true
    })
    await waitFor(() => closed || opened, 1500).catch(() => {})
    expect(relay.isAgentOnline('notoken')).toBe(false)
    try {
      ws.close()
    } catch {
      /* ignore */
    }
  })

  test('newer daemon for same agentId supersedes the old link', async () => {
    const ws1 = mockDaemon(port, 'omega')
    await waitFor(() => relay.isAgentOnline('omega'))
    const ws2 = mockDaemon(port, 'omega')
    await waitFor(() => ws2.readyState === WebSocket.OPEN)
    // still exactly one online
    expect(relay.agentCount()).toBe(1)
    expect(relay.isAgentOnline('omega')).toBe(true)
    ws1.close()
    ws2.close()
  })
})

describe('relay security — per-agent HMAC token binding (v0.26)', () => {
  const SECRET = 'relay-hmac-secret-xyz'
  let relay: RelayHandle
  let port: number

  beforeEach(() => {
    relay = startRelay({
      port: 0,
      hostname: '127.0.0.1',
      verifyToken: (agentId, token) => token === relayAgentToken(SECRET, agentId),
    })
    port = relay.port
  })
  afterEach(() => relay.stop())

  test('relayAgentToken is deterministic and bound to the agentId', () => {
    expect(relayAgentToken(SECRET, 'a')).toBe(relayAgentToken(SECRET, 'a'))
    expect(relayAgentToken(SECRET, 'a')).not.toBe(relayAgentToken(SECRET, 'b'))
    expect(relayAgentToken(SECRET, 'a')).not.toBe(relayAgentToken('other', 'a'))
  })

  // Known-answer vector. The daemon copy in packages/plugin-webapp/src/protocol.ts
  // pins this SAME vector — if either copy's HMAC input drifts, one of the two
  // tests fails in CI before a daemon can ever fail to link in production.
  test('relayAgentToken matches the pinned cross-package vector', () => {
    expect(relayAgentToken('vector-secret', 'vector-agent')).toBe(
      '0451a196ae18bbfd089f84be5b311573febfc6dda7c106da068356b1c56a634c',
    )
  })

  test('accepts a daemon presenting the correct HMAC token for its agentId', async () => {
    const ws = mockDaemon(port, 'agent-x', relayAgentToken(SECRET, 'agent-x'))
    await waitFor(() => relay.isAgentOnline('agent-x'))
    expect(relay.isAgentOnline('agent-x')).toBe(true)
    ws.close()
  })

  test('rejects a daemon presenting another agentId’s token (anti-squatting)', async () => {
    // Token computed for 'agent-x' but the daemon claims to be 'agent-y'.
    const ws = mockDaemon(port, 'agent-y', relayAgentToken(SECRET, 'agent-x'))
    let opened = false
    let closed = false
    ws.addEventListener('open', () => {
      opened = true
    })
    ws.addEventListener('close', () => {
      closed = true
    })
    await waitFor(() => closed || opened, 1500).catch(() => {})
    expect(relay.isAgentOnline('agent-y')).toBe(false)
    try {
      ws.close()
    } catch {
      /* ignore */
    }
  })
})

describe('relay security — cross-agent frame ownership (v0.26)', () => {
  test('a daemon cannot resolve another agent’s in-flight reqId', async () => {
    // Short request timeout so the hung request fails fast in the test.
    const relay = startRelay({ port: 0, hostname: '127.0.0.1', requestTimeoutMs: 800 })
    const port = relay.port
    try {
      // Daemon A: captures the reqId of any browser request but never responds.
      let capturedReqId: string | null = null
      const wsA = new WebSocket(`ws://127.0.0.1:${port}/link?agentId=victim&token=dev`)
      wsA.addEventListener('open', () =>
        wsA.send(JSON.stringify({ t: 'hello', agentId: 'victim', version: 't' })),
      )
      wsA.addEventListener('message', ev => {
        const frame = JSON.parse(String((ev as MessageEvent).data)) as RelayToDaemon
        if (frame.t === 'req') capturedReqId = frame.reqId
      })

      // Daemon B: a different agent that will try to inject a response for A's reqId.
      const wsB = new WebSocket(`ws://127.0.0.1:${port}/link?agentId=attacker&token=dev`)
      wsB.addEventListener('open', () =>
        wsB.send(JSON.stringify({ t: 'hello', agentId: 'attacker', version: 't' })),
      )

      await waitFor(() => relay.isAgentOnline('victim') && relay.isAgentOnline('attacker'))

      // Browser hits victim; A captures the reqId and hangs.
      const respPromise = fetch(`http://127.0.0.1:${port}/a/victim/healthz`)
      await waitFor(() => capturedReqId !== null)

      // Attacker forges a res frame for the victim's reqId.
      wsB.send(
        JSON.stringify({
          t: 'res',
          reqId: capturedReqId,
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ injected: true }),
        }),
      )

      const resp = await respPromise
      const body = (await resp.json()) as { injected?: boolean; error?: string }
      // The injection must NOT reach the browser; the request times out instead.
      expect(body.injected).toBeUndefined()
      expect(resp.status).toBe(504)

      wsA.close()
      wsB.close()
    } finally {
      relay.stop()
    }
  })
})
