import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'

import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { restLabel } from '~/workbench/agent/threadStatus'
import { threadList, type ThreadNode } from '~/workbench/agent/threadTree'
import { runThreadMenu, threadMenu } from '~/workbench/agent/threadMenu'
import { providerLabel } from '~/workbench/agent/models'
import { activityLine } from '~/workbench/agent/outcomes'
import { createTranscripts, projectReview } from '../agent/projection'
import type { AgentPanelCommands, AgentPanelSnapshot, AgentThreadRow } from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'

/** A row shows one line, and every row is built again while any thread streams. */
const OUTCOME_SOURCE = 2000

type Messages = readonly { role: string; text: string }[]
const outcomes = new WeakMap<Messages, string>()

/** Transcripts are replaced, never mutated: only the threads that changed are read again. */
function outcome(messages: Messages): string {
  let text = outcomes.get(messages)
  if (text === undefined) outcomes.set(messages, (text = readOutcome(messages)))
  return text
}

function readOutcome(messages: Messages): string {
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
  const transcripts = createTranscripts()
  const snapshot = createMemo<AgentPanelSnapshot>(() => {
    const state = agent.read()
    // The Desk lives in the ⌘I panel.
    const threads = state.threads.filter(thread => !thread.desk)
    const messagesOf = transcripts(threads.filter(thread => state.runs[thread.id]))
    const row = ({
      thread,
      level,
      children
    }: ThreadNode<(typeof state.threads)[number]>): AgentThreadRow => {
      const run = state.runs[thread.id]
      const changeset = agent.changesetFor(thread.id)
      return {
        id: thread.id,
        title: thread.title,
        status: state.statuses[thread.id] ?? null,
        run: run ? { activity: activity(thread.id), startedAt: run.startedAt } : null,
        updatedAt: thread.updatedAt,
        active: state.activeId === thread.id,
        level,
        expanded: children ? !collapsed[0]().has(thread.id) : null,
        side: !!thread.side,
        job: !!thread.job,
        aside: restLabel(thread, id => threads.find(entry => entry.id === id)?.title),
        outcome: outcome(thread.messages),
        review: changeset
          ? {
              id: changeset.id,
              label: `${projectReview(changeset).title} · ${projectReview(changeset).verification.label}`,
              added: changeset.entries.reduce((sum, entry) => sum + entry.added, 0),
              removed: changeset.entries.reduce((sum, entry) => sum + entry.removed, 0),
              busy: state.reviewLoading || state.reviewing.includes(thread.id)
            }
          : null
      }
    }
    const query = filter[0]().toLowerCase()
    const activity = (id: string) => {
      const run = state.runs[id]
      if (run?.approval) return 'Waiting for your approval'
      if (run?.question) return 'Waiting for your answer'
      return activityLine(messagesOf(id).at(-1)?.parts ?? []) ?? 'Thinking'
    }
    const matches = (thread: (typeof state.threads)[number]) =>
      `${thread.title} ${providerLabel(thread.provider)}`.toLowerCase().includes(query)
    // A search looks through every thread, also those that are folded away.
    const list = threadList(
      query ? threads.filter(matches) : threads,
      thread => state.sections[thread.id] ?? 'done',
      query ? undefined : collapsed[0]()
    )
    return {
      revision: owner.revision[0](),
      loading: agent.reviewLoading(),
      error: agent.hostError(),
      threadCount: threads.length,
      description: agent.description(),
      canEdit: agent.canEdit(),
      running: threads.filter(thread => state.runs[thread.id]).length,
      storageError: agent.reviewStorageError() ?? agent.threadStorageError(),
      undo: state.undoText,
      filter: filter[0](),
      rename: state.renamingId ? { id: state.renamingId, value: state.renameDraft } : null,
      pinned: list.pinned.map(row),
      needsYou: list.needsYou.map(row),
      working: list.working.map(row),
      snoozed: list.snoozed.map(row),
      done: list.done.map(row),
      archived: list.archived.map(row)
    }
  })
  return { snapshot, commands }
}
