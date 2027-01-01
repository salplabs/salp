import type { Accessor } from '@solidjs/signals'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type { ReadonlyPort } from '~/runtime/ports'

/** A field of a resource that views follow. A hidden view keeps the last value it got. */
export function resourcePort<T>(read: Accessor<T>): ReadonlyPort<T> {
  const value = heldWhileHidden(read)
  return {
    get value() {
      return value()
    }
  }
}
