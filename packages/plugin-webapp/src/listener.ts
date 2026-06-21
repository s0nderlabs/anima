/**
 * WebappListener — lifecycle wrapper around the reverse-tunnel client. Mirrors
 * TelegramListener's start()/stop() contract (both idempotent) so the
 * NativePlugin registration is identical in shape. Unlike Telegram there is no
 * debounce / inflight serialization here: the tunnel forwards each browser
 * request straight to the local gateway, which already serializes chat turns.
 */

import { TunnelClient } from './tunnel-client'
import type { WebappListenerOpts } from './types'

export class WebappListener {
  #client: TunnelClient
  #started = false
  #stopped = false

  constructor(opts: WebappListenerOpts) {
    this.#client = new TunnelClient({
      relayUrl: opts.relayUrl,
      relayToken: opts.relayToken,
      relaySecret: opts.relaySecret,
      agentId: opts.agentId,
      localEndpoint: opts.localEndpoint,
      localUnixSocketPath: opts.localUnixSocketPath,
      debug: opts.debug,
      fetchImpl: opts.fetchImpl,
      keepaliveMs: opts.keepaliveMs,
    })
  }

  async start(): Promise<void> {
    if (this.#started || this.#stopped) return
    this.#started = true
    this.#client.connect()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    if (!this.#started) return
    this.#started = false
    await this.#client.close()
  }

  isLinked(): boolean {
    return this.#client.isLinked()
  }
}
