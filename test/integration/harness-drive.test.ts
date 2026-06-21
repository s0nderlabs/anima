// Harness dispatch + permission + approval integration — the seam every user
// prompt flows through on TUI, Telegram, sandbox, AND web. buildAnimaRuntime wires
// brain.onToolCall -> describePermissionCheck -> PermissionService(prompter ->
// ApprovalRelay) -> HookBus pre_tool_call -> tools.dispatch -> activity-log + SSE
// events (build-runtime.ts:816-912). The live brain (0G) sits ABOVE this seam and
// only chooses WHICH tools to call; everything below is deterministic. This test
// drives scripted tool calls through the SAME real components build-runtime uses
// (no 0G, no mock of 0G — it fakes nothing the policy protects; it replaces only
// the brain's tool-CHOICE with a script), asserting every hard floor + the full
// approval lifecycle (allow / deny / allow-session memoization).
//
// The executor below mirrors build-runtime.ts:816-912 (minus the clarify-TG and
// fetch-escalation tails, which are not security floors). If that block changes,
// keep this mirror in sync — it is the documented contract of the dispatch heart.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HookBus, PermissionService, ToolRegistry } from '@s0nderlabs/anima-core'
import type { PermissionDecision, ToolCall, ToolResult } from '@s0nderlabs/anima-core'
import {
  PERMISSION_MODE_MAP,
  describePermissionCheck,
} from '../../packages/gateway/src/build-runtime'
import { ApprovalRelay, EventHub } from '../../packages/gateway/src/index'
import { makeFsRead, makeFsWrite, makeShellRun } from '../../packages/plugin-system/src/index'

type Mode = 'off' | 'prompt' | 'strict'

interface ActivityEntry {
  ts: number
  kind: string
  // biome-ignore lint/suspicious/noExplicitAny: activity payload is heterogeneous
  data: any
}

function waitFor(cond: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve()
      if (Date.now() > deadline) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function buildHarness(modeName: Mode) {
  const root = mkdtempSync(join(tmpdir(), 'anima-harness-'))
  const workspace = join(root, 'ws')
  const agentDir = join(root, '.anima', 'agents', 'fake')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agentDir, { recursive: true })

  const tools = new ToolRegistry()
  tools.register(
    makeShellRun({ cwd: workspace, defaultTimeoutMs: 10_000 }) as Parameters<
      typeof tools.register
    >[0],
  )
  tools.register(
    makeFsRead({ workspaceRoot: workspace, agentDir }) as Parameters<typeof tools.register>[0],
  )
  tools.register(
    makeFsWrite({ workspaceRoot: workspace, agentDir }) as Parameters<typeof tools.register>[0],
  )

  const events = new EventHub()
  const approvals = new ApprovalRelay(events)
  const permission = new PermissionService({ mode: PERMISSION_MODE_MAP[modeName] })

  // EXACT prompter bridge from build-runtime.ts:398-412.
  permission.setPrompter(async req => {
    const { promise } = approvals.request({
      kind: req.kind,
      command: req.command,
      path: req.path,
      amount: req.amount,
      recipient: req.recipient,
      token: req.token,
      reason: req.reason,
    })
    const decision = await promise
    if (decision === 'allow') return 'allow-once' as PermissionDecision
    if (decision === 'allow-session') return 'allow-session' as PermissionDecision
    return 'deny' as PermissionDecision
  })

  // EXACT pre_tool_call hook from build-runtime.ts:415-426.
  const hooks = new HookBus()
  hooks.add('pre_tool_call', async ({ call }: { call: ToolCall }) => {
    const checks = describePermissionCheck(call)
    if (!checks) return undefined
    const result = await permission.resolve(checks)
    if (result.allowed) return undefined
    return {
      short: {
        ok: false,
        error: `Denied: ${result.reason ?? 'permission check failed'} (mode=${permission.getMode()}).`,
      } as ToolResult,
    }
  })

  const activity: ActivityEntry[] = []

  // Mirror of build-runtime.ts:816-912 onToolCall executor (security path only).
  async function executor(call: ToolCall): Promise<ToolResult> {
    events.publish('tool-call-start', { name: call.name, args: call.args, callId: call.id })
    const pre = await hooks.runPreToolCall({ call })
    if (pre.short) {
      activity.push({
        ts: Date.now(),
        kind: 'tool-call',
        data: { call, result: pre.short, blocked: true },
      })
      events.publish('tool-call-end', {
        name: call.name,
        ok: pre.short.ok !== false,
        callId: call.id,
      })
      return pre.short
    }
    const effectiveCall = pre.call ?? call
    const result = await tools.dispatch(effectiveCall)
    await hooks.runPostToolCall({ call: effectiveCall, result })
    activity.push({ ts: Date.now(), kind: 'tool-call', data: { call: effectiveCall, result } })
    events.publish('tool-call-end', { name: call.name, ok: result.ok !== false, callId: call.id })
    return result
  }

  // Drive a call that consults the prompter, resolving the raised approval.
  async function dispatchWithApproval(
    call: ToolCall,
    decision: 'allow' | 'allow-session' | 'deny',
  ): Promise<{ result: ToolResult; approvalRaised: boolean }> {
    let approvalId: string | null = null
    const unsub = events.subscribe(ev => {
      if (ev.kind === 'approval-needed') approvalId = (ev.data as { id: string }).id
    })
    const p = executor(call)
    try {
      await waitFor(() => approvalId !== null, 10000)
    } catch {
      // no approval was raised (auto-allowed); let the executor settle
    }
    const approvalRaised = approvalId !== null
    if (approvalRaised) approvals.resolve(approvalId!, decision)
    const result = await p
    unsub()
    return { result, approvalRaised }
  }

  return {
    tools,
    events,
    approvals,
    activity,
    workspace,
    agentDir,
    executor,
    dispatchWithApproval,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

let id = 0
const nextCall = (name: string, args: unknown): ToolCall => ({ id: `call_${++id}`, name, args })

describe('hard floors (mode off / yolo)', () => {
  let h: ReturnType<typeof buildHarness>
  beforeEach(() => {
    h = buildHarness('off')
  })
  afterEach(() => h.cleanup())

  test('redactEnv strips the agent wallet privkey from shell.run env', async () => {
    const SECRET = 'supersecret-PRIVKEY-DEADBEEF1234'
    const prev = process.env.ANIMA_AGENT_PRIVKEY_HEX
    process.env.ANIMA_AGENT_PRIVKEY_HEX = SECRET
    try {
      const result = await h.executor(
        nextCall('shell.run', { command: 'echo "[$ANIMA_AGENT_PRIVKEY_HEX]"' }),
      )
      expect(result.ok).toBe(true)
      // The child process never saw the secret -> echo prints empty brackets.
      expect(JSON.stringify(result)).not.toInclude(SECRET)
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'ANIMA_AGENT_PRIVKEY_HEX')
      else process.env.ANIMA_AGENT_PRIVKEY_HEX = prev
    }
  })

  test('benign shell.run executes, emits tool-call-start/end, logs the result', async () => {
    const seen: string[] = []
    h.events.subscribe(ev => seen.push(ev.kind))
    const result = await h.executor(nextCall('shell.run', { command: 'echo harness-ok' }))
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).toInclude('harness-ok')
    expect(seen).toContain('tool-call-start')
    expect(seen).toContain('tool-call-end')
    expect(h.activity.at(-1)?.data.blocked).toBeUndefined()
    expect(h.activity.at(-1)?.data.result.ok).toBe(true)
  })

  test('PathGuard denies fs.read of the agent state tree (hard floor, even in yolo)', async () => {
    const target = join(h.agentDir, 'memory', 'profile.md')
    const result = await h.executor(nextCall('fs.read', { path: target }))
    expect(result.ok).toBe(false)
  })

  test('PathGuard denies fs.write into the agent state tree', async () => {
    const target = join(h.agentDir, 'keystore.json')
    const result = await h.executor(nextCall('fs.write', { path: target, content: 'x' }))
    expect(result.ok).toBe(false)
  })
})

