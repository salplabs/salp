import { invoke } from '@tauri-apps/api/core'
import { HostFailure, hostErrorFromUnknown } from './protocol'

/** Invoke a Tauri command and rethrow rejects as typed `HostFailure` values. */
export async function nativeInvoke<T>(
  cmd: string,
  args?: Parameters<typeof invoke>[1],
  options?: Parameters<typeof invoke>[2]
): Promise<T> {
  try {
    return await invoke<T>(cmd, args, options)
  } catch (error) {
    throw new HostFailure(hostErrorFromUnknown(error))
  }
}
