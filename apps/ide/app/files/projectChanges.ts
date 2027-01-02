import { SerialQueue, createLatestValueQueue, type LatestValueQueue } from '@salplabs/task-queue'
import type { BuildChange, ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { workspaceBatch, type WorkspaceMutation } from './workspaceEvents'
import {
  StaleProjectOperation,
  type FileChangeNotifications,
  type ProjectOperation
} from '~/project/projectOperation'
import { saveDocument, type SavedDocument } from './documentWriter'
import { nullIfMissing } from './notFound'
import type { Edit } from './useProjectOverlays'

export type IndexEntry = {
  path: string
  source: string | null
  document?: { snapshot(): { readonly source: string } }
}
type DiskChanges = Map<string, 'upsert' | 'rescan' | 'refresh'>
type Sinks = {
  fs: ProjectFileSystem
  isCurrent?: () => boolean
  notifyLsp: (path: string, source: string | null, revision?: number) => Promise<void>
  notifyLspBatch?: (changes: readonly Notification[]) => Promise<void>
  scheduleWatch?: () => void
}
type Notification = { path: string; source: string | null; revision?: number }
type Publication = {
  sinks: Sinks
  notifications: Notification[]
  assertCurrent(): void
}

async function announce({ sinks, notifications, assertCurrent }: Publication, revision?: number) {
  assertCurrent()
  if (notifications.length && sinks.notifyLspBatch) {
    for (const entry of notifications) entry.revision = revision
    await sinks.notifyLspBatch(notifications)
    assertCurrent()
  } else
    for (const { path, source } of notifications) {
      await sinks.notifyLsp(path, source, revision)
      assertCurrent()
    }
  sinks.scheduleWatch?.()
}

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
  let written: DiskChanges = new Map()
  const pendingDisk = new Set<DiskChanges>()
  const edits = new Map<string, { edit: Edit; done: Promise<void> }>()
  const language = new Map<string, LatestValueQueue<Edit>>()
  let lifetime: AbortSignal | undefined
  const flushing = new Set<unknown[]>()
  // A rescan preserves drafts, including any still attached to a retired path.
  // Keep failed move updates until the session acknowledges their replacements.
  let moved:
    | {
        changes: Map<string, Exclude<BuildChange, string> | ProjectOperation['sources']>
        notifications: Map<string, Notification>
        sinks: Sinks
        assertCurrent(): void
      }
    | undefined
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
        .catch(error => {
          for (const errors of flushing) errors.push(error)
          failed(edit, error)
        })
        .then(() => {
          if (queue.idle && language.get(path) === queue) language.delete(path)
        })
  }

  const waitFor = {
    // Builds take a snapshot of admitted work and may start synchronously.
    get session() {
      return turns.pending
    },
    // A queued draft must never restore the old name after a move.
    async language(changes: readonly (WorkspaceMutation | IndexEntry)[]) {
      for (const change of changes) {
        const { path } = change
        if ('kind' in change && (change.kind === 'unlink' || change.kind === 'rescan')) {
          // A folder removal also retires drafts of files that no longer have an editor.
          for (const [file, queue] of language)
            if (!path || documentPathSuffix(file, path) !== null)
              await queue.flush().catch(() => {}) // Already reported by notify.
          continue
        }
        const earlier = language.get(normalizeDocumentPath(path))
        if (earlier) await earlier.flush().catch(() => {})
        if ('to' in change) {
          const target = language.get(normalizeDocumentPath(change.to))
          if (target) await target.flush().catch(() => {})
        }
      }
    },
    async index() {
      // An earlier draft can fail and leave either queue while a later file is busy.
      const errors: unknown[] = []
      flushing.add(errors)
      try {
        await turns.flush()
        await Promise.all(Array.from(language.values(), queue => queue.flush()))
        if (errors.length) throw errors[0]
      } finally {
        flushing.delete(errors)
      }
    }
  }

  // A late upsert would clear the draft. A saved-source refresh keeps overlays intact.
  function protectDraft(file: string) {
    const path = normalizeDocumentPath(file)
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

  async function send(
    changes: BuildChange[],
    progress?: Parameters<ProjectSession['applyChanges']>[1],
    publication?: Publication & { mutations: WorkspaceMutation[] }
  ) {
    const retry: BuildChange[] = []
    if (moved) {
      const replaced = new Set<string>()
      for (const change of changes) {
        if (typeof change !== 'string' && (change.kind === 'rescan' || change.kind === 'directory'))
          continue
        const path = normalizeDocumentPath(typeof change === 'string' ? change : change.path)
        if (!moved.changes.has(path)) continue
        replaced.add(path)
        // Another rejection must not restore older text in either consumer.
        const next = typeof change === 'string' ? { path, kind: 'upsert' as const } : change
        moved.changes.set(path, next)
        if (next.kind === 'remove') moved.notifications.set(path, { path, source: null })
        else if (next.kind === 'overlay' && next.source !== undefined)
          moved.notifications.set(path, { path, source: next.source.toString() })
        else if (next.kind !== 'binary-overlay') moved.notifications.delete(path)
      }
      for (const [path, change] of moved.changes)
        if (!replaced.has(path))
          retry.push(
            'captureDraft' in change
              ? (change.captureDraft(path) ?? { path, kind: 'upsert' })
              : change
          )
    }
    let result
    try {
      result = await apply(retry.length ? [...retry, ...changes] : changes, progress)
    } catch (error) {
      const move = publication?.mutations.some(m => 'to' in m)
      // A folder without open drafts publishes only rescans. If rejected,
      // the next tracked build also needs to rediscover its contents.
      if (publication && !move && publication.mutations.some(m => m.kind === 'rescan'))
        scanRequired = true
      if (publication && move) {
        const { sinks, assertCurrent, mutations } = publication
        const pending = (moved ??= {
          changes: new Map(),
          notifications: new Map(),
          sinks,
          assertCurrent
        })
        // Hold the source owner, so retry reads current bytes without retaining copies.
        const binary = mutations.find(m => m.kind === 'moveBytes')
        for (const change of changes) {
          if (typeof change === 'string') continue
          pending.changes.set(
            normalizeDocumentPath(change.path),
            change.kind === 'binary-overlay' && binary ? binary.sources : change
          )
        }
      }
      if (moved && publication)
        for (const entry of publication.notifications) {
          const path = normalizeDocumentPath(entry.path)
          if (move || moved.changes.has(path)) moved.notifications.set(path, entry)
        }
      throw error
    }
    // A language failure must never replay changes the session already accepted.
    if (moved) {
      const accepted = moved
      moved = undefined
      if (publication)
        for (const entry of publication.notifications)
          accepted.notifications.delete(normalizeDocumentPath(entry.path))
      await announce(
        { ...accepted, notifications: [...accepted.notifications.values()] },
        result?.revision
      )
    }
    if (publication) await announce(publication, result?.revision)
    return result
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
  const build: ProjectSession['build'] = (progress, options) => {
    if (!scanRequired && !written.size) return session.build(progress, options)
    const due = written
    written = new Map()
    const changes: BuildChange[] = []
    if (options?.tracked && !scanRequired)
      for (const [path, kind] of due) {
        if (kind === 'refresh') {
          scanRequired = true
          break
        }
        changes.push({ path, kind })
      }
    if (scanRequired || !options?.tracked) {
      scanRequired = false
      return session
        .build(progress, options?.tracked ? { ...options, tracked: false } : options)
        .catch(error => {
          scanRequired = true
          throw error
        })
    }
    // The session runs both in order; a cancel in between stops the build.
    const told = tell(due, session.applyChanges(changes))
    return Promise.all([session.build(progress, options), told]).then(([stats]) => stats)
  }

  const tracked: ProjectSession = {
    ...session,
    applyChanges: (changes, progress) => turns.enqueue(() => send(changes, progress)),
    build(progress, options) {
      const pending = waitFor.session
      if (!pending && !moved) return build(progress, options)
      const { signal } = (waiting ??= new AbortController())
      const start = () => {
        signal.throwIfAborted()
        return build(progress, options)
      }
      const ready = () => {
        signal.throwIfAborted()
        if (!moved) return start()
        return turns.enqueue(() => moved && send([])).then(start)
      }
      // The sender of a change reports its failure.
      return pending ? pending.then(ready, ready) : ready()
    },
    cancel() {
      waiting?.abort()
      waiting = undefined
      session.cancel()
    }
  }

  // Session failures retain outstanding writes. An index failure rejects the publisher
  // without repeating either the disk write or the accepted session revision.
  function publish(sinks: Sinks, mutations: WorkspaceMutation[]) {
    return turns.enqueue(async () => {
      if (language.size) await waitFor.language(mutations)
      const assertCurrent = () => {
        if (sinks.isCurrent?.() === false) throw new StaleProjectOperation()
      }
      assertCurrent()
      if (!mutations.length) return
      const { changes, notifications } = await workspaceBatch(sinks.fs, mutations, assertCurrent)
      assertCurrent()
      const publication = { sinks, notifications, assertCurrent, mutations }
      if (changes.length) await send(changes, undefined, publication)
      else await announce(publication)
    })
  }

  return {
    session: tracked,
    protectDraft,
    beginWrite(paths: string[], kind: 'upsert' | 'rescan') {
      const batch: DiskChanges = new Map()
      for (const path of paths) batch.set(path, kind)
      pendingDisk.add(batch)
      return (committed: boolean, include: (path: string) => boolean) => {
        pendingDisk.delete(batch)
        // A partial write may change the saved copy, but never acknowledges a draft.
        for (const [path, change] of batch)
          if (include(path)) written.set(path, committed ? change : 'refresh')
      }
    },
    requireScan() {
      scanRequired = true
    },
    /** Reserve only this path during I/O. Enter the session order once the write succeeds. */
    commit(
      document: SavedDocument,
      text: string,
      save: {
        operation: Pick<ProjectOperation, 'controller' | 'fs' | 'isCurrent'>
        notify: FileChangeNotifications
        write(path: string, text: string): Promise<void>
        failed(error: unknown): never
        scheduleWatch(path: string): void
        afterSave(path: string, created: boolean): Promise<void>
      }
    ) {
      const {
        operation: { controller, fs, isCurrent },
        notify
      } = save
      return saveDocument(document, text, {
        controller,
        read: path => nullIfMissing(() => fs.readText(path)),
        write: save.write,
        failed: save.failed,
        async publish(path, content, created) {
          await publish(
            {
              fs,
              isCurrent,
              notifyLsp: (path, source, revision) =>
                source === content ? notify(path, source, { revision }) : notify(path, source),
              scheduleWatch: () => save.scheduleWatch(path)
            },
            [{ kind: 'save', path, content, document }]
          )
          await save.afterSave(path, created)
        }
      })
    },
    waitFor,
    apply(snapshot: () => BuildChange[]) {
      return turns.enqueue(async () => {
        const changes = snapshot()
        if (changes.length) await send(changes)
      })
    },
    /** A rescan already covered these paths in the build. Only the index needs their text. */
    index(operation: ProjectOperation, notify: FileChangeNotifications, entries: IndexEntry[]) {
      return turns.enqueue(async () => {
        if (language.size) await waitFor.language(entries)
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
    publish,
    publishDraft(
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
        const { edit: latest } = edits.get(path)!
        edits.delete(path)
        if (!latest.operation.isCurrent()) return
        try {
          const change: BuildChange = !latest.dirty
            ? { path, kind: 'upsert' }
            : 'bytes' in latest
              ? { path, kind: 'binary-overlay', bytes: latest.bytes }
              : { path, kind: 'overlay', source: latest.source }
          await send([change])
          if (!latest.operation.isCurrent()) return
          if ('bytes' in latest) showBytes(latest)
          else notify(latest, failed)
        } catch (error) {
          for (const errors of flushing) errors.push(error)
          if (!edits.has(path)) failed(latest, error)
          throw error
        }
      })
      edits.set(path, { edit, done })
      return done
    }
  }
}
