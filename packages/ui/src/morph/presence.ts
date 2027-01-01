import { createEffect, createMemo, createSignal, onSettled, untrack } from 'solid-js'
import { createMorphWait, type createMorphMotion } from './animation'
import { prefersReducedMotion } from '../motion'
import { morphOriginFrame, type MorphOrigin } from './origin'

type MorphPresenceStage = 'hidden' | 'entering' | 'present' | 'leaving'
type Options = {
  /** The surface mounts open, so there is no entry to wait for. */
  opens: boolean
  expanded: () => boolean
  enabled: () => boolean
  active: () => boolean
  compact: () => boolean
  visible: () => boolean
  element: () => HTMLElement | undefined
  origin: () => MorphOrigin
  ready: () => void
  motion: ReturnType<typeof createMorphMotion>
  onHidden: () => void
}

/** Entry must finish before expansion; exit starts only after the main has settled back into its pill. */
export function createMorphPresence(options: Options) {
  const [stage, setStage] = createSignal<MorphPresenceStage>(options.opens ? 'present' : 'hidden')
  const present = createMemo(() => stage() !== 'hidden')
  // An exit can interrupt either a fully entered pill or its first appearance.
  const entered = createMemo<boolean>(before =>
    stage() === 'leaving' ? !!before : stage() === 'present'
  )
  const delay = createMorphWait()
  let revision = 0
  let target = options.opens
  const cancel = () => {
    revision++
    delay.cancel()
  }
  const hide = () => {
    cancel()
    const wasPresent = untrack(present)
    setStage('hidden')
    target = false
    if (wasPresent) options.onHidden()
  }
  createEffect(
    () => ({
      expanded: options.expanded(),
      active: options.active(),
      compact: options.compact(),
      visible: options.visible(),
      enabled: options.enabled()
    }),
    next => {
      // The main controller owns all intermediate shapes and must finish folding before exit.
      if (next.active) return
      const show = next.visible && (next.expanded || next.compact)
      if (!show && !next.enabled) {
        hide()
        return
      }
      if (show && !next.enabled) {
        cancel()
        target = false
        setStage('entering')
        return
      }
      if (show === target && untrack(present) === show) return
      cancel()
      const current = revision
      const interruptedExit = show && untrack(stage) === 'leaving'
      target = show
      if (show) {
        // No-pill summon, and any entry that may expand at once, starts directly from its
        // invisible origin slot; the morph owns the fade so content never waits on a pill.
        if (!next.compact || (next.expanded && !interruptedExit)) {
          setStage('present')
          return
        }
        setStage('entering')
      } else {
        if (!untrack(present)) return
        setStage('leaving')
      }
      void Promise.resolve().then(async () => {
        if (current !== revision) return
        const element = options.element()
        if (!element) return
        options.motion.stop()
        const animated = !prefersReducedMotion() && typeof element.animate === 'function'
        const duration = show ? 200 : 160
        const style = getComputedStyle(element)
        const frame = { opacity: Number(style.opacity || 1), transform: style.transform || 'none' }
        const origin = morphOriginFrame(element, untrack(options.origin))
        if (animated) options.motion.pin(element, { 'transform-origin': origin.anchor })
        if (animated && show)
          options.motion.pin(element, {
            opacity: interruptedExit ? `${frame.opacity}` : '0',
            transform: interruptedExit ? frame.transform : origin.transform
          })
        options.ready()
        void options.motion.play(
          element,
          {
            opacity: show ? [interruptedExit ? frame.opacity : 0, 1] : [frame.opacity, 0],
            transform: show
              ? [interruptedExit ? frame.transform : origin.transform, 'none']
              : [frame.transform, origin.transform]
          },
          { duration: duration / 1000, ease: show ? [0.32, 0.72, 0, 1] : 'easeIn' }
        )
        if (animated) await delay.wait(duration)
        if (current !== revision) return
        options.motion.stop()
        options.motion.restore()
        if (show) setStage('present')
        else hide()
      })
    }
  )
  onSettled(() => cancel)
  return { present, entered, stage, hide }
}
