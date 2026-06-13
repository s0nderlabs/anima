#!/usr/bin/env bun
/**
 * Standalone relay entrypoint. Run a dumb reverse-tunnel relay so anima agents
 * are reachable from any browser, anywhere.
 *
 *   bun packages/relay/bin/relay.ts            # port from RELAY_PORT or 8787
 *   RELAY_PORT=9000 RELAY_TOKEN=secret bun packages/relay/bin/relay.ts
 *
 * Env:
 *   RELAY_PORT    TCP port (default 8787)
 *   RELAY_HOST    bind host (default 0.0.0.0)
 *   RELAY_TOKEN   if set, only daemons presenting this exact token may link
 *   RELAY_CORS    allowed CORS origin (default *)
 */

import { startRelay } from '../src/relay'

const port = Number.parseInt(process.env.RELAY_PORT ?? '8787', 10)
const hostname = process.env.RELAY_HOST ?? '0.0.0.0'
const requiredToken = process.env.RELAY_TOKEN
const corsOrigin = process.env.RELAY_CORS ?? '*'

const handle = startRelay({
  port,
  hostname,
  corsOrigin,
  logger: line => console.log(line),
  verifyToken: requiredToken ? (_agentId, token) => token === requiredToken : undefined,
})

console.log(
  `[relay] listening on http://${hostname}:${handle.port}  (token=${requiredToken ? 'required' : 'dev-open'}, cors=${corsOrigin})`,
)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    console.log(`[relay] ${sig} → shutting down`)
    handle.stop()
    process.exit(0)
  })
}
