#!/usr/bin/env bun
/**
 * Standalone relay entrypoint. Run a dumb reverse-tunnel relay so anima agents
 * are reachable from any browser, anywhere.
 *
 *   RELAY_HMAC_SECRET=... bun packages/relay/bin/relay.ts   # recommended
 *   ANIMA_RELAY_DEV=1 bun packages/relay/bin/relay.ts        # dev only
 *
 * Env:
 *   RELAY_PORT         TCP port (default 8787)
 *   RELAY_HOST         bind host (default 0.0.0.0)
 *   RELAY_HMAC_SECRET  per-agent link credential secret (RECOMMENDED). A daemon
 *                      must present relayAgentToken(secret, agentId) — an HMAC
 *                      bound to its agentId — so one agent's token cannot
 *                      register under another agentId (closes tunnel squatting).
 *   RELAY_TOKEN        legacy shared token (one secret for all agents). Still
 *                      accepted for back-compat, but does NOT bind to agentId;
 *                      prefer RELAY_HMAC_SECRET. Ignored if HMAC secret is set.
 *   ANIMA_RELAY_DEV=1  permissive dev mode: accept any non-empty token. ONLY for
 *                      local development; never set in production.
 *   RELAY_CORS         allowed CORS origin (default: deny-cross-origin unless
 *                      ANIMA_RELAY_DEV=1, which defaults it to '*').
 */

import { relayAgentToken } from '../src/protocol'
import { type RelayOptions, startRelay } from '../src/relay'

const port = Number.parseInt(process.env.RELAY_PORT ?? '8787', 10)
const hostname = process.env.RELAY_HOST ?? '0.0.0.0'
const hmacSecret = process.env.RELAY_HMAC_SECRET?.trim()
const legacyToken = process.env.RELAY_TOKEN?.trim()
const devMode = process.env.ANIMA_RELAY_DEV === '1'

// Timing-safe hex string compare so token verification doesn't leak length/
// content via early-exit timing.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

let verifyToken: RelayOptions['verifyToken']
let authMode: string
if (hmacSecret) {
  verifyToken = (agentId, token) => safeEqual(token, relayAgentToken(hmacSecret, agentId))
  authMode = 'hmac-per-agent'
} else if (legacyToken) {
  verifyToken = (_agentId, token) => safeEqual(token, legacyToken)
  authMode = 'legacy-shared-token'
} else if (devMode) {
  // Library default (accept any non-empty token, log a WARN). Dev only.
  verifyToken = undefined
  authMode = 'dev-open'
} else {
  console.error(
    '[relay] refusing to start: set RELAY_HMAC_SECRET (recommended) or RELAY_TOKEN, or ANIMA_RELAY_DEV=1 for local dev.',
  )
  process.exit(1)
}

// Deny cross-origin by default in production; only open to '*' in dev. An
// explicit RELAY_CORS always wins.
const corsOrigin = process.env.RELAY_CORS ?? (devMode ? '*' : 'null')

const handle = startRelay({
  port,
  hostname,
  corsOrigin,
  logger: line => console.log(line),
  verifyToken,
})

console.log(
  `[relay] listening on http://${hostname}:${handle.port}  (auth=${authMode}, cors=${corsOrigin})`,
)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    console.log(`[relay] ${sig} → shutting down`)
    handle.stop()
    process.exit(0)
  })
}
