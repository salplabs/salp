import type { SchemaReferencePlace } from '@salpland/protocol'
import { readableName } from '@salpland/json-source'
import type { EventSlot } from './actions'

/**
 * The places of every component that can trigger an event, whether a component has them yet or not.
 * The first key of a place is the component.
 */
export function eventSlots(places: readonly SchemaReferencePlace[]): Map<string, EventSlot[]> {
  const slots = new Map<string, EventSlot[]>()
  for (const { path, titles } of places) {
    // `{ "event": ... }` is what the component calls it, except when it is the whole component.
    const isDefinition = path.length > 2 && path.at(-1) === 'event'
    const end = isDefinition ? path.length - 1 : path.length
    const words: string[] = []
    for (let at = 1; at < end; at++)
      if (path[at] !== '*')
        words.push(titles[at]?.replace(/^Event: /, '') || readableName(path[at]!))
    const slot = { path: path.slice(1, end), title: words.join(' › '), isDefinition }
    const others = slots.get(path[0]!)
    if (!others) {
      slots.set(path[0]!, [slot])
      continue
    }
    // Where a list is allowed, a single object often is too. The list has room for more.
    const same = others.findIndex(other => isSamePlace(other.path, slot.path))
    if (same < 0) others.push(slot)
    else if (slot.path.length > others[same]!.path.length) others[same] = slot
  }
  return slots
}

/** Whether two paths differ only in the lists on the way. */
function isSamePlace(a: readonly string[], b: readonly string[]): boolean {
  let other = 0
  for (const key of a) {
    if (key === '*') continue
    while (b[other] === '*') other++
    if (b[other++] !== key) return false
  }
  while (b[other] === '*') other++
  return other === b.length
}
