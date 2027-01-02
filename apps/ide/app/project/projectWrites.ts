import type { OpenedProject, ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { projectChanges } from '~/files/projectChanges'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { configuredWorldFilter } from '~/files/workspaceEvents'

/** Observe writes even when a batch failed halfway through. */
export function trackProjectWrites(opened: OpenedProject): void {
  const { fs } = opened
  const changes = projectChanges(opened.session)
  opened.session = changes.session
  async function noting(kind: 'upsert' | 'rescan', paths: string[], write: () => Promise<void>) {
    const normalized = paths.map(normalizeDocumentPath)
    const finish = changes.beginWrite(normalized, kind)
    let committed = false
    try {
      await write()
      committed = true
    } finally {
      const isWorld = await configuredWorldFilter(fs, normalized, changes.requireScan)
      finish(committed, path => !/^salp\/\.local(?:\/|$)/i.test(path) && !isWorld(path))
    }
  }

  const tracked: ProjectFileSystem = {
    ...fs,
    writeText: (path, text) => noting('upsert', [path], () => fs.writeText(path, text)),
    writeBytes: (path, bytes) => noting('upsert', [path], () => fs.writeBytes(path, bytes)),
    ...(fs?.writeFiles
      ? {
          writeFiles: (files: readonly { path: string; bytes: Uint8Array }[]) =>
            noting(
              'upsert',
              files.map(file => file.path),
              () => fs.writeFiles!(files)
            )
        }
      : {}),
    createFile: (path, text) => noting('upsert', [path], () => fs.createFile(path, text)),
    // These paths may be folders, so the session looks at what is there now.
    remove: path => noting('rescan', [path], () => fs.remove(path)),
    rename: (from, to) => noting('rescan', [from, to], () => fs.rename(from, to)),
    copy: (from, to) => noting('rescan', [to], () => fs.copy(from, to))
  }

  opened.fs = tracked
}
