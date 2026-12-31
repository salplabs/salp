import { isCancellation, isHostError } from '@salplabs/ide-runtime/protocol'

/** Recognize explicit picker cancellation without matching error messages. */
export function isFolderSelectionCancelled(error: unknown): boolean {
  if (isCancellation(error) || (isHostError(error) && error.code === 'cancelled')) return true
  return !!error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}
