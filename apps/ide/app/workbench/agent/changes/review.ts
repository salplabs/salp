import { errorMessage } from '@salplabs/agent-host/protocol'
import { projectPathAliasKey } from '@salplabs/ide-runtime/browser/hub'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { Cell } from '~/shared/cell'
import type { Changes } from './changes'
import { filesMadeBy } from '../desk'
import type { DraftTest } from '../tools/draftTest'
import { IdSet } from '../threads/idSet'
import type { ProjectThreads } from '../threads/projectThreads'
import type { AgentThread } from '../threads/threads'

/** The state of a job's draft while one take replaces another. */
const BEFORE_TAKE = 'before-take'

const countFiles = (count: number) => `${count} file${count === 1 ? '' : 's'}`

export type Review = ReturnType<typeof createReview>

/** Keeping, rejecting and choosing between what threads changed. */
export function createReview(options: {
  host: SidebarHost
  threads: ProjectThreads
  changes: Changes
  test: DraftTest
  running(threadId: string): boolean
  /** Its turn runs, is about to, or its result is still being handed on. */
  busy(threadId: string): boolean
}) {
  const { host, threads, changes, test, running, busy } = options
  /** Threads whose changes are being kept or rejected. */
  const inProgress = new Cell<ReadonlyMap<string, Promise<void>>>(new Map())
  /** Threads whose last step was keeping their changes; committing them comes next. */
  const kept = new IdSet()

  /** One review step per thread at a time; the thread itself may keep working. */
  async function run(threadId: string, step: () => Promise<void>, keeps = true) {
    if (inProgress.now.has(threadId) || threads.conflicted(threadId)) return
    const sameProject = threads.during()
    const task = step()
    inProgress.set(new Map([...inProgress.now, [threadId, task]]))
    changes.dropCheck(threadId)
    try {
      await task
    } catch (error) {
      if (sameProject()) threads.note(threadId, errorMessage(error), 'error')
    } finally {
      if (sameProject()) {
        inProgress.set(new Map([...inProgress.now].filter(([id]) => id !== threadId)))
        void threads.save()
        void changes.recheck(threadId)
        test.follow(keeps, threadId, threads.findNow(threadId)?.draftOver)
      }
    }
  }

  /**
   * Merge the thread's changes into the project's files. With `paths`, only those. Files the
   * project changed at the same lines stay in the draft until `prefer` settles them.
   */
  async function merge(
    threadId: string,
    paths?: readonly string[],
    prefer?: 'draft' | 'project'
  ): Promise<void> {
    const sameProject = threads.during()
    const thread = threads.findNow(threadId)
    const over = thread?.draftOver
    const result = await changes.draftFor(threadId).keep(paths, prefer, !!thread?.take)
    if (!sameProject()) return
    changes.setConflicts(
      threadId,
      new Map(result.conflicts.map(entry => [entry.path, entry.reason]))
    )
    const count = result.written.length + result.deleted.length
    if (over && count) {
      // Every draft on top of that one has other files below it now.
      for (const { id, draftOver } of threads.list.now)
        if (id === over || draftOver === over) changes.draftFor(id).outdated?.()
      await changes.refresh(over)
    }
    await changes.refresh(threadId)
    if (!sameProject()) return
    if (count && !over) {
      void host.worktreeChanged()
      void host.refreshGitStatus()
    }
    if (count) {
      kept.add(threadId)
      threads.note(
        threadId,
        over
          ? `Added ${countFiles(count)} to “${threads.titleNow(over) ?? 'the thread above'}”.`
          : `Kept changes to ${countFiles(count)}.`
      )
    }
    // Everything has moved on; the draft has nothing left to hold.
    if (!changes.findNow(threadId) && !running(threadId)) await changes.discard([threadId])
  }

  /**
   * Put a take's version of `paths`, or all of it, into its job in place of what other takes gave.
   * Every take keeps its files, so the user can mix and change their mind.
   */
  async function useTake(threadId: string, paths?: readonly string[]) {
    const thread = threads.findNow(threadId)
    const over = thread?.draftOver
    const changeset = changes.findNow(threadId)
    if (!thread?.take || !over || !changeset || busy(threadId) || busy(over)) return
    if (changes.isPendingNow(threadId) || changes.isPendingNow(over)) return
    const chosen = paths ?? changeset.entries.map(entry => entry.path)
    const beside = threads.list.now.filter(entry => entry.draftOver === over && entry !== thread)
    // Files the job's other parts work on, such as shared lists, are merged instead.
    const shared = new Set(
      [
        ...beside.filter(entry => !entry.take),
        ...threads.list.now.filter(entry => entry.id === over)
      ].flatMap(filesMadeBy)
    )
    // A whole take replaces the others of its round; those of another round only file by file.
    const gives = (entry: AgentThread) =>
      (entry.picked ?? []).filter(
        path => chosen.includes(path) || (!paths && entry.createdAt === thread.createdAt)
      )
    const replaced = beside.flatMap(gives).filter(path => !shared.has(path))
    const sameProject = threads.during()
    let done = false
    await run(threadId, async () => {
      const job = changes.draftFor(over)
      if (replaced.length) await job.stored?.checkpoint(BEFORE_TAKE)
      try {
        if (replaced.length) {
          await job.discard(replaced)
          // The merge reads them again only when it has something to add.
          await changes.refresh(over)
        }
        await merge(threadId, chosen, 'draft')
      } catch (error) {
        if (replaced.length) {
          await job.restore(BEFORE_TAKE)
          await changes.refresh(over)
        }
        throw error
      }
      done = true
    })
    if (!done || !sameProject()) return
    threads.update(entry => {
      if (entry.id === threadId)
        return {
          ...entry,
          picked: [...new Set([...(paths ? (entry.picked ?? []) : []), ...chosen])]
        }
      if (entry.draftOver !== over || !entry.picked) return entry
      const gone = gives(entry)
      const left = entry.picked.filter(path => !gone.includes(path))
      return { ...entry, picked: left.length ? left : undefined }
    })
    void threads.save()
    await changes.recheck(over)
  }

  return {
    inProgress,
    kept,
    merge,
    useTake,

    async accept(
      threadId: string,
      paths?: readonly string[],
      prefer?: 'draft' | 'project'
    ): Promise<void> {
      const changeset = changes.findNow(threadId)
      if (!changeset) return
      if (threads.findNow(threadId)?.take) return useTake(threadId, paths)
      const chosen = new Set(
        (paths ?? changeset.entries.map(entry => entry.path)).map(projectPathAliasKey)
      )
      await run(threadId, async () => {
        const sameProject = threads.during()
        const over = threads.findNow(threadId)?.draftOver
        const unsaved = (host.openEditors ?? []).filter(
          editor => editor.dirty && editor.path && chosen.has(projectPathAliasKey(editor.path))
        )
        if (!over && unsaved.length) {
          const ready = await host.withFileGuard(
            unsaved.map(editor => editor.path),
            async () => {},
            'Save files before keeping changes',
            'Some of these files have unsaved edits. Save or discard them, then the agent’s changes are merged in.'
          )
          if (!ready || !sameProject()) return
        }
        // A retry can discover another writer while the save prompt is open.
        if (changes.isPendingNow(threadId) || threads.conflicted(threadId)) return
        await merge(threadId, paths, prefer)
        if (over && !busy(over)) void changes.recheck(over)
      })
    },

    /** Drop the thread's changes. The project never had them, so nothing needs restoring. */
    async reject(threadId: string, paths?: readonly string[]): Promise<void> {
      const changeset = changes.findNow(threadId)
      if (!changeset || changes.isPendingNow(threadId)) return
      // Also the whole draft goes by path: earlier turns stay available to go back to.
      const dropped = paths ?? changeset.entries.map(entry => entry.path)
      await run(
        threadId,
        async () => {
          await changes.draftFor(threadId).discard(dropped)
          await changes.refresh(threadId)
          threads.note(threadId, `Rejected changes to ${countFiles(dropped.length)}.`)
        },
        false
      )
    },

    /** The user has what they want from a job's takes. */
    closeTakes(jobId: string) {
      const left = threads.list.now
        .filter(
          ({ id, draftOver, take, archivedAt }) =>
            draftOver === jobId && take && !archivedAt && !busy(id)
        )
        .map(thread => thread.id)
      if (left.length) threads.mark(left, { archivedAt: Date.now() }, 'Takes archived')
      test.follow(false, ...left)
    },

    /** Another project opens. */
    clear() {
      inProgress.set(new Map())
      kept.clear()
    }
  }
}
