import type { OpenedFile } from './openedFiles'

type PermissionedFileHandle = FileSystemFileHandle & {
  queryPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>
}

const handleIds = new WeakMap<FileSystemFileHandle, string>()
let rememberedHandles: Array<{ handle: WeakRef<FileSystemFileHandle>; id: string }> = []
let handleNormalization = Promise.resolve()
/** Every wrapper of one File shares its identity and its last downloaded bytes. */
const fileStates = new WeakMap<File, { id: string; saved?: Uint8Array }>()

/** Compare one handle at a time so concurrent picker/drop launches share an identity. */
export function fromHandle(handle: PermissionedFileHandle): Promise<OpenedFile> {
  const normalized = handleNormalization.then(async () => {
    let id = handleIds.get(handle)
    if (!id) {
      // Retain weak references only; closed file handles can leave the browser's memory.
      rememberedHandles = rememberedHandles.filter(entry => entry.handle.deref())
      for (const entry of rememberedHandles) {
        const previous = entry.handle.deref()
        if (!previous || previous.name !== handle.name || !handle.isSameEntry) continue
        try {
          if (await handle.isSameEntry(previous)) {
            id = entry.id
            break
          }
        } catch {
          /* Inaccessible or stale handles remain independent files. */
        }
      }
      id ??= `handle:${crypto.randomUUID()}`
      handleIds.set(handle, id)
      rememberedHandles.push({ handle: new WeakRef(handle), id })
    }
    return createHandleFile(handle, id)
  })
  handleNormalization = normalized.then(
    () => undefined,
    () => undefined
  )
  return normalized
}

function createHandleFile(handle: PermissionedFileHandle, id: string): OpenedFile {
  return {
    id,
    name: handle.name,
    read: async () => new Uint8Array(await (await handle.getFile()).arrayBuffer()),
    async write(bytes) {
      const options = { mode: 'readwrite' } as const
      let permission = await handle.queryPermission?.(options)
      if (permission !== 'granted' && handle.requestPermission)
        permission = await handle.requestPermission(options)
      if (permission && permission !== 'granted')
        throw new Error('Permission to save this file was not granted.')
      if (!handle.createWritable) throw new Error('This file is read-only in this browser.')
      const stream = await handle.createWritable()
      try {
        await stream.write(new Uint8Array(bytes).buffer)
        await stream.close()
      } catch (error) {
        await stream.abort().catch(() => undefined)
        throw error
      }
    }
  }
}

export function fromFile(file: File): OpenedFile {
  let state = fileStates.get(file)
  if (!state) {
    state = { id: `file:${crypto.randomUUID()}` }
    fileStates.set(file, state)
  }
  const shared = state
  return {
    id: shared.id,
    name: file.name,
    read: async () => shared.saved?.slice() ?? new Uint8Array(await file.arrayBuffer()),
    async write(bytes) {
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes).buffer], { type: file.type || 'application/octet-stream' })
      )
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = file.name
      try {
        anchor.click()
      } finally {
        // Firefox and Safari start the download after click returns; revoking now cancels it.
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      shared.saved = bytes.slice()
    }
  }
}

/** Capture protected drag data before awaiting any file-system handle. */
export async function filesFromDrop(event: DragEvent): Promise<OpenedFile[]> {
  const transfer = event.dataTransfer
  if (!transfer) return []
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file')
  const files = Array.from(transfer.files ?? [])
  if (!items.length) return files.map(fromFile)
  const captured = items.map(item => {
    const file = item.getAsFile()
    const extended = item as DataTransferItem & {
      getAsFileSystemHandle?(): Promise<FileSystemHandle | null>
    }
    let handle: Promise<FileSystemHandle | null> | undefined
    try {
      handle = extended.getAsFileSystemHandle?.()
    } catch {
      /* Use the captured File fallback. */
    }
    return { file, handle }
  })
  const opened = await Promise.all(
    captured.map(async ({ file, handle }) => {
      const resolved = await handle?.catch(() => null)
      if (resolved?.kind === 'file') return fromHandle(resolved as FileSystemFileHandle)
      if (resolved?.kind === 'directory') return null
      return file ? fromFile(file) : null
    })
  )
  return opened.filter((file): file is OpenedFile => file !== null)
}
