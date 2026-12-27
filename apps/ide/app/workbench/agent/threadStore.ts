import { STORAGE_AREAS } from '@salpland/ide-runtime/protocol'
import { browserStorage, readStored, removeStored } from '~/utils/persistentStorage'
import type { PersistentStorage } from '~/utils/persistentStorage'
import { draftIdOf } from './drafts'
import { createProjectRecords, recordPrefix } from './projectRecords'
import { sanitizeThread, type AgentThread } from './threads'

/** Archived threads count too, so they stay for a while. */
const THREAD_LIMIT = 120

/** Agent conversations, one record per thread so a save rewrites only what changed. */
export type ThreadStore = {
  load(projectKey: string): Promise<AgentThread[]>
  write(
    projectKey: string,
    changed: readonly AgentThread[],
    removed: readonly string[],
    /** Check the stored record inside the same transaction as the write or deletion. */
    accept?: (id: string, current: unknown) => boolean
  ): Promise<void>
}

/** The Desk first: it is never dropped for being old. */
const byRecency = (threads: readonly AgentThread[]) =>
  [...threads].sort((a, b) => Number(!!b.desk) - Number(!!a.desk) || b.updatedAt - a.updatedAt)

/** What the limit keeps, newest first. Threads put aside for later go before older finished ones. */
function withinLimit(threads: readonly AgentThread[]): AgentThread[] {
  const sorted = byRecency(threads)
  if (sorted.length <= THREAD_LIMIT) return sorted
  const waiting = sorted.filter(
    thread => thread.pinnedAt || thread.snooze || thread.resumeAt || thread.waits
  )
  const kept = new Set([...new Set([...waiting, ...sorted])].slice(0, THREAD_LIMIT))
  return sorted.filter(thread => kept.has(thread))
}

function readThreads(values: readonly unknown[]): AgentThread[] {
  return values.map(sanitizeThread).filter((thread): thread is AgentThread => !!thread)
}

/** Where threads lived before they had a database: one localStorage list per project. */
const legacyKey = (projectKey: string) => `salp-ide-agent:${projectKey}`

function legacyThreads(storage: PersistentStorage | null, projectKey: string): AgentThread[] {
  const raw = readStored(storage, legacyKey(projectKey))
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? readThreads(parsed) : []
  } catch {
    return []
  }
}

/** Without IndexedDB (tests, locked-down browsers) threads last as long as the page. */
export function createBrowserThreadStore(
  legacy: PersistentStorage | null = browserStorage()
): ThreadStore {
  const records = createProjectRecords(STORAGE_AREAS.agentThreads.path, 'threads')
  return {
    async load(projectKey) {
      const earlier = legacyThreads(legacy, projectKey)
      if (!records.available()) return earlier
      const prefix = recordPrefix(projectKey)
      const stored: unknown[] = []
      const keys = new Set<IDBValidKey>()
      await records.transact(earlier.length ? 'readwrite' : 'readonly', store =>
        records.scan(
          store,
          prefix,
          cursor => {
            stored.push(cursor.value)
            keys.add(cursor.key)
          },
          () => {
            for (const thread of earlier) {
              if (keys.has(prefix + thread.id)) continue
              store.put(thread, prefix + thread.id)
              stored.push(thread)
            }
          }
        )
      )
      // Only now are the moved threads durable.
      if (earlier.length) removeStored(legacy, legacyKey(projectKey))
      return readThreads(stored)
    },
    async write(projectKey, changed, removed, accept) {
      if (!records.available()) return
      const prefix = recordPrefix(projectKey)
      await records.transact('readwrite', store => {
        const write = (id: string, apply: () => void) => {
          if (!accept) return apply()
          const read = store.get(prefix + id)
          read.onsuccess = () => {
            if (accept(id, read.result)) apply()
          }
        }
        for (const id of removed) write(id, () => store.delete(prefix + id))
        for (const thread of changed) write(thread.id, () => store.put(thread, prefix + thread.id))
      })
    }
  }
}

/** Deterministic in-memory store for tests and embedded hosts. */
export function createMemoryThreadStore(): ThreadStore & {
  projects: Map<string, Map<string, AgentThread>>
} {
  const projects = new Map<string, Map<string, AgentThread>>()
  return {
    projects,
    async load(projectKey) {
      return structuredClone([...(projects.get(projectKey)?.values() ?? [])])
    },
    async write(projectKey, changed, removed, accept) {
      const threads = projects.get(projectKey) ?? new Map<string, AgentThread>()
      projects.set(projectKey, threads)
      for (const id of removed) if (!accept || accept(id, threads.get(id))) threads.delete(id)
      for (const thread of changed)
        if (!accept || accept(thread.id, threads.get(thread.id)))
          threads.set(thread.id, structuredClone(thread))
    }
  }
}

/** The read succeeded. Only the threads named by the conflict are blocked. */
export class ThreadConflict extends Error {}

/**
 * Orders loads and saves per project and writes only the difference. Threads are replaced, never
 * mutated, so identity tells which ones changed. A save removes only threads this session has
 * loaded, saved or deleted itself: one made before loading finishes, or beside another window, keeps
 * the rest.
 */