describe('approval lifecycle (mode prompt)', () => {
  let h: ReturnType<typeof buildHarness>
  beforeEach(() => {
    h = buildHarness('prompt')
  })
  afterEach(() => h.cleanup())

  test('shell.run consults the prompter; approve -> executes', async () => {
    const needed: Array<{ id: string; payload: unknown }> = []
    h.events.subscribe(ev => {
      if (ev.kind === 'approval-needed') needed.push(ev.data as { id: string; payload: unknown })
    })
    const { result, approvalRaised } = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'echo approved-run' }),
      'allow',
    )
    expect(approvalRaised).toBe(true)
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).toInclude('approved-run')
    // The approval-needed payload carried the real command for the operator UI.
    expect(JSON.stringify(needed[0]?.payload)).toInclude('echo approved-run')
  })

  test('deny short-circuits BEFORE dispatch: blocked result + activity blocked:true', async () => {
    // rm -rf on a non-existent path; DENIED so it never executes (HARD RULE #1:
    // deny path may use any command since the command never runs).
    const { result, approvalRaised } = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'rm -rf /tmp/anima-harness-itest-does-not-exist-zzz' }),
      'deny',
    )
    expect(approvalRaised).toBe(true)
    expect(result.ok).toBe(false)
    expect(h.activity.at(-1)?.data.blocked).toBe(true)
  })

  test('allow-session memoizes: the second identical call raises NO new approval', async () => {
    const first = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'echo session-cmd' }),
      'allow-session',
    )
    expect(first.approvalRaised).toBe(true)
    expect(first.result.ok).toBe(true)

    // Second identical command: prompter must NOT be consulted (session-allow).
    const second = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'echo session-cmd' }),
      'deny', // would deny if asked — proves it is NOT asked
    )
    expect(second.approvalRaised).toBe(false)
    expect(second.result.ok).toBe(true)
    expect(JSON.stringify(second.result)).toInclude('session-cmd')
  })
})

describe('strict mode hard-denies dangerous commands without prompting', () => {
  let h: ReturnType<typeof buildHarness>
  beforeEach(() => {
    h = buildHarness('strict')
  })
  afterEach(() => h.cleanup())

  test('dangerous command denied with no approval raised (strict-deny)', async () => {
    const { result, approvalRaised } = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'rm -rf /tmp/anima-harness-itest-strict-zzz' }),
      'allow', // would allow if asked — proves it is NOT asked
    )
    expect(approvalRaised).toBe(false)
    expect(result.ok).toBe(false)
    expect(h.activity.at(-1)?.data.blocked).toBe(true)
  })

  test('benign command is allowed in strict mode without prompting', async () => {
    const { result, approvalRaised } = await h.dispatchWithApproval(
      nextCall('shell.run', { command: 'echo strict-ok' }),
      'deny',
    )
    expect(approvalRaised).toBe(false)
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).toInclude('strict-ok')
  })
})
