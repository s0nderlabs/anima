import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { DaemonToRelay, RelayToDaemon } from './protocol'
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
function mockDaemon(port: number, agentId: string, token = 'dev'): WebSocket {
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
    send({
      t: 'res',
      reqId,
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, method, echoPath: path, echoBody: body ?? null }),
    })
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
