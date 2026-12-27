/**
 * A project root as it crosses into a worker. WebKit cannot structured-clone
 * OPFS handles (`DataCloneError`), so a root inside the origin private file
 * system travels as its path and the worker reopens it from its own OPFS root.
 * Other handles (File System Access folders) are cloned as before.
 */
export type WorkerRoot = FileSystemDirectoryHandle | { opfsPath: string[] }

const settled = new WeakMap<FileSystemDirectoryHandle, WorkerRoot>()
const resolving = new WeakMap<FileSystemDirectoryHandle, Promise<WorkerRoot>>()

async function opfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await globalThis.navigator?.storage?.getDirectory?.()) ?? null
  } catch {
    return null
  }
}

/**
 * Page side: the form of `root` that every browser can post to a worker. It is
 * known synchronously once resolved, or where this context has no OPFS, so
 * callers can keep posting in call order without waiting.
 */
export function toWorkerRoot(root: FileSystemDirectoryHandle): WorkerRoot | Promise<WorkerRoot> {
  const known = settled.get(root)
  if (known) return known
  if (!globalThis.navigator?.storage?.getDirectory) return root
  let pending = resolving.get(root)
  if (!pending) {
    pending = (async () => {
      const opfs = await opfsRoot()
      // An unreachable OPFS is not an answer about this handle; ask again next time.
      if (!opfs) return root
      const opfsPath = await opfs.resolve(root).catch(() => null)
      const value = opfsPath ? { opfsPath } : root
      settled.set(root, value)
      return value
    })().finally(() => resolving.delete(root))
    resolving.set(root, pending)
  }
  return pending
}

function isOpfsWorkerRoot(root: WorkerRoot): root is { opfsPath: string[] } {
  return Array.isArray((root as { opfsPath?: unknown }).opfsPath)
}

/** Worker side: the directory handle a posted root names. */
export async function fromWorkerRoot(root: WorkerRoot): Promise<FileSystemDirectoryHandle> {
  if (!isOpfsWorkerRoot(root)) return root
  let directory = await opfsRoot()
  if (!directory) throw new Error('This worker cannot open the origin private file system.')
  for (const name of root.opfsPath) directory = await directory.getDirectoryHandle(name)
  return directory
}
