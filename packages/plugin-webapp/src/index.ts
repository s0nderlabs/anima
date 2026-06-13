import type { NativePlugin } from '@s0nderlabs/anima-core'
import { WebappListener } from './listener'
import type { WebappRuntimeContext } from './types'

export { WebappListener } from './listener'
export { TunnelClient } from './tunnel-client'
export type { TunnelClientOpts } from './tunnel-client'
export type { WebappRuntimeContext, WebappListenerOpts } from './types'
export type { RelayToDaemon, DaemonToRelay } from './protocol'

/**
 * Short prompt note so the brain knows a remote web operator may be attached.
 * The web gateway reaches the agent through the same `/chat` path as the TUI,
 * so no behavioral difference is needed — this is purely situational context.
 */
export const WEBAPP_GUIDANCE =
  'A web-app gateway may be connected: an operator can reach you from any browser (phone or laptop) through the same chat channel as the terminal. Treat web messages exactly like terminal messages.'

const plugin: NativePlugin = {
  name: 'webapp',
  register: ctx => {
    const wa = (ctx as unknown as { webapp?: WebappRuntimeContext }).webapp
    if (!wa) return // soft no-op when no side-band (unit-test loaders / webapp disabled)
    const listener = new WebappListener(wa)
    ctx.registerListener({
      name: 'webapp-server',
      start: async () => {
        await listener.start()
      },
      stop: async () => {
        await listener.stop()
      },
    } as never)
  },
}

export default plugin
