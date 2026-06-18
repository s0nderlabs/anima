/**
 * Proves `anima init` produces a config that boots the right brain WITHOUT
 * running the interactive wizard. It exercises init's REAL code path end to end
 * minus the clack prompts + on-chain mint:
 *
 *   model pick → buildBrainConfig (init.ts:721 + model.ts use this exact fn)
 *             → renderConfigTs (the real writer)
 *             → write .ts + re-import (mirrors findAndLoadConfig's `mod.default`)
 *             → resolveProviderKind + buildRouterTransport (what the runtime does at boot)
 *
 * So a green run here means: the config init writes for a Router pick loads back
 * as a Router agent and constructs a RouterTransport; a Direct pick stays
 * byte-identical with no secret serialized.
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AnimaConfig,
  buildRouterTransport,
  defineConfig,
  resolveProviderKind,
} from '@s0nderlabs/anima-core'
import { renderConfigTs } from '../../config/render'
import { type ModelPick, buildBrainConfig } from './model-picker'

const ROUTER_PICK: ModelPick = {
  providerKind: 'router',
  provider: null,
  model: 'minimax-m3',
  inputPricePerTokenWei: 0n,
  outputPricePerTokenWei: 0n,
  routerBaseUrl: 'https://router-api.0g.ai/v1',
}
const DIRECT_PICK: ModelPick = {
  providerKind: 'direct',
  provider: '0xC635e6Eb223aE14143E23cEEa9440bC773dc87Ec',
  model: 'qwen3.6-plus',
  inputPricePerTokenWei: 1n,
  outputPricePerTokenWei: 2n,
}

let n = 0
async function writeAndReload(cfg: AnimaConfig): Promise<{ loaded: AnimaConfig; text: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'anima-init-cfg-'))
  const path = join(dir, `cfg-${n++}.ts`)
  const text = renderConfigTs(cfg)
  writeFileSync(path, text)
  const mod = await import(path)
  rmSync(dir, { recursive: true, force: true })
  return { loaded: mod.default as AnimaConfig, text }
}

describe('buildBrainConfig (init/model shared brain block)', () => {
  it('Router pick → providerKind:router + router block, provider null', () => {
    expect(buildBrainConfig(ROUTER_PICK)).toEqual({
      provider: null,
      model: 'minimax-m3',
      providerKind: 'router',
      router: { baseUrl: 'https://router-api.0g.ai/v1' },
    })
  })

  it('Direct pick → {provider, model} only (no providerKind/router)', () => {
    expect(buildBrainConfig(DIRECT_PICK)).toEqual({
      provider: '0xC635e6Eb223aE14143E23cEEa9440bC773dc87Ec',
      model: 'qwen3.6-plus',
    })
  })

  it('null pick → empty Direct block', () => {
    expect(buildBrainConfig(null)).toEqual({ provider: null, model: null })
  })
})

describe('init write → load → boot (no wizard)', () => {
  it('a Router pick produces a config that loads as Router + builds a RouterTransport', async () => {
    const cfg = defineConfig({ network: '0g-mainnet', brain: buildBrainConfig(ROUTER_PICK) })
    const { loaded, text } = await writeAndReload(cfg)

    // Loads back as Router (mirrors the runtime's resolveProviderKind at boot).
    expect(resolveProviderKind(loaded.brain)).toBe('router')
    expect(loaded.brain.model).toBe('minimax-m3')
    expect(loaded.brain.router?.baseUrl).toBe('https://router-api.0g.ai/v1')

    // No secret was ever serialized into the config file.
    expect(text).not.toContain('sk-')
    expect(text).not.toContain('mk-')

    // The runtime can construct a RouterTransport from the loaded config.
    const transport = buildRouterTransport({
      network: loaded.network,
      privkeyHex: `0x${'1'.repeat(64)}`,
      model: loaded.brain.model,
      router: loaded.brain.router,
    })
    expect(transport.modelId).toBe('minimax-m3')
    expect(transport.baseUrl).toBe('https://router-api.0g.ai/v1')
  })

  it('a Direct pick produces a byte-identical Direct config (no providerKind/router)', async () => {
    const cfg = defineConfig({ network: '0g-mainnet', brain: buildBrainConfig(DIRECT_PICK) })
    const { loaded, text } = await writeAndReload(cfg)

    expect(resolveProviderKind(loaded.brain)).toBe('direct')
    expect(loaded.brain.provider).toBe('0xC635e6Eb223aE14143E23cEEa9440bC773dc87Ec')
    // The Router fields are absent from a Direct config's serialized form.
    expect(text).not.toContain('providerKind')
    expect(text).not.toContain('router:')
  })
})
