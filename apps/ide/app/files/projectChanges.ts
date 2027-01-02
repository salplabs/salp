import { SerialQueue, createLatestValueQueue, type LatestValueQueue } from '@salplabs/task-queue'
import { captureSessionChanges } from '@salplabs/ide-runtime/protocol'
import { sessionWrites } from './sessionWrites'
import type {
  BuildChange,
  ProjectFileSystem,
  ProjectSession,
  OpenedProject
} from '@salplabs/ide-runtime/protocol'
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

export function trackProjectWrites(opened: OpenedProject) {
  const owner = projectChanges(opened.session)
  opened.session = owner.session
  opened.fs = owner.track(opened.fs)
}

function createChanges(session: ProjectSession) {
  const turns = new SerialQueue({ defer: true })
  const disk = sessionWrites(session)
  const edits = new Map<string, { edit: Edit; done: Promise<void> }>()
  const language = new Map<string, LatestValueQueue<Edit>>()
  let lifetime: AbortSignal | undefined
  const flushing = new Set<unknown[]>()
  // A rescan preserves drafts, including any still attached to a retired path.
  // Keep failed removals and moves until the session acknowledges their replacements.
  let retrying:
    | {
        changes: Map<string, Exclude<BuildChange, string> | ProjectOperation['sources']>
        notifications: Map<string, Notification>
        sinks: Sinks
        assertCurrent(): void
      }
    | undefined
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
    // A queued draft must never restore the old name after a move.
    async language(changes: readonly (WorkspaceMutation | { path: string })[]) {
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

  async function send(
    changes: BuildChange[],
    progress?: Parameters<ProjectSession['applyChanges']>[1],
    delivery?: (Publication & { mutations: WorkspaceMutation[] }) | (() => void)
  ) {
    const publication = typeof delivery === 'function' ? undefined : delivery
    const retry: BuildChange[] = []
    if (retrying) {
      const replaced = new Set<string>()
      for (const change of changes) {
        if (typeof change !== 'string' && (change.kind === 'rescan' || change.kind === 'directory'))
          continue
        const path = normalizeDocumentPath(typeof change === 'string' ? change : change.path)
        if (!retrying.changes.has(path)) continue
        replaced.add(path)
        // Another rejection must not restore older text in either consumer.
        const next = typeof change === 'string' ? { path, kind: 'upsert' as const } : change
        retrying.changes.set(path, next)
        if (next.kind === 'remove') retrying.notifications.set(path, { path, source: null })
        else if (next.kind === 'overlay' && next.source !== undefined)
          retrying.notifications.set(path, { path, source: next.source.toString() })
        else if (next.kind !== 'binary-overlay') retrying.notifications.delete(path)
      }
      for (const [path, change] of retrying.changes)
        if (!replaced.has(path))
          retry.push(
            'captureDraft' in change
              ? (change.captureDraft(path) ?? { path, kind: 'upsert' })
              : change
          )
    }
    let result
    try {
      result = await disk.apply(retry.length ? [...retry, ...changes] : changes, progress)
    } catch (error) {
      const retire = publication?.mutations.some(m => 'to' in m || m.kind === 'unlink')
      // A Git worktree change can request a rescan directly, without a publication.
      if (!retire && changes.some(change => typeof change !== 'string' && change.kind === 'rescan'))
        disk.requireScan()
      if (publication && retire) {
        const { sinks, assertCurrent, mutations } = publication
        const pending = (retrying ??= {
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
      if (retrying && publication)
        for (const entry of publication.notifications) {
          const path = normalizeDocumentPath(entry.path)
          if (retire || retrying.changes.has(path)) retrying.notifications.set(path, entry)
        }
      throw error
    }
    // A language failure must never replay changes the session already accepted.
    if (retrying) {
      const accepted = retrying
      retrying = undefined
      if (publication)
        for (const entry of publication.notifications)
          accepted.notifications.delete(normalizeDocumentPath(entry.path))
      const earlier = announce(
        { ...accepted, notifications: [...accepted.notifications.values()] },
        result?.revision
      )
      if (!delivery) await earlier
      else {
        // The retry and the newly accepted change have independent consumers.
        const outcomes = await Promise.allSettled([
          earlier,
          typeof delivery === 'function'
            ? Promise.resolve().then(delivery)
            : announce(delivery, result?.revision)
        ])
        for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
      }
    } else if (typeof delivery === 'function') delivery()
    else if (publication) await announce(publication, result?.revision)
    return result
  }

  // Path reservations allow independent plans to write concurrently. Publication
  // must see the whole plan, including compensation after a failed handoff.
  const plans = new Set<Promise<unknown>>()
  function afterChanges<T>(mode: 'tracked' | 'full' | 'export', run: () => Promise<T>): Promise<T> {
    const pending = turns.pending
    const admitted = plans.size
      ? Promise.allSettled(pending ? [...plans, pending] : plans)
      : pending?.catch(() => {})
    const ready =
      admitted || retrying
        ? afterTurns((waiting ??= new AbortController()).signal)
        : disk.reconcile(mode)
    if (!ready) return run()
    const { signal } = (waiting ??= new AbortController())
    return ready.then(() => {
      signal.throwIfAborted()
      return run()
    })

    async function afterTurns(signal: AbortSignal) {
      if (admitted) await admitted
      signal.throwIfAborted()
      if (retrying) {
        await turns.enqueue(() => retrying && send([]))
        signal.throwIfAborted()
      }
      return disk.reconcile(mode)
    }
  }

  const tracked: ProjectSession = {
    ...session,
    applyChanges(changes, progress) {
      // The public session borrows caller buffers only for the duration of this call.
      const captured = captureSessionChanges(changes)
      return turns.enqueue(() => send(captured, progress))
    },
    build: (progress, options) =>
      afterChanges(options?.tracked ? 'tracked' : 'full', () => disk.build(progress, options)),
    ...(session.exportSession && {
      exportSession: request => afterChanges('export', () => session.exportSession!(request))
    }),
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
    protectDraft: disk.protectDraft,
    track: disk.track,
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
    async runPlan<T>(work: () => Promise<T>) {
      const plan = work()
      plans.add(plan)
      try {
        return await plan
      } finally {
        plans.delete(plan)
      }
    },
    publishPlan(
      paths: readonly { path: string }[],
      snapshot: () => BuildChange[],
      announce: () => Promise<void>
    ) {
      return turns.enqueue(async () => {
        if (language.size) await waitFor.language(paths)
        const changes = snapshot()
        if (changes.length) await send(changes)
        await announce()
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
          function deliver() {
            if (!latest.operation.isCurrent()) return
            if ('bytes' in latest) showBytes(latest)
            else notify(latest, failed)
          }
          if (retrying) await send([change], undefined, deliver)
          else {
            await disk.apply([change])
            deliver()
          }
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
