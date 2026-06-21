# @s0nderlabs/anima-relay

Dumb reverse-tunnel relay for **anima**. It lets a browser reach an on-chain agent from anywhere without the agent exposing a port: the agent's daemon dials **out** to the relay over a WebSocket, and the relay pipes browser HTTP + SSE requests through that link to the daemon's existing gateway contract (`/chat`, `/events`, `/approval/*`). The relay is intentionally dumb: it terminates no trust, holds no keys, and only forwards bytes. Writes are still gated by the operator's EIP-191 signature (or a device token) at the daemon; reads are gated by the secrecy of the per-agent routing slug plus optional SSE read-auth.

## Run

```sh
bun run @s0nderlabs/anima-relay        # or: anima-relay
```

Key env: `RELAY_PORT`, `RELAY_CORS` (defaults to fail-closed in production — set the apps/web origin to allow it). Agents link with a per-agent HMAC token bound to their routing slug.

## Install

Published as part of the anima monorepo release. `bun add @s0nderlabs/anima-relay`.

Requires [bun](https://bun.sh) ≥ 1.1.

See the [root README](https://github.com/s0nderlabs/anima#readme) for the web-app gateway architecture and the daemon-side `@s0nderlabs/anima-plugin-webapp` that dials this relay.
