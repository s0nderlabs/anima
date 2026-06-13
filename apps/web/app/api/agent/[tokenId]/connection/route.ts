// GET /api/agent/[tokenId]/connection
//
// The server-side ownerOf gate + the web-gateway connection handshake. Only the
// verified owner of tokenId learns how to reach the agent: the relay's public
// base URL + the agent's SECRET routing slug. The browser then talks to the
// relay directly (reach-from-anywhere); writes are additionally protected by
// the operator's EIP-191 signature at the daemon, and SSE reads are gated by
// the secrecy of this slug (never the public tokenId).

import { authorizeAgent } from '@/lib/siwe/authorize'
import type { NextRequest } from 'next/server'

export const runtime = 'nodejs'

function resolveSlug(tokenId: string): string | null {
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

export async function GET(_req: NextRequest, ctx: { params: Promise<{ tokenId: string }> }) {
  const { tokenId: raw } = await ctx.params
  let tokenId: bigint
  try {
    tokenId = BigInt(raw)
  } catch {
    return Response.json({ error: 'bad-token-id' }, { status: 400 })
  }

  // SERVER-SIDE OWNERSHIP GATE — runs before any connection info is revealed.
  const auth = await authorizeAgent(tokenId)
  if (!auth) return Response.json({ error: 'unauthorized' }, { status: 401 })

  const relayUrl = process.env.ANIMA_WEBAPP_RELAY_URL
  if (!relayUrl) {
    return Response.json({ error: 'web-gateway-not-configured' }, { status: 503 })
  }
  const slug = resolveSlug(raw)
  if (!slug) {
    return Response.json({ error: 'agent-not-web-enabled' }, { status: 503 })
  }

  return Response.json({
    relayUrl: relayUrl.replace(/\/$/, ''),
    agentId: slug,
    operator: auth.operator,
  })
}
