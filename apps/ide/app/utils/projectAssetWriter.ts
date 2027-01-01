import type { AssetKind } from '@salplabs/asset-source'
import type { ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { projectFormatter } from './projectFormatting'
import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { dispatchWorkspaceMutations } from './workspaceEvents'
import type { FileChangeNotifications } from './projectOperation'

type ProjectAssetWriterOptions = {
  sources: WorkspaceSources
  fs: ProjectFileSystem
  /** Suppress publication when the originating workspace or resource changed. */
  isCurrent?: () => boolean
  session: ProjectSession
  path: string
  content: string | Uint8Array
  kind?: AssetKind
  writeFile(path: string, write: () => Promise<void>): Promise<void>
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
 * Writes a text or binary file and publishes the change. Binary files have no text in the build
 * session.
 */
export async function writeProjectAsset(options: ProjectAssetWriterOptions): Promise<void> {
  const { fs, sources, path, kind } = options
  const current = () => sources.active && options.isCurrent?.() !== false
  let content =
    typeof options.content === 'string' ? options.content : new Uint8Array(options.content)
  return options.writeFile(path, async () => {
    if (!current()) return
    await ensureProjectParentDirectories(fs, path)
    if (!current()) return
    const created = !(await fs.exists(path))
    if (!current()) return
    if (typeof content === 'string' && (created || path.startsWith('salp/')))
      content = await projectFormatter(fs)(path, content)
    if (!current()) return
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
      await dispatchWorkspaceMutations(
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
    } catch (error) {
      if (current()) throw error
    }
    if (!current()) return
    options.markProjectIndexDirty?.()
    void options.refreshGitStatus?.()
  })
}
