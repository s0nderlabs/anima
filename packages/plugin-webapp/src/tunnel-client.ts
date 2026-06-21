/**
 * The daemon end of the reverse tunnel. Dials OUT to the relay over a
 * WebSocket (so it works behind NAT from a laptop or from a sandbox TEE with
 * no inbound port), then for every `req` frame the relay forwards, executes the
 * request against the daemon's OWN local gateway HTTP server and pipes the
 * response (streaming SSE) back. Reconnects with backoff; keepalive defeats the
 * relay idle-timeout.
 */

import type { DaemonToRelay, RelayToDaemon } from './protocol'
import { relayAgentToken } from './protocol'

export interface TunnelClientOpts {
  /** Relay daemon-link WS endpoint, e.g. `wss://relay/link`. */
  relayUrl: string
  /**
   * Legacy shared link token. Used verbatim when `relaySecret` is absent.
   * Prefer `relaySecret` (per-agent HMAC) for any public relay.
   */
  relayToken: string
  /**
   * v0.26 per-agent link secret. When set, the daemon presents
   * `relayAgentToken(relaySecret, agentId)` instead of the raw token, so the
   * relay can bind the credential to this agentId (anti-squatting).
   */
  relaySecret?: string
  agentId: string
  /** Local gateway base URL to forward to, e.g. `http://127.0.0.1:8080`. */
  localEndpoint: string
  /** Local-mode unix socket (Bun fetch `{unix}`). When set, overrides host routing. */
  localUnixSocketPath?: string
  version?: string
  debug?: boolean
  fetchImpl?: typeof fetch
  keepaliveMs?: number
  /** Test seam: inject a WebSocket constructor. */
  WebSocketImpl?: typeof WebSocket
}

const MAX_BACKOFF_MS = 30_000

export class TunnelClient {
  #ws: WebSocket | null = null
  #opts: TunnelClientOpts
  #fetch: typeof fetch
  #closed = false
  #backoffMs = 1_000
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #keepaliveTimer: ReturnType<typeof setInterval> | null = null
  /** Active SSE forwards keyed by reqId, so a relay `cancel` can abort them. */
  #streams = new Map<string, AbortController>()
  #log: (line: string) => void

