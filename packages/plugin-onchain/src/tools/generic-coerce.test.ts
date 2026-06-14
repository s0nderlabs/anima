/**
 * Tests for `coerceArg` — the pure arg-coercion that feeds `chain.read` /
 * `chain.write` calldata encoding. A wrong coercion produces wrong calldata,
 * which on a write is the fund-loss / wrong-state-change class. The function
 * turns LLM-friendly decimal strings + JS numbers into bigint so viem's
 * encoder gets the integer types it expects, while leaving addresses, hex,
 * bools, and booleans untouched.
 */

import { describe, expect, test } from 'bun:test'
import { coerceArg } from './generic'

describe('coerceArg — integer string coercion', () => {
  test('plain decimal integer string → bigint', () => {
    expect(coerceArg('12345')).toBe(12345n)
  })

  test('zero string → 0n', () => {
    expect(coerceArg('0')).toBe(0n)
  })

  test('negative integer string → negative bigint (int256 args)', () => {
    expect(coerceArg('-1')).toBe(-1n)
  })

  test('uint256 max-ish 78-digit string survives without precision loss', () => {
    const big = '115792089237316195423570985008687907853269984665640564039457584007913129639935'
    expect(coerceArg(big)).toBe(BigInt(big))
  })

  test('typical 1e18 wei string → exact bigint', () => {
    expect(coerceArg('1000000000000000000')).toBe(10n ** 18n)
  })
})

describe('coerceArg — hex strings stay verbatim (addresses, bytes, hex amounts)', () => {
  test('checksummed 0x address is NOT coerced (kept as string)', () => {
    const addr = '0xC635e6Eb223aE14143E23cEEa9440bC773dc87Ec'
    expect(coerceArg(addr)).toBe(addr)
  })

  test('lowercase 0x address kept verbatim (no checksum mutation here)', () => {
    const addr = '0xc635e6eb223ae14143e23ceea9440bc773dc87ec'
    expect(coerceArg(addr)).toBe(addr)
  })

  test('0x-prefixed hex amount kept as string (not parsed to bigint)', () => {
    // FINDING-adjacent: only /^-?\d+$/ non-0x strings coerce. "0x..." contains
    // a-f so the regex fails AND the explicit !startsWith('0x') guard applies.
    const hex = '0xde0b6b3a7640000'
    expect(coerceArg(hex)).toBe(hex)
  })

  test('0x-prefixed all-digit hex (e.g. "0x10") stays a string', () => {
    // "0x10" is all-digits after the prefix but the !startsWith('0x') guard
    // keeps it a string so viem treats it as bytes/hex, not the integer 10.
    expect(coerceArg('0x10')).toBe('0x10')
  })

  test('bytes32 hex blob kept verbatim', () => {
    const b32 = `0x${'ab'.repeat(32)}`
    expect(coerceArg(b32)).toBe(b32)
  })
})

describe('coerceArg — non-numeric strings pass through', () => {
  test('decimal-with-dot string is NOT coerced (regex requires pure integer)', () => {
    // "1.5" fails /^-?\d+$/, so it stays a string. Callers must pass already-
    // scaled integer wei for uint args; coerceArg does NOT do decimal→wei.
    expect(coerceArg('1.5')).toBe('1.5')
  })

  test('alphanumeric string passes through', () => {
    expect(coerceArg('hello')).toBe('hello')
  })

  test('empty string passes through', () => {
    expect(coerceArg('')).toBe('')
  })

  test('string with leading/trailing space is NOT coerced (regex anchors)', () => {
    expect(coerceArg(' 123 ')).toBe(' 123 ')
  })

  test('numeric string with embedded comma passes through', () => {
    expect(coerceArg('1,000')).toBe('1,000')
  })
})

describe('coerceArg — JS number coercion', () => {
  test('JS number → bigint', () => {
    expect(coerceArg(42)).toBe(42n)
  })

  test('JS number 0 → 0n', () => {
    expect(coerceArg(0)).toBe(0n)
  })

  test('negative JS number → negative bigint', () => {
    expect(coerceArg(-7)).toBe(-7n)
  })

  test('FINDING: non-integer JS number throws (BigInt rejects fractional)', () => {
    // FINDING: coerceArg(1.5) calls BigInt(1.5) which throws RangeError.
    // input: 1.5 (number) | expected: graceful handling | actual: throws.
    // Why it matters: if the LLM ever emits a fractional JSON number for a
    // uint arg, chain.read/write reject loudly (caught by handler try/catch)
    // rather than silently truncating. Loud failure is the safe behavior here,
    // but it means numeric args MUST be integers. Asserting the real behavior.
    expect(() => coerceArg(1.5)).toThrow()
  })

  test('FINDING: large unsafe JS number coerces imprecisely (use strings for big ints)', () => {
    // FINDING: coerceArg(1e21) → BigInt(1e21) = 1000000000000000000000n only by
    // luck of the float; numbers above Number.MAX_SAFE_INTEGER lose precision
    // BEFORE coerceArg sees them. input: 9007199254740993 (number, MAX_SAFE+2)
    // expected: 9007199254740993n | actual: 9007199254740992n (float-rounded).
    // Why it matters: callers must pass big amounts as STRINGS, never JS
    // numbers. This asserts the documented-but-sharp edge so a regression that
    // silently changes coercion is caught.
    const unsafe = Number.MAX_SAFE_INTEGER + 2 // 9007199254740993, rounds to ...992
    expect(coerceArg(unsafe)).toBe(BigInt(Number.MAX_SAFE_INTEGER + 1)) // 9007199254740992n
  })
})

describe('coerceArg — arrays recurse element-wise', () => {
  test('flat array of int strings → array of bigints', () => {
    expect(coerceArg(['1', '2', '3'])).toEqual([1n, 2n, 3n])
  })

  test('mixed array: address stays string, amount becomes bigint', () => {
    const addr = '0xC635e6Eb223aE14143E23cEEa9440bC773dc87Ec'
    expect(coerceArg([addr, '1000'])).toEqual([addr, 1000n])
  })

  test('nested arrays recurse', () => {
    expect(coerceArg([['1', '2'], ['3']])).toEqual([[1n, 2n], [3n]])
  })

  test('empty array stays empty array', () => {
    expect(coerceArg([])).toEqual([])
  })
})

describe('coerceArg — other types pass through unchanged', () => {
  test('boolean true passes through', () => {
    expect(coerceArg(true)).toBe(true)
  })

  test('boolean false passes through', () => {
    expect(coerceArg(false)).toBe(false)
  })

  test('null passes through', () => {
    expect(coerceArg(null)).toBe(null)
  })

  test('plain object passes through untouched (struct args)', () => {
    const obj = { a: 1, b: '0xabc' }
    expect(coerceArg(obj)).toBe(obj)
  })
})
