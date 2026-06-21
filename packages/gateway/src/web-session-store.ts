// v0.27 device-session store — the stateful backing for "sign once, then chat".
//
// A web device token (`anima-dev:<tokenId>.<secret>`) is minted by the daemon
// after the operator's wallet signs ONE grant (see auth.ts sessionGrantHash).
// This store persists the minted device records so the daemon can verify the
// opaque bearer on every subsequent write WITHOUT another signature, and so the
// operator can list + revoke devices.
//
// Why stateful (not a stateless HMAC like the read token): writes need a
// per-device identity that can be revoked immediately, independent of expiry.
//
// Storage: a single JSON file (default `${agentDir}/web-sessions.json`, sibling
// of conversations/) written atomically (tmp + rename) at chmod 0600, mirroring
// PairingStore. The secret is NEVER persisted in plaintext — only sha256(secret)
// — so a leaked file cannot mint or replay a token.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const TOKEN_PREFIX = 'anima-dev:'

export interface WebSessionRecord {
  tokenId: string
  /** Client-generated device UUID (opaque, lets the UI mark "this device"). */
  deviceId: string
  /** sha256(secret) hex — the secret itself is returned once at mint, never stored. */
  secretHash: string
  label: string
  scope: string
  operator: string
  sandboxId: string
  issuedAt: number
  /** 0 = never expires (only revoke kills it). */
  expiresAt: number
  lastSeen: number
  revoked: boolean
}

/** Safe projection for listing (never leaks secretHash). */
export interface WebSessionListing {
  tokenId: string
  deviceId: string
  label: string
  scope: string
  issuedAt: number
  expiresAt: number
  lastSeen: number
  revoked: boolean
  expired: boolean
}

export interface MintOpts {
  deviceId: string
  label: string
  scope: string
  operator: string
  sandboxId: string
  issuedAt: number
  expiresAt: number
}

export interface WebSessionStoreOpts {
  path: string
  now?: () => number
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * How long a consumed grant signature is remembered to block replay. Slightly
 * longer than the grant freshness window (5min in verifySessionGrantSig) so any
 * signature still inside its valid window is always recognized as already-used;
 * past this, the signature is stale and verifySessionGrantSig rejects it anyway.
 */
const GRANT_REPLAY_WINDOW_MS = 6 * 60 * 1000

export class WebSessionStore {
  readonly #path: string
  readonly #now: () => number
  #records: Map<string, WebSessionRecord>
  // sha256(grant signature) → issuedAt, for replay rejection (in-memory; the
  // valid-replay window is minutes, so a daemon restart's reset is acceptable).
  #consumedGrants: Map<string, number>

  constructor(opts: WebSessionStoreOpts) {
    this.#path = opts.path
    this.#now = opts.now ?? (() => Date.now())
    this.#records = new Map()
    this.#consumedGrants = new Map()
    this.#load()
  }

