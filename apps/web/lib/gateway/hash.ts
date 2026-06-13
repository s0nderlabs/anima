// Browser-side copies of the gateway's EIP-191 signing digests. These MUST stay
// byte-identical to packages/gateway/src/auth.ts (chatMessageHash /
// approvalResponseHash) — the daemon recovers the operator address from a
// personal_sign over the raw 32-byte hash and a mismatch yields a silent 401
// 'sig-mismatch'. Same field order, same uint64-via-BigInt ts, strict
// encodeAbiParameters (NOT encodePacked), keccak256.

import { type Hex, encodeAbiParameters, keccak256 } from 'viem'

export function chatMessageHash(message: string, ts: number, sandboxId: string): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'string', name: 'message' },
        { type: 'uint64', name: 'ts' },
        { type: 'string', name: 'sandboxId' },
      ],
      [message, BigInt(ts), sandboxId],
    ),
  )
}

// Mirrors the gateway's adminTickHash({ action: 'sync', ts, sandboxId }) — the
// daemon verifies /sync over the web tunnel with verifyAdminTickSig(action:'sync').
export function syncRequestHash(ts: number, sandboxId: string): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'string', name: 'action' },
        { type: 'uint64', name: 'ts' },
        { type: 'string', name: 'sandboxId' },
      ],
      ['sync', BigInt(ts), sandboxId],
    ),
  )
}

export type ApprovalDecision = 'allow' | 'allow-session' | 'deny'

export function approvalResponseHash(opts: {
  approvalId: string
  decision: ApprovalDecision
  ts: number
  sandboxId: string
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'string', name: 'approvalId' },
        { type: 'string', name: 'decision' },
        { type: 'uint64', name: 'ts' },
        { type: 'string', name: 'sandboxId' },
      ],
      [opts.approvalId, opts.decision, BigInt(opts.ts), opts.sandboxId],
    ),
  )
}
