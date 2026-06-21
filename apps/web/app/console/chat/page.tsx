'use client'

// Agent-agnostic chat entry. Lands the operator straight in the chat surface
// without first picking an agent from the console grid — they switch agents
// inline from the chat rail. Returning operators (a remembered last agent)
// redirect immediately; the per-agent layout's SIWE + ownerOf gate then runs,
// so a stale/transferred agent simply bounces back to /console. First-timers
// wait for the owned-agent scan, then land on their first agent.

import { useSiwe } from '@/components/SiweContext'
import { ConnectGate } from '@/components/console/ConnectGate'
import { useOwnedAgents } from '@/components/console/use-owned-agents'
import { readLastAgent } from '@/lib/last-agent'
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'

const WRAP = 'mx-auto w-full max-w-[var(--container-wrap)] px-6 pb-32 pt-28 sm:px-8 sm:pt-32'

export default function ConsoleChatResolver() {
  const siwe = useSiwe()
  const router = useRouter()
  const { agents, ready, error } = useOwnedAgents()

  useEffect(() => {
    if (siwe.status !== 'authenticated') return
    if (error) return // render surfaces the chain-read error; don't redirect
    // Wait for the owned scan to SETTLE. `ready` (not `!loading`) is required:
    // the hook's initial 'idle' state reports loading=false with an empty list,
    // so redirecting on emptiness before `ready` bounces straight back home.
    if (!ready) return

    if (agents.length === 0) {
      router.replace('/console')
      return
    }

    // Prefer the remembered agent IF still owned, else the first owned agent.
    const last = readLastAgent()
    const remembered =
      last !== null ? agents.find(a => a.tokenId === last)?.tokenId : undefined
    const target = remembered ?? agents[0].tokenId
    router.replace(`/console/${target.toString()}/chat`)
  }, [siwe.status, ready, error, agents, router])

  if (siwe.status === 'loading') {
    // Hold layout while /api/auth/me resolves so the gate doesn't flash.
    return <div className="min-h-[60vh]" aria-hidden />
  }

  if (siwe.status !== 'authenticated') {
    return (
      <div className={WRAP}>
        <div className="grid min-h-[60vh] place-items-center">
          <ConnectGate />
        </div>
      </div>
    )
  }

  return (
    <div className={WRAP}>
      <p className="text-[14px] leading-[1.55] text-[var(--color-ink-2)]">
        {error ? `Could not read agents from chain. ${error}` : 'Opening chat…'}
      </p>
    </div>
  )
}