  /**
   * Replay guard for grant signatures. Returns true the FIRST time a given
   * signature is seen (and records it), false on any subsequent replay within
   * the freshness window — so one captured grant POST cannot be re-sent to mint
   * multiple invisible shadow tokens. Prunes entries past the window each call.
   */
  markGrantConsumed(signature: string, now: number = this.#now()): boolean {
    for (const [sig, at] of this.#consumedGrants) {
      if (now - at > GRANT_REPLAY_WINDOW_MS) this.#consumedGrants.delete(sig)
    }
    const key = sha256Hex(signature)
    if (this.#consumedGrants.has(key)) return false
    this.#consumedGrants.set(key, now)
    return true
  }

  #load(): void {
    if (!existsSync(this.#path)) return
    try {
      const raw = readFileSync(this.#path, 'utf8')
      const arr = JSON.parse(raw) as WebSessionRecord[]
      if (Array.isArray(arr)) {
        for (const r of arr) {
          if (r && typeof r.tokenId === 'string') this.#records.set(r.tokenId, r)
        }
      }
    } catch {
      // Corrupt file → start empty rather than crash the daemon. The operator
      // re-grants once; the bad file is overwritten on the next mint/revoke.
    }
  }

  #persist(): void {
    mkdirSync(dirname(this.#path), { recursive: true })
    const tmp = `${this.#path}.tmp`
    writeFileSync(tmp, JSON.stringify([...this.#records.values()], null, 2), 'utf8')
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* best-effort on non-POSIX */
    }
    renameSync(tmp, this.#path)
  }

  /**
   * Mint a new device token. Caller MUST have verified the operator's grant
   * signature first (verifySessionGrantSig). Returns the raw token exactly once;
   * only sha256(secret) is persisted.
   */
  mint(opts: MintOpts): { tokenId: string; token: string; expiresAt: number } {
    const tokenId = randomUUID()
    const secret = randomBytes(32).toString('hex')
    const now = this.#now()
    const record: WebSessionRecord = {
      tokenId,
      deviceId: opts.deviceId,
      secretHash: sha256Hex(secret),
      label: opts.label,
      scope: opts.scope,
      operator: opts.operator,
      sandboxId: opts.sandboxId,
      issuedAt: opts.issuedAt,
      expiresAt: opts.expiresAt,
      lastSeen: now,
      revoked: false,
    }
    this.#records.set(tokenId, record)
    this.#persist()
    return { tokenId, token: `${TOKEN_PREFIX}${tokenId}.${secret}`, expiresAt: opts.expiresAt }
  }

  /**
   * Verify an opaque bearer for a write. Returns the record on success (and
   * updates lastSeen), else null. Checks: parses, record exists, secret matches
   * (timing-safe), not revoked, not expired, sandboxId matches, AND the token's
   * operator equals the caller's current operator.
   *
   * The operator binding is the iNFT-transfer guard: sandboxId is stable across
   * a transfer (it's derived from the agentId), and the store persists in the
   * agent dir with no transfer-time purge — so without this check a PRIOR
   * owner's never-expire bearer would keep authorizing writes against the NEW
   * owner's agent. The grant proved operator==owner only at mint time; here we
   * re-assert it against the daemon's current operator on every write.
   */
  verify(
    token: string,
    opts: { sandboxId: string; operator: string; now?: number },
  ): WebSessionRecord | null {
    if (!token.startsWith(TOKEN_PREFIX)) return null
    const rest = token.slice(TOKEN_PREFIX.length)
    const dot = rest.indexOf('.')
    if (dot <= 0) return null
    const tokenId = rest.slice(0, dot)
    const secret = rest.slice(dot + 1)
    if (!tokenId || !secret) return null

    const record = this.#records.get(tokenId)
    if (!record) return null
    if (record.revoked) return null

    const now = opts.now ?? this.#now()
    if (record.expiresAt !== 0 && now >= record.expiresAt) return null
    // Bind to this sandbox — a token minted for one harness cannot drive another.
    if (record.sandboxId !== opts.sandboxId) return null
    // Bind to the CURRENT operator — a token minted under a prior iNFT owner
    // must stop working after a transfer changes session.operatorAddress.
    if (record.operator.toLowerCase() !== opts.operator.toLowerCase()) return null

    const got = sha256Hex(secret)
    if (got.length !== record.secretHash.length) return null
    try {
      if (!timingSafeEqual(Buffer.from(got), Buffer.from(record.secretHash))) return null
    } catch {
      return null
    }

    record.lastSeen = now
    // lastSeen is best-effort; persist so the device list reflects activity
    // across daemon restarts. Low message volume makes this cheap.
    this.#persist()
    return record
  }

  /** Operator-revoke a device (after verifying the revoke admin sig). */
  revoke(tokenId: string): boolean {
    const record = this.#records.get(tokenId)
    if (!record) return false
    if (!record.revoked) {
      record.revoked = true
      this.#persist()
    }
    return true
  }

  /** Safe listing for the operator UI — never exposes secretHash. */
  list(opts: { now?: number } = {}): WebSessionListing[] {
    const now = opts.now ?? this.#now()
    return [...this.#records.values()].map(r => ({
      tokenId: r.tokenId,
      deviceId: r.deviceId,
      label: r.label,
      scope: r.scope,
      issuedAt: r.issuedAt,
      expiresAt: r.expiresAt,
      lastSeen: r.lastSeen,
      revoked: r.revoked,
      expired: r.expiresAt !== 0 && now >= r.expiresAt,
    }))
  }
}
