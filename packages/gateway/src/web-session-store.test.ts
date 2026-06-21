import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSessionStore } from './web-session-store'

function freshStore(now?: () => number): { store: WebSessionStore; path: string } {
  const path = join(tmpdir(), 'anima-websession-test', randomUUID(), 'web-sessions.json')
  return { store: new WebSessionStore({ path, now }), path }
}

const SANDBOX = 'sandbox-A'
const OP = '0xabc'
const baseMint = {
  deviceId: 'dev-1',
  label: 'MacBook',
  scope: 'write',
  operator: '0xabc',
  sandboxId: SANDBOX,
  issuedAt: 1000,
  expiresAt: 0,
}

describe('WebSessionStore', () => {
  test('mint returns an anima-dev token and persists only the secret HASH', () => {
    const { store, path } = freshStore()
    const { tokenId, token } = store.mint(baseMint)
    expect(token.startsWith('anima-dev:')).toBe(true)
    expect(token).toContain(`${tokenId}.`)
    const secret = token.slice(`anima-dev:${tokenId}.`.length)
    expect(secret.length).toBe(64) // 32 bytes hex

    // On-disk file must NOT contain the plaintext secret, only its sha256.
    expect(existsSync(path)).toBe(true)
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain(secret)
    expect(raw).toContain('secretHash')
  })

  test('verify accepts the raw secret, rejects a wrong secret', () => {
    const { store } = freshStore()
    const { tokenId, token } = store.mint(baseMint)
    expect(store.verify(token, { sandboxId: SANDBOX, operator: OP })?.tokenId).toBe(tokenId)
    // tamper the secret
    const bad = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`
    expect(store.verify(bad, { sandboxId: SANDBOX, operator: OP })).toBeNull()
  })

  test('verify is bound to the sandbox', () => {
    const { store } = freshStore()
    const { token } = store.mint(baseMint)
    expect(store.verify(token, { sandboxId: 'other-sandbox', operator: OP })).toBeNull()
    expect(store.verify(token, { sandboxId: SANDBOX, operator: OP })).not.toBeNull()
  })

  test('revoke immediately invalidates the token', () => {
    const { store } = freshStore()
    const { tokenId, token } = store.mint(baseMint)
    expect(store.verify(token, { sandboxId: SANDBOX, operator: OP })).not.toBeNull()
    expect(store.revoke(tokenId)).toBe(true)
    expect(store.verify(token, { sandboxId: SANDBOX, operator: OP })).toBeNull()
    expect(store.revoke('no-such-token')).toBe(false)
  })

  test('expiry is enforced; never-expire (0) stays valid', () => {
    let clock = 1000
    const { store } = freshStore(() => clock)
    // expires at 2000
    const a = store.mint({ ...baseMint, deviceId: 'dev-a', expiresAt: 2000 })
    clock = 1999
    expect(store.verify(a.token, { sandboxId: SANDBOX, operator: OP })).not.toBeNull()
    clock = 2000
    expect(store.verify(a.token, { sandboxId: SANDBOX, operator: OP })).toBeNull() // at expiry boundary

    // never-expire survives far into the future
    const b = store.mint({ ...baseMint, deviceId: 'dev-b', expiresAt: 0 })
    clock = 10 ** 15
    expect(store.verify(b.token, { sandboxId: SANDBOX, operator: OP })).not.toBeNull()
  })

  test('malformed tokens never throw, just return null', () => {
    const { store } = freshStore()
    for (const bad of ['', 'nope', 'anima-dev:', 'anima-dev:onlyid', 'anima-dev:.secret']) {
      expect(store.verify(bad, { sandboxId: SANDBOX, operator: OP })).toBeNull()
    }
  })

  test('list never leaks the secret hash and marks expired', () => {
    let clock = 1000
    const { store } = freshStore(() => clock)
    store.mint({ ...baseMint, deviceId: 'dev-live', expiresAt: 5000 })
    store.mint({ ...baseMint, deviceId: 'dev-gone', expiresAt: 1500 })
    clock = 2000
    const listing = store.list()
    expect(listing.length).toBe(2)
    for (const d of listing) {
      expect(d).not.toHaveProperty('secretHash')
      expect(typeof d.expired).toBe('boolean')
    }
    expect(listing.find(d => d.deviceId === 'dev-gone')?.expired).toBe(true)
    expect(listing.find(d => d.deviceId === 'dev-live')?.expired).toBe(false)
  })

  test('records survive a reload (new store at the same path)', () => {
    const { store, path } = freshStore()
    const { token } = store.mint(baseMint)
    const reopened = new WebSessionStore({ path })
    expect(reopened.verify(token, { sandboxId: SANDBOX, operator: OP })).not.toBeNull()
  })

  test('verify is bound to the operator (iNFT-transfer guard)', () => {
    const { store } = freshStore()
    const { token } = store.mint(baseMint) // minted under operator '0xabc'
    // a different current operator (post-transfer) must NOT accept the old token
    expect(store.verify(token, { sandboxId: SANDBOX, operator: '0xdEf' })).toBeNull()
    // case-insensitive match for the rightful operator
    expect(store.verify(token, { sandboxId: SANDBOX, operator: '0xABC' })).not.toBeNull()
  })

  test('markGrantConsumed rejects a replayed signature within the window', () => {
    let clock = 1000
    const { store } = freshStore(() => clock)
    expect(store.markGrantConsumed('0xsig-A')).toBe(true) // first use
    expect(store.markGrantConsumed('0xsig-A')).toBe(false) // replay
    expect(store.markGrantConsumed('0xsig-B')).toBe(true) // a different sig is fine
    // after the window, the entry is pruned and the same sig is accepted again
    // (by then verifySessionGrantSig rejects it as ts-stale anyway)
    clock = 1000 + 7 * 60 * 1000
    expect(store.markGrantConsumed('0xsig-A')).toBe(true)
  })
})
