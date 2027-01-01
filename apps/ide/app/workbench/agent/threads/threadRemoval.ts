import { errorMessage } from '@salplabs/agent-host/protocol'
import { useToast } from '~/shell/notifications/useToast'
import type { Changes } from '../changes/changes'
import { draftIdOf, type AgentDraftHost } from '../changes/drafts'
import type { ProjectThreads } from './projectThreads'
import type { Runs } from './runs'
import type { AgentThread } from './threads'

type Step = 'archiving' | 'deleting'

/** Taking threads off the list, together with those below them. Nobody's changes get lost. */
export function createThreadRemoval(options: {
  drafts: AgentDraftHost
  threads: ProjectThreads
  changes: Changes
  runs: Runs
  closeTab(threadId: string): void
  open(threadId: string): void
  /** Threads have left the list. */
  left(family: readonly AgentThread[]): void
  /** The user took a deletion back. */
  restored(): void
}) {
  const { threads, changes, runs, closeTab } = options

  /** The threads whose drafts have to be empty before these can go. */
  function ownersOf(family: readonly AgentThread[], step: Step) {
    const ids = new Set(family.map(thread => thread.id))
    return threads.list.now.filter(thread => {
      if (thread.side) return false
      // Archived takes stand alone in the list, but still need their job to use their version.
      if (thread.take && thread.archivedAt) {
        if (step === 'archiving') return false
        if (thread.draftOver && ids.has(thread.draftOver)) return true
      }
      return ids.has(thread.id)
    })
  }

  /** Why the thread and those below it cannot leave the list yet. */
  function blocks(id: string, step: Step) {
    const family = threads.familyNow(id)
    if (family.some(thread => threads.conflicted(thread.id))) return { kind: 'storage' } as const
    if (family.some(thread => runs.hasNow(thread.id))) return { kind: 'running' } as const
    // Restored threads can appear before their drafts have been listed.
    if (step === 'deleting' && threads.isLoaded() && (changes.loading.now || changes.error.now))
      return { kind: 'storage' } as const
    const pending = ownersOf(family, step).find(thread => changes.findNow(thread.id))
    return pending ? ({ kind: 'changes', thread: pending } as const) : null
  }

  function isFree(id: string, step: Step): boolean {
    const blocked = blocks(id, step)
    if (blocked?.kind === 'changes')
      threads.note(
        id,
        `Keep or reject the pending changes in “${blocked.thread.title}” before ${step} this thread.`,
        'error'
      )
    return !blocked
  }

  /**
   * Changes that the stored drafts hold and this window does not show: another window or a failed
   * read at the end of a turn can leave the list here behind. Returns why they stop a deletion.
   */
  async function unseenChanges(
    owners: readonly AgentThread[],
    sameProject: () => boolean
  ): Promise<string | null> {
    const checked = new Set(owners.map(thread => draftIdOf(thread.id)))
    if (!checked.size) return null
    try {
      const stored = await options.drafts.list()
      if (!sameProject()) return null
      const unseen = stored.find(
        draft => draft.files && draft.over && checked.has(draft.over) && !checked.has(draft.id)
      )
      if (unseen) return `Reopen the project to review changes in “${unseen.title || unseen.id}”.`
      // Importing another window's changes here would let Use or Reject save our stale transcript.
      const pending = await Promise.all(
        owners.map(async thread =>
          (await changes.draftFor(thread.id).changes()).length ? thread : null
        )
      )
      const changed = pending.find(thread => thread !== null)
      return changed ? `Reopen the project to review changes in “${changed.title}”.` : null
    } catch (error) {
      return `Could not check pending changes: ${errorMessage(error)}`
    }
  }

  return {
    blocks,

    async remove(id: string) {
      if (!isFree(id, 'deleting')) return
      const sameProject = threads.during()
      // Never append to a stale transcript. Saving a refusal there can overwrite another window's turn.
      const refuse = (description: string) =>
        useToast().add({ title: 'Thread could not be deleted', description, color: 'error' })
      const owners = ownersOf(threads.familyNow(id), 'deleting')
      const unseen = await unseenChanges(owners, sameProject)
      if (!sameProject()) return
      if (unseen) return refuse(unseen)
      const blocked = blocks(id, 'deleting')
      if (blocked?.kind === 'changes')
        return refuse(
          `Keep or reject the pending changes in “${blocked.thread.title}” before deleting this thread.`
        )
      const family = threads.familyNow(id)
      if (blocked || !family.length) return
      const checked = new Set(owners.map(thread => thread.id))
      if (ownersOf(family, 'deleting').some(thread => !checked.has(thread.id))) return
      for (const thread of family) closeTab(thread.id)
      // Without changes a draft only holds the states its turns started from.
      void changes
        .discard(family.filter(thread => !thread.side).map(thread => thread.id))
        .catch(() => {})
      threads.remove(new Set(family.map(thread => thread.id)))
      threads.offerUndo('Thread deleted', () => {
        // A retry can already have restored a newer version from disk.
        threads.add(...family.filter(thread => !threads.findNow(thread.id)))
        void threads.save()
        options.open(id)
        options.restored()
      })
      options.left(family)
    },

    archive(id: string) {
      if (!isFree(id, 'archiving')) return
      const family = threads.familyNow(id)
      const ids = family.map(thread => thread.id)
      for (const entry of ids) closeTab(entry)
      if (ids.includes(threads.activeId.now ?? '')) threads.activeId.set(null)
      threads.mark(
        ids,
        { archivedAt: Date.now(), pinnedAt: undefined, snooze: undefined, resumeAt: undefined },
        'Thread archived'
      )
      options.left(family)
    },
    unarchive: (id: string) =>
      threads.mark(
        threads.familyNow(id).map(thread => thread.id),
        { archivedAt: undefined }
      )
  }
}
