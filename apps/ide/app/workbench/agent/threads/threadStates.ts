import { createMemo } from '@solidjs/signals'
import { sameContents } from '~/shared/publication'
import type { Changes } from '../changes/changes'
import type { ProjectThreads } from './projectThreads'
import { runView } from './run'
import type { Runs } from './runs'
import { threadSection, threadStatus, type ThreadSection, type ThreadStatus } from './threadStatus'

export type ThreadStates = ReturnType<typeof createThreadStates>

/** What each thread needs from the user and where the list shows it. */
export function createThreadStates(options: {
  threads: ProjectThreads
  runs: Runs
  changes: Changes
}) {
  const { threads, runs, changes } = options
  function statusesOf(list: typeof threads.list.now, all: typeof runs.all.now) {
    const statuses: Record<string, ThreadStatus | null> = {}
    for (const thread of list) {
      const run = all.get(thread.id)
      statuses[thread.id] = threadStatus(thread, run ? runView(run) : null)
    }
    return statuses
  }
  function sectionsOf(
    list: typeof threads.list.now,
    statuses: ReturnType<typeof statusesOf>,
    changesets: typeof changes.list.now
  ) {
    const changed = new Set(changesets.map(entry => entry.threadId))
    const sections: Record<string, ThreadSection> = {}
    for (const thread of list)
      sections[thread.id] = threadSection(
        thread,
        statuses[thread.id] ?? null,
        changed.has(thread.id)
      )
    return sections
  }
  const statuses = createMemo(() => statusesOf(threads.list.value, runs.all.value), {
    equals: sameContents
  })
  return {
    statuses,
    sections: createMemo(() => sectionsOf(threads.list.value, statuses(), changes.list.value), {
      equals: sameContents
    }),
    /** The same for commands. */
    statesNow() {
      const statuses = statusesOf(threads.list.now, runs.all.now)
      return { statuses, sections: sectionsOf(threads.list.now, statuses, changes.list.now) }
    }
  }
}