export function createThreadPersistence(
  store: ThreadStore,
  settled: (projectKey: string, error: unknown) => void
) {
  /** `complete` when the stored threads are among them, so one that is missing was deleted. */
  type Save = { threads: readonly AgentThread[]; complete: boolean }
  type Project = {
    saved: Map<string, AgentThread>
    /** After a storage failure, guard retries and queued changes until the project reopens. */
    recovering: boolean
    conflicts: Map<string, string>
    latest: Save | null
    /** Threads the user deleted that the database may still hold. */
    deleted: Set<string>
    pending: Promise<unknown>
  }
  const projects = new Map<string, Project>()
  function projectOf(key: string): Project {
    let project = projects.get(key)
    if (!project) {
      project = {
        saved: new Map(),
        recovering: false,
        conflicts: new Map(),
        latest: null,
        deleted: new Set(),
        pending: Promise.resolve()
      }
      projects.set(key, project)
    }
    return project
  }

  function matches(project: Project, id: string, current: unknown) {
    if (project.conflicts.has(id)) return false
    const saved = project.saved.get(id)
    if (!saved && current === undefined) return true
    if (saved && JSON.stringify(sanitizeThread(saved)) === JSON.stringify(sanitizeThread(current)))
      return true
    project.deleted.delete(id)
    project.conflicts.set(id, saved?.title ?? sanitizeThread(current)?.title ?? id)
    return false
  }

  function warning(key: string) {
    const conflicts = projectOf(key).conflicts
    return conflicts.size
      ? `Changed elsewhere: ${[...conflicts.values()].join(', ')}. Copy any work you want to keep first. Reopening the project loads the other window’s version and discards changes only in this window.`
      : null
  }

  async function flush(key: string, project: Project) {
    const latest = project.latest
    project.latest = null
    if (!latest) return
    const { saved, deleted, conflicts } = project
    const kept = withinLimit(latest.threads)
    const ids = new Set(kept.map(thread => thread.id))
    const changed = kept.filter(
      thread => !conflicts.has(thread.id) && saved.get(thread.id) !== thread
    )
    const gone = latest.complete ? [...saved.keys(), ...deleted] : deleted
    const removed = [...new Set(gone)].filter(id => !ids.has(id) && !conflicts.has(id))
    // Nothing left to write also ends an earlier failure.
    if (!changed.length && !removed.length) return settled(key, null)
    try {
      await store.write(
        key,
        readThreads(changed),
        removed,
        project.recovering ? (id, current) => matches(project, id, current) : undefined
      )
      for (const id of removed) {
        if (!conflicts.has(id)) saved.delete(id)
        deleted.delete(id)
      }
      for (const thread of changed) if (!conflicts.has(thread.id)) saved.set(thread.id, thread)
      settled(key, null)
    } catch (error) {
      project.recovering = true
      // Still counted as changed, so the next save tries again.
      settled(key, error)
    }
  }

  return {
    warning,
    conflicted(key: string, id: string) {
      return projectOf(key).conflicts.has(id)
    },
    /** Only a retry has a local list. Reopening takes the stored versions. */
    load(
      key: string,
      local?: readonly AgentThread[],
      mode: 'restore' | 'verify' = 'restore'
    ): Promise<AgentThread[]> {
      const project = projectOf(key)
      const loading = project.pending.then(async () => {
        if (!local) {
          project.conflicts.clear()
          // Reopening after a failed close takes the stored versions, including failed deletions.
          if (project.recovering) project.deleted.clear()
        }
        const stored = new Map((await store.load(key)).map(thread => [thread.id, thread]))
        if (local) {
          // Undo can restore a deleted thread while the read is in flight.
          // Its queued save must not adopt a newer transcript as its baseline.
          const ids = new Set([...local.map(thread => thread.id), ...project.deleted])
          for (const thread of project.latest?.threads ?? []) ids.add(thread.id)
          // A draft discovered during the listing has only a normalized ID.
          // Its original thread may already have appeared in another window.
          const owners = new Map([...stored.values()].map(thread => [draftIdOf(thread.id), thread]))
          for (const id of ids) {
            if (!matches(project, id, stored.get(id) ?? owners.get(id))) continue
            // Preserve identity so listing drafts cannot queue a stale rewrite.
            const saved = project.saved.get(id)
            if (saved) stored.set(id, saved)
          }
          const error = warning(key)
          if (error) throw new ThreadConflict(error)
          // A check after reading drafts must not adopt a thread created in
          // another window. Our next complete save would then delete it.
          if (mode === 'verify') return []
        } else project.recovering = false
        project.saved = stored
        return withinLimit([...stored.values()].filter(thread => !project.deleted.has(thread.id)))
      })
      project.pending = loading.catch(() => {
        project.recovering = true
      })
      return loading
    },
    /**
     * Save soon; calls made while a write runs share the next one. Before the stored threads are
     * loaded, `complete` is false and only those passed to `remove` are removed.
     */
    save(key: string, threads: readonly AgentThread[], complete = true) {
      const project = projectOf(key)
      const queued = project.latest
      const ids = new Set(threads.map(thread => thread.id))
      for (const id of ids) project.deleted.delete(id)
      if (!complete && queued) {
        // Threads queued before the project was opened again are not among these.
        const others = queued.threads.filter(
          thread => !ids.has(thread.id) && !project.deleted.has(thread.id)
        )
        project.latest = { threads: [...threads, ...others], complete: queued.complete }
      } else project.latest = { threads, complete }
      if (!queued) project.pending = project.pending.then(() => flush(key, project))
      // Only recovery writes must be checked before an automatic turn can start.
      return project.recovering ? project.pending : undefined
    },
    /** Forget deleted threads with the next save, unless it has them again. */
    remove(key: string, ids: Iterable<string>): void {
      const { deleted } = projectOf(key)
      for (const id of ids) deleted.add(id)
    }
  }
}
