import { errorMessage } from '@salplabs/agent-host/protocol'
import type { TestedDraft } from '~/builds/useBuildSource'
import type { Changes } from '../changes/changes'
import type { ProjectThreads } from '../threads/projectThreads'
import type { AgentThread } from '../threads/threads'

/** The app's builds, which can use a thread's draft in place of the project. */
export type DraftTests = {
  /** The thread being tested, for commands. */
  current(): string | null
  /** The same for what shows it; it follows a moment later. */
  shown(): string | null
  /** Build this draft from now on. */
  test(draft: TestedDraft): Promise<void>
  /** What was tested is part of this draft now; it builds as after any other change. */
  move(draft: TestedDraft): void
  /** The tested draft has other files now. */
  changed(id: string): void
  /** Build the project again. With `id`, only if that thread is tested. */
  stop(id?: string, kept?: boolean): Promise<void>
}

export type DraftTest = ReturnType<typeof createDraftTest>

/** Trying a thread's changes in Minecraft before they are kept. */
export function createDraftTest(options: {
  builds: DraftTests | undefined
  threads: ProjectThreads
  changes: Changes
}) {
  const { builds, threads, changes } = options
  /** The thread last tested, until the user tells the Desk how it was. */
  let last: string | null = null

  const draftOf = ({ id, title }: AgentThread): TestedDraft => ({
    id,
    title,
    root: async () => {
      const { stored } = changes.draftFor(id)
      if (!stored) throw new Error('This draft cannot be built.')
      return stored.root()
    }
  })

  async function attempt(id: string, step: Promise<void>) {
    const sameProject = threads.during()
    try {
      await step
    } catch (error) {
      if (sameProject()) threads.note(id, errorMessage(error), 'error')
    }
  }

  return {
    /** The thread whose draft builds use. */
    shown: () => builds?.shown() ?? null,
    current: () => builds?.current() ?? null,
    last: () => last,
    /** The Desk was told about the tests so far; only one that still runs is news to it. */
    told() {
      last = builds?.current() ?? null
    },
    stop: () => builds?.stop(),
    clear() {
      last = null
    },

    /** Let builds use the thread's draft. */
    async start(threadId: string) {
      const id = threads.draftOwner(threadId)
      const thread = threads.findNow(id)
      if (!builds || !thread || !changes.findNow(id)) return
      last = id
      await attempt(id, builds.test(draftOf(thread)))
    },

    /**
     * A step changed these threads' drafts: the one being tested, if among them, builds again.
     * `keeps` when the step moved changes on instead of dropping them.
     */
    follow(keeps: boolean, ...changed: (string | undefined)[]) {
      const id = builds?.current()
      if (!builds || !id) return
      // A draft on top of another one also has that one's files.
      let below: string | undefined = id
      while (below && !changed.includes(below)) below = threads.findNow(below)?.draftOver
      if (!below) return
      const thread = threads.findNow(id)
      if (thread && !thread.archivedAt && changes.findNow(id)) return builds.changed(id)
      const over = keeps && threads.findNow(thread?.draftOver)
      if (over && changes.findNow(over.id)) {
        // Handed to its job, it is tried there.
        last = over.id
        return builds.move(draftOf(over))
      }
      void attempt(id, builds.stop(id, keeps))
    }
  }
}
