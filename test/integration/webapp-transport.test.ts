// Capstone web-app gateway transport contract: the seam the per-package unit
// tests stub out. Wires the GENUINE pieces end-to-end —
//   browser-sim -> REAL relay -> REAL tunnel-client -> REAL gateway server.ts
// — with a StubRuntime brain (no 0G) and a real operator key, so it exercises:
//   - relay routing + SSE piping + CORS + path allowlist + offline-slug 502
//   - the plugin-webapp TunnelClient forwarding (incl SSE streaming)
//   - the gateway's REAL EIP-191 verification (verifyChatSig/sync) end-to-end
//   - a tampered signature rejected through the full tunnel (401)
// Ported from the (gitignored, local-only) test/local/e2e-webapp-transport.ts so
// the web surface finally has a committed, CI-runnable regression gate.
//
// Imports: core is symlinked at the repo-root node_modules; gateway/relay/
// plugin-webapp are reached by relative path to source (matches how the rest of
// the local integration scripts import them) and, critically, this avoids
// eagerly loading the eth-crypto -> @noble/curves(ESM) require() path.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { generateBootstrapKeypair } from '@s0nderlabs/anima-core'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { adminTickHash, chatMessageHash } from '../../packages/gateway/src/auth'
import {
  ApprovalRelay,
  EventHub,
  StubRuntime,
  createGatewayServer,
  createSession,
  transitionToProvisioned,
  transitionToReady,
} from '../../packages/gateway/src/index'
import { TunnelClient } from '../../packages/plugin-webapp/src/index'
import { startRelay } from '../../packages/relay/src/relay'

function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve()
      if (Date.now() > deadline) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

const operator = privateKeyToAccount(generatePrivateKey())
const agentKey = generatePrivateKey()
const agentAddress = privateKeyToAccount(agentKey).address
const sandboxId = 'sbx-itest-webapp'
const slug = 'slug-secret-itest'

// biome-ignore lint/suspicious/noExplicitAny: minimal RuntimeConfig for the stub brain
const config = { network: '0g-mainnet', plugins: ['webapp'] } as any

let gateway: ReturnType<typeof createGatewayServer>
let relay: ReturnType<typeof startRelay>
let tunnel: TunnelClient
let base: string

beforeAll(async () => {
  const events = new EventHub()
  const approvals = new ApprovalRelay(events)
  const runtime = new StubRuntime()
  const session = createSession({
    bootstrap: generateBootstrapKeypair(),
    expectedOperatorAddress: operator.address,
    sandboxId,
    events,
    approvals,
    runtime,
    version: '0.24.17',
  })
  transitionToProvisioned(session, {
    agentPrivkey: agentKey,
    agentAddress,
    operatorAddress: operator.address,
    iNFTRef: { contract: '0x9e71d79f06f956d4d2666b5c93dafab721c84721', tokenId: '1' },
    config,
  })
  await runtime.start({ agentPrivkey: agentKey, config, events })
  transitionToReady(session)

  gateway = createGatewayServer({ session, trustLocal: false })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', () => resolve()))
  const gwPort = (gateway.address() as { port: number }).port

  relay = startRelay({ port: 0, hostname: '127.0.0.1' })

  tunnel = new TunnelClient({
    relayUrl: `ws://127.0.0.1:${relay.port}/link`,
    relayToken: 'dev',
    agentId: slug,
    localEndpoint: `http://127.0.0.1:${gwPort}`,
    version: '0.24.17',
    keepaliveMs: 60_000,
  })
  tunnel.connect()
  // Generous ceiling: the daemon->relay WS handshake normally lands in <1s, but
  // when this suite runs back-to-back after the unit suite (e.g. release.yml's
  // single publish job) the runner is under load and the handshake can exceed a
  // 4s default, erroring beforeAll. waitFor resolves the instant it links, so a
  // high ceiling only protects the slow-success case; it never slows the happy path.
  await waitFor(() => relay.isAgentOnline(slug) && tunnel.isLinked(), 30_000)
  base = `http://127.0.0.1:${relay.port}/a/${slug}`
})

