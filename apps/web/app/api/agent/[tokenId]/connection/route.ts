// GET /api/agent/[tokenId]/connection
//
// The server-side ownerOf gate + the web-gateway connection handshake. Only the
// verified owner of tokenId learns how to reach the agent: the relay's public
// base URL + the agent's SECRET routing slug. The browser then talks to the
// relay directly (reach-from-anywhere); writes are additionally protected by
// the operator's EIP-191 signature at the daemon, and SSE reads are gated by
// the secrecy of this slug (never the public tokenId).

import { mintReadToken } from '@/lib/gateway/read-token'
import { authorizeAgent } from '@/lib/siwe/authorize'
import type { NextRequest } from 'next/server'
import { resolveSlug } from './slug'

export const runtime = 'nodejs'

// v0.26 SSE read-auth. The read token is minted here ONLY for the verified owner
// (after the ownerOf gate), so a leaked slug alone can no longer tail an agent's
// event stream. Omitted entirely when ANIMA_WEBAPP_READ_SECRET is unset → the
// daemon falls back to slug-secrecy (zero regression). The mint stays
// byte-identical to the gateway via the shared read-token module.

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

  const readSecret = process.env.ANIMA_WEBAPP_READ_SECRET?.trim()
  const readToken = readSecret ? mintReadToken(readSecret) : undefined

  return Response.json({
    relayUrl: relayUrl.replace(/\/$/, ''),
    agentId: slug,
    operator: auth.operator,
    ...(readToken ? { readToken } : {}),
  })
}
