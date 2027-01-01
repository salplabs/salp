import { createMemo } from '@solidjs/signals'
import { errorMessage } from '@salplabs/agent-host/protocol'
import { Cell } from '~/shared/cell'
import { sameContents } from '~/shared/publication'
import type { ChangeEntry, TurnChangeset, VerificationState } from './changeset'
import { agentDiagnostic, draftIdOf, type AgentDraft, type AgentDraftHost } from './drafts'
import type { ProjectThreads } from '../threads/projectThreads'
import { ThreadConflict } from '../threads/threadStore'
import { createAgentThread, type AgentThread } from '../threads/threads'

export type Changes = ReturnType<typeof createChanges>

/** Each thread's draft, with the changes in it and what their check found. */
export function createChanges(options: {
  drafts: AgentDraftHost
  threads: ProjectThreads
  /** What a thread for changes that have none starts with. */
  newThread(): Parameters<typeof createAgentThread>[0]
  running(threadId: string): boolean
  /** The project's threads and changes are there, or could not be loaded. */
  loaded(): void
}) {
  const { threads } = options
  /** Each thread's changes, read from its draft. Replaced, never mutated. */
  const list = new Cell<readonly TurnChangeset[]>([])
  const loading = new Cell(false)
  const error = new Cell<string | null>(null)
  let ready = Promise.resolve()
  // A failed retry cannot establish ownership of these drafts. Threads
  // created afterwards can still work independently.
  const unverified = new Set<string>()
  const drafts = new Map<string, AgentDraft>()
  /** The latest check of a thread wins. */
  const checks = new Map<string, symbol>()
  const reading = new Map<string, { again: boolean; task: Promise<void> }>()

  const findNow = (threadId: string) => list.now.find(entry => entry.threadId === threadId) ?? null

  function draftFor(id: string): AgentDraft {
    const threadId = threads.draftOwner(id)
    let draft = drafts.get(threadId)
    if (!draft) {
      const thread = threads.findNow(threadId)
      draft = options.drafts.open(
        threadId,
        thread?.title ?? '',
        thread?.draftOver ? draftFor(thread.draftOver) : undefined
      )
      drafts.set(threadId, draft)
    }
    return draft
  }

  function set(threadId: string, id: string, entries: readonly ChangeEntry[]) {
    const known = findNow(threadId)
    const conflicts = new Map(known?.entries.map(entry => [entry.path, entry.conflict]))
    const next: TurnChangeset = {
      id,
      threadId,
      entries: entries.map(entry => {
        const conflict = conflicts.get(entry.path)
        return conflict ? { ...entry, conflict } : entry
      }),
      verification: known?.verification ?? { state: 'idle' }
    }
    list.set(
      !entries.length
        ? list.now.filter(entry => entry !== known)
        : known
          ? list.now.map(entry => (entry === known ? next : entry))
          : [...list.now, next]
    )
  }

  /** Read a thread's changes from its draft; calls made meanwhile share one more read. */
  function refresh(threadId: string): Promise<void> {
    const reader = reading.get(threadId)
    if (reader) {
      reader.again = true
      return reader.task
    }
    const sameProject = threads.during()
    const flight = { again: true, task: Promise.resolve() }
    reading.set(threadId, flight)
    flight.task = (async () => {
      try {
        while (flight.again && sameProject()) {
          flight.again = false
          const draft = draftFor(threadId)
          const entries = await draft.changes()
          if (sameProject()) set(threadId, draft.id, entries)
        }
      } finally {
        if (reading.get(threadId) === flight) reading.delete(threadId)
      }
    })()
    return flight.task
  }

  function setVerification(threadId: string, verification: VerificationState) {
    if (findNow(threadId))
      list.set(
        list.now.map(entry => (entry.threadId === threadId ? { ...entry, verification } : entry))
      )
  }

  /** Run every check on the thread's draft. Returns the errors its changes add to the project. */
  async function check(threadId: string, current: () => boolean): Promise<readonly string[]> {
    if (!findNow(threadId)) return []
    const id = Symbol('check')
    checks.set(threadId, id)
    const isCurrent = () => current() && checks.get(threadId) === id && !!findNow(threadId)
    setVerification(threadId, { state: 'running' })
    try {
      const report = await draftFor(threadId).check()
      if (!isCurrent()) return []
      const { entries } = findNow(threadId)!
      const found = report.introduced.map(agentDiagnostic)
      const lines = (severity: 'error' | 'warning') =>
        found
          .filter(hit => hit.severity === severity)
          .map(
            hit => `${hit.path}${hit.line ? `:${hit.line}` : ''} ${hit.severity}: ${hit.message}`
          )
      const errors = lines('error')
      const warnings = lines('warning')
      const checkedFiles = entries.filter(entry => !entry.deleted && !entry.binary).length
      const files = { checkedFiles, uncheckedFiles: entries.length - checkedFiles }
      setVerification(
        threadId,
        errors.length || warnings.length
          ? {
              state: 'issues',
              errors: errors.length,
              warnings: warnings.length,
              lines: [...errors, ...warnings].slice(0, 20),
              ...files
            }
          : { state: 'clean', ...files }
      )
      return errors
    } catch (error) {
      if (isCurrent()) setVerification(threadId, { state: 'failed', message: errorMessage(error) })
      return []
    }
  }

  /** Check a thread's changes again, without starting a repair. */
  async function recheck(threadId: string) {
    if (options.running(threadId)) return
    const sameProject = threads.during()
    await check(threadId, () => sameProject() && !options.running(threadId))
  }

  /**
   * Check changes from an earlier session once somebody looks at them: the project may have changed
   * since, and a full check of every waiting draft would keep the machine busy at each start.
   */
  function checkShown(threadId: string) {
    if (findNow(threadId)?.verification.state === 'idle') void recheck(threadId)
  }

  /** Load the threads and the drafts they left, plus those other tools made. */
  async function load(retry: boolean) {
    const sameProject = threads.during()
    error.set(null)
    unverified.clear()
    loading.set(!!threads.project.now.key)
    if (!loading.now) return
    let part = 'Agent threads'
    try {
      await threads.restore(retry)
      if (!sameProject()) return
      part = 'Changes'
      try {
        const stored = (await options.drafts.list()).filter(draft => draft.files > 0)
        if (!sameProject()) return
        const owners = new Map(
          threads.list.now
            .filter(thread => !thread.side)
            .map(thread => [draftIdOf(thread.id), thread.id])
        )
        const orphans: AgentThread[] = []
        for (const draft of stored) {
          if (owners.has(draft.id)) continue
          const over = draft.over && (owners.get(draft.over) ?? draft.over)
          orphans.push({
            ...createAgentThread({ ...options.newThread(), id: draft.id }),
            title: draft.title || 'Changes awaiting review',
            ...(over ? { draftOver: over, parentId: over } : {})
          })
          owners.set(draft.id, draft.id)
        }
        if (orphans.length) threads.list.set([...threads.list.now, ...orphans])
        await Promise.all(stored.map(draft => refresh(owners.get(draft.id)!)))
      } finally {
        // Changes in another window during either read invalidate the draft,
        // even if the listing or one of its refreshes failed.
        if (retry && sameProject()) await threads.verify()
      }
      if (!sameProject()) return
      await threads.save()
      if (!sameProject()) return
      for (const id of Object.keys(threads.visible.now)) checkShown(id)
    } catch (cause) {
      if (!sameProject()) return
      if (retry && !(cause instanceof ThreadConflict))
        for (const thread of threads.list.now) unverified.add(thread.id)
      error.set(`${part} could not be loaded: ${errorMessage(cause)}.`)
    } finally {
      if (sameProject()) {
        loading.set(false)
        options.loaded()
      }
    }
  }

  return {
    list,
    loading,
    error,
    findNow,
    draftFor,
    refresh,
    setVerification,
    check,
    recheck,
    checkShown,
    /** Paths with unreviewed changes, for explorer and tab decorations. */
    touchedPaths: createMemo(
      () => {
        const archived = new Set(
          threads.list.value.filter(thread => thread.archivedAt).map(thread => thread.id)
        )
        return new Set(
          list.value
            .filter(changeset => !archived.has(changeset.threadId))
            .flatMap(changeset => changeset.entries.map(entry => entry.path))
        )
      },
      { equals: sameContents }
    ),
    /** Resolves once the changes of earlier sessions are known, or could not be loaded. */
    whenLoaded: () => ready,
    /** Whether it is still open what the thread's draft holds. */
    isPendingNow: (id: string) => loading.now || unverified.has(threads.draftOwner(id)),
    load(retry = false): Promise<void> {
      return (ready = load(retry))
    },

    /** What a check finds from here on is about old files. */
    dropCheck: (threadId: string) => void checks.delete(threadId),

    /** Files the project changed at the same lines stay in the draft, with the reason. */
    setConflicts(threadId: string, conflicts: ReadonlyMap<string, string>) {
      list.set(
        list.now.map(changeset =>
          changeset.threadId === threadId
            ? {
                ...changeset,
                entries: changeset.entries.map(entry => ({
                  ...entry,
                  conflict: conflicts.get(entry.path)
                }))
              }
            : changeset
        )
      )
    },

    /** Remove the drafts of these threads, which have no changes any more. */
    async discard(ids: readonly string[]) {
      // Those stacked on another go first.
      const left = ids.map(draftFor).reverse()
      for (const id of ids) drafts.delete(id)
      let failed: unknown
      for (const draft of left) await draft.discard().catch(error => (failed = error))
      if (failed) throw failed
    },

    /** Another project opens. */
    clear() {
      for (const known of [drafts, checks, reading]) known.clear()
      list.set([])
    }
  }
}
