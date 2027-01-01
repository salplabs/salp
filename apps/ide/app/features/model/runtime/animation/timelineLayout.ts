import { createSignal } from '@solidjs/signals'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'

/** The zoom of the timeline and which of its groups are open. */
export function createTimelineLayout(
  persistModelEditLayout: ModelAnimationBindingOptions['persistModelEditLayout']
) {
  const [zoom, writeZoom] = createSignal(1)
  const [poseExpanded, setPoseExpanded] = createSignal(true)
  const [eventsExpanded, setEventsExpanded] = createSignal(true)

  return {
    zoom,
    setZoom(value: number) {
      writeZoom(Math.min(16, Math.max(1, value)))
      persistModelEditLayout()
    },
    poseExpanded,
    togglePose() {
      setPoseExpanded(!poseExpanded())
      persistModelEditLayout()
    },
    eventsExpanded,
    toggleEvents() {
      setEventsExpanded(!eventsExpanded())
      persistModelEditLayout()
    }
  }
}
export type TimelineLayout = ReturnType<typeof createTimelineLayout>