afterAll(async () => {
  await tunnel?.close()
  relay?.stop()
  if (gateway) await new Promise<void>(resolve => gateway.close(() => resolve()))
})

describe('web-app gateway transport (relay + tunnel + real gateway server)', () => {
  test('GET /healthz tunnels through the relay and reports Ready', async () => {
    const h = (await (await fetch(`${base}/healthz`)).json()) as {
      state?: string
      sandboxId?: string
    }
    expect(h.state).toBe('Ready')
    expect(h.sandboxId).toBe(sandboxId)
  })

  test('signed POST /chat passes real EIP-191 verification end-to-end (200 + echo)', async () => {
    const message = 'what time is it on your machine right now'
    const ts = Date.now()
    const signature = await operator.signMessage({
      message: { raw: chatMessageHash(message, ts, sandboxId) },
    })
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, ts, signature }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { response?: string; toolCalls?: unknown[] }
    expect(body.response ?? '').toInclude(message)
    expect(Array.isArray(body.toolCalls) && (body.toolCalls?.length ?? 0) > 0).toBe(true)
  })

  test('tampered message is rejected (401) by real signature verification through the tunnel', async () => {
    // Sign over the ORIGINAL message, then submit a DIFFERENT message with the
    // SAME, still-valid (in-window) ts. The digest no longer matches the
    // signature, so the daemon recovers a different address and 401s. Critically,
    // ts stays inside the window so this exercises signature recovery — NOT the
    // ts-future/ts-stale guard (the trap that lets a "tampered sig" test pass even
    // if signature verification is removed entirely).
    const ts = Date.now()
    const sig = await operator.signMessage({
      message: { raw: chatMessageHash('original command', ts, sandboxId) },
    })
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'tampered command', ts, signature: sig }),
    })
    expect(res.status).toBe(401)
  })

  test('SSE streams live turn + tool events through the relay during a chat turn', async () => {
    const ac = new AbortController()
    const seen: string[] = []
    const sseDone = (async () => {
      const r = await fetch(`${base}/events?client=tui`, {
        headers: { accept: 'text/event-stream' },
        signal: ac.signal,
      })
      const reader = r.body?.getReader()
      if (!reader) return
      const dec = new TextDecoder()
      let buf = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          for (const line of buf.split('\n')) {
            const m = line.match(/^event: (.+)$/)
            if (m) seen.push(m[1])
          }
        }
      } catch {
        /* aborted */
      }
    })()
    await new Promise(r => setTimeout(r, 150)) // let SSE attach
    const ts = Date.now()
    const sig = await operator.signMessage({
      message: { raw: chatMessageHash('trigger tools', ts, sandboxId) },
    })
    await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'trigger tools', ts, signature: sig }),
    })
    await waitFor(() => seen.includes('turn-end'), 4000).catch(() => {})
    ac.abort()
    await sseDone
    expect(seen).toContain('turn-start')
    expect(seen).toContain('tool-call-start')
    expect(seen).toContain('tool-call-end')
    expect(seen).toContain('turn-end')
  })

  test('POST /sync: operator-signed accepted (200), unsigned rejected (401)', async () => {
    const ts = Date.now()
    const syncSig = await operator.signMessage({
      message: { raw: adminTickHash({ action: 'sync', ts, sandboxId }) },
    })
    const signed = await fetch(`${base}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ts, signature: syncSig }),
    })
    expect(signed.status).toBe(200)
    const unsigned = await fetch(`${base}/sync`, { method: 'POST' })
    expect(unsigned.status).toBe(401)
  })

  test('relay path allowlist blocks /admin/* from the public edge (404)', async () => {
    const res = await fetch(`${base}/admin/autotopup/tick`, { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('unknown agent slug returns 502 (no daemon linked)', async () => {
    const res = await fetch(`http://127.0.0.1:${relay.port}/a/nope-not-linked/healthz`)
    expect(res.status).toBe(502)
  })
})
