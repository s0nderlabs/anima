/**
 * Wire protocol for the anima reverse-tunnel relay.
 *
 * The relay is a DUMB transport: a browser anywhere connects to the relay over
 * TLS+CORS, and the agent's daemon dials OUT to the relay over a WebSocket
 * (exactly the way the Telegram gateway long-polls Telegram's servers). The
 * relay routes a browser HTTP/SSE request to the matching agent's daemon
 * socket, pipes the response back, and stores nothing. It never sees plaintext
 * keys and performs no signature checks — the daemon's existing EIP-191
 * verification (`verifyChatSig` / `verifyApprovalSig` in the gateway) remains
 * the hard cryptographic boundary at the far end of the tunnel.
 *
 * Frame direction:
 *   Relay → Daemon  : RelayToDaemon  (a browser request to execute locally)
 *   Daemon → Relay  : DaemonToRelay  (the response, possibly streamed for SSE)
 */

import { createHmac } from 'node:crypto'

/** Frames the relay sends down the daemon's outbound WS. */
export type RelayToDaemon =
  | {
      t: 'req'
      /** Correlates the eventual response frame(s) back to this request. */
      reqId: string
      method: string
      /** Path + query as seen by the daemon's local gateway server, e.g. `/chat` or `/events?client=tui`. */
      path: string
      headers: Record<string, string>
      /** Present for POST/PUT; omitted for GET. */
      body?: string
      /** True when the response is a long-lived Server-Sent-Events stream. */
      sse?: boolean
    }
  /** Browser disconnected (closed the SSE stream / aborted the request). */
  | { t: 'cancel'; reqId: string }
  /** Relay liveness probe; daemon replies with a `pong`. */
  | { t: 'ping' }

/** Frames the daemon sends back up the WS. */
export type DaemonToRelay =
  /** Daemon registered itself on connect (first frame). */
  | { t: 'hello'; agentId: string; version?: string }
  /** Complete (non-streamed) HTTP response. */
  | { t: 'res'; reqId: string; status: number; headers: Record<string, string>; body: string }
  /** SSE stream opened: response head only, data follows in `sse-data`. */
  | { t: 'sse-head'; reqId: string; status: number; headers: Record<string, string> }
  /** One chunk of raw SSE bytes (already framed `id:`/`event:`/`data:`). */
  | { t: 'sse-data'; reqId: string; chunk: string }
  /** SSE stream ended (daemon side closed). */
  | { t: 'sse-end'; reqId: string }
  /** The daemon could not service the request locally. */
  | { t: 'error'; reqId: string; status: number; message: string }
  | { t: 'pong' }

export const RELAY_PROTOCOL_VERSION = 1

/**
 * Per-request response timeout for non-SSE tunneled requests. A chat turn
 * (brain.infer + tool rounds + a possible human approval round-trip, ApprovalRelay
 * TTL is 5min) routinely exceeds the old 30s; a short cap made the relay 504 the
 * browser while the daemon kept running the turn. Set above the approval TTL.
 */
export const RELAY_REQUEST_TIMEOUT_MS = 360_000

/**
 * Separate (short) deadline for an SSE stream's HEAD frame. The daemon answers
 * /events with sse-head immediately; if it does not, fail fast rather than make
 * the browser wait the full chat timeout.
 */
export const RELAY_SSE_HEAD_TIMEOUT_MS = 30_000

/**
 * Header allowlist forwarded from the browser to the daemon. We forward only
 * what the gateway server reads, to keep the tunnel narrow and avoid leaking
 * hop-by-hop or relay-internal headers.
 */
export const FORWARDED_REQUEST_HEADERS = [
  'content-type',
  'accept',
  'last-event-id',
  // v0.26: carry the SSE read-auth bearer token end-to-end to the daemon.
  'authorization',
] as const

/** Response headers the daemon is allowed to surface back through the relay. */
export const FORWARDED_RESPONSE_HEADERS = ['content-type', 'cache-control'] as const

/**
 * Gateway routes the relay is allowed to tunnel. Keeps the public edge narrow:
 * operator-facing chat/sync/approval/events + liveness only. Notably EXCLUDES
 * /admin/* (profile-key ingest, autotopup tick, pairing approve) — those were
 * designed for the 0600 unix socket, never the public internet.
 */
export function isAllowedGatewayPath(path: string): boolean {
  const p = (path.split('?')[0] ?? '').replace(/\/+$/, '') || '/'
  if (p === '/healthz' || p === '/' || p === '/chat' || p === '/sync' || p === '/events')
    return true
  // v0.26: web session listing + per-session history hydration (read routes).
  if (p === '/sessions' || p === '/history') return true
  // v0.27: device write-token grant/revoke (operator-signed) + the device list
  // (readToken-gated) must be reachable by the browser through the relay. These
  // are gated by the operator signature / read token, not by being unreachable —
  // unlike /admin/* which stays blocked.
  if (p === '/web-sessions' || p.startsWith('/web-session/')) return true
  if (p.startsWith('/approval/')) return true
  return false
}

export function isSsePath(path: string): boolean {
  return path === '/events' || path.startsWith('/events?')
}

/**
 * v0.26 per-agent link credential. The daemon presents
 * `relayAgentToken(secret, agentId)` on WS connect; the relay recomputes it
 * with the SAME shared secret and timing-safe-compares. Because the token is
 * an HMAC OVER the agentId, possessing one agent's token does NOT authorize
 * registering under a DIFFERENT agentId — closing the shared-RELAY_TOKEN
 * squatting/last-wins hijack (the prior shared token authorized ANY agentId).
 * Kept byte-identical in the daemon copy (plugin-webapp/src/protocol.ts).
 */
export function relayAgentToken(secret: string, agentId: string): string {
  return createHmac('sha256', secret).update(`anima-relay:${agentId}`).digest('hex')
}
