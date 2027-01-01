import type { AssetKind } from '@salplabs/asset-source'
import type { ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { projectFormatter } from './projectFormatting'
import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { dispatchWorkspaceMutations } from './workspaceEvents'
import { turnsOf, type FileChangeNotifications } from '~/project/projectOperation'

/** Of the files whose bytes editors change, which are images and structures. */
export const assetKindOf = (path: string): AssetKind =>
  /\.mcstructure$/i.test(path) ? 'unknown' : 'texture'

type ProjectAssetWriterOptions = {
  sources: WorkspaceSources
  fs: ProjectFileSystem
  /** Nothing is written or published any more once this is false. */
  isCurrent?: () => boolean
  /** The file is written, but newer contents are published already and stay. */
  hasNewerEdits?: () => boolean
  session: ProjectSession
  path: string
  content: string | Uint8Array
  kind?: AssetKind
  beforeWrite?(): void
  written?(source: string | Uint8Array, created: boolean): void
  notifyWorkspaceFileChange: FileChangeNotifications
  emitAssetChange?: (change: { path: string; kind: AssetKind; content?: Uint8Array }) => void
  scheduleWatchBuild?: (path?: string) => void
  markProjectIndexDirty?: () => void
  refreshGitStatus?: () => Promise<unknown>
}

/** Create every missing parent directory before writing a project asset. */
export async function ensureProjectParentDirectories(
  fs: ProjectFileSystem,
  path: string
): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  let current = ''
  for (const part of parts) {
    current = current ? `${current}/${part}` : part
    if (!(await fs.exists(current))) await fs.createDirectory(current)
  }
}

/**
 * Writes a text or binary file and publishes the change. The caller has reserved the path. Binary
 * files have no text in the build session.
 */
export async function writeProjectAsset(options: ProjectAssetWriterOptions): Promise<void> {
  const { fs, sources, path, kind } = options
  const active = () => sources.active && options.isCurrent?.() !== false
  const current = () => active() && !options.hasNewerEdits?.()
  let content =
    typeof options.content === 'string' ? options.content : new Uint8Array(options.content)
  if (!active()) return
  await ensureProjectParentDirectories(fs, path)
  if (!active()) return
  const created = !(await fs.exists(path))
  if (!active()) return
  if (typeof content === 'string' && (created || path.startsWith('salp/')))
    content = await projectFormatter(fs)(path, content)
  if (!active()) return
  options.beforeWrite?.()
  if (typeof content === 'string') await fs.writeText(path, content)
  else await fs.writeBytes(path, content)
  if (!current()) return
  options.written?.(content, created)
  const text = typeof content === 'string' ? content : null
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  sources.setDocument(path, bytes, false)
  if (kind) options.emitAssetChange?.({ path, kind, content: bytes })
  try {
    await turnsOf(options.session).enqueue(() =>
      dispatchWorkspaceMutations(
        {
          session: options.session,
          fs,
          isCurrent: current,
          notifyLsp: (path, source) =>
            options.notifyWorkspaceFileChange(path, source, {
              emitAssetChange: text !== null && !kind
            }),
          scheduleWatch: () => options.scheduleWatchBuild?.(path)
        },
        // A new text file is published as `save`, so that the build session reads it from disk.
        [{ kind: created && text === null ? 'add' : 'save', path, content: text ?? '' }]
      )
    )
  } catch (error) {
    if (current()) throw error
  }
  if (!current()) return
  options.markProjectIndexDirty?.()
  void options.refreshGitStatus?.()
}
