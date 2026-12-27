import type { AssetKind } from '@salpland/asset-source'
import type { ProjectFileSystem, ProjectSession } from '@salpland/ide-runtime/protocol'
import type { WorkspaceSources } from '@salpland/ide-core/workspace'
import {
  configuredWorldFilter,
  isBinaryProjectAsset,
  isIndexedBinaryAsset,
  isPathIndexedBinaryAsset
} from './workspaceEvents'

export type WorkspaceFileChangeNotificationOptions = {
  /** The caller emits a richer asset event, usually with binary content. */
  emitAssetChange?: boolean
}

type ProjectAssetWriterOptions = {
  sources: WorkspaceSources
  fs: ProjectFileSystem
  /** Suppress publication when the originating workspace or resource changed. */
  isCurrent?: () => boolean
  session: ProjectSession
  path: string
  bytes: Uint8Array
  kind: AssetKind
  notifyWorkspaceFileChange: (
    path: string,
    source: string | null,
    options?: WorkspaceFileChangeNotificationOptions
  ) => Promise<void>
  emitAssetChange?: (change: { path: string; kind: AssetKind; content?: Uint8Array }) => void
  scheduleWatchBuild?: (path?: string) => void
  markProjectIndexDirty?: () => void
  refreshGitStatus?: () => Promise<unknown>
}

type ProjectTextAssetWriterOptions = Omit<ProjectAssetWriterOptions, 'bytes' | 'kind'> & {
  source: string
  /** Omit to let the workspace notification classify and publish the text source. */
  kind?: AssetKind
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
 * Persist a generated binary asset and update every project-facing index once.
 * Binary assets have no build-session source body, so the asset event carries
 * the bytes while the language service receives an empty source notification.
 */
export async function writeProjectAssetBytes(options: ProjectAssetWriterOptions): Promise<void> {
  const copy = new Uint8Array(options.bytes)
  if (!options.sources.active || options.isCurrent?.() === false) return
  await ensureProjectParentDirectories(options.fs, options.path)
  if (!options.sources.active || options.isCurrent?.() === false) return
  const isNew = !(await options.fs.exists(options.path))
  if (!options.sources.active || options.isCurrent?.() === false) return
  await options.fs.writeBytes(options.path, copy)
  if (!options.sources.active || options.isCurrent?.() === false) return

  options.sources.setDocument(options.path, copy, false)
  if (!options.sources.active || options.isCurrent?.() === false) return
  options.emitAssetChange?.({ path: options.path, kind: options.kind, content: copy })
  if (!options.sources.active || options.isCurrent?.() === false) return
  const isWorld = await configuredWorldFilter(options.fs, [options.path])
  if (!options.sources.active || options.isCurrent?.() === false) return
  // The language index lists binary assets by path, so it hears about new ones.
  // It also reads structure bytes (jigsaw connectors, previews) and loads them
  // itself, so it hears about every saved structure.
  if (
    !isBinaryProjectAsset(options.path) ||
    isIndexedBinaryAsset(options.path, isWorld) ||
    (isNew && isPathIndexedBinaryAsset(options.path, isWorld))
  ) {
    await options.notifyWorkspaceFileChange(options.path, '', { emitAssetChange: false })
  }
  if (!options.sources.active || options.isCurrent?.() === false) return
  options.scheduleWatchBuild?.(options.path)
  options.markProjectIndexDirty?.()
  void options.refreshGitStatus?.()
}

/** Persist a generated text asset and register its canonical source. */
export async function writeProjectAssetText(options: ProjectTextAssetWriterOptions): Promise<void> {
  if (!options.sources.active || options.isCurrent?.() === false) return
  await ensureProjectParentDirectories(options.fs, options.path)
  if (!options.sources.active || options.isCurrent?.() === false) return
  await options.fs.writeText(options.path, options.source)
  if (!options.sources.active || options.isCurrent?.() === false) return

  const content = new TextEncoder().encode(options.source)
  options.sources.setDocument(options.path, content, false)
  if (!options.sources.active || options.isCurrent?.() === false) return
  await options.session.applyChanges([{ path: options.path, kind: 'upsert' }])
  if (!options.sources.active || options.isCurrent?.() === false) return
  if (options.kind !== undefined)
    options.emitAssetChange?.({ path: options.path, kind: options.kind, content })
  if (!options.sources.active || options.isCurrent?.() === false) return
  await options.notifyWorkspaceFileChange(options.path, options.source, {
    emitAssetChange: options.kind === undefined
  })
  if (!options.sources.active || options.isCurrent?.() === false) return
  options.scheduleWatchBuild?.(options.path)
  options.markProjectIndexDirty?.()
  void options.refreshGitStatus?.()
}
