// Slug resolution for the web-gateway connection handshake. Lives OUTSIDE
// route.ts because Next.js route files may only export route handlers
// (GET/POST/…) + reserved config — exporting a helper from a route module fails
// `next build` ("not a valid Route export field"). Kept testable in isolation.

export function resolveSlug(tokenId: string): string | null {
  // Per-agent slug map, e.g. ANIMA_WEBAPP_SLUGS={"16":"slug-abc","17":"slug-xyz"}
  const raw = process.env.ANIMA_WEBAPP_SLUGS
  if (raw) {
    try {
      const map = JSON.parse(raw) as Record<string, string>
      if (map[tokenId]) return map[tokenId]
    } catch {
      /* fall through to default */
    }
  }
  // Single-agent fallback: the default slug is honored ONLY for its own token.
  // Without this binding, a verified owner of ANY unrelated iNFT would pass the
  // ownerOf gate for their token and be handed a DIFFERENT agent's slug.
  const defaultSlug = process.env.ANIMA_WEBAPP_DEFAULT_SLUG
  const defaultToken = process.env.ANIMA_WEBAPP_DEFAULT_TOKEN_ID
  if (defaultSlug && defaultToken && defaultToken === tokenId) return defaultSlug
  return null
}
