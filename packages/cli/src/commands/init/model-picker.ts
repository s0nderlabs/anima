import { cancel, isCancel, select, spinner } from '@clack/prompts'
import {
  type AnimaConfig,
  type AnimaNetwork,
  DEFAULT_ROUTER_BASE_URL,
  NETWORK_RPC,
  OGComputeBrain,
  listRouterModels,
} from '@s0nderlabs/anima-core'
import { formatEther } from 'viem'
import { shortAddr } from '../../util/format'
import { withSilencedConsole } from '../../util/silence-console'

/**
 * Build the persisted `brain` config block from a model pick. The SINGLE
 * source of truth shared by `anima init` and `anima model` so both write an
 * identical block — and so the Router-vs-Direct shape is unit-testable without
 * running the interactive wizard. Direct emits `{provider, model}` (byte-
 * identical to pre-v2 configs); Router adds `providerKind:'router'` + a
 * `router` block (never the sk- secret) and leaves `provider` null.
 */
export function buildBrainConfig(pick: ModelPick | null | undefined): AnimaConfig['brain'] {
  if (pick?.providerKind === 'router') {
    return {
      provider: null,
      model: pick.model ?? null,
      providerKind: 'router',
      router: { baseUrl: pick.routerBaseUrl ?? undefined },
    }
  }
  return {
    provider: pick?.provider ?? null,
    model: pick?.model ?? null,
  }
}

export interface ModelPick {
  /** Which inference door. `'direct'` = serving-broker, `'router'` = 0G Router. */
  providerKind: 'direct' | 'router'
  /** Provider EOA (Direct only); `null` for Router (model is the selector). */
  provider: string | null
  model: string | null
  inputPricePerTokenWei: bigint
  outputPricePerTokenWei: bigint
  /** Router base URL when providerKind === 'router'. */
  routerBaseUrl?: string
}

/**
 * Prompt for a brain backend (Direct vs Router), then the model within it.
 * Direct is the default (the sovereign serving-broker path that has shipped
 * since v0.1). Router is opt-in: OpenAI-compatible, prepaid Payment Layer
 * credit (NON-refundable), agent self-mints keys via headless SIWE.
 *
 * Returns `null` if the user cancels, catalog fetch fails, or the list is
 * empty. Caller treats `null` as "don't block init."
 */
export async function pickBrainModel(opts: {
  network: AnimaNetwork
}): Promise<ModelPick | null> {
  const backend = await select({
    message: 'Pick a brain backend',
    options: [
      {
        value: 'direct',
        label: 'Direct (0G serving-broker)',
        hint: 'wallet signs each request, drainable on-chain ledger — the default sovereign path',
      },
      {
        value: 'router',
        label: 'Router (0G Private Computer)',
        hint: 'OpenAI-compatible, prepaid credit (NON-refundable); e.g. MiniMax-M3',
      },
    ],
    initialValue: 'direct',
  })
  if (isCancel(backend)) {
    cancel('Aborted.')
    return null
  }
  return backend === 'router' ? pickRouterModel() : pickDirectModel(opts)
}

/** Direct path: pick a provider from the live 0G Compute serving-broker catalog. */
async function pickDirectModel(opts: { network: AnimaNetwork }): Promise<ModelPick | null> {
  const s = spinner()
  s.start('Fetching live 0G Compute catalog')
  type Svc = {
    provider: string
    model?: string
    serviceType?: string
    inputPrice?: string | bigint
    outputPrice?: string | bigint
  }
  let services: Svc[] = []
  try {
    // Throwaway key — listService is a read; no funds consumed.
    const throwawayKey = `0x${'1'.repeat(64)}`
    services = (await withSilencedConsole(() =>
      OGComputeBrain.listServicesFor({
        privkeyHex: throwawayKey as `0x${string}`,
        rpcUrl: NETWORK_RPC[opts.network],
      }),
    )) as unknown as Svc[]
    s.stop(`Fetched ${services.length} providers`)
  } catch (e) {
    s.stop(`Catalog fetch failed: ${(e as Error).message.slice(0, 120)}`)
    return null
  }
  if (services.length === 0) return null

  const picked = await select({
    message: 'Pick a brain (model)',
    options: services.map(svc => {
      const input = svc.inputPrice ? BigInt(svc.inputPrice) : 0n
      const output = svc.outputPrice ? BigInt(svc.outputPrice) : 0n
      const priceLine =
        input > 0n || output > 0n
          ? `in ${formatEther(input)}/tok · out ${formatEther(output)}/tok`
          : undefined
      return {
        value: svc.provider,
        label: `${svc.model ?? 'unknown'}  ${svc.serviceType ? `[${svc.serviceType}]` : ''}  ${shortAddr(svc.provider)}`,
        hint: priceLine,
      }
    }),
  })
  if (isCancel(picked) || typeof picked !== 'string') {
    cancel('Aborted.')
    return null
  }
  const svc = services.find(s => s.provider === picked)
  if (!svc) return null

  return {
    providerKind: 'direct',
    provider: picked,
    model: svc.model ?? null,
    inputPricePerTokenWei: svc.inputPrice ? BigInt(svc.inputPrice) : 0n,
    outputPricePerTokenWei: svc.outputPrice ? BigInt(svc.outputPrice) : 0n,
  }
}

/** Router path: pick a model id from the public Router catalog (`/v1/models`, no auth). */
async function pickRouterModel(): Promise<ModelPick | null> {
  const s = spinner()
  s.start('Fetching 0G Router model catalog')
  let models: string[] = []
  try {
    models = await listRouterModels(DEFAULT_ROUTER_BASE_URL)
    s.stop(`Fetched ${models.length} Router models`)
  } catch (e) {
    s.stop(`Router catalog fetch failed: ${(e as Error).message.slice(0, 120)}`)
    return null
  }
  if (models.length === 0) return null

  const picked = await select({
    message: 'Pick a Router model',
    options: models.map(id => ({ value: id, label: id })),
  })
  if (isCancel(picked) || typeof picked !== 'string') {
    cancel('Aborted.')
    return null
  }

  return {
    providerKind: 'router',
    provider: null,
    model: picked,
    inputPricePerTokenWei: 0n,
    outputPricePerTokenWei: 0n,
    routerBaseUrl: DEFAULT_ROUTER_BASE_URL,
  }
}
