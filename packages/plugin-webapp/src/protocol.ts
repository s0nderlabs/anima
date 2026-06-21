/**
 * Reverse-tunnel wire protocol — daemon side.
 *
 * Kept in sync with `packages/relay/src/protocol.ts` (the relay owns the
 * canonical copy). Duplicated here (not imported) so the published
 * `@s0nderlabs/anima-plugin-webapp` depends only on `@s0nderlabs/anima-core`,
 * exactly like plugin-telegram — no dependency on the self-hosted relay infra.
 */

import { createHmac } from 'node:crypto'

/**
 * v0.26 per-agent link credential — MUST stay byte-identical to the relay copy
 * (`packages/relay/src/protocol.ts`). The daemon presents this on WS connect so
 * the relay can bind the credential to the agentId (an HMAC over the agentId)
 * rather than trusting a shared token that authorizes any agentId.
 */
export function relayAgentToken(secret: string, agentId: string): string {
  return createHmac('sha256', secret).update(`anima-relay:${agentId}`).digest('hex')
}

export type RelayToDaemon =
  | {
      t: 'req'
      reqId: string
      method: string
      path: string
      headers: Record<string, string>
      body?: string
      sse?: boolean
    }
  | { t: 'cancel'; reqId: string }
  | { t: 'ping' }

export type DaemonToRelay =
  | { t: 'hello'; agentId: string; version?: string }
  | { t: 'res'; reqId: string; status: number; headers: Record<string, string>; body: string }
  | { t: 'sse-head'; reqId: string; status: number; headers: Record<string, string> }
  | { t: 'sse-data'; reqId: string; chunk: string }
  | { t: 'sse-end'; reqId: string }
  | { t: 'error'; reqId: string; status: number; message: string }
  | { t: 'pong' }
