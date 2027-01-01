import { isPageUnloading } from './pageLifecycle'
import { nativeInvoke } from './nativeInvoke'
import { ensureNativeProtocol } from './nativeProtocol'

export interface NativeOpenedFile {
  /** Opaque grant for this user-selected file; paths alone never grant access. */
  id: string
  path: string
  name: string
}

export const NATIVE_FILE_OPEN_EVENT = 'salp:file-open'

/** Register before draining to cover both cold starts and files opened at runtime. */
export async function listenNativeFileOpen(
  callback: (files: NativeOpenedFile[]) => void | Promise<void>
): Promise<() => void> {
  await ensureNativeProtocol([])
  const { listen } = await import('@tauri-apps/api/event')
  let disposed = false
  let tail = Promise.resolve()
  const drain = () => {
    const current = tail.then(async () => {
      if (disposed) return
      const files = await nativeInvoke<NativeOpenedFile[]>('take_native_opened_files')
      if (files.length) await callback(files)
    })
    // Keep later events usable even when a caller fails to open an earlier batch.
    tail = current.catch(() => undefined)
    return current
  }
  const unlisten = await listen(NATIVE_FILE_OPEN_EVENT, () => {
    void drain().catch(error => console.error('Could not open native files', error))
  })
  try {
    await drain()
  } catch (error) {
    disposed = true
    unlisten()
    throw error
  }
  return () => {
    disposed = true
    // Unlistening over IPC while the page unloads is cancelled and only logs errors.
    if (!isPageUnloading()) unlisten()
  }
}

export async function pickNativeFiles(): Promise<NativeOpenedFile[]> {
  await ensureNativeProtocol([])
  return nativeInvoke('pick_native_files')
}

/** Select the parent folder in which an imported project will be created. */
export async function pickNativeImportDirectory(): Promise<string> {
  await ensureNativeProtocol([])
  return nativeInvoke('pick_native_import_directory')
}

/** Opened files cross IPC as raw bytes in both directions. */
export async function readNativeOpenedFile(id: string): Promise<Uint8Array> {
  await ensureNativeProtocol([])
  return new Uint8Array(await nativeInvoke<ArrayBuffer>('read_native_opened_file', { id }))
}

export async function writeNativeOpenedFile(id: string, bytes: Uint8Array): Promise<void> {
  await ensureNativeProtocol([])
  await nativeInvoke('write_native_opened_file', bytes, { headers: { 'salp-opened-file': id } })
}

export async function releaseNativeOpenedFile(id: string): Promise<void> {
  if (!isPageUnloading()) await nativeInvoke('release_native_opened_file', { id })
}
