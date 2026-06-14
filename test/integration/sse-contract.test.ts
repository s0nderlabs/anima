// SSE wire-format golden contract. The gateway's ssePayload() emits a hand-rolled
// `id:/event:/data:` frame; the TUI (packages/cli/src/sandbox/client.ts) and the
// web client (apps/web/lib/gateway/relay-client.ts) each re-decode it with their
// OWN hand-rolled parser and hardcoded byte offsets. A one-character change to the
// producer format (extra space, field reorder, multi-line handling) silently
// breaks live tool-row streaming + approval surfacing on BOTH surfaces with zero
// unit-test failure. This pipes the REAL producer output through BOTH REAL parsers
// and asserts identical recovery — locking the format to its consumers. Pure, 0G-free.
import { describe, expect, test } from 'bun:test'
import { parseSseChunk as webParse } from '../../apps/web/lib/gateway/relay-client'
import { parseSseChunk as tuiParse } from '../../packages/cli/src/sandbox/client'
import { ssePayload } from '../../packages/gateway/src/server'

interface Event {
  seq: number
  kind: string
  ts: number
  data: unknown
}

// One representative event per real GatewayEventKind, plus adversarial data:
// unicode, embedded newline in a string value, nested objects/arrays, null,
// numbers, empty objects, seq=0 (the id:0 falsy-trap).
const EVENTS: Event[] = [
  { seq: 0, kind: 'turn-start', ts: 1781418927000, data: { channel: 'web' } },
  {
    seq: 1,
    kind: 'tool-call-start',
    ts: 1781418927001,
    data: { name: 'shell.run', args: { command: 'date' }, callId: 'call_abc' },
  },
  {
    seq: 2,
    kind: 'tool-call-end',
    ts: 1781418927002,
    data: { name: 'shell.run', ok: true, callId: 'call_abc', durationMs: 42, summary: 'ok' },
  },
  {
    seq: 3,
    kind: 'approval-needed',
    ts: 1781418927003,
    data: { id: 'appr-1', payload: { tool: 'fs.write', path: '/tmp/x' }, expiresAt: 1781418999000 },
  },
  {
    seq: 4,
    kind: 'approval-resolved',
    ts: 1781418927004,
    data: { id: 'appr-1', decision: 'allow' },
  },
  { seq: 5, kind: 'turn-end', ts: 1781418927005, data: { response: 'multi\nline\ttext 🚀 漢字' } },
  { seq: 6, kind: 'sync-flush', ts: 1781418927006, data: { tx: '0xdeadbeef', files: 3 } },
  { seq: 7, kind: 'log', ts: 1781418927007, data: 'a plain string with "quotes" and \\backslash' },
  { seq: 8, kind: 'state-change', ts: 1781418927008, data: null },
  { seq: 9, kind: 'auto-topup', ts: 1781418927009, data: { kind: 'wallet-low', balance: '0.01' } },
  { seq: 10, kind: 'listener-event', ts: 1781418927010, data: { items: [1, 2, { a: 'b' }], n: 0 } },
  { seq: 999999, kind: 'context-compacted', ts: 1781418927011, data: {} },
]

// Consumers split the SSE byte stream on '\n\n' and hand the part BEFORE the
// separator to parseSseChunk; replicate that here.
function toChunk(wire: string): string {
  const sep = wire.indexOf('\n\n')
  return sep === -1 ? wire : wire.slice(0, sep)
}

describe('SSE wire-format golden (producer -> TUI parser & web parser)', () => {
  for (const ev of EVENTS) {
    test(`${ev.kind} (seq ${ev.seq}) round-trips identically through both parsers`, () => {
      // biome-ignore lint/suspicious/noExplicitAny: ssePayload takes GatewayEvent; Event is structurally compatible
      const wire = ssePayload(ev as any)
      const chunk = toChunk(wire)

      const tui = tuiParse(chunk)
      const web = webParse(chunk)

      expect(tui).not.toBeNull()
      expect(web).not.toBeNull()

      // Both parsers recover exactly the producer's seq/kind/ts/data...
      const expected = { seq: ev.seq, kind: ev.kind, ts: ev.ts, data: ev.data }
      expect(tui).toEqual(expected)
      expect(web).toEqual(expected)
      // ...and therefore agree with each other byte-for-byte in structure.
      expect(tui).toEqual(web as never)
    })
  }

  test('multi-frame buffer: concatenated frames split + parse independently', () => {
    // Mirrors the consumer stream loop: two events emitted back-to-back arrive as
    // one buffer; splitting on '\n\n' must yield two parseable frames in order.
    // biome-ignore lint/suspicious/noExplicitAny: structural GatewayEvent
    const buf = ssePayload(EVENTS[1] as any) + ssePayload(EVENTS[2] as any)
    const frames: string[] = []
    let rest = buf
    for (;;) {
      const sep = rest.indexOf('\n\n')
      if (sep === -1) break
      frames.push(rest.slice(0, sep))
      rest = rest.slice(sep + 2)
    }
    expect(frames.length).toBe(2)
    expect(tuiParse(frames[0])?.kind).toBe('tool-call-start')
    expect(tuiParse(frames[1])?.kind).toBe('tool-call-end')
    expect(webParse(frames[0])?.seq).toBe(1)
    expect(webParse(frames[1])?.seq).toBe(2)
  })

  test('comment lines (: hello / : heartbeat) are ignored by both parsers', () => {
    // attachSse writes `: hello` and `: heartbeat` keepalive lines; parsers must
    // skip them. Prepend one to a real frame and confirm it still decodes.
    // biome-ignore lint/suspicious/noExplicitAny: structural GatewayEvent
    const wire = `: heartbeat\n${ssePayload(EVENTS[0] as any)}`
    const chunk = toChunk(wire)
    expect(tuiParse(chunk)?.kind).toBe('turn-start')
    expect(webParse(chunk)?.kind).toBe('turn-start')
  })
})
