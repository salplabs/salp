import { detectRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import type { NativeOpenedFile } from '@salplabs/ide-runtime/desktop'
import type { OpenedFile } from './openedFiles'
import { pickBrowserFiles } from './pickBrowserFile'
import { fromFile, fromHandle } from './browserOpenedFiles'

const acceptedTypes = {
  'application/zip': ['.brproject', '.mcpack', '.mcaddon', '.mcworld', '.mctemplate', '.zip'],
  'application/json': ['.json', '.jsonc', '.bbmodel'],
  'text/javascript': ['.js', '.ts'],
  'text/plain': ['.mcfunction', '.molang', '.lang', '.txt'],
  'text/markdown': ['.md', '.markdown'],
  'application/octet-stream': ['.mcstructure'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/x-tga': ['.tga'],
  'audio/ogg': ['.ogg'],
  'audio/mpeg': ['.mp3'],
  'audio/wav': ['.wav']
}

type BrowserLaunchQueue = {
  setConsumer(consumer: (params: { files?: FileSystemFileHandle[] }) => void): void
}

type FileLaunchWindow = Window & {
  showOpenFilePicker?(options: {
    multiple: boolean
    types: { description: string; accept: Record<string, string[]> }[]
  }): Promise<FileSystemFileHandle[]>
  launchQueue?: BrowserLaunchQueue
}

type LaunchListener = {
  onFiles: (files: OpenedFile[]) => unknown
  onError: (error: unknown) => unknown
}

const pendingLaunches: Promise<OpenedFile[]>[] = []
let listener: LaunchListener | undefined
let delivery = Promise.resolve()

function browserWindow(): FileLaunchWindow | undefined {
  return typeof window === 'undefined' ? undefined : (window as FileLaunchWindow)
}

function fromNative(
  file: NativeOpenedFile,
  native: typeof import('@salplabs/ide-runtime/desktop')
): OpenedFile {
  let released = false
  return {
    id: `native:${file.id}`,
    name: file.name,
    path: file.path,
    read: () => native.readNativeOpenedFile(file.id),
    write: bytes => native.writeNativeOpenedFile(file.id, bytes),
    release() {
      if (released) return
      released = true
      void native
        .releaseNativeOpenedFile(file.id)
        .catch(error => console.error('Could not release opened file', error))
    }
  }
}

function flushLaunches() {
  delivery = delivery.then(async () => {
    while (listener && pendingLaunches.length) {
      const result = await pendingLaunches[0]!.then(
        files => ({ files }),
        error => ({ error })
      )
      if (!listener) return
      const target = listener
      pendingLaunches.shift()
      try {
        if ('error' in result) throw result.error
        if (result.files.length) await target.onFiles(result.files)
      } catch (error) {
        if (listener !== target) continue
        try {
          await target.onError(error)
        } catch (reportError) {
          console.error('Could not report file opening error', reportError)
        }
      }
    }
  })
}

function enqueueLaunch(files: OpenedFile[] | Promise<OpenedFile[]>) {
  if (Array.isArray(files) && !files.length) return
  const batch = Promise.resolve(files)
  // A launch can arrive while no component is mounted to consume its result.
  void batch.catch(() => undefined)
  pendingLaunches.push(batch)
  flushLaunches()
}

/** Register before awaiting host setup so buffered PWA launches cannot be missed. */
export async function listenFileLaunch(
  onFiles: LaunchListener['onFiles'],
  onError: LaunchListener['onError']
): Promise<() => void> {
  const target = { onFiles, onError }
  listener = target
  let disposeNative: (() => void) | undefined
  if (detectRuntimeKind() === 'tauri') {
    try {
      const native = await import('@salplabs/ide-runtime/desktop')
      disposeNative = await native.listenNativeFileOpen(files =>
        enqueueLaunch(files.map(file => fromNative(file, native)))
      )
    } catch (error) {
      if (listener === target) listener = undefined
      throw error
    }
  } else {
    // Keep only this module's buffering callback installed across component mounts.
    // Disposing removes the component callbacks while later launches stay queued.
    browserWindow()?.launchQueue?.setConsumer(params =>
      enqueueLaunch(Promise.all((params.files ?? []).map(fromHandle)))
    )
  }
  flushLaunches()
  return () => {
    if (listener === target) listener = undefined
    disposeNative?.()
  }
}

/** Pick loose files or project archives without requiring an active project. */
export async function pickOpenedFiles(): Promise<OpenedFile[]> {
  if (detectRuntimeKind() === 'tauri') {
    const native = await import('@salplabs/ide-runtime/desktop')
    return (await native.pickNativeFiles()).map(file => fromNative(file, native))
  }
  const browser = browserWindow()
  if (browser?.showOpenFilePicker) {
    try {
      return Promise.all(
        (
          await browser.showOpenFilePicker({
            multiple: true,
            types: [{ description: 'Bedrock files and projects', accept: acceptedTypes }]
          })
        ).map(fromHandle)
      )
    } catch (error) {
      if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
        return []
      throw error
    }
  }
  const files = await pickBrowserFiles(Object.values(acceptedTypes).flat().join(','), {
    multiple: true
  })
  return files.map(fromFile)
}
