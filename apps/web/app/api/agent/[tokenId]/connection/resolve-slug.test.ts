// Tests for resolveSlug — the slug-binding logic of the connection route. The
// documented cross-agent leak: a verified owner of token A must NOT be handed
// token B's default slug. The single-agent fallback honors ANIMA_WEBAPP_DEFAULT_SLUG
// ONLY when ANIMA_WEBAPP_DEFAULT_TOKEN_ID equals the requested token. This test
// asserts that binding without any chain or session (resolveSlug is pure over
// process.env).

import { test, expect, mock, beforeEach } from 'bun:test'

// The route imports @/lib/siwe/authorize -> ./session -> 'server-only'.
mock.module('server-only', () => ({}))

const { resolveSlug } = await import('./slug')

// Snapshot + restore the three env vars resolveSlug reads.
const ENV_KEYS = [
  'ANIMA_WEBAPP_SLUGS',
  'ANIMA_WEBAPP_DEFAULT_SLUG',
  'ANIMA_WEBAPP_DEFAULT_TOKEN_ID',
] as const

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k]
})

test('per-agent slug map returns the slug bound to that exact token', () => {
  process.env.ANIMA_WEBAPP_SLUGS = JSON.stringify({ '16': 'slug-sixteen', '17': 'slug-seventeen' })
  expect(resolveSlug('16')).toBe('slug-sixteen')
  expect(resolveSlug('17')).toBe('slug-seventeen')
})

test('per-agent map does NOT leak another token\'s slug for an unmapped token', () => {
  process.env.ANIMA_WEBAPP_SLUGS = JSON.stringify({ '16': 'slug-sixteen' })
  // Token 99 is not in the map and there is no default -> no slug.
  expect(resolveSlug('99')).toBeNull()
})

test('CROSS-AGENT LEAK GUARD: default slug is honored ONLY for its own token', () => {
  // The owner of token 17 is authenticated (the ownerOf gate already passed for
  // 17), but the single-agent default belongs to token 16. resolveSlug must
  // refuse to hand token 16's slug to a request for token 17.
  process.env.ANIMA_WEBAPP_DEFAULT_SLUG = 'secret-slug-for-16'
  process.env.ANIMA_WEBAPP_DEFAULT_TOKEN_ID = '16'
  expect(resolveSlug('16')).toBe('secret-slug-for-16') // own token: allowed
  expect(resolveSlug('17')).toBeNull() // different token: blocked (no leak)
  expect(resolveSlug('1')).toBeNull()
  expect(resolveSlug('160')).toBeNull() // not a prefix/substring match either
})

test('per-agent map takes precedence over the single-agent default', () => {
  process.env.ANIMA_WEBAPP_SLUGS = JSON.stringify({ '17': 'mapped-17' })
  process.env.ANIMA_WEBAPP_DEFAULT_SLUG = 'default-16'
  process.env.ANIMA_WEBAPP_DEFAULT_TOKEN_ID = '16'
  expect(resolveSlug('17')).toBe('mapped-17')
  // 16 is not in the map, falls through to default which matches 16.
  expect(resolveSlug('16')).toBe('default-16')
})

test('malformed ANIMA_WEBAPP_SLUGS JSON falls through to default (no crash)', () => {
  process.env.ANIMA_WEBAPP_SLUGS = '{ not valid json'
  process.env.ANIMA_WEBAPP_DEFAULT_SLUG = 'default-16'
  process.env.ANIMA_WEBAPP_DEFAULT_TOKEN_ID = '16'
  expect(() => resolveSlug('16')).not.toThrow()
  expect(resolveSlug('16')).toBe('default-16')
  expect(resolveSlug('17')).toBeNull()
})

test('default slug requires BOTH default vars set', () => {
  process.env.ANIMA_WEBAPP_DEFAULT_SLUG = 'orphan-slug'
  // No DEFAULT_TOKEN_ID -> binding cannot be established -> null.
  expect(resolveSlug('16')).toBeNull()

  delete process.env.ANIMA_WEBAPP_DEFAULT_SLUG
  process.env.ANIMA_WEBAPP_DEFAULT_TOKEN_ID = '16'
  // No DEFAULT_SLUG -> null.
  expect(resolveSlug('16')).toBeNull()
})

test('no env configured at all -> null (agent-not-web-enabled)', () => {
  expect(resolveSlug('16')).toBeNull()
})

test('empty-string slug in map is falsy -> treated as not present', () => {
  // map['16'] === '' is falsy under the `if (map[tokenId])` guard, so it falls
  // through. With no default, that is null. Documents current behavior.
  process.env.ANIMA_WEBAPP_SLUGS = JSON.stringify({ '16': '' })
  expect(resolveSlug('16')).toBeNull()
})
