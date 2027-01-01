import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

/** Whether a read failed because the file does not exist, not for another reason. */
export function isNotFound(cause: unknown): boolean {
  if (cause && typeof cause === 'object') {
    if ('name' in cause && cause.name === 'NotFoundError') return true
    if ('code' in cause && (cause.code === 'not-found' || cause.code === 'ENOENT')) return true
  }
  return hostErrorFromUnknown(cause).code === 'not-found'
}

/** What `read` finds, or `null` if the file doesn't exist. */
export async function nullIfMissing<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (cause) {
    if (isNotFound(cause)) return null
    throw cause
  }
}

/** What `read` finds: `null` if the file doesn't exist, `undefined` if it can't be read. */
export async function onDisk<T>(read: () => Promise<T>): Promise<T | null | undefined> {
  try {
    return await read()
  } catch (cause) {
    return isNotFound(cause) ? null : undefined
  }
}
