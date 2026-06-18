import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RawPrivkeyOperatorSigner, agentPaths, iNFTAgentId } from '@s0nderlabs/anima-core'
import { type Address, generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  loadRouterSecrets,
  removeRouterSecrets,
  resolveRouterApiKey,
  routerSecretsExist,
  routerSecretsPath,
  saveRouterSecrets,
} from './router-secrets'

const TEST_CONTRACT = '0x9e71d79f06f956d4d2666b5c93dafab721c84721' as Address
const TEST_TOKEN_ID = 6n
const TEST_AGENT_ID = iNFTAgentId({ contractAddress: TEST_CONTRACT, tokenId: TEST_TOKEN_ID })

describe('router-secrets disk-sealed cache', () => {
  let prevAnimaRoot: string | undefined
  let tmpRoot: string

  beforeAll(() => {
    prevAnimaRoot = process.env.ANIMA_ROOT
  })
  afterAll(() => {
    if (prevAnimaRoot === undefined) Reflect.deleteProperty(process.env, 'ANIMA_ROOT')
    else process.env.ANIMA_ROOT = prevAnimaRoot
  })
  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'anima-router-secrets-test-'))
    process.env.ANIMA_ROOT = tmpRoot
  })
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('returns null when no blob exists', async () => {
    const signer = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    expect(routerSecretsExist(TEST_AGENT_ID)).toBe(false)
    expect(await loadRouterSecrets({ signer, agentAddress, agentId: TEST_AGENT_ID })).toBeNull()
  })

  it('round-trips sk-/mk- through save → load', async () => {
    const signer = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    await saveRouterSecrets({
      signer,
      agentAddress,
      agentId: TEST_AGENT_ID,
      plaintext: { sk: 'sk-abc123', mk: 'mk-def456', mintedAt: 1 },
    })
    expect(existsSync(routerSecretsPath(TEST_AGENT_ID))).toBe(true)
    const loaded = await loadRouterSecrets({ signer, agentAddress, agentId: TEST_AGENT_ID })
    expect(loaded?.sk).toBe('sk-abc123')
    expect(loaded?.mk).toBe('mk-def456')
  })

  it('a different operator signer cannot decrypt the blob', async () => {
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    const a = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    await saveRouterSecrets({
      signer: a,
      agentAddress,
      agentId: TEST_AGENT_ID,
      plaintext: { sk: 'sk-secret' },
    })
    const b = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    await expect(
      loadRouterSecrets({ signer: b, agentAddress, agentId: TEST_AGENT_ID }),
    ).rejects.toBeTruthy()
  })

  it('removeRouterSecrets deletes the blob', async () => {
    const signer = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    await saveRouterSecrets({
      signer,
      agentAddress,
      agentId: TEST_AGENT_ID,
      plaintext: { sk: 'sk-gone' },
    })
    expect(await removeRouterSecrets(TEST_AGENT_ID)).toBe(true)
    expect(routerSecretsExist(TEST_AGENT_ID)).toBe(false)
    expect(await removeRouterSecrets(TEST_AGENT_ID)).toBe(false)
  })

  it('throws on a malformed blob on disk', async () => {
    const signer = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    const path = routerSecretsPath(TEST_AGENT_ID)
    mkdirSync(agentPaths.agent(TEST_AGENT_ID).dir, { recursive: true })
    writeFileSync(path, 'not-a-valid-operator-blob')
    await expect(
      loadRouterSecrets({ signer, agentAddress, agentId: TEST_AGENT_ID }),
    ).rejects.toBeTruthy()
  })

  it('resolveRouterApiKey returns the cached sk- WITHOUT minting (no network)', async () => {
    const signer = new RawPrivkeyOperatorSigner({ privkey: generatePrivateKey() })
    const agentAddress = privateKeyToAccount(generatePrivateKey()).address
    await saveRouterSecrets({
      signer,
      agentAddress,
      agentId: TEST_AGENT_ID,
      plaintext: { sk: 'sk-cached-no-mint' },
    })
    // baseUrl points nowhere reachable; a cache hit means headlessMint is never
    // called, so this must NOT attempt the network.
    const sk = await resolveRouterApiKey({
      signer,
      agentAddress,
      agentId: TEST_AGENT_ID,
      network: '0g-mainnet',
      privkeyHex: generatePrivateKey(),
      baseUrl: 'http://127.0.0.1:1/v1',
    })
    expect(sk).toBe('sk-cached-no-mint')
  })
})
