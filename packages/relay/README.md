# @s0nderlabs/anima-relay

Dumb reverse-tunnel relay for **anima**. It lets a browser reach an on-chain agent from anywhere without the agent exposing a port: the agent's daemon dials **out** to the relay over a WebSocket, and the relay pipes browser HTTP + SSE requests through that link to the daemon's existing gateway contract (`/chat`, `/events`, `/approval/*`). The relay is intentionally dumb: it terminates no trust, holds no keys, and only forwards bytes. Writes are still gated by the operator's EIP-191 signature (or a device token) at the daemon; reads are gated by the secrecy of the per-agent routing slug plus optional SSE read-auth.

## Run

```sh
anima-relay        # the published bin (or `bun run start` from the package)
```

Key env:
- `RELAY_HMAC_SECRET` (REQUIRED in production): the per-agent HMAC link credential. The relay refuses to start unless this (or the legacy `RELAY_TOKEN`, or `ANIMA_RELAY_DEV=1` for local dev) is set.
- `RELAY_PORT`: listen port.
- `RELAY_CORS`: allowed browser origin, fail-closed by default. Set it to the apps/web origin to allow requests.

Agents link with a per-agent HMAC token bound to their routing slug, so one agent's token can never register under another agentId.

## Install

Published as part of the anima monorepo release. `bun add @s0nderlabs/anima-relay`.

Requires [bun](https://bun.sh) ≥ 1.1.

See the [root README](https://github.com/s0nderlabs/anima#readme) for the web-app gateway architecture and the daemon-side `@s0nderlabs/anima-plugin-webapp` that dials this relay.
