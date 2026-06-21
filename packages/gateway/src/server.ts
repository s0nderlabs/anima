import http from 'node:http'
import { PAIRING_ALPHABET, PAIRING_CODE_LENGTH, decryptWithPrivkey } from '@s0nderlabs/anima-core'
import { type Address, type Hex, bytesToHex, getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  type ProvisionRequest,
  verifyAdminTickSig,
  verifyApprovalSig,
  verifyChatSig,
  verifyProvisionSig,
  verifyReadToken,
  verifySessionGrantSig,
  verifyWebSessionRevokeSig,
} from './auth'
import type { EventHub, GatewayEvent, SubscriberKind } from './events'
import type { RuntimeConfig } from './runtime'
import { type GatewaySession, transitionToProvisioned, transitionToReady } from './state'
import type { WebSessionStore } from './web-session-store'

export interface ServerDeps {
  session: GatewaySession
  logger?: (line: string) => void
  /**
   * When true, skip EIP-191 sig checks on /chat and /approval routes. Used
   * by the local-mode gateway where the unix socket file permission (0600)
   * provides equivalent authentication: only the user who owns the socket
   * can connect, so wallet-sig replay defense is unnecessary. /provision
   * is unreachable in local mode anyway (session starts in Ready state).
   */
  trustLocal?: boolean
  /**
   * v0.26 SSE read-auth (defense-in-depth, OPT-IN). When set, the daemon
   * requires a valid `Authorization: Bearer <readToken>` on the read routes
   * tunneled over the public relay (/events, /sessions, /history) — the token
   * is minted server-side by the apps/web connection route (post-ownerOf) via
   * the SAME secret, so slug knowledge alone no longer grants an event-stream
   * wiretap. UNSET (default) keeps the prior slug-secrecy-only behavior →
   * zero regression for existing deployments. Never enforced on the trustLocal
   * (unix-socket) path.
   */
  readSecret?: string
  /**
   * v0.27 device-session store. When set, the daemon can mint a long-lived web
   * device token after ONE operator grant signature (POST /web-session/grant)
   * and accept that opaque bearer on /chat IN PLACE of a per-message EIP-191
   * sig — so the operator stops signing every message. Purely additive: the
   * per-message-sig path is untouched, and a request with no device bearer falls
   * through to it. Unset → feature off (zero regression).
   */
  webSessions?: WebSessionStore
  /**
   * Operator policy ceiling on device-token lifetime (ms). A finite number caps
   * how long a granted device may live (and DISALLOWS the never-expire option,
   * since 0 exceeds any finite cap). `null`/undefined = no cap (every UI preset,
   * including "never", is honored). Enforced at /web-session/grant.
   */
  maxSessionTtlMs?: number | null
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const

/**
 * v0.26: web session id grammar. Strict so it survives `sanitizeChannelKey`
 * unchanged and can never traverse the conversations dir as a filename.
 */
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

async function readJson(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('body-too-large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

/** Extract a bearer token from the Authorization header ('' if absent). */
function extractBearer(req: http.IncomingMessage): string {
  const auth = req.headers.authorization
  return typeof auth === 'string' ? auth.replace(/^Bearer\s+/i, '').trim() : ''
}

/**
 * v0.24.14: parse `?client=tui|dashboard|other` from a /events URL. Anything
 * unrecognized falls through to `other`. Used to tag SSE subscribers so the
 * TG forward gate in build-runtime.ts can distinguish operator TUIs from
 * passive web dashboards.
 */
function parseClientKind(url: string): SubscriberKind {
  const q = url.indexOf('?')
  if (q < 0) return 'other'
  const params = new URLSearchParams(url.slice(q + 1))
  const raw = params.get('client')
  if (raw === 'tui' || raw === 'dashboard' || raw === 'other') return raw
  return 'other'
}

// Exported for the SSE wire-format golden test (test/integration/sse-contract):
// this exact string is re-decoded by hand-rolled parsers in the TUI and the web
// client, so the format is a cross-surface contract. Keep it the single producer.
export function ssePayload(event: GatewayEvent): string {
  return `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify({ ts: event.ts, data: event.data })}\n\n`
}

function attachSse(
  res: http.ServerResponse,
  hub: EventHub,
  sinceSeq?: number,
  clientKind: SubscriberKind = 'other',
): () => void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  res.write(': hello\n\n')

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': heartbeat\n\n')
  }, 15_000)
  heartbeat.unref?.()

  const unsub = hub.subscribe(
    event => {
      if (!res.writableEnded) res.write(ssePayload(event))
    },
    sinceSeq,
    clientKind,
  )

  const cleanup = (): void => {
    clearInterval(heartbeat)
    unsub()
    if (!res.writableEnded) res.end()
  }
  res.on('close', cleanup)
  return cleanup
}

