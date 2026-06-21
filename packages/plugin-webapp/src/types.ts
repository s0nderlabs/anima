/**
 * Side-band runtime context for plugin-webapp.
 *
 * Unlike plugin-telegram (which dispatches into the brain in-process), the
 * webapp gateway is a DUMB reverse-tunnel: it forwards a browser's HTTP/SSE
 * request straight to the daemon's OWN local gateway HTTP server (the same
 * `server.ts` the laptop CLI talks to). So web chat flows through the existing
 * `/chat` → `runChatTurn` path and approvals through the existing
 * `ApprovalRelay` + `/approval/:id/respond` — no new dispatcher, no new brain
 * source, no approval bridge. That keeps the security-critical auth surface
 * (EIP-191 verification in the gateway) entirely reused, and the relay stays
 * dumb: it only routes by `agentId` and pipes signed bytes.
 */
export interface WebappRuntimeContext {
  /** WS URL of the relay's daemon-link endpoint, e.g. `wss://relay.example.com/link`. */
  relayUrl: string
  /** Legacy token presented to the relay on connect. NEVER written to the activity log. */
  relayToken: string
  /**
   * v0.26 per-agent link secret. When set, the daemon presents an HMAC of the
   * agentId instead of the raw token so the relay binds the credential to this
   * agent (anti-squatting). NEVER written to the activity log.
   */
  relaySecret?: string
  /**
   * Routing id the relay registers this agent under. The browser reaches the
   * agent at `<relayHttpBase>/a/<agentId>/...`. Treat as a SECRET slug (not the
   * public tokenId): SSE reads are gated only by knowing it, while writes stay
   * protected by the operator's EIP-191 signature at the daemon.
   */
  agentId: string
  /**
   * Base URL of the daemon's own local gateway HTTP server to forward tunneled
   * requests to, e.g. `http://127.0.0.1:8080`. Must be a `trustLocal:false`
   * endpoint so signatures are enforced on tunneled chat/approval writes.
   */
  localEndpoint: string
  /** Optional unix socket path (local mode); when set, fetch routes via the socket. */
  localUnixSocketPath?: string
  debug?: boolean
}

export interface WebappListenerOpts extends WebappRuntimeContext {
  /** Override fetch (tests). */
  fetchImpl?: typeof fetch
  /** Keepalive interval to defeat the relay's idle-timeout. Default 30s. */
  keepaliveMs?: number
}
