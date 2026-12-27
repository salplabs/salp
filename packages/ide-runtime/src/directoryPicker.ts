import { isFileSystemAccessSupported } from './runtimeKind'

type DirectoryPicker = (options?: {
  mode?: 'read' | 'readwrite'
}) => Promise<FileSystemDirectoryHandle>

function getDirectoryPicker(): DirectoryPicker | undefined {
  return (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker
}

export async function pickProjectDirectory(): Promise<FileSystemDirectoryHandle> {
  if (!isFileSystemAccessSupported()) {
    throw new Error('This browser does not support the File System Access API.')
  }

  const picker = getDirectoryPicker()
  if (!picker) {
    throw new Error('This browser does not support the File System Access API.')
  }

  return await picker({ mode: 'readwrite' })
}
