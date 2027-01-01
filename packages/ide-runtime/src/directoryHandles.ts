// A handle may reject with a DOMException from a different realm.
export function handleErrorName(error: unknown) {
  return typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
}

export async function getOpfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (!navigator.storage?.getDirectory) {
    throw new Error('Origin Private File System is not available in this browser.')
  }
  try {
    return await navigator.storage.getDirectory()
  } catch (cause) {
    // Safari fails with `UnknownError` in a private window and Firefox with `SecurityError`.
    const name = handleErrorName(cause)
    if (name !== 'UnknownError' && name !== 'SecurityError') throw cause
    throw new Error(
      "Salp can't store files in this window. Private windows don't allow it, so open Salp in a normal window.",
      { cause }
    )
  }
}

export async function getOpfsProjectsDir(create = true): Promise<FileSystemDirectoryHandle> {
  const root = await getOpfsRoot()
  return root.getDirectoryHandle('projects', { create })
}

export async function getOrCreateChildDirectory(
  parent: FileSystemDirectoryHandle,
  name: string
): Promise<FileSystemDirectoryHandle> {
  return parent.getDirectoryHandle(name, { create: true })
}

export async function directoryHasConfig(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await root.getFileHandle('config.json')
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return false
    throw error
  }
}
