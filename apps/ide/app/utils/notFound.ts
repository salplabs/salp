import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

/** Whether a read failed because the file does not exist, not for another reason. */
export function isNotFound(cause: unknown): boolean {
  if (cause && typeof cause === 'object') {
    if ('name' in cause && cause.name === 'NotFoundError') return true
    if ('code' in cause && (cause.code === 'not-found' || cause.code === 'ENOENT')) return true
  }
  return hostErrorFromUnknown(cause).code === 'not-found'
}
