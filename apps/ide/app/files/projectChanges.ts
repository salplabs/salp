import { SerialQueue, createLatestValueQueue, type LatestValueQueue } from '@salplabs/task-queue'
import type { BuildChange, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { dispatchWorkspaceMutations, type WorkspaceMutation } from './workspaceEvents'
import type { FileChangeNotifications, ProjectOperation } from '~/project/projectOperation'
import type { Edit } from './useProjectOverlays'

export type IndexEntry = {
  path: string
  source: string | null
  document?: { snapshot(): { readonly source: string } }
}
type WrittenChange = Exclude<BuildChange, string>
type Sinks = Omit<Parameters<typeof dispatchWorkspaceMutations>[0], 'session'>
const owners = new WeakMap<ProjectSession, ReturnType<typeof createChanges>>()

/** One order for disk changes, editor revisions and builds of an open project. */
export function projectChanges(session: ProjectSession) {
  let owner = owners.get(session)
  if (!owner) {
    owner = createChanges(session)
    owners.set(session, owner)
    owners.set(owner.session, owner)
  }
  return owner
}

function createChanges(session: ProjectSession) {
  const turns = new SerialQueue({ defer: true })
  const written = new Map<string, WrittenChange>()
  const edits = new Map<string, { edit: Edit; done: Promise<void> }>()
  const language = new Map<string, LatestValueQueue<Edit>>()
  let lifetime: AbortSignal | undefined
  let activeEdit: Promise<void> | undefined
  let scanRequired = false
  let waiting: AbortController | undefined

  // The language server can take seconds. Subsequent edits and builds need only the session.
  function notify(edit: Edit, failed: (edit: Edit, error: unknown) => void) {
    if (!lifetime) {
      lifetime = edit.operation.controller.signal
      lifetime.addEventListener(
        'abort',
        () => {
          for (const queue of language.values()) queue.dispose()
          language.clear()
          lifetime = undefined
        },
        { once: true }
      )
    }
    const { path } = edit
    let queue = language.get(path)
    if (!queue) {
      queue = createLatestValueQueue(async current => {
        if ('source' in current && current.operation.isCurrent())
          await current.notify(path, current.source, { overlay: true })
      })
      language.set(path, queue)
    }
    const start = queue.idle
    const sent = queue.push(edit)
    if (start)
      void sent
        .catch(error => failed(edit, error))
        .then(() => {
          if (queue.idle && language.get(path) === queue) language.delete(path)
        })
  }

  // A queued draft must never arrive after a save or restore the old name after a move.
  async function beforeDisk(changes: readonly { path: string; to?: string }[]) {
    for (const { path, to } of changes) {
      const earlier = language.get(normalizeDocumentPath(path))
      if (earlier) await earlier.flush().catch(() => {}) // Already reported by notify.
      const target = to && language.get(normalizeDocumentPath(to))
      if (target) await target.flush().catch(() => {})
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

  const send: ProjectSession['applyChanges'] = (changes, progress) => {
    if (!written.size)
      return progress ? session.applyChanges(changes, progress) : session.applyChanges(changes)
    const repeated: WrittenChange[] = []
    const before: WrittenChange[] = []
    for (const change of changes) {
      const { path, kind } = typeof change === 'string' ? { path: change, kind: 'upsert' } : change
      const own = written.get(normalizeDocumentPath(path))
      if (!own) continue
      // A later upsert would clear the edit. Apply both in disk order.
      if (kind === 'overlay' || kind === 'binary-overlay') before.push(own)
      else if ((kind ?? 'upsert') !== 'upsert' && kind !== 'rescan' && kind !== 'remove') continue
      written.delete(own.path)
      repeated.push(own)
    }
    const batch = before.length ? [...before, ...changes] : changes
    const told = progress ? session.applyChanges(batch, progress) : session.applyChanges(batch)
    return repeated.length ? tell(repeated, told) : told
  }
  const build: ProjectSession['build'] = (progress, options) => {
    const changes = [...written.values()]
    written.clear()
    if (scanRequired || (!options?.tracked && changes.length)) {
      scanRequired = false
      return session
        .build(progress, options?.tracked ? { ...options, tracked: false } : options)
        .catch(error => {
          scanRequired = true
          throw error
        })
    }
    if (!options?.tracked || !changes.length) return session.build(progress, options)
    // The session runs both in order; a cancel in between stops the build.
    const told = tell(changes, session.applyChanges(changes))
    return Promise.all([session.build(progress, options), told]).then(([stats]) => stats)
  }

  const tracked: ProjectSession = {
    ...session,
    applyChanges: (changes, progress) => turns.enqueue(() => send(changes, progress)),
    build(progress, options) {
      const pending = turns.pending
      if (!pending) return build(progress, options)
      const { signal } = (waiting ??= new AbortController())
      const start = () => {
        signal.throwIfAborted()
        return build(progress, options)
      }
      // The sender of a change reports its failure.
      return pending.then(start, start)
    },
    cancel() {
      waiting?.abort()
      waiting = undefined
      session.cancel()
    }
  }

  return {
    session: tracked,
    disk(path: string, kind: 'upsert' | 'rescan') {
      written.set(path, { path, kind })
    },
    requireScan() {
      scanRequired = true
    },
    async flush() {
      // The tail can succeed after an earlier edit failed on another file.
      await Promise.all([activeEdit, ...Array.from(edits.values(), entry => entry.done)])
      await turns.flush()
      await Promise.all(Array.from(language.values(), queue => queue.flush()))
    },
    apply(snapshot: () => BuildChange[]) {
      return turns.enqueue(async () => {
        const changes = snapshot()
        if (changes.length) await send(changes)
      })
    },
    /** A rescan already covered these paths in the build. Only the index needs their text. */
    index(operation: ProjectOperation, notify: FileChangeNotifications, entries: IndexEntry[]) {
      return turns.enqueue(async () => {
        if (language.size) await beforeDisk(entries)
        operation.assertCurrent()
        if (notify.batch) {
          const batch = entries.map(({ path, source, document }) => ({
            path,
            source: document?.snapshot().source ?? source
          }))
          await operation.run(() => notify.batch!(batch))
        } else
          for (const { path, source, document } of entries)
            await operation.run(() => notify(path, document?.snapshot().source ?? source))
      })
    },
    publish(sinks: Sinks, changes: WorkspaceMutation[]) {
      return turns.enqueue(async () => {
        if (language.size) await beforeDisk(changes)
        await dispatchWorkspaceMutations({ ...sinks, session: { applyChanges: send } }, changes)
      })
    },
    edit(
      edit: Edit,
      showBytes: (edit: Edit & { bytes: Uint8Array }) => void,
      failed: (edit: Edit, error: unknown) => void
    ) {
      const { path } = edit
      const pending = edits.get(path)
      if (pending) {
        pending.edit = edit
        return pending.done
      }
      const done = turns.enqueue(async () => {
        const { edit: latest, done } = edits.get(path)!
        edits.delete(path)
        if (!latest.operation.isCurrent()) return
        activeEdit = done
        try {
          const change: BuildChange = !latest.dirty
            ? { path, kind: 'upsert' }
            : 'bytes' in latest
              ? { path, kind: 'binary-overlay', bytes: Array.from(latest.bytes) }
              : { path, kind: 'overlay', source: latest.source }
          await send([change])
          if (!latest.operation.isCurrent()) return
          if ('bytes' in latest) showBytes(latest)
          else notify(latest, failed)
        } catch (error) {
          if (!edits.has(path)) failed(latest, error)
          throw error
        } finally {
          activeEdit = undefined
        }
      })
      edits.set(path, { edit, done })
      return done
    }
  }
}
