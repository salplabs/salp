import { onCleanup } from '@solidjs/signals'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { AnimationClock } from './clock'
import type { KeySelection } from './keySelection'
import type { OnionSkin } from './onionSkin'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'

/** Moves the playhead. The viewer follows once per frame. */
export function createSeeking(
  {
    selectedAnimation,
    emitState
  }: Pick<ModelAnimationBindingOptions, 'selectedAnimation' | 'emitState'>,
  {
    viewer,
    clock,
    keys,
    onion,
    transport
  }: {
    viewer: TimelineViewer
    clock: AnimationClock
    keys: KeySelection
    onion: OnionSkin
    transport: AnimationTransport
  }
) {
  let frame: number | null = null
  let pendingTime = 0
  /** Whether the clip played when the drag of the playhead began. */
  let resumesPlayback = false

  function cancelFrame() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }

  function seekViewer(time: number) {
    const id = selectedAnimation()
    if (id) viewer.current()?.seekAnimation?.(id, time)
    onion.refresh()
  }

  function seek(time: number, options?: { select?: boolean; emit?: boolean }) {
    const clamped = transport.clampAnimateTime(time)
    clock.setAnimateTime(clamped)
    keys.setPosedBoneNames([])
    if (options?.select) keys.setTime(clamped)
    pendingTime = clamped
    frame ??= requestAnimationFrame(() => {
      frame = null
      seekViewer(pendingTime)
    })
    if (options?.emit) emitState()
  }

  function startScrub() {
    resumesPlayback = transport.animatePlaying()
    if (!resumesPlayback) return
    const id = selectedAnimation()
    // Freeze for scrub without clearing the clip's play toggle.
    transport.stopAnimateTransport()
    if (id) viewer.current()?.pauseAnimation?.(id)
  }

  function endScrub() {
    const time = frame === null ? clock.animateTime() : pendingTime
    cancelFrame()
    seekViewer(time)
    emitState()
    if (!resumesPlayback) return
    resumesPlayback = false
    const id = selectedAnimation()
    if (!id) return
    viewer.current()?.playAnimation?.(id, { exclusive: false })
    transport.startAnimateTransport()
  }

  onCleanup(cancelFrame)

  return { seek, startScrub, endScrub }
}
export type Seeking = ReturnType<typeof createSeeking>