  constructor(opts: TunnelClientOpts) {
    this.#opts = opts
    const base = opts.fetchImpl ?? globalThis.fetch
    if (opts.localUnixSocketPath) {
      const sock = opts.localUnixSocketPath
      this.#fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        return base(url, { ...(init ?? {}), unix: sock } as RequestInit & { unix: string })
      }) as typeof fetch
    } else {
      this.#fetch = base
    }
    this.#log = opts.debug ? (l: string) => console.log(`[webapp] ${l}`) : () => {}
  }

  connect(): void {
    if (this.#closed) return
    const WS = this.#opts.WebSocketImpl ?? globalThis.WebSocket
    const sep = this.#opts.relayUrl.includes('?') ? '&' : '?'
    // v0.26: present a per-agent HMAC token when a relaySecret is configured so
    // the relay binds the credential to this agentId; fall back to the legacy
    // shared token otherwise.
    const linkToken = this.#opts.relaySecret
      ? relayAgentToken(this.#opts.relaySecret, this.#opts.agentId)
      : this.#opts.relayToken
    const url = `${this.#opts.relayUrl}${sep}agentId=${encodeURIComponent(this.#opts.agentId)}&token=${encodeURIComponent(linkToken)}`
    let ws: WebSocket
    try {
      ws = new WS(url)
    } catch (e) {
      this.#log(`connect threw: ${(e as Error).message}`)
      this.#scheduleReconnect()
      return
    }
    this.#ws = ws
    ws.addEventListener('open', () => {
      this.#backoffMs = 1_000
      this.#send({ t: 'hello', agentId: this.#opts.agentId, version: this.#opts.version })
      this.#log(`relay linked agent=${this.#opts.agentId}`)
      this.#startKeepalive()
    })
    ws.addEventListener('message', ev => {
      let frame: RelayToDaemon
      try {
        frame = JSON.parse(String((ev as MessageEvent).data)) as RelayToDaemon
      } catch {
        return
      }
      void this.#handleFrame(frame)
    })
    ws.addEventListener('close', () => {
      this.#stopKeepalive()
      this.#abortAllStreams()
      if (!this.#closed) {
        this.#log('relay link closed; reconnecting')
        this.#scheduleReconnect()
      }
    })
    ws.addEventListener('error', () => {
      /* close handler drives reconnect */
    })
  }

  async close(): Promise<void> {
    this.#closed = true
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#stopKeepalive()
    this.#abortAllStreams()
    try {
      this.#ws?.close()
    } catch {
      /* ignore */
    }
  }

  isLinked(): boolean {
    return this.#ws?.readyState === 1
  }

  #send(frame: DaemonToRelay): void {
    const ws = this.#ws
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(frame))
      } catch (e) {
        this.#log(`send failed: ${(e as Error).message}`)
      }
    }
  }

  async #handleFrame(frame: RelayToDaemon): Promise<void> {
    if (frame.t === 'ping') {
      this.#send({ t: 'pong' })
      return
    }
    if (frame.t === 'cancel') {
      this.#streams.get(frame.reqId)?.abort()
      this.#streams.delete(frame.reqId)
      return
    }
    if (frame.t === 'req') {
      await this.#forward(frame)
    }
  }

  async #forward(req: Extract<RelayToDaemon, { t: 'req' }>): Promise<void> {
    const localUrl = `${this.#opts.localEndpoint}${req.path}`
    if (req.sse) {
      await this.#forwardSse(req, localUrl)
      return
    }
    try {
      const res = await this.#fetch(localUrl, {
        method: req.method,
        headers: req.headers,
        body: req.body,
      })
      const body = await res.text()
      this.#send({
        t: 'res',
        reqId: req.reqId,
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
        body,
      })
    } catch (e) {
      this.#send({ t: 'error', reqId: req.reqId, status: 502, message: (e as Error).message })
    }
  }

  async #forwardSse(req: Extract<RelayToDaemon, { t: 'req' }>, localUrl: string): Promise<void> {
    const ac = new AbortController()
    this.#streams.set(req.reqId, ac)
    try {
      const res = await this.#fetch(localUrl, {
        method: 'GET',
        headers: req.headers,
        signal: ac.signal,
      })
      this.#send({
        t: 'sse-head',
        reqId: req.reqId,
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') ?? 'text/event-stream' },
      })
      if (!res.body) {
        this.#send({ t: 'sse-end', reqId: req.reqId })
        return
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const chunk = decoder.decode(value, { stream: true })
        if (chunk.length > 0) this.#send({ t: 'sse-data', reqId: req.reqId, chunk })
      }
      this.#send({ t: 'sse-end', reqId: req.reqId })
    } catch (e) {
      if (!ac.signal.aborted) {
        this.#send({ t: 'error', reqId: req.reqId, status: 502, message: (e as Error).message })
      }
    } finally {
      this.#streams.delete(req.reqId)
    }
  }

  #abortAllStreams(): void {
    for (const ac of this.#streams.values()) {
      try {
        ac.abort()
      } catch {
        /* ignore */
      }
    }
    this.#streams.clear()
  }

  #startKeepalive(): void {
    this.#stopKeepalive()
    const ms = this.#opts.keepaliveMs ?? 30_000
    this.#keepaliveTimer = setInterval(() => this.#send({ t: 'pong' }), ms)
    this.#keepaliveTimer.unref?.()
  }

  #stopKeepalive(): void {
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer)
      this.#keepaliveTimer = null
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer) return
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      this.connect()
    }, this.#backoffMs)
    this.#reconnectTimer.unref?.()
    this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS)
  }
}
