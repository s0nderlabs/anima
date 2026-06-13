/**
 * Reverse-tunnel wire protocol — daemon side.
 *
 * Kept in sync with `packages/relay/src/protocol.ts` (the relay owns the
 * canonical copy). Duplicated here (not imported) so the published
 * `@s0nderlabs/anima-plugin-webapp` depends only on `@s0nderlabs/anima-core`,
 * exactly like plugin-telegram — no dependency on the self-hosted relay infra.
 */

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
