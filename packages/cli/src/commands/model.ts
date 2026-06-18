import { cancel, intro, outro } from '@clack/prompts'
import { defineConfig } from '@s0nderlabs/anima-core'
import { findAndLoadConfig } from '../config/load'
import { writeConfigTs } from '../config/render'
import { buildBrainConfig, pickBrainModel } from './init/model-picker'

/**
 * `anima model` — re-pick the brain provider/model. Updates the persisted
 * config so subsequent `anima` (chat) sessions use the new choice.
 *
 * The TUI also exposes `/model` as a slash command for in-session switching;
 * see `chat.tsx`.
 */
export async function runModel(): Promise<void> {
  intro('anima model')

  const loaded = await findAndLoadConfig()
  if (!loaded) {
    cancel('No anima.config.ts found. Run `anima init` first.')
    return
  }
  const { config } = loaded

  const pick = await pickBrainModel({ network: config.network })
  if (!pick) {
    cancel('No model picked.')
    return
  }

  // buildBrainConfig sets the authoritative "door" fields (provider /
  // providerKind / router / model). Preserve any provider-agnostic tuning the
  // operator hand-set (maxOutputTokens / contextWindow / compaction /
  // persistConversations) instead of resetting it to defaults on every
  // re-pick. Destructuring the door fields out leaves exactly the tuning rest;
  // spreading buildBrainConfig last also clears stale providerKind/router when
  // switching Router → Direct.
  const {
    provider: _provider,
    providerKind: _providerKind,
    router: _router,
    model: _model,
    ...tuning
  } = config.brain
  const brain = { ...tuning, ...buildBrainConfig(pick) }
  const updated = defineConfig({ ...config, brain })
  await writeConfigTs(loaded.path, updated, {
    header: '// Updated by `anima model`. Edit freely; type-safe.',
  })

  outro(
    [
      '',
      `  brain    ${pick.model ?? '?'}`,
      pick.providerKind === 'router'
        ? '  backend  0G Router (prepaid credit; fund with `anima topup --router`)'
        : `  provider ${pick.provider}`,
      `  config   ${loaded.path}`,
      '',
      'Next chat session will use the new brain.',
    ].join('\n'),
  )
}
