import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'

import { providerLabel } from '~/workbench/agent/models'
import type { TurnChangeset } from '~/workbench/agent/changeset'
import { activityLine } from '~/workbench/agent/outcomes'
import { runThreadMenu, threadMenu } from '~/workbench/agent/threadMenu'
import { restLabel } from '~/workbench/agent/threadStatus'
import type { AgentThread } from '~/workbench/agent/threads'
import { threadList } from '~/workbench/agent/threadTree'
import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { createTranscript, projectReview } from '../agent/projection'
import { createPanelDraft } from './draft'
import { usePanelOwner, type PanelDependencies } from './owner'

/** A row shows one line. */
const OUTCOME_SOURCE = 2000

/** The first sentence of the last reply, or the prompt while there is none. */
function outcomeOf(messages: AgentThread['messages']): string {
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim())
  if (reply) {
    const plain = reply.text
      .slice(0, OUTCOME_SOURCE)
      .replace(/```[\s\S]*?(?:```|$)/g, ' ')
      .replace(/[#*`>[\]()]|\b_+(?!\w)|(?<!\w)_+\b/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    return /^(.+?[.!?])(?:\s|$)/.exec(plain)?.[1] ?? plain
  }
  return messages.find(message => message.role === 'user')?.text ?? 'No messages yet'
}

/** What a thread's row says about it. It follows only its own thread, run and changes. */
export function createThreadSummary(
  source: {
    state: Pick<AgentController['state'], 'runs'>
    changesOf: (id: string) => TurnChangeset | undefined
    titleOf: (id: string) => string | undefined
  },
  thread: Accessor<AgentThread>
) {
  const id = createMemo(() => thread().id)
  const run = createMemo(() => source.state.runs[id()])
  const changes = createMemo(() => source.changesOf(id()))
  const review = createMemo(() => {
    const change = changes()
    if (!change) return
    const { title, verification } = projectReview(change)
    let added = 0
    let removed = 0
    for (const entry of change.entries) {
      added += entry.added
      removed += entry.removed
    }
    return { label: `${title} · ${verification.label}`, added, removed }
  })
  /** When it comes back, while it is put aside. */
  const aside = createMemo(() => restLabel(thread(), source.titleOf))
  const transcript = createMemo(() => (id(), createTranscript()))
  /** What it does now, waits for, or said last. */
  const detail = createMemo(() => {
    const now = run()
    if (now?.approval) return 'Waiting for your approval'
    if (now?.question) return 'Waiting for your answer'
    if (now) return activityLine(transcript()(thread().messages).at(-1)?.parts ?? []) ?? 'Thinking'
    return aside() ?? review()?.label ?? outcomeOf(thread().messages)
  })
  return { changes, review, aside, detail }
}

export type AgentThreads = ReturnType<typeof createAgentThreads>

/** The agent's threads as the sidebar lists them. A row reads the rest from the agent itself. */
export function createAgentThreads(options: PanelDependencies & { agent: AgentController }) {
  const { host, agent } = options
  const owner = usePanelOwner(options)
  const revision = owner.revision[0]
  const { state } = agent
  const [draft, update] = createPanelDraft(host, 'agent', { filter: '' })
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  // The Desk lives in the ⌘I panel.
  const threads = createMemo(() => state.threads.filter(thread => !thread.desk))
  const sections = createMemo(() => {
    const query = draft.filter.toLowerCase()
    // A search looks through every thread, also those that are folded away.
    return threadList(
      query
        ? threads().filter(thread =>
            `${thread.title} ${providerLabel(thread.provider)}`.toLowerCase().includes(query)
          )
        : threads(),
      thread => state.sections[thread.id] ?? 'done',
      query ? undefined : collapsed()
    )
  })
  const reviews = createMemo(
    () => new Map(state.changesets.map(change => [change.threadId, change]))
  )

  createEffect(revision, () => agent.cancelRename(), { defer: true })
  createEffect(
    () => (host.focusRequest?.pane === 'agent' ? host.focusRequest.serial : undefined),
    serial => {
      if (serial === undefined) return
      const { activeId, threads } = agent.snapshot()
      const id = activeId ?? threads.find(thread => !thread.desk)?.id
      if (id) agent.openThread(id)
    },
    { defer: true }
  )

  /** What the thread changed and waits to be kept or rejected. */
  const changesOf = (id: string) => reviews().get(id)
  const titleOf = (id: string) => threads().find(thread => thread.id === id)?.title
  let menuThread = ''
  return {
    agent,
    state,
    revision,
    filter: () => draft.filter,
    setFilter: (filter: string) => update({ filter }),
    sections,
    count: () => threads().length,
    running: createMemo(() =>
      threads().reduce((count, thread) => count + (state.runs[thread.id] ? 1 : 0), 0)
    ),
    /** Called by a row, which owns the memos it makes. */
    summary: (thread: Accessor<AgentThread>) =>
      createThreadSummary({ state, changesOf, titleOf }, thread),
    expanded: (id: string) => !collapsed().has(id),
    expand: (id: string, open: boolean) =>
      setCollapsed(collapsed => {
        const next = new Set(collapsed)
        if (open) next.delete(id)
        else next.add(id)
        return next
      }),
    /** Runs something of the agent and reports when it fails. */
    run: owner.run,
    rowMenu: (id: string | null) => threadMenu(agent, (menuThread = id ?? '')),
    runMenu: (item: string) => untrack(() => runThreadMenu(agent, menuThread, item))
  }
}
