// Plaintext secrets the operator hands off to the harness alongside the
// agent privkey. Shipped via a second ECIES envelope sealed to the same
// bootstrap pubkey as the privkey envelope; harness verifies the operator's
// signature covers both before decrypting.
//
// Phase 12: telegram bot token + allowlist + pairing-approved users. Future
// platforms will extend the same shape (discord, slack, etc.).

import { z } from 'zod'

export const TelegramSecretsSchema = z.object({
  botToken: z.string().min(20),
  allowedUserIds: z.array(z.number().int().nonnegative()),
  pairingApproved: z.array(z.number().int().nonnegative()).optional(),
})

/**
 * Web-app gateway config. The webapp plugin is a dumb reverse-tunnel client:
 * it dials OUT to the relay at `relayUrl` (presenting `relayToken`), registers
 * under `agentId` (a SECRET routing slug — not the public tokenId — so SSE
 * reads are gated by knowing it), and forwards browser requests to the local
 * gateway. No keys live here; the operator's EIP-191 signature at the gateway
 * remains the write-auth boundary.
 */
export const WebappSecretsSchema = z.object({
  relayUrl: z.string().min(1),
  relayToken: z.string().min(1),
  agentId: z.string().min(1),
  /**
   * v0.26 per-agent relay link secret. When present, the daemon presents an
   * HMAC of the agentId on connect (anti-squatting) instead of the raw token.
   * (SSE read-auth uses a separate ANIMA_WEBAPP_READ_SECRET env consumed by the
   * gateway server at boot, not this envelope, since the server is constructed
   * before provision.)
   */
  relaySecret: z.string().min(1).optional(),
})

export const GatewaySecretsSchema = z.object({
  telegram: TelegramSecretsSchema.optional(),
  webapp: WebappSecretsSchema.optional(),
  /**
   * v0.23.0: operator-derived AES key for the PROFILE iNFT slot (scope
   * `anima-profile-v1`). 32-byte hex prefixed with 0x. Without this key the
   * daemon can boot but profile slot stays in `no-profile-key` skipped state
   * until the operator runs `anima profile init` (sandbox) or unlocks via
   * the chat UI (local). The key is HKDF-derived on the operator host from
   * a one-shot EIP-712 signature, NEVER from the agent privkey.
   */
  profileScopeKeyHex: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'profileScopeKeyHex must be 0x-prefixed 32-byte hex')
    .optional(),
})

export type TelegramSecrets = z.infer<typeof TelegramSecretsSchema>
export type WebappSecrets = z.infer<typeof WebappSecretsSchema>
export type GatewaySecrets = z.infer<typeof GatewaySecretsSchema>

export function parseGatewaySecrets(json: string): GatewaySecrets {
  return GatewaySecretsSchema.parse(JSON.parse(json))
}
