// Browser gateway client — the in-browser counterpart of
// packages/cli/src/sandbox/client.ts, pointed at the relay instead of a direct
// daemon endpoint. It signs chat/approval messages with the connected operator
// wallet (a `signRaw` closure wrapping wagmi `signMessageAsync({message:{raw}})`)
// so the daemon's EIP-191 verification passes; the relay only pipes bytes.

import type { Hex } from 'viem'
import { type ApprovalDecision, approvalResponseHash, chatMessageHash, syncRequestHash } from './hash'

export interface ChatResponse {
  response: string
  toolCalls: Array<{ name: string; ok: boolean; durationMs: number }>
  durationMs: number
  syncTx?: string
}

export interface HealthzResponse {
  state: string
  sandboxId: string
  version: string
  runtimeReady: boolean
  agentAddress: string | null
  listeners?: Record<string, 'active' | 'disabled' | 'failed'>
  permsMode?: 'off' | 'prompt' | 'strict'
}

export interface ParsedSseEvent {
  seq: number
  kind: string
  ts: number
  data: unknown
}

export type SignRaw = (hash: Hex) => Promise<Hex>

export interface RelayClientOpts {
  /** Relay public HTTP base, e.g. https://relay.anima.0g */
  relayUrl: string
  /** Secret routing slug the agent registered under. */
  agentId: string
  /** Sign the raw 32-byte digest with the operator wallet (wagmi signMessageAsync). */
  signRaw: SignRaw
}

export class RelayGatewayClient {
  #base: string
  #signRaw: SignRaw
  #sandboxId: string | null = null

  constructor(opts: RelayClientOpts) {
    this.#base = `${opts.relayUrl.replace(/\/$/, '')}/a/${opts.agentId}`
    this.#signRaw = opts.signRaw
  }

  async health(): Promise<HealthzResponse> {
    const r = await fetch(`${this.#base}/healthz`)
    if (!r.ok) throw new Error(`healthz ${r.status}`)
    const h = (await r.json()) as HealthzResponse
    this.#sandboxId = h.sandboxId
    return h
  }

  /** Cached sandboxId (fetched from /healthz) needed to anchor signatures. */
  async sandboxId(): Promise<string> {
    if (this.#sandboxId) return this.#sandboxId
    const h = await this.health()
    return h.sandboxId
  }

  async chat(message: string, opts: { signal?: AbortSignal } = {}): Promise<ChatResponse> {
    const sandboxId = await this.sandboxId()
    const ts = Date.now()
    const signature = await this.#signRaw(chatMessageHash(message, ts, sandboxId))
    const r = await fetch(`${this.#base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, ts, signature }),
      signal: opts.signal,
    })
    if (!r.ok) {
      const detail = await r.text().catch(() => '')
      throw new Error(`chat ${r.status}: ${detail.slice(0, 200)}`)
    }
    return (await r.json()) as ChatResponse
  }

  /**
   * Trigger an on-chain memory sync (anchors activity + memory to 0G Storage).
   * Operator-signed: /sync forces paid chain writes, so the daemon requires an
   * EIP-191 sig over syncRequestHash (same shape as the admin-tick digest).
   */
  async sync(): Promise<{ tx?: string; slots?: string[] }> {
    const sandboxId = await this.sandboxId()
    const ts = Date.now()
    const signature = await this.#signRaw(syncRequestHash(ts, sandboxId))
    const r = await fetch(`${this.#base}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ts, signature }),
    })
    if (!r.ok) {
      const detail = await r.text().catch(() => '')
      throw new Error(`sync ${r.status}: ${detail.slice(0, 200)}`)
    }
    return (await r.json()) as { tx?: string; slots?: string[] }
  }

  /** allow-once collapses to wire 'allow' (the daemon's ApprovalRelay vocab). */
  async approve(approvalId: string, decision: 'allow' | 'allow-session' | 'deny'): Promise<void> {
    const sandboxId = await this.sandboxId()
    const ts = Date.now()
    const wire: ApprovalDecision = decision
    const signature = await this.#signRaw(
      approvalResponseHash({ approvalId, decision: wire, ts, sandboxId }),
    )
    const r = await fetch(`${this.#base}/approval/${approvalId}/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: wire, ts, signature }),
    })
    if (!r.ok && r.status !== 409) {
      const detail = await r.text().catch(() => '')
      throw new Error(`approve ${r.status}: ${detail.slice(0, 200)}`)
    }
  }

  /**
   * Subscribe to the daemon /events SSE through the relay. `client=tui` makes
   * this the live operator surface (suppresses duplicate Telegram clarify
   * forwarding while connected). Reconnects with last-event-id on drop.
   */
  async *events(
    opts: { signal?: AbortSignal; sinceSeq?: number } = {},
  ): AsyncGenerator<ParsedSseEvent> {
    let lastSeq = opts.sinceSeq
    const signal = opts.signal
    while (true) {
      if (signal?.aborted) return
      const headers: Record<string, string> = { accept: 'text/event-stream' }
      if (typeof lastSeq === 'number') headers['last-event-id'] = String(lastSeq)
      let res: Response
      try {
        res = await fetch(`${this.#base}/events?client=tui`, { headers, signal })
      } catch {
        if (signal?.aborted) return
        await new Promise(r => setTimeout(r, 1000))
        continue
      }
      if (!res.ok || !res.body) {
        await new Promise(r => setTimeout(r, 1000))
        continue
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      try {
        while (true) {
          if (signal?.aborted) return
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          for (;;) {
            const sep = buf.indexOf('\n\n')
            if (sep === -1) break
            const chunk = buf.slice(0, sep)
            buf = buf.slice(sep + 2)
            const ev = parseSseChunk(chunk)
            if (!ev) continue
            lastSeq = ev.seq
            yield ev
          }
        }
      } catch {
        /* reconnect */
      }
      if (signal?.aborted) return
      await new Promise(r => setTimeout(r, 500))
    }
  }
}

export function parseSseChunk(chunk: string): ParsedSseEvent | null {
  let id: number | null = null
  let kind: string | null = null
  let dataLine = ''
  for (const rawLine of chunk.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('id: ')) {
      const n = Number.parseInt(line.slice(4), 10)
      if (Number.isFinite(n)) id = n
    } else if (line.startsWith('event: ')) {
      kind = line.slice(7)
    } else if (line.startsWith('data: ')) {
      dataLine = dataLine ? `${dataLine}\n${line.slice(6)}` : line.slice(6)
    }
  }
  if (id == null || !kind || !dataLine) return null
  try {
    const parsed = JSON.parse(dataLine) as { ts: number; data: unknown }
    return { seq: id, kind, ts: parsed.ts, data: parsed.data }
  } catch {
    return null
  }
}
