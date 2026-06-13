'use client'

import { useAgentContext } from '@/components/console/agent-context'
import { ChatPanel } from '@/components/console/chat/ChatPanel'

// Live chat with the agent over the web gateway. Unlike the activity/memory
// tabs, this does NOT require a keystore unlock — chat talks to the live daemon
// (which holds the agent key) via wallet-signed messages, decrypting nothing
// locally. Auth is the SIWE session + the per-message EIP-191 signature.
export default function ChatTab() {
  const ctx = useAgentContext()
  return <ChatPanel tokenId={ctx.tokenId} />
}
