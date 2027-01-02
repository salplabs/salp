import type { Animator } from '../src/animations/animator'

export function collectEvents(animator: Animator) {
  const events = { sounds: [] as string[], particles: [] as string[], timeline: [] as string[] }
  animator.onEvent = (track, event) => events[track].push(event)
  return events
}
