# @s0nderlabs/anima-plugin-webapp

Web-app gateway plugin for **anima**. A dumb reverse-tunnel **client**: when enabled, the agent's daemon dials out to an [`@s0nderlabs/anima-relay`](https://www.npmjs.com/package/@s0nderlabs/anima-relay) instance and pipes relayed browser requests into the daemon's existing gateway HTTP + SSE contract (`/chat`, `/events`, `/approval/*`) on `127.0.0.1`. This is what lets an operator reach the agent from any browser (phone or laptop) through the same chat channel as the terminal — no new dispatcher, no LLM in the tunnel, no extra trust surface.

Disabled by default. Enable by adding `webapp` to `plugins` in `anima.config.ts` and providing the relay coordinates + a secret routing slug + a link credential (via the webapp secrets envelope or `ANIMA_WEBAPP_RELAY_URL` / `ANIMA_WEBAPP_AGENT_ID` / `ANIMA_WEBAPP_RELAY_SECRET`). Web messages are treated exactly like terminal messages; writes still require the operator's EIP-191 signature or a device token.

## Install

Auto-installed when you `bun add -g @s0nderlabs/anima`. Or directly: `bun add @s0nderlabs/anima-plugin-webapp`.

Requires [bun](https://bun.sh) ≥ 1.1.

See the [root README](https://github.com/s0nderlabs/anima#readme) for the full web-app gateway architecture.
