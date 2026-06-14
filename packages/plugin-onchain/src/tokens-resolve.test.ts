/**
 * Supplementary pure-function tests for tokens.ts that the existing
 * tokens.test.ts does NOT cover: token-cache corruption / version-guard
 * handling, address-shape edge cases in lookupFromList (wrong length, mixed
 * case), native-token-info immutability, and isNativeToken whitespace.
 *
 * Token resolution is fund-adjacent: resolving the wrong address (or silently
 * failing to surface a known token) feeds a bad `to`/decimals into transfers
 * and swaps. These guard the resolver's defensive paths.
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNativeToken, loadTokenCache, lookupFromList, nativeTokenInfo } from './tokens'

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'anima-tokens-resolve-test-'))
}

const emptyCache = { version: 1 as const, byAddress: {} }

describe('loadTokenCache — defensive parsing', () => {
  test('missing file returns empty v1 cache', () => {
    const c = loadTokenCache(freshDir())
    expect(c.version).toBe(1)
    expect(c.byAddress).toEqual({})
  })

  test('corrupt JSON falls back to empty cache (no throw)', () => {
    const dir = freshDir()
    const c = loadTokenCacheSafely(dir, '{not valid json')
    expect(c.byAddress).toEqual({})
  })

  test('wrong version number is rejected → empty cache', () => {
    const dir = freshDir()
    const c = loadTokenCacheSafely(dir, JSON.stringify({ version: 2, byAddress: { x: {} } }))
    expect(c.byAddress).toEqual({})
  })

  test('missing byAddress field is rejected → empty cache', () => {
    const dir = freshDir()
    const c = loadTokenCacheSafely(dir, JSON.stringify({ version: 1 }))
    expect(c.byAddress).toEqual({})
  })

  test('well-formed v1 cache loads its entries', () => {
    const dir = freshDir()
    const payload = JSON.stringify({
      version: 1,
      byAddress: {
        '0xabc': { address: '0xabc', symbol: 'X', decimals: 18, source: 'cache' },
      },
    })
    const c = loadTokenCacheSafely(dir, payload)
    expect(c.byAddress['0xabc']?.symbol).toBe('X')
  })
})

// Helper that writes the cache file after ensuring onchain/ exists, then loads.
function loadTokenCacheSafely(dir: string, content: string) {
  mkdirSync(join(dir, 'onchain'), { recursive: true })
  writeFileSync(join(dir, 'onchain', 'tokens-cache.json'), content)
  return loadTokenCache(dir)
}

describe('lookupFromList — address-shape edge cases', () => {
  test('0x string of wrong length (not 42) is NOT treated as address → symbol path', () => {
    // "0x1234" length 6 fails the `length === 42` address guard, so it falls
    // through to symbol matching (upper-cased) and finds nothing → null.
    expect(lookupFromList('0x1234', emptyCache)).toBeNull()
  })

  test('42-char uppercase-hex address matches list case-insensitively', () => {
    const upper = '0x1F3AA82227281CA364BFB3D253B0F1AF1DA6473E'
    const t = lookupFromList(upper, emptyCache)
    expect(t?.symbol).toBe('USDCe')
  })

  test('address with surrounding whitespace is trimmed before match', () => {
    const t = lookupFromList('  0x1f3aa82227281ca364bfb3d253b0f1af1da6473e  ', emptyCache)
    expect(t?.symbol).toBe('USDCe')
  })

  test('unknown 42-char address returns null (no on-chain fallback in this pure fn)', () => {
    const t = lookupFromList(`0x${'1'.repeat(40)}`, emptyCache)
    expect(t).toBeNull()
  })

  test('cache address entry returned even with mixed-case input key', () => {
    const cache = {
      version: 1 as const,
      byAddress: {
        '0xabcdef1234567890abcdef1234567890abcdef12': {
          address: '0xabcdef1234567890abcdef1234567890abcdef12' as `0x${string}`,
          symbol: 'MIX',
          name: 'Mixed',
          decimals: 12,
          source: 'cache' as const,
        },
      },
    }
    // Input upper-cased; lookup lowercases before keying the cache map.
    const t = lookupFromList('0xABCDEF1234567890ABCDEF1234567890ABCDEF12', cache)
    expect(t?.symbol).toBe('MIX')
    expect(t?.decimals).toBe(12)
  })
})

describe('lookupFromList — symbol path precedence', () => {
  test('symbol match is case-insensitive (lower input, list entry preserved)', () => {
    const t = lookupFromList('usdce', emptyCache)
    expect(t?.symbol).toBe('USDCe')
    expect(t?.decimals).toBe(6)
  })

  test('cache symbol entry wins over vendored list for same symbol', () => {
    const cache = {
      version: 1 as const,
      byAddress: {
        '0xfeed000000000000000000000000000000000001': {
          address: '0xfeed000000000000000000000000000000000001' as `0x${string}`,
          symbol: 'USDCe',
          name: 'Shadow USDCe',
          decimals: 8, // deliberately different from the list's 6
          source: 'cache' as const,
        },
      },
    }
    const t = lookupFromList('USDCe', cache)
    expect(t?.decimals).toBe(8)
    expect(t?.source).toBe('cache')
  })
})

describe('isNativeToken — whitespace + alias robustness', () => {
  test('alias with surrounding whitespace still matches (trimmed)', () => {
    expect(isNativeToken('  0G  ')).toBe(true)
    expect(isNativeToken(' native ')).toBe(true)
  })

  test('empty string is treated as native (omitted-token default)', () => {
    expect(isNativeToken('')).toBe(true)
  })

  test('FINDING: NATIVE_ALIASES is case-sensitive — "Native"/"NATIVE" are NOT native', () => {
    // FINDING: isNativeToken trims but does NOT lowercase; the alias set only
    // holds {0G, OG, native, 0g, og}. input: "Native" | expected (arguably):
    // true | actual: false. Also "0G "→true but "Og"→false.
    // Why it matters: if the brain types "NATIVE" or "Native" for a transfer,
    // it falls into the ERC-20 resolution path (resolveToken) instead of the
    // native path, and likely errors as an unknown token rather than sending
    // native 0G. Pinning the real behavior so a casing change is a deliberate
    // decision, not a silent regression.
    expect(isNativeToken('Native')).toBe(false)
    expect(isNativeToken('NATIVE')).toBe(false)
    expect(isNativeToken('Og')).toBe(false)
  })
})

describe('nativeTokenInfo — immutable 18-decimal 0G stub', () => {
  test('returns a fresh object each call (mutation isolation)', () => {
    const a = nativeTokenInfo()
    const b = nativeTokenInfo()
    expect(a).not.toBe(b) // distinct references
    a.symbol = 'HACKED'
    expect(b.symbol).toBe('0G') // mutating one does not leak into the next
  })

  test('zero address + 18 decimals + native source', () => {
    const t = nativeTokenInfo()
    expect(t.address).toBe('0x0000000000000000000000000000000000000000')
    expect(t.decimals).toBe(18)
    expect(t.source).toBe('native')
  })
})
