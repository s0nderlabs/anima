'use client'

import { AnimatePresence, motion } from 'framer-motion'
import { useEffect, useState } from 'react'

// Unicode star spinner, ported from pragma-v2-stable's ThinkingIndicator but
// re-voiced for anima's sovereign-agent context and restyled to the editorial
// palette (muted ink, no terracotta — failure/status never uses color here).
const SPINNER_FRAMES = ['✦', '✧', '✶', '✷', '✸', '✹', '✺', '✻']

const ANIMA_VIBES = [
  'Reasoning',
  'Consulting memory',
  'Reaching for tools',
  'Reading the chain',
  'Weighing the options',
  'Composing a reply',
  'Checking permissions',
  'Recalling context',
  'Thinking it through',
  'Working on-chain',
]

interface ThinkingIndicatorProps {
  /** Override the rotating phrase (e.g. a tool name currently running). */
  label?: string
}

export function ThinkingIndicator({ label }: ThinkingIndicatorProps) {
  const [frameIndex, setFrameIndex] = useState(0)
  const [phraseIndex, setPhraseIndex] = useState(0)

  useEffect(() => {
    const id = setInterval(() => setFrameIndex(p => (p + 1) % SPINNER_FRAMES.length), 110)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (label) return
    const id = setInterval(() => setPhraseIndex(p => (p + 1) % ANIMA_VIBES.length), 1600)
    return () => clearInterval(id)
  }, [label])

  const message = label ?? ANIMA_VIBES[phraseIndex]

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
      className="flex max-w-[min(85%,64ch)] items-center gap-2.5 self-start rounded-2xl rounded-bl-md border border-[var(--color-border)] bg-[var(--color-paper)] px-4 py-3"
    >
      <span className="font-mono text-[18px] leading-none text-[var(--color-ink-3)]" aria-hidden>
        {SPINNER_FRAMES[frameIndex]}
      </span>
      <AnimatePresence mode="wait">
        <motion.span
          key={label ?? phraseIndex}
          initial={{ opacity: 0, x: -4 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 4 }}
          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
          className="anima-thinking-shimmer font-mono text-[12.5px] tracking-[0.04em]"
        >
          {message}…
        </motion.span>
      </AnimatePresence>
    </motion.div>
  )
}
