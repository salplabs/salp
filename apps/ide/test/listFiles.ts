import type { FsEntry } from '@salplabs/ide-runtime/protocol'

/**
 * What a file system lists in `folder` if these are all its files. A path that ends in `/` is an
 * empty folder.
 */
export function listFiles(files: Iterable<string>, folder: string): FsEntry[] {
  const paths = new Set(files)
  const start = folder ? `${folder}/` : ''
  const inside = [...paths].filter(path => path.startsWith(start))
  if (folder && !inside.length) throw new Error('Not a folder')
  const names = new Set(inside.map(path => path.slice(start.length).split('/')[0]!))
  names.delete('')
  return [...names].map(name => ({
    name,
    path: start + name,
    kind: paths.has(start + name) ? 'file' : 'directory'
  }))
}
