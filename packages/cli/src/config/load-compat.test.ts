import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { findAndLoadConfig } from './load'

/**
 * BACKWARD-COMPAT FREEZE TEST for the loader path.
 *
 * Drives `findAndLoadConfig` against the FROZEN v0.5.0-era config fixture the
 * same way the real CLI loads an existing user's config on upgrade. Confirms
 * the legacy upward-walk discovery + decode keeps producing a fully-defaulted
 * AnimaConfig. If a future change breaks loading an old-shape config, this goes
 * red instead of the first upgrading user.
 *
 * Mechanics: `findAndLoadConfig` discovers by the literal filename
 * `anima.config.ts`, but `.gitignore` ignores that exact name, so the frozen
 * fixture is committed as `anima-config-v0.5.0.fixture.ts`. We materialize a
 * temp `anima.config.ts` from the FROZEN fixture's body, rewriting ONLY the
 * relative `defineConfig` import specifier to an absolute path to the same
 * in-repo core source (the user's `defineConfig({...})` call — the part that
 * actually exercises the decoder — is copied verbatim, unchanged).
 *
 * ANIMA_ROOT is pointed at an empty temp dir so the canonical
 * `~/.anima/config.ts` lookup misses and the loader exercises the legacy
 * cwd-upward-walk branch deterministically (no dependency on the real HOME).
 */
const FIXTURE_FILE = join(
  import.meta.dir,
  '../../../../test/fixtures/compat/anima-config-v0.5.0.fixture.ts',
)
// Absolute path to the in-repo core config source the fixture's `defineConfig`
// resolves to (mirrors the fixture's relative `../../../packages/core/src/config`).
const CORE_CONFIG_ABS = resolve(import.meta.dir, '../../../../packages/core/src/config.ts').replace(
  /\.ts$/,
  '',
)

let prevAnimaRoot: string | undefined
let emptyRoot: string
let workDir: string

beforeEach(() => {
  prevAnimaRoot = process.env.ANIMA_ROOT
  emptyRoot = mkdtempSync(join(tmpdir(), 'anima-compat-root-'))
  process.env.ANIMA_ROOT = emptyRoot

  workDir = mkdtempSync(join(tmpdir(), 'anima-compat-cfg-'))
  const frozen = readFileSync(FIXTURE_FILE, 'utf8')
  // Rewrite only the import specifier; the defineConfig({...}) body is verbatim.
  const materialized = frozen.replace(
    /from ['"]\.\.\/\.\.\/\.\.\/packages\/core\/src\/config['"]/,
    `from '${CORE_CONFIG_ABS}'`,
  )
  if (!materialized.includes(`from '${CORE_CONFIG_ABS}'`)) {
    throw new Error('fixture import specifier not rewritten; fixture shape changed')
  }
  writeFileSync(join(workDir, 'anima.config.ts'), materialized)
})

afterEach(() => {
  // Reflect.deleteProperty (not `delete`) to satisfy biome noDelete; setting the
  // env var to the string "undefined" would NOT restore an unset ANIMA_ROOT.
  if (prevAnimaRoot === undefined) Reflect.deleteProperty(process.env, 'ANIMA_ROOT')
  else process.env.ANIMA_ROOT = prevAnimaRoot
  rmSync(emptyRoot, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

describe('findAndLoadConfig backward-compat (frozen fixture)', () => {
  test('loads the FROZEN v0.5.0-era anima.config.ts via the legacy upward-walk and defaults it', async () => {
    const loaded = await findAndLoadConfig(workDir)
    expect(loaded).not.toBeNull()
    const { config, path } = loaded!
    expect(path.endsWith('anima.config.ts')).toBe(true)

    // Resolved config carries the user's field + all defaults.
    expect(config.network).toBe('0g-mainnet')
    expect(config.storage).toEqual({ network: '0g-mainnet' })
    expect(config.plugins).toEqual(['onchain', 'comms', 'system'])
    expect(config.imports).toEqual({ claudeCode: true })
    expect(config.deployTarget).toBe('local')
    expect(config.sandbox).toEqual({ mode: 'none' })
    // Optional field absent in source coalesced to its default.
    expect(config.approvals).toEqual({ mode: 'prompt', allowlist: [] })
  })
})
