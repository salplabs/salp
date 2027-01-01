import type { BuildChange, OpenedProject, ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { configuredWorldFilter } from '~/files/workspaceEvents'

type WrittenChange = Exclude<BuildChange, string>

/**
 * Remember what the IDE writes to `opened` and tell its session before the next
 * tracked build. Saves that already told the session aren't repeated.
 */
export function trackProjectWrites(opened: OpenedProject): void {
  const { fs, session } = opened
  const written = new Map<string, WrittenChange>()
  let scanRequired = false

  /** Note `paths` once `write` ran, even if it failed halfway. */
  async function noting(
    kind: 'upsert' | 'rescan',
    paths: string[],
    write: () => Promise<void>
  ): Promise<void> {
    try {
      await write()
    } finally {
      const normalized = paths.map(normalizeDocumentPath)
      const isWorld = await configuredWorldFilter(fs, normalized, () => {
        // Withheld paths may be pack sources. Let the session discover them.
        scanRequired = true
      })
      for (const path of normalized)
        if (!/^salp\/\.local(?:\/|$)/i.test(path) && !isWorld(path))
          written.set(path, { path, kind })
    }
  }

  /** Tell the session; changes it didn't take stay due. */
  async function tell<T>(changes: WrittenChange[], told: Promise<T>): Promise<T> {
    try {
      return await told
    } catch (error) {
      for (const change of changes) if (!written.has(change.path)) written.set(change.path, change)
      throw error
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
  opened.session = {
    ...session,
    build(progress, options) {
      const changes = [...written.values()]
      written.clear()
      if (scanRequired) {
        scanRequired = false
        return session.build(progress, { ...options, tracked: false }).catch(error => {
          scanRequired = true
          throw error
        })
      }
      if (!options?.tracked || !changes.length) return session.build(progress, options)
      // The session runs both in order; a cancel in between stops the build.
      const told = tell(changes, session.applyChanges(changes))
      return Promise.all([session.build(progress, options), told]).then(([stats]) => stats)
    },
    applyChanges(changes, progress) {
      const repeated: WrittenChange[] = []
      for (const change of changes) {
        const { path, kind } =
          typeof change === 'string' ? { path: change, kind: 'upsert' } : change
        const own = written.get(normalizeDocumentPath(path))
        if (own?.kind !== 'upsert' || (kind ?? 'upsert') !== 'upsert') continue
        written.delete(own.path)
        repeated.push(own)
      }
      const told = session.applyChanges(changes, progress)
      return repeated.length ? tell(repeated, told) : told
    }
  }
}
