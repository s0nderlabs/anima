/**
 * Local persistence for the 0G Router credentials (the inference `sk-` + its
 * management `mk-`), encrypted via the operator's sign-derived AEAD key under
 * scope `OPERATOR_BLOB_SCOPES.ROUTER`. Mirrors `telegram-secrets.ts`.
 *
 * On-disk file: `~/.anima/agents/<id>/router-secrets.encrypted`
 *
 * These keys are REGENERABLE: they are minted from the agent privkey via
 * headless SIWE, so the cache is purely a cold-start optimization (skip the
 * SIWE handshake on restart). It is NOT sealed into the keystore blob (that is
 * the raw privkey) and NOT anchored on-chain (no spare iNFT slot), so it never
 * leaks via an iNFT transfer; a new operator simply re-mints from the privkey.
 *
 * Plaintext shape inside the blob:
 *   { sk: string, mk?: string, mintedAt?: number }
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  type AnimaNetwork,
  NETWORK_CHAIN_ID,
  OPERATOR_BLOB_SCOPES,
  type OperatorEncryptedBlob,
  type OperatorSigner,
  agentPaths,
  decodeOperatorBlobBytes,
  decryptOperatorBlob,
  encodeOperatorBlobBytes,
  encryptOperatorBlob,
  headlessMint,
} from '@s0nderlabs/anima-core'
import type { Address, Hex } from 'viem'

export interface RouterSecretsPlaintext {
  /** Inference key (`sk-...`) used as the completion Bearer. */
  sk: string
  /** Management key (`mk-...`) to rotate sk- without a fresh SIWE. */
  mk?: string
  /** Wall-clock ms when minted (for future TTL/rotation). */
  mintedAt?: number
}

export function routerSecretsPath(agentId: string): string {
  return join(agentPaths.agent(agentId).dir, 'router-secrets.encrypted')
}

export function routerSecretsExist(agentId: string): boolean {
  return existsSync(routerSecretsPath(agentId))
}

export async function loadRouterSecrets(opts: {
  signer: OperatorSigner
  agentAddress: Address
  agentId: string
}): Promise<RouterSecretsPlaintext | null> {
  const path = routerSecretsPath(opts.agentId)
  if (!existsSync(path)) return null
  const fileBytes = await readFile(path)
  const blob: OperatorEncryptedBlob = decodeOperatorBlobBytes(new Uint8Array(fileBytes))
  const ptBytes = await decryptOperatorBlob({
    signer: opts.signer,
    scope: OPERATOR_BLOB_SCOPES.ROUTER,
    agentAddress: opts.agentAddress,
    blob,
  })
  const parsed = JSON.parse(new TextDecoder().decode(ptBytes)) as RouterSecretsPlaintext
  if (typeof parsed.sk !== 'string' || parsed.sk.length === 0) {
    throw new Error('router-secrets: malformed plaintext (missing sk)')
  }
  return parsed
}

export async function saveRouterSecrets(opts: {
  signer: OperatorSigner
  agentAddress: Address
  agentId: string
  plaintext: RouterSecretsPlaintext
  precomputedKey?: Buffer
}): Promise<void> {
  const path = routerSecretsPath(opts.agentId)
  await mkdir(dirname(path), { recursive: true })
  const ptBytes = new TextEncoder().encode(JSON.stringify(opts.plaintext))
  const blob = await encryptOperatorBlob({
    signer: opts.signer,
    scope: OPERATOR_BLOB_SCOPES.ROUTER,
    agentAddress: opts.agentAddress,
    plaintext: ptBytes,
    precomputedKey: opts.precomputedKey,
  })
  await writeFile(path, encodeOperatorBlobBytes(blob))
}

export async function removeRouterSecrets(agentId: string): Promise<boolean> {
  const path = routerSecretsPath(agentId)
  if (!existsSync(path)) return false
  await rm(path, { force: true })
  return true
}

/**
 * Resolve a usable `sk-` for a Router agent: return the disk-sealed cache if
 * present, else mint a fresh one via headless SIWE and seal it for next time.
 * Returns `undefined` on mint failure (offline / rate-limited) so the caller's
 * RouterTransport can fall back to its own lazy mint and surface the real error
 * at infer time. Errors reading/sealing the cache are non-fatal (best-effort).
 */
export async function resolveRouterApiKey(opts: {
  signer: OperatorSigner
  agentAddress: Address
  agentId: string
  network: AnimaNetwork
  privkeyHex: Hex
  baseUrl?: string
  keyName?: string
}): Promise<string | undefined> {
  try {
    const cached = await loadRouterSecrets(opts)
    if (cached?.sk) return cached.sk
  } catch {
    // Stale/corrupt cache — fall through and re-mint.
  }
  try {
    const minted = await headlessMint({
      baseUrl: opts.baseUrl,
      privkeyHex: opts.privkeyHex,
      chainId: NETWORK_CHAIN_ID[opts.network],
      keyName: opts.keyName,
    })
    try {
      await saveRouterSecrets({
        signer: opts.signer,
        agentAddress: opts.agentAddress,
        agentId: opts.agentId,
        plaintext: { sk: minted.sk, mk: minted.mk },
      })
    } catch {
      // Sealing the cache is best-effort; the sk- is still usable this run.
    }
    return minted.sk
  } catch {
    return undefined
  }
}
