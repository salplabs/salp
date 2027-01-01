import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import type { EditorResourceRegistry } from '../resources/editorResourceStore'
import { sameDocumentPath } from './documentIdentity'
import { baseName, parentPath } from '~/workbench/explorer/fileTree'
import type { PathMove } from '@salplabs/ide-core/workspace'

/** Where the curves of an animation file are saved. The curves of a folder are in one folder, too. */
export function animationEditorDataPath(path: string): string {
  const encoded = path
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map(part =>
      part === '.' || part === '..' ? part.replace(/\./g, '%2E') : encodeURIComponent(part)
    )
    .join('/')
  return `salp/animation-curves/${encoded}`
}

/**
 * Where a texture's layer file lives: under `art/layers/` at the project root,
 * mirroring the texture's path. Packs never include it, and it can be
 * committed with the project. It is JSON, but named `.layers` so tools that
 * classify JSON files under `textures/` as texture sets leave it alone.
 */
export function layerFilePathFor(texturePath: string): string {
  return `${layerFolderFor(texturePath)}.layers`
}

/** The folder with the layer files of the textures in a folder. */
function layerFolderFor(folder: string): string {
  return `art/layers/${folder.replace(/\\/g, '/').replace(/^\.?\//, '')}`
}

/**
 * Animation curves and texture layers are saved outside the packs, under the path of their file.
 * These are their moves when that file, or a folder with such files, moves. The layer folder of
 * `a.png.layers` would have the same path as the layers of `a.png`, so files don't have one.
 */
export function studioPaths(path: string, isFolder: boolean): string[] {
  return [animationEditorDataPath(path), isFolder ? layerFolderFor(path) : layerFilePathFor(path)]
}

export function studioFileMoves(from: string, to: string, isFolder: boolean): PathMove[] {
  const targets = studioPaths(to, isFolder)
  return studioPaths(from, isFolder).map((source, i) => [source, targets[i]!])
}

/** Whether two paths are the same file on a disk that ignores case, as most do. */
const isSameEntry = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

/** Asks the parent, because listing `path` itself fails both for a file and for a locked folder. */
export async function kindOf(fs: ProjectFileSystem, path: string): Promise<'file' | 'directory'> {
  const entries = await fs.list(parentPath(path))
  const name = baseName(path)
  const entry =
    entries.find(entry => entry.name === name) ??
    entries.find(entry => isSameEntry(entry.name, name))
  if (!entry) throw new Error(`${path} was not found.`)
  return entry.kind
}

export async function studioEntryKind(
  fs: ProjectFileSystem,
  resources: Pick<EditorResourceRegistry, 'documentsWithin'>,
  path: string
) {
  if (await fs.exists(path)) return kindOf(fs, path)
  const open = resources.documentsWithin(path)
  if (open.length)
    return open.some(file => sameDocumentPath(file.path, path)) ? 'file' : 'directory'
}

/**
 * The studio files that have to move or be copied with a file or folder. Ones that exist only as an
 * unsaved draft are in the list too. A folder `a.png.layers` has its layers where those of `a.png`
 * are, so an entry of the other kind belongs to somebody else and stays. Throws if one is where a
 * studio file has to go.
 */
export async function findStudioMoves(
  fs: ProjectFileSystem,
  resources: Pick<EditorResourceRegistry, 'documentsWithin'>,
  from: string,
  to: string
) {
  const kind = await kindOf(fs, from)
  const moves: PathMove[] = []
  for (const move of studioFileMoves(from, to, kind === 'directory')) {
    const [source, target] = move
    const sourceKind = await studioEntryKind(fs, resources, source)
    if (sourceKind && sourceKind !== kind) continue
    const targetKind =
      sourceKind && !isSameEntry(source, target) && (await studioEntryKind(fs, resources, target))
    if (targetKind && targetKind !== kind)
      throw new Error(`${target} belongs to another file. Nothing was changed.`)
    moves.push(move)
  }
  return {
    directory: kind === 'directory',
    companions: moves,
    pairs: [[from, to] as const, ...moves]
  }
}

/** File operations that are all done or all taken back. */
export type FileSteps = {
  /** The project that the steps change. It stops working once another project is open. */
  fs: ProjectFileSystem
  ensureParents(path: string): Promise<void>
  /** Moves an entry to Trash. Returns what brings it back. */
  trash(path: string): Promise<() => Promise<unknown>>
  /** Remembers how to take back a finished step. */
  done(takeBack: () => Promise<unknown>): void
}

/** What is at `to` belongs to a file that no longer exists, because `to` is the path of a new one. */
export async function makeRoom(
  { fs, trash, done, ensureParents }: FileSteps,
  [from, to]: PathMove
) {
  if (!isSameEntry(from, to) && (await fs.exists(to))) done(await trash(to))
  await ensureParents(to)
}
