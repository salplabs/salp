import type { BuildChange, ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { configuredWorldFilter } from './workspaceEvents'

type DiskChanges = Map<string, 'upsert' | 'rescan' | 'refresh'>

/** Writes remain due until the session acknowledges them or a build reads the whole project. */
export function sessionWrites(session: ProjectSession) {
  let written: DiskChanges = new Map()
  const pendingDisk = new Set<DiskChanges>()
  let scanRequired = false

  function requireScan() {
    scanRequired = true
  }

  function track(fs: ProjectFileSystem): ProjectFileSystem {
    async function noting(kind: 'upsert' | 'rescan', paths: string[], write: () => Promise<void>) {
      const batch: DiskChanges = new Map()
      for (const path of paths) batch.set(normalizeDocumentPath(path), kind)
      pendingDisk.add(batch)
      let committed = false
      try {
        await write()
        committed = true
      } finally {
        const isWorld = await configuredWorldFilter(fs, paths, requireScan)
        pendingDisk.delete(batch)
        // A partial write may change the saved copy, but never acknowledges a draft.
        for (const [path, change] of batch)
          if (!/^salp\/\.local(?:\/|$)/i.test(path) && !isWorld(path))
            written.set(path, committed ? change : 'refresh')
      }
    }

    return {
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
  }

  // A late upsert would clear the draft. A saved-source refresh keeps overlays intact.
  function protectDraft(file: string) {
    const path = normalizeDocumentPath(file)
    if (written.get(path) === 'upsert') written.set(path, 'refresh')
    for (const batch of pendingDisk) if (batch.get(path) === 'upsert') batch.set(path, 'refresh')
  }

  /** Tell the session; changes it didn't take stay due. */
  async function tell<T>(changes: DiskChanges, told: Promise<T>): Promise<T> {
    pendingDisk.add(changes)
    try {
      return await told
    } catch (error) {
      for (const [path, kind] of changes) if (!written.has(path)) written.set(path, kind)
      throw error
    } finally {
      pendingDisk.delete(changes)
    }
  }

  const apply: ProjectSession['applyChanges'] = (changes, progress) => {
    if (pendingDisk.size)
      for (const change of changes)
        if (
          typeof change !== 'string' &&
          (change.kind === 'overlay' || change.kind === 'binary-overlay')
        )
          protectDraft(change.path)
    if (!written.size)
      return progress ? session.applyChanges(changes, progress) : session.applyChanges(changes)
    const repeated: DiskChanges = new Map()
    const before: BuildChange[] = []
    for (const change of changes) {
      const path = normalizeDocumentPath(typeof change === 'string' ? change : change.path)
      const kind = typeof change === 'string' ? 'upsert' : (change.kind ?? 'upsert')
      const overlay = kind === 'overlay' || kind === 'binary-overlay'
      const own = written.get(path)
      if (!own) continue
      // An upsert is safe in the same batch as the draft that replaces it.
      if (overlay) before.push({ path, kind: own === 'refresh' ? 'upsert' : own })
      else if (kind !== 'upsert' && kind !== 'rescan' && kind !== 'remove') continue
      written.delete(path)
      repeated.set(path, own)
    }
    const batch = before.length ? [...before, ...changes] : changes
    const told = progress ? session.applyChanges(batch, progress) : session.applyChanges(batch)
    return repeated.size ? tell(repeated, told) : told
  }

  let acceptance: Promise<void> | undefined

  // Exports have no full-build option. A root rescan refreshes saved inputs
  // without discarding overlays, including during recovery from partial writes.
  function reconcile(mode: 'tracked' | 'full' | 'export'): Promise<void> | undefined {
    if (acceptance) return acceptance.then(() => reconcile(mode))
    if (mode === 'full' || (!scanRequired && !written.size)) return
    const changes: BuildChange[] = []
    if (!scanRequired)
      for (const [path, kind] of written) {
        if (kind === 'refresh') {
          scanRequired = true
          break
        }
        changes.push({ path, kind })
      }
    const scan = scanRequired
    if (scan) {
      if (mode !== 'export') return
      changes.length = 0
      changes.push({ path: '', kind: 'rescan' })
      scanRequired = false
    }
    const due = written
    written = new Map()
    acceptance = tell(due, session.applyChanges(changes)).then(
      () => {
        acceptance = undefined
      },
      error => {
        acceptance = undefined
        if (scan) requireScan()
        throw error
      }
    )
    return acceptance
  }

  const build: ProjectSession['build'] = (progress, options) => {
    if (!scanRequired && (!written.size || options?.tracked))
      return session.build(progress, options)
    scanRequired = false
    written.clear()
    return session
      .build(progress, options?.tracked ? { ...options, tracked: false } : options)
      .catch(error => {
        requireScan()
        throw error
      })
  }

  return { track, protectDraft, requireScan, apply, reconcile, build }
}
