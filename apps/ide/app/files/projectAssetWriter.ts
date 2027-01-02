import type { SavedBinary } from './documentWriter'
import { projectChanges } from './projectChanges'
import type { AssetKind } from '@salplabs/asset-source'
import type { ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { projectFormatter } from './projectFormatting'
import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
import type { FileChangeNotifications } from '~/project/projectOperation'

/** Of the files whose bytes editors change, which are images and structures. */
export const assetKindOf = (path: string): AssetKind =>
  /\.mcstructure$/i.test(path) ? 'unknown' : 'texture'

type ProjectAssetWriterOptions = {
  sources: WorkspaceSources
  fs: ProjectFileSystem
  /** Nothing is written or published any more once this is false. */
  isCurrent?: () => boolean
  session: ProjectSession
  kind?: AssetKind
  beforeWrite?(): void
  written?(source: string | Uint8Array): void
  notifyWorkspaceFileChange: FileChangeNotifications
  emitAssetChange?: (change: { path: string; kind: AssetKind; content?: Uint8Array }) => void
  scheduleWatchBuild?: (path?: string) => void
  fileListChanged?: () => void
  refreshGitStatus?: () => Promise<unknown>
} & ({ file: SavedBinary; content: Uint8Array } | { path: string; content: string | Uint8Array })

export function changesFileList(path: string, created: boolean) {
  return created || path === '.gitignore' || path.endsWith('/.gitignore')
}

/** Create every missing parent directory before writing a project asset. */
export async function ensureProjectParentDirectories(
  fs: ProjectFileSystem,
  path: string,
  created?: (folder: string) => void
): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  let current = ''
  for (const part of parts) {
    current = current ? `${current}/${part}` : part
    if (!(await fs.exists(current))) {
      await fs.createDirectory(current)
      created?.(current)
    }
  }
}

/**
 * Writes a text or binary file and publishes the change. The caller has reserved the path. Binary
 * files have no text in the build session.
 */
export async function writeProjectAsset(options: ProjectAssetWriterOptions): Promise<void> {
  const { fs, sources, kind } = options
  const file = 'file' in options ? options.file : undefined
  const path = 'file' in options ? options.file.path : options.path
  const active = () => sources.active && options.isCurrent?.() !== false
  const current = () => active() && !file?.hasNewerEdits?.()
  let content =
    typeof options.content === 'string' ? options.content : new Uint8Array(options.content)
  if (!active()) return
  await ensureProjectParentDirectories(fs, path)
  if (!active()) return
  const created = !(await fs.exists(path))
  if (!active()) return
  if (typeof content === 'string' && (created || path.startsWith('salp/')))
    content = await projectFormatter(fs)(path, content)
  if (file?.checkDisk) await file.checkDisk()
  if (!active()) return
  options.beforeWrite?.()
  if (typeof content === 'string') await fs.writeText(path, content)
  else {
    const writing = fs.writeBytes(path, content)
    // The draft may already have arrived while checking the file or creating its parents.
    if (file?.hasNewerEdits?.()) projectChanges(options.session).protectDraft(path)
    await writing
  }
  if (!current()) return
  options.written?.(content)
  const text = typeof content === 'string' ? content : null
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  sources.setDocument(path, bytes, false)
  if (kind) options.emitAssetChange?.({ path, kind, content: bytes })
  try {
    await projectChanges(options.session).publish(
      {
        fs,
        isCurrent: current,
        notifyLsp: (path, source) =>
          options.notifyWorkspaceFileChange(path, source, {
            emitAssetChange: text !== null && !kind
          }),
        scheduleWatch: () => options.scheduleWatchBuild?.(path)
      },
      // A new text file is published as `save`, so that the build session reads it from disk.
      [
        file
          ? { kind: 'saveBytes', path, created }
          : { kind: created && text === null ? 'add' : 'save', path, content: text ?? '' }
      ]
    )
  } catch (error) {
    if (current()) throw error
  }
  if (!current()) return
  if (changesFileList(path, created)) options.fileListChanged?.()
  void options.refreshGitStatus?.()
}
