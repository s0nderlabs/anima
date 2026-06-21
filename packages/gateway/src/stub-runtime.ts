import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hex } from 'viem'
import type { EventHub } from './events'
import type {
  ChatTurnInput,
  ChatTurnResult,
  RuntimeAdapter,
  RuntimeConfig,
  WebSessionMeta,
} from './runtime'
import { WebSessionStore } from './web-session-store'

/**
 * Echoes incoming messages, emits a synthetic tool-call indicator for each
 * turn so the SSE bridge can be HTTP-tested without burning real 0G Compute.
 *
 * Replace with a real adapter (OGComputeBrain + plugins) before driving live
 * agents.
 */
export class StubRuntime implements RuntimeAdapter {
  #ready = false
  #config: RuntimeConfig | null = null
  #events: EventHub | null = null
  // v0.26: in-memory per-channel history so session routing/isolation can be
  // asserted in the HTTP-bridge integration tests without a real brain.
  #histories = new Map<string, Array<{ role: 'user' | 'assistant'; content: string }>>()
  // v0.27: a real (temp-pathed) device-session store so the grant/bearer/revoke
  // flow can be exercised over the HTTP bridge without a live agent.
  #webSessions: WebSessionStore

  constructor(opts: { webSessionsPath?: string } = {}) {
    this.#webSessions = new WebSessionStore({
      path:
        opts.webSessionsPath ??
        join(tmpdir(), 'anima-gateway-stub', randomUUID(), 'web-sessions.json'),
    })
  }

  async start(opts: { agentPrivkey: Hex; config: RuntimeConfig; events: EventHub }): Promise<void> {
    this.#config = opts.config
    this.#events = opts.events
    this.#events.publish('state-change', { state: 'starting' })
    // Simulate listener startup latency so callers can see the event flow.
    await new Promise(resolve => setTimeout(resolve, 5))
    this.#ready = true
    this.#events.publish('state-change', { state: 'ready' })
  }

  ready(): boolean {
    return this.#ready
  }

  async runChatTurn(input: ChatTurnInput): Promise<ChatTurnResult> {
    if (!this.#events || !this.#ready) throw new Error('runtime not ready')
    const start = Date.now()
    const channelKey = input.channelKey ?? 'tui:stdin'
    this.#events.publish('turn-start', { ts: input.ts, len: input.message.length, channelKey })

    const toolName = 'echo.stub'
    this.#events.publish('tool-call-start', { name: toolName, args: { len: input.message.length } })
    await new Promise(resolve => setTimeout(resolve, 1))
    this.#events.publish('tool-call-end', { name: toolName, ok: true, durationMs: 1 })

    const response = `[stub-runtime echo on ${this.#config?.network ?? '?'} · ${channelKey}] ${input.message}`
    const hist = this.#histories.get(channelKey) ?? []
    hist.push({ role: 'user', content: input.message }, { role: 'assistant', content: response })
    this.#histories.set(channelKey, hist)
    const durationMs = Date.now() - start
    this.#events.publish('turn-end', { durationMs })
    return {
      response,
      toolCalls: [{ name: toolName, ok: true, durationMs: 1 }],
      durationMs,
    }
  }

  listWebSessions(): WebSessionMeta[] {
    const out: WebSessionMeta[] = []
    for (const [key, hist] of this.#histories) {
      if (!key.startsWith('web:') || hist.length === 0) continue
      const firstUser = hist.find(m => m.role === 'user')
      out.push({
        id: key.slice('web:'.length),
        title: firstUser?.content?.slice(0, 60) || 'New Session',
        messageCount: hist.length,
      })
    }
    return out
  }

  getSessionHistory(sessionId: string): Array<{ role: 'user' | 'assistant'; content: string }> {
    return [...(this.#histories.get(`web:${sessionId}`) ?? [])]
  }

  webSessionStore(): WebSessionStore {
    return this.#webSessions
  }

  async flushSync(): Promise<{ tx?: string; slots: string[] }> {
    if (!this.#events) throw new Error('runtime not started')
    this.#events.publish('sync-flush', { slots: [], stub: true })
    return { slots: [] }
  }

  async stop(): Promise<void> {
    this.#ready = false
    this.#events?.publish('state-change', { state: 'stopped' })
  }
}
