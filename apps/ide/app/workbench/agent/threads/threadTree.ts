import { THREAD_SECTIONS, type ThreadSection } from './threadStatus'
import type { AgentThread } from './threads'

type Node = Pick<AgentThread, 'id' | 'parentId' | 'updatedAt' | 'pinnedAt' | 'archivedAt'>

/** A thread as the list shows it: threads that agents or side chats started sit below their parent. */
export type ThreadNode<T extends Node> = { thread: T; level: number; children: number }

type ThreadList<T extends Node> = Record<ThreadSection | 'pinned' | 'archived', ThreadNode<T>[]>

const byRecency = (a: Node, b: Node) => b.updatedAt - a.updatedAt

function childrenOf<T extends Node>(threads: readonly T[]): Map<string | null, T[]> {
  const known = new Map(threads.map(thread => [thread.id, thread]))
  const children = new Map<string | null, T[]>()
  for (const thread of threads) {
    // A thread whose parent is gone, or not archived with it, stands on its own.
    const above = thread.parentId ? known.get(thread.parentId) : undefined
    const parent = above && !(thread.archivedAt && !above.archivedAt) ? above.id : null
    const siblings = children.get(parent)
    if (siblings) siblings.push(thread)
    else children.set(parent, [thread])
  }
  return children
}

/** A thread and everything below it, parents first. */
export function threadFamily<T extends Node>(threads: readonly T[], id: string): T[] {
  const root = threads.find(thread => thread.id === id)
  if (!root) return []
  const children = childrenOf(threads)
  const family = [root]
  for (const thread of family)
    for (const child of children.get(thread.id) ?? [])
      if (!family.includes(child)) family.push(child)
  return family
}

/** How many threads are above this one. */
export function threadDepth(threads: readonly Node[], id: string): number {
  const parents = new Map(threads.map(thread => [thread.id, thread.parentId]))
  const seen = new Set<string>()
  let parent = parents.get(id)
  while (parent && parents.has(parent) && !seen.has(parent)) {
    seen.add(parent)
    parent = parents.get(parent)
  }
  return seen.size
}

/** Every family once, in the section of its most urgent member; `collapsed` ones show their root. */
export function threadList<T extends Node>(
  threads: readonly T[],
  sectionOf: (thread: T) => ThreadSection,
  collapsed: ReadonlySet<string> = new Set()
): ThreadList<T> {
  const list: ThreadList<T> = {
    pinned: [],
    needsYou: [],
    working: [],
    snoozed: [],
    done: [],
    archived: []
  }
  const children = childrenOf(threads)
  for (const root of [...(children.get(null) ?? [])].sort(byRecency)) {
    const nodes: ThreadNode<T>[] = []
    let section = THREAD_SECTIONS.length - 1
    const visit = (thread: T, level: number, shown: boolean) => {
      const below = children.get(thread.id) ?? []
      section = Math.min(section, THREAD_SECTIONS.indexOf(sectionOf(thread)))
      if (shown) nodes.push({ thread, level, children: below.length })
      // Oldest first: the order in which they were started.
      for (const child of [...below].reverse())
        visit(child, level + 1, shown && !collapsed.has(thread.id))
    }
    visit(root, 0, true)
    const name = root.archivedAt ? 'archived' : root.pinnedAt ? 'pinned' : THREAD_SECTIONS[section]!
    list[name].push(...nodes)
  }
  return list
}
