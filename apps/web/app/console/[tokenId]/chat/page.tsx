'use client'

import { ConsoleChatShell } from '@/components/console/ConsoleChatShell'
import { useAgentContext } from '@/components/console/agent-context'

// Live chat with the agent over the web gateway, rendered as the full-bleed
// chat-first console shell (agent rail + per-agent session strip + chat). Does
// NOT require a keystore unlock — chat talks to the live daemon (which holds the
// agent key) via wallet-signed messages. Auth is the SIWE session (gated by the
// parent layout) + the per-message EIP-191 signature + the server-side ownerOf
// gate in the connection route.
export default function ChatTab() {
  const ctx = useAgentContext()
  return <ConsoleChatShell tokenId={ctx.tokenId} />
}
