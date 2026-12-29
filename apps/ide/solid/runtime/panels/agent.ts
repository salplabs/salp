import { createEffect, createMemo, createSignal, mapArray, untrack } from '@solidjs/signals'

import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { restLabel } from '~/workbench/agent/threadStatus'
import { threadList, type ThreadNode } from '~/workbench/agent/threadTree'
import type { AgentThread } from '~/workbench/agent/threads'
import { runThreadMenu, threadMenu } from '~/workbench/agent/threadMenu'
import { providerLabel } from '~/workbench/agent/models'
import { activityLine } from '~/workbench/agent/outcomes'
import { createTranscript, onFirstRead, projectReview } from '../agent/projection'
import type { AgentPanelCommands, AgentPanelSnapshot, AgentThreadRow } from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'

/** A row shows one line. */
const OUTCOME_SOURCE = 2000

type Messages = readonly { role: string; text: string }[]

function outcomeOf(messages: Messages): string {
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

export function useAgentPanel(options: PanelDependencies & { agent: AgentController }) {
  const owner = usePanelOwner(options)
  const agent = options.agent
  const filter = createSignal('')
  const collapsed = createSignal<ReadonlySet<string>>(new Set())
  let menuThread: string | null = null
  const currentThread = (id: string) =>
    !owner.disposed && agent.snapshot().threads.some(thread => thread.id === id)
  const review = (id: string) =>
    !owner.disposed && agent.snapshot().changesets.some(changeset => changeset.id === id)
  const commands: AgentPanelCommands = {
    filter(value) {
      filter[1](() => value)
    },
    summon() {
      if (!owner.disposed) agent.requestSummon()
    },
    newThread() {
      if (!owner.disposed) agent.newThread()
    },
    stop(id) {
      if (currentThread(id)) agent.stop(id)
    },
    settle(id) {
      if (currentThread(id)) agent.settle(id)
    },
    refresh() {
      owner.run(agent.refreshStatus)
    },
    retryStorage() {
      owner.run(agent.retryStorage)
    },
    open(id) {
      if (currentThread(id)) agent.openThread(id)
    },
    beginRename(id) {
      if (currentThread(id)) agent.beginRename(id)
    },
    rename(value) {
      if (!owner.disposed) agent.setRenameDraft(value)
    },
    settleRename(save) {
      if (!owner.disposed) {
        if (save) agent.commitRename()
        else agent.cancelRename()
      }
    },
    archive(id) {
      if (currentThread(id)) agent.archiveThread(id)
    },
    undo() {
      if (!owner.disposed) agent.undo()
    },
    expand(id, open) {
      collapsed[1](known => {
        const next = new Set(known)
        if (open) next.delete(id)
        else next.add(id)
        return next
      })
    },
    prepareMenu(id) {
      menuThread = id && currentThread(id) ? id : null
      return menuThread ? threadMenu(agent, menuThread) : []
    },
    runMenu(id) {
      if (menuThread && currentThread(menuThread)) runThreadMenu(agent, menuThread, id)
    },
    review(id, accept) {
      if (review(id)) owner.run(() => (accept ? agent.acceptChanges(id) : agent.rejectChanges(id)))
    }
  }
  createEffect(
    () => owner.revision[0](),
    () =>
      untrack(() => {
        filter[1]('')
        agent.cancelRename()
      }),
    { defer: true }
  )
  createEffect(
    () => options.host.focusRequest?.serial,
    () =>
      untrack(() => {
        if (options.host.focusRequest?.pane === 'agent') {
          const state = agent.snapshot()
          const id = state.activeId ?? state.threads.find(thread => !thread.desk)?.id
          if (id) agent.openThread(id)
        }
      }),
    { defer: true }
  )
  const session = agent.state
  // The Desk lives in the ⌘I panel.
  const threads = createMemo(() => session.threads.filter(thread => !thread.desk))
  const reviews = createMemo(
    () => new Map(session.changesets.map(change => [change.threadId, change]))
  )
  const titleOf = (id: string) => threads().find(thread => thread.id === id)?.title
  const list = createMemo(() => {
    const query = filter[0]().toLowerCase()
    // A search looks through every thread, also those that are folded away.
    return threadList(
      query
        ? threads().filter(thread =>
            `${thread.title} ${providerLabel(thread.provider)}`.toLowerCase().includes(query)
          )
        : threads(),
      thread => session.sections[thread.id] ?? 'done',
      query ? undefined : collapsed[0]()
    )
  })
  /** Lives as long as its row, which updates in place. */
  const liveRow = (node: () => ThreadNode<AgentThread>): AgentThreadRow => {
    const thread = () => node().thread
    const id = untrack(thread).id
    const run = () => session.runs[id]
    const running = createMemo(() => !!run())
    const activity = onFirstRead(() => {
      const transcript = createTranscript()
      return createMemo(() => {
        const { approval, question } = run() ?? {}
        if (approval) return 'Waiting for your approval'
        if (question) return 'Waiting for your answer'
        return activityLine(transcript(thread().messages).at(-1)?.parts ?? []) ?? 'Thinking'
      })
    })
    // Read only while the thread runs.
    const liveRun: NonNullable<AgentThreadRow['run']> = {
      get activity() {
        return activity()
      },
      get startedAt() {
        return run()?.startedAt ?? 0
      }
    }
    const aside = onFirstRead(() => createMemo(() => restLabel(thread(), titleOf)))
    const outcome = onFirstRead(() => createMemo(() => outcomeOf(thread().messages)))
    const review = createMemo<AgentThreadRow['review']>(() => {
      const change = reviews().get(id)
      if (!change) return null
      const { title, verification } = projectReview(change)
      let added = 0
      let removed = 0
      for (const entry of change.entries) {
        added += entry.added
        removed += entry.removed
      }
      return {
        id: change.id,
        label: `${title} · ${verification.label}`,
        added,
        removed,
        busy: session.reviewLoading || session.reviewing.includes(id)
      }
    })
    return {
      id,
      get title() {
        return thread().title
      },
      get status() {
        return session.statuses[id] ?? null
      },
      get run() {
        return running() ? liveRun : null
      },
      get updatedAt() {
        return thread().updatedAt
      },
      get active() {
        return session.activeId === id
      },
      get level() {
        return node().level
      },
      get expanded() {
        return node().children ? !collapsed[0]().has(id) : null
      },
      get side() {
        return !!thread().side
      },
      get job() {
        return !!thread().job
      },
      get aside() {
        return aside()
      },
      get outcome() {
        return outcome()
      },
      get review() {
        return review()
      }
    }
  }
  const rowsOf = (section: keyof ReturnType<typeof list>) =>
    mapArray(() => list()[section], liveRow, { keyed: node => node.thread.id })
  const pinned = rowsOf('pinned')
  const needsYou = rowsOf('needsYou')
  const working = rowsOf('working')
  const snoozed = rowsOf('snoozed')
  const done = rowsOf('done')
  const archived = rowsOf('archived')
  const running = createMemo(() =>
    threads().reduce((count, thread) => count + (session.runs[thread.id] ? 1 : 0), 0)
  )
  const rename = createMemo(() =>
    session.renamingId ? { id: session.renamingId, value: session.renameDraft } : null
  )
  const state: AgentPanelSnapshot = {
    get revision() {
      return owner.revision[0]()
    },
    get loading() {
      return session.reviewLoading
    },
    get error() {
      return session.hostError
    },
    get threadCount() {
      return threads().length
    },
    get description() {
      return session.description
    },
    get canEdit() {
      return session.canEdit
    },
    get running() {
      return running()
    },
    get storageError() {
      return session.reviewStorageError ?? session.threadStorageError
    },
    get undo() {
      return session.undoText
    },
    get filter() {
      return filter[0]()
    },
    get rename() {
      return rename()
    },
    get pinned() {
      return pinned()
    },
    get needsYou() {
      return needsYou()
    },
    get working() {
      return working()
    },
    get snoozed() {
      return snoozed()
    },
    get done() {
      return done()
    },
    get archived() {
      return archived()
    }
  }
  return { state, commands }
}
