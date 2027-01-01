import { createEffect, createSignal, untrack } from '@solidjs/signals'
import { createAnimationOverlayController } from '../../animationOverlayController'
import type { ModelAnimationBindingOptions, OnionMode } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'
import type { AnimationClock } from './clock'
import type { KeySelection } from './keySelection'
import type { TimelineViewer } from './viewer'

/** Marks the keyed bones in the viewport, and draws the poses of the keys around the playhead. */
export function createOnionSkin(
  {
    selectedAnimation,
    sidePanel
  }: Pick<ModelAnimationBindingOptions, 'selectedAnimation' | 'sidePanel'>,
  {
    viewer,
    active,
    clock,
    keys
  }: { viewer: TimelineViewer; active: ActiveClip; clock: AnimationClock; keys: KeySelection }
) {
  const [enabled, setEnabled] = createSignal(false)
  const [mode, setMode] = createSignal<OnionMode>('neighbors')
  const [opacity, setOpacity] = createSignal(0.45)
  const [keyedBonesOnly, setKeyedBonesOnly] = createSignal(true)

  const overlays = createAnimationOverlayController(() => ({
    viewer: viewer.current(),
    id: selectedAnimation(),
    clip: active.clip(),
    active: sidePanel() === 'animate',
    selectedTime: keys.time(),
    time: clock.animateTime(),
    enabled: enabled(),
    mode: mode(),
    opacity: opacity(),
    keyedBonesOnly: keyedBonesOnly()
  }))
  createEffect(
    () => [enabled(), mode(), opacity(), keyedBonesOnly()],
    () => untrack(overlays.refresh),
    { defer: true }
  )

  return {
    enabled,
    setEnabled,
    mode,
    setMode,
    opacity,
    setOpacity,
    keyedBonesOnly,
    setKeyedBonesOnly,
    refresh: overlays.refresh,
    reset: overlays.reset
  }
}
export type OnionSkin = ReturnType<typeof createOnionSkin>