export function createGatewayServer(deps: ServerDeps): http.Server {
  const log = deps.logger ?? (() => {})
  const { session } = deps
  const trustLocal = deps.trustLocal === true
  const readSecret = deps.readSecret

  /**
   * v0.26: gate a read route (/events, /sessions, /history) over the public
   * relay. Returns true when allowed: trustLocal (unix socket) always passes;
   * an unset readSecret means the feature is OFF (prior slug-secrecy behavior,
   * zero regression); otherwise a valid bearer readToken is required.
   */
  const readAuthOk = (req: http.IncomingMessage): boolean => {
    if (trustLocal || !readSecret) return true
    const auth = req.headers.authorization
    const token = typeof auth === 'string' ? auth.replace(/^Bearer\s+/i, '').trim() : ''
    return verifyReadToken({ readSecret, token })
  }

  /**
   * v0.27: the device-session store lives in the runtime's agent dir (only known
   * after the runtime resolves its agentId at start). `deps.webSessions` is an
   * optional test override; otherwise resolve from the runtime per request.
   */
  const resolveWebSessions = (): WebSessionStore | null =>
    deps.webSessions ?? session.runtime.webSessionStore?.() ?? null

  return http.createServer(async (req, res) => {
    const url = req.url ?? '/'
    const method = req.method ?? 'GET'

    try {
      if (method === 'GET' && url === '/bootstrap/pubkey') {
        return send(res, 200, {
          pubkeyHex: session.bootstrap.pubkeyHexCompressed,
          version: session.version,
          sandboxId: session.sandboxId,
          state: session.state,
          bootedAt: session.bootedAt,
        })
      }

      if (method === 'GET' && url === '/healthz') {
        // v0.21.12: include per-listener state so operators (and the live
        // verification matrix) can probe whether the telegram listener is
        // actually wired up without parsing logs. `disabled` means no
        // telegram-secrets blob was decrypted at boot (intentional config or
        // missing scope key). `active` = listener registered. `failed` =
        // registered but start threw (future, once we plumb start outcomes).
        const listeners = session.runtime.listenerStates?.() ?? { telegram: 'disabled' as const }
        // v0.21.13: surface the current permission mode so the TUI thin client
        // can sync its statusline. Pre-fix the TUI hardcoded `approvalsMode: 'off'`
        // and never reflected /perms or /yolo flips routed through dispatchBypass.
        const permsMode = session.runtime.permissionMode?.()
        // v0.23.0: surface every iNFT slot's restore/flush status so operators
        // (and /console) can see whether profile / identity / persona / MEMORY
        // / activity-log are anchored, pending, or skipped. Missing field on
        // pre-Ready containers — keep undefined rather than empty {} so tests
        // can distinguish "not wired yet" from "wired but all skipped".
        const slots = session.runtime.slotStatus?.()
        return send(res, 200, {
          state: session.state,
          sandboxId: session.sandboxId,
          version: session.version,
          uptimeMs: Date.now() - session.bootedAt,
          bootedAt: session.bootedAt,
          provisionedAt: session.provisionedAt,
          readyAt: session.readyAt,
          agentAddress: session.agentAddress,
          runtimeReady: session.runtime.ready(),
          eventsLastSeq: session.events.lastSeq(),
          subscribers: session.events.size(),
          pendingApprovals: session.approvals.pendingCount(),
          listeners,
          permsMode,
          slots,
          // v0.26: read-auth posture so apps/web (and operators) can detect a
          // misconfig where the relay-tunneled read routes are wide open.
          // 'enforced' = a readSecret is set (bearer readToken required);
          // 'open' = slug-secrecy only. trustLocal sockets are always 'open'.
          readAuth: readSecret ? ('enforced' as const) : ('open' as const),
          // v0.27 write-auth posture so the client knows whether to bother
          // signing. 'trusted' = trustLocal (unix socket / operator-opted local)
          // → no signature needed at all. 'signed' = writes require either a
          // device token (one grant) or a per-message EIP-191 sig.
          writeAuth: trustLocal ? ('trusted' as const) : ('signed' as const),
        })
      }

      if (method === 'GET' && (url === '/events' || url.startsWith('/events?'))) {
        if (!readAuthOk(req)) {
          return send(res, 401, { error: 'unauthorized', reason: 'read-token' })
        }
        const sinceHeader = req.headers['last-event-id']
        const sinceSeq = sinceHeader ? Number.parseInt(String(sinceHeader), 10) : undefined
        // v0.24.14: accept `?client=tui|dashboard|other` so the daemon can
        // distinguish a live operator TUI from passive web dashboards.
        // Default is `other` (back-compat: pre-v0.24.14 clients keep
        // existing semantics, and the TG forward gate only blocks on `tui`).
        const clientKind = parseClientKind(url)
        attachSse(res, session.events, Number.isFinite(sinceSeq) ? sinceSeq : undefined, clientKind)
        return
      }

      // v0.26: list the agent's web conversation sessions (channels keyed
      // `web:<id>`). Read route — gated by the same readToken as /events. Safe
      // before Ready (returns []). Runtimes without the method (stub pre-wire)
      // also return [].
      if (method === 'GET' && (url === '/sessions' || url.startsWith('/sessions?'))) {
        if (!readAuthOk(req)) {
          return send(res, 401, { error: 'unauthorized', reason: 'read-token' })
        }
        const sessions = session.runtime.listWebSessions?.() ?? []
        return send(res, 200, { sessions })
      }

      // v0.26: rehydrate one session's user/assistant transcript so the console
      // resumes a thread across reloads. Read route — readToken gated.
      if (method === 'GET' && url.startsWith('/history')) {
        if (!readAuthOk(req)) {
          return send(res, 401, { error: 'unauthorized', reason: 'read-token' })
        }
        const q = url.indexOf('?')
        const sessionId =
          q >= 0 ? (new URLSearchParams(url.slice(q + 1)).get('sessionId') ?? '') : ''
        if (!SESSION_ID_RE.test(sessionId)) {
          return send(res, 400, { error: 'bad-session-id' })
        }
        const messages = session.runtime.getSessionHistory?.(sessionId) ?? []
        return send(res, 200, { messages })
      }

      if (method === 'POST' && url === '/bootstrap/provision') {
        if (session.state !== 'Bootstrapping') {
          return send(res, 409, { error: 'already-provisioned', state: session.state })
        }

        const body = (await readJson(req)) as {
          envelope: ProvisionRequest['envelope']
          secretsEnvelope?: ProvisionRequest['envelope']
          operatorAddress: Address
          iNFTRef: ProvisionRequest['iNFTRef']
          config: RuntimeConfig
          ts: number
          signature: Hex
        }

        if (
          !body?.envelope ||
          !body.operatorAddress ||
          !body.iNFTRef ||
          !body.config ||
          !body.signature
        ) {
          return send(res, 400, { error: 'missing-fields' })
        }

        const request: ProvisionRequest = {
          envelope: body.envelope,
          secretsEnvelope: body.secretsEnvelope,
          operatorAddress: getAddress(body.operatorAddress),
          iNFTRef: { contract: getAddress(body.iNFTRef.contract), tokenId: body.iNFTRef.tokenId },
          config: body.config,
          ts: body.ts,
        }

        const verified = await verifyProvisionSig({
          request,
          signature: body.signature,
          bootstrapPubkey: session.bootstrap.pubkeyHexCompressed,
          expectedOperator: session.expectedOperatorAddress,
        })
        if (!verified.ok) {
          log(`provision-rejected reason=${verified.reason}`)
          return send(res, 401, { error: 'unauthorized', reason: verified.reason })
        }

        let agentPrivkeyBytes: Uint8Array
        try {
          agentPrivkeyBytes = decryptWithPrivkey({
            recipientPrivkey: session.bootstrap.privkeyHex,
            envelope: request.envelope,
          })
        } catch (e) {
          log(`provision-decrypt-fail: ${(e as Error).message}`)
          return send(res, 400, { error: 'decrypt-failed' })
        }
        if (agentPrivkeyBytes.length !== 32) {
          return send(res, 400, { error: 'plaintext-length', length: agentPrivkeyBytes.length })
        }

        const agentPrivkey = bytesToHex(agentPrivkeyBytes) as Hex
        const agentAddress = privateKeyToAccount(agentPrivkey).address

        // Optional secrets envelope (Phase 12 / B6). Decrypted with the
        // bootstrap privkey same as the agent privkey envelope. JSON parsed
        // against the GatewaySecrets zod schema; failures abort provision.
        let secrets: import('./secrets').GatewaySecrets | undefined
        if (request.secretsEnvelope) {
          let secretsBytes: Uint8Array
          try {
            secretsBytes = decryptWithPrivkey({
              recipientPrivkey: session.bootstrap.privkeyHex,
              envelope: request.secretsEnvelope,
            })
          } catch (e) {
            log(`secrets-decrypt-fail: ${(e as Error).message}`)
            return send(res, 400, { error: 'secrets-decrypt-failed' })
          }
          try {
            const { parseGatewaySecrets } = await import('./secrets')
            secrets = parseGatewaySecrets(new TextDecoder().decode(secretsBytes))
          } catch (e) {
            log(`secrets-parse-fail: ${(e as Error).message}`)
            return send(res, 400, { error: 'secrets-parse-failed' })
          }
        }

        transitionToProvisioned(session, {
          agentPrivkey,
          agentAddress,
          operatorAddress: request.operatorAddress,
          iNFTRef: request.iNFTRef,
          config: request.config,
        })
        log(
          `provisioned agent=${agentAddress} state=${session.state}${secrets?.telegram ? ' (with telegram secrets)' : ''}`,
        )

        send(res, 200, {
          ok: true,
          agentAddress,
          state: session.state,
          provisionedAt: session.provisionedAt,
        })

        // v0.21.10: enrich the provision config with operator + deployTarget
        // before runtime.start so account.balance can read the sandbox billing
        // reserve (needs both fields). The provision envelope already carries
        // operatorAddress at the top level for sig verification; we mirror it
        // into config.identity.operator for the runtime ctx, and force
        // deployTarget='sandbox' since the harness only ever runs in a sandbox.
        const enrichedConfig: RuntimeConfig = {
          ...request.config,
          identity: {
            ...request.config.identity,
            operator: request.operatorAddress,
          },
          deployTarget: 'sandbox',
        }
        Promise.resolve()
          .then(async () => {
            await session.runtime.start({
              agentPrivkey,
              config: enrichedConfig,
              events: session.events,
              secrets,
            })
            transitionToReady(session)
            log(`runtime ready agent=${agentAddress}`)
          })
          .catch(err => {
            log(`runtime-start-error: ${(err as Error).message}`)
          })
        return
      }

      if (method === 'POST' && url === '/chat') {
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        const body = (await readJson(req)) as {
          message: string
          ts: number
          signature?: Hex
          operatorAddress?: Address
          sessionId?: string
        }
        if (!body?.message || typeof body.ts !== 'number') {
          return send(res, 400, { error: 'missing-fields' })
        }
        // v0.26: optional per-session routing. sessionId is a ROUTING-ONLY
        // field — it is NOT part of the signed chatMessageHash (the operator's
        // sig still covers only {message, ts, sandboxId}), so it never affects
        // signature parity or the TUI. Validate strictly so it survives
        // sanitizeChannelKey unchanged and can't traverse the conversations dir.
        let channelKey: string | undefined
        if (body.sessionId !== undefined) {
          if (typeof body.sessionId !== 'string' || !SESSION_ID_RE.test(body.sessionId)) {
            return send(res, 400, { error: 'bad-session-id' })
          }
          channelKey = `web:${body.sessionId}`
        }
        const operator = session.operatorAddress
        if (!operator) {
          return send(res, 500, { error: 'operator-not-set' })
        }
        if (!trustLocal) {
          // v0.27: accept a device token (one prior grant) as the write auth.
          // Only triggers when an `anima-dev:` bearer is present; otherwise the
          // existing per-message-sig path below runs UNCHANGED. A device bearer
          // that is present but invalid (revoked/expired/wrong-sandbox/bad-secret)
          // is rejected outright rather than falling back to a missing sig.
          const bearer = extractBearer(req)
          if (bearer.startsWith('anima-dev:')) {
            const granted =
              resolveWebSessions()?.verify(bearer, {
                sandboxId: session.sandboxId,
                operator,
              }) ?? null
            if (!granted) {
              log('chat-rejected reason=device-token-invalid')
              return send(res, 401, { error: 'unauthorized', reason: 'device-token-invalid' })
            }
            // Authorized: the grant already proved operator == iNFT owner.
          } else {
            if (!body.signature) {
              return send(res, 400, { error: 'missing-fields' })
            }
            const verified = await verifyChatSig({
              message: body.message,
              ts: body.ts,
              sandboxId: session.sandboxId,
              signature: body.signature,
              expectedOperator: operator,
            })
            if (!verified.ok) {
              log(`chat-rejected reason=${verified.reason}`)
              return send(res, 401, { error: 'unauthorized', reason: verified.reason })
            }
          }
        }
        try {
          const result = await session.runtime.runChatTurn({
            message: body.message,
            ts: body.ts,
            signature: body.signature ?? '0x',
            operatorAddress: operator,
            channelKey,
          })
          return send(res, 200, result)
        } catch (e) {
          log(`chat-error: ${(e as Error).message}`)
          return send(res, 500, { error: 'turn-failed', detail: (e as Error).message })
        }
      }

      // v0.27: mint a device token from ONE operator grant signature. ALWAYS
      // sig-verified (even under trustLocal) — a write-capable device token must
      // be operator-authorized regardless of transport. The daemon recovers the
      // signer over sessionGrantHash and compares to its OWN operator; apps/web
      // is a dumb proxy and can never forge a grant (no operator key).
      if (method === 'POST' && url === '/web-session/grant') {
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        const operator = session.operatorAddress
        if (!operator) {
          return send(res, 500, { error: 'operator-not-set' })
        }
        const grantStore = resolveWebSessions()
        if (!grantStore) {
          return send(res, 501, { error: 'web-sessions-unavailable' })
        }
        const body = (await readJson(req).catch(() => null)) as {
          deviceId?: string
          label?: string
          scope?: string
          issuedAt?: number
          expiresAt?: number
          signature?: Hex
        } | null
        if (
          !body ||
          typeof body.deviceId !== 'string' ||
          !SESSION_ID_RE.test(body.deviceId) ||
          typeof body.issuedAt !== 'number' ||
          typeof body.expiresAt !== 'number' ||
          !body.signature
        ) {
          return send(res, 400, { error: 'bad-grant' })
        }
        // MVP: only the 'write' scope (chat). sync/approval keep per-action sigs.
        if (body.scope !== 'write') {
          return send(res, 400, { error: 'bad-scope' })
        }
        const label =
          typeof body.label === 'string' && body.label.trim()
            ? body.label.trim().slice(0, 64)
            : 'web device'
        // Enforce the operator policy ceiling. A finite cap disallows never-expire.
        const maxTtl = deps.maxSessionTtlMs
        if (body.expiresAt === 0) {
          if (typeof maxTtl === 'number') {
            return send(res, 400, { error: 'never-not-allowed', maxTtlMs: maxTtl })
          }
        } else {
          const ttl = body.expiresAt - body.issuedAt
          if (ttl <= 0) {
            return send(res, 400, { error: 'bad-expiry' })
          }
          if (typeof maxTtl === 'number' && ttl > maxTtl) {
            return send(res, 400, { error: 'ttl-too-long', maxTtlMs: maxTtl })
          }
        }
        const verified = await verifySessionGrantSig({
          deviceId: body.deviceId,
          scope: 'write',
          operator,
          sandboxId: session.sandboxId,
          issuedAt: body.issuedAt,
          expiresAt: body.expiresAt,
          signature: body.signature,
        })
        if (!verified.ok) {
          log(`grant-rejected reason=${verified.reason}`)
          return send(res, 401, { error: 'unauthorized', reason: verified.reason })
        }
        // Replay guard: a captured grant POST re-sent within the freshness window
        // would otherwise mint a SECOND invisible token (new tokenId) the operator
        // can't see or revoke. Consume the signature once.
        if (!grantStore.markGrantConsumed(body.signature)) {
          log('grant-rejected reason=replay')
          return send(res, 409, { error: 'grant-replayed' })
        }
        const minted = grantStore.mint({
          deviceId: body.deviceId,
          label,
          scope: 'write',
          operator,
          sandboxId: session.sandboxId,
          issuedAt: body.issuedAt,
          expiresAt: body.expiresAt,
        })
        log(`device-granted tokenId=${minted.tokenId} expiresAt=${minted.expiresAt}`)
        return send(res, 200, minted)
      }

      // v0.27: list the operator's authorized devices (never leaks the secret).
      // Read route — gated by the same readAuth as /events,/sessions,/history.
      if (method === 'GET' && (url === '/web-sessions' || url.startsWith('/web-sessions?'))) {
        if (!readAuthOk(req)) {
          return send(res, 401, { error: 'unauthorized', reason: 'read-token' })
        }
        const devices = resolveWebSessions()?.list() ?? []
        return send(res, 200, { devices })
      }

      // v0.27: revoke a device token. Operator-signed (adminTick over an action
      // string that BINDS the tokenId, so a revoke sig can't be replayed onto a
      // different device within the freshness window). trustLocal bypasses the
      // sig like the other admin routes. NOT under /admin/* (which the relay
      // blocks) — the browser must reach revoke through the relay; it is gated by
      // the operator sig, not by being unreachable.
      if (method === 'POST' && url === '/web-session/revoke') {
        const operator = session.operatorAddress
        if (!operator) {
          return send(res, 500, { error: 'operator-not-set' })
        }
        const revokeStore = resolveWebSessions()
        if (!revokeStore) {
          return send(res, 501, { error: 'web-sessions-unavailable' })
        }
        const body = (await readJson(req).catch(() => null)) as {
          tokenId?: string
          ts?: number
          signature?: Hex
        } | null
        if (!body || typeof body.tokenId !== 'string' || !SESSION_ID_RE.test(body.tokenId)) {
          return send(res, 400, { error: 'bad-fields' })
        }
        if (!trustLocal) {
          if (typeof body.ts !== 'number' || !body.signature) {
            return send(res, 401, {
              error: 'unauthorized',
              reason: 'revoke requires {ts, signature} signed by operator',
            })
          }
          const verify = await verifyWebSessionRevokeSig({
            tokenId: body.tokenId,
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            operator,
          })
          if (!verify.ok) {
            return send(res, 401, { error: 'unauthorized', reason: verify.reason })
          }
        }
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        const ok = revokeStore.revoke(body.tokenId)
        if (!ok) {
          return send(res, 404, { error: 'unknown-token' })
        }
        log(`device-revoked tokenId=${body.tokenId}`)
        return send(res, 200, { revoked: true })
      }

      if (method === 'POST' && url === '/sync') {
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        // /sync forces paid on-chain memory/activity anchoring. Over the public
        // web tunnel (trustLocal=false) it MUST be operator-signed, exactly like
        // /chat — otherwise anyone with the secret slug could drain gas. Local
        // unix-socket callers (trustLocal=true, 0600 perm) are pre-trusted.
        if (!trustLocal) {
          const operator = session.operatorAddress
          if (!operator) {
            return send(res, 500, { error: 'operator-not-set' })
          }
          const body = (await readJson(req).catch(() => null)) as {
            ts?: number
            signature?: Hex
          } | null
          if (!body || typeof body.ts !== 'number' || !body.signature) {
            return send(res, 401, {
              error: 'unauthorized',
              reason: 'sync requires {ts, signature} body signed by operator',
            })
          }
          const verify = await verifyAdminTickSig({
            action: 'sync',
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            expectedOperator: operator,
          })
          if (!verify.ok) {
            return send(res, 401, { error: 'unauthorized', reason: verify.reason })
          }
        }
        try {
          const result = await session.runtime.flushSync()
          return send(res, 200, result)
        } catch (e) {
          return send(res, 500, { error: 'sync-failed', detail: (e as Error).message })
        }
      }

      // v0.21.5 → v0.21.9: admin endpoint to live-fire an AutoTopupManager tick.
      // Two auth paths:
      //   1. Local sock (trustLocal=true via 0600 unix-sock perm): direct allow.
      //   2. Sandbox endpoint (trustLocal=false): requires { ts, signature } body
      //      EIP-191-signed by the operator over `adminTickHash('autotopup-tick',
      //      ts, sandboxId)`. Replay-protected by ts window (±5min) and bound to
      //      the sandboxId so a sig for one container can't fire on another.
      if (method === 'POST' && url === '/admin/autotopup/tick') {
        if (!trustLocal) {
          const operator = session.operatorAddress
          if (!operator) {
            return send(res, 500, { error: 'operator-not-set' })
          }
          const body = (await readJson(req).catch(() => null)) as {
            ts?: number
            signature?: Hex
          } | null
          if (!body || typeof body.ts !== 'number' || !body.signature) {
            return send(res, 401, {
              error: 'unauthorized',
              reason: 'sandbox admin requires {ts, signature} body signed by operator',
            })
          }
          const verify = await verifyAdminTickSig({
            action: 'autotopup-tick',
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            expectedOperator: operator,
          })
          if (!verify.ok) {
            return send(res, 401, { error: 'unauthorized', reason: verify.reason })
          }
        }
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        if (!session.runtime.triggerTopupTick) {
          return send(res, 501, { error: 'not-supported' })
        }
        try {
          const result = await session.runtime.triggerTopupTick()
          return send(res, result.ok ? 200 : 503, result)
        } catch (e) {
          return send(res, 500, { error: 'tick-failed', detail: (e as Error).message })
        }
      }

      // v0.23.0: ship the operator-scoped PROFILE AES key into the sandbox.
      // Same EIP-191 auth shape as /admin/autotopup/tick — body must be
      // signed by the operator over `adminTickHash('profile-key', ts, sandboxId)`.
      // The key field is sent in the clear over an authenticated session;
      // sandbox endpoints are operator-only via the sandbox provider's
      // network policy. Once installed, MemorySyncManager picks it up on
      // the next flush and the gateway fires a one-shot restore for the
      // profile slot.
      if (method === 'POST' && url === '/admin/profile-key') {
        const body = (await readJson(req).catch(() => null)) as {
          ts?: number
          signature?: Hex
          profileScopeKeyHex?: string
        } | null
        if (!body || typeof body.profileScopeKeyHex !== 'string') {
          return send(res, 400, { error: 'missing-fields', need: 'profileScopeKeyHex' })
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(body.profileScopeKeyHex)) {
          return send(res, 400, { error: 'bad-key-format' })
        }
        if (!trustLocal) {
          const operator = session.operatorAddress
          if (!operator) {
            return send(res, 500, { error: 'operator-not-set' })
          }
          if (typeof body.ts !== 'number' || !body.signature) {
            return send(res, 401, {
              error: 'unauthorized',
              reason: 'sandbox admin requires {ts, signature} body signed by operator',
            })
          }
          const verify = await verifyAdminTickSig({
            action: 'profile-key',
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            expectedOperator: operator,
          })
          if (!verify.ok) {
            return send(res, 401, { error: 'unauthorized', reason: verify.reason })
          }
        }
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        if (!session.runtime.setProfileKey) {
          return send(res, 501, { error: 'not-supported' })
        }
        try {
          const result = await session.runtime.setProfileKey(
            body.profileScopeKeyHex as `0x${string}`,
          )
          return send(res, result.ok ? 200 : 503, result)
        } catch (e) {
          return send(res, 500, { error: 'set-failed', detail: (e as Error).message })
        }
      }

      // v0.24.4: route an operator pair-mode approval into the container's
      // pairing dir so sandbox-deployed agents are reachable from the host
      // CLI without SSHing into the container. Mirrors `/admin/profile-key`
      // auth shape — body must be signed by the operator over
      // `adminTickHash('pairing-approve', ts, sandboxId)`. Platform is
      // currently restricted to `telegram` (single live listener); extend
      // this allowlist as new platforms ship listeners. Code format must
      // match `PairingStore.generateCode` (8-char uppercase from
      // `PAIRING_ALPHABET`, no 0/O/1/I); a 400 here saves a wasted lookup
      // round-trip and gives the operator's CLI a clean reject signal.
      if (method === 'POST' && url === '/admin/pairing/approve') {
        const body = (await readJson(req).catch(() => null)) as {
          platform?: string
          code?: string
          ts?: number
          signature?: Hex
        } | null
        if (!body || typeof body.platform !== 'string' || typeof body.code !== 'string') {
          return send(res, 400, { error: 'missing-fields', need: 'platform,code' })
        }
        if (body.platform !== 'telegram') {
          return send(res, 400, { error: 'unsupported-platform', platform: body.platform })
        }
        const normalizedCode = body.code.toUpperCase().trim()
        if (normalizedCode.length !== PAIRING_CODE_LENGTH) {
          return send(res, 400, { error: 'bad-code-format', reason: 'wrong-length' })
        }
        for (const ch of normalizedCode) {
          if (!PAIRING_ALPHABET.includes(ch)) {
            return send(res, 400, { error: 'bad-code-format', reason: 'invalid-character' })
          }
        }
        if (!trustLocal) {
          const operator = session.operatorAddress
          if (!operator) {
            return send(res, 500, { error: 'operator-not-set' })
          }
          if (typeof body.ts !== 'number' || !body.signature) {
            return send(res, 401, {
              error: 'unauthorized',
              reason: 'sandbox admin requires {ts, signature} body signed by operator',
            })
          }
          const verify = await verifyAdminTickSig({
            action: 'pairing-approve',
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            expectedOperator: operator,
          })
          if (!verify.ok) {
            return send(res, 401, { error: 'unauthorized', reason: verify.reason })
          }
        }
        if (session.state !== 'Ready') {
          return send(res, 409, { error: 'not-ready', state: session.state })
        }
        if (!session.runtime.approvePairing) {
          return send(res, 501, { error: 'not-supported' })
        }
        try {
          const result = session.runtime.approvePairing(body.platform, normalizedCode)
          // Non-200 only for transport-level failure; an unknown code or a
          // locked-out platform is still a successful round-trip — the
          // operator's CLI prints `result.reason` either way.
          return send(res, 200, result)
        } catch (e) {
          return send(res, 500, { error: 'approve-failed', detail: (e as Error).message })
        }
      }

      const approvalMatch = url.match(/^\/approval\/([^/]+)\/respond$/)
      if (method === 'POST' && approvalMatch?.[1]) {
        const approvalId = approvalMatch[1]
        const body = (await readJson(req)) as {
          decision: 'allow' | 'allow-session' | 'deny'
          ts: number
          signature?: Hex
        }
        if (!body?.decision || typeof body.ts !== 'number') {
          return send(res, 400, { error: 'missing-fields' })
        }
        const operator = session.operatorAddress
        if (!operator) {
          return send(res, 500, { error: 'operator-not-set' })
        }
        if (!session.approvals.has(approvalId)) {
          return send(res, 404, { error: 'unknown-approval', id: approvalId })
        }
        if (!trustLocal) {
          if (!body.signature) {
            return send(res, 400, { error: 'missing-fields' })
          }
          const verified = await verifyApprovalSig({
            approvalId,
            decision: body.decision,
            ts: body.ts,
            sandboxId: session.sandboxId,
            signature: body.signature,
            expectedOperator: operator,
          })
          if (!verified.ok) {
            log(`approval-rejected id=${approvalId} reason=${verified.reason}`)
            return send(res, 401, { error: 'unauthorized', reason: verified.reason })
          }
        }
        const ok = session.approvals.resolve(approvalId, body.decision)
        return send(res, ok ? 200 : 409, { ok, id: approvalId, decision: body.decision })
      }

      send(res, 404, { error: 'not-found', method, url })
    } catch (e) {
      log(`server-error: ${(e as Error).message}`)
      if (!res.headersSent) send(res, 500, { error: 'internal' })
    }
  })
}
