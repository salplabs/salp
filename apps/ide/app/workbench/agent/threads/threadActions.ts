import type { AgentEffort, AgentProviderId } from '@salplabs/agent-host/protocol'
import { errorMessage } from '@salplabs/agent-host/protocol'
import { Cell } from '~/shared/cell'
import type { Changes } from '../changes/changes'
import { expireDeadlines, RESUME_MARGIN_MS } from './deadlines'
import type { DraftTest } from '../tools/draftTest'
import { defaultEffort, defaultModel, effortsFor } from '../models'
import type { NextMessage } from './nextMessage'
import type { ProjectThreads } from './projectThreads'
import type { AgentProviders } from '../providers'
import type { Runs } from './runs'
import { createAgentThread, titleFromPrompt } from './threads'
import type { AgentThread, AgentThreadMode } from './threads'
import { formatDeadline } from './threadStatus'
import type { ThreadStates } from './threadStates'
import { threadList } from './threadTree'
import type { Turns } from './turns'

const settingsOf = ({ provider, model, effort }: AgentThread) => ({ provider, model, effort })

/** What the user does with a thread as a whole, apart from writing to it and removing it. */
export function createThreadActions(options: {
  providers: AgentProviders
  threads: ProjectThreads
  next: NextMessage
  changes: Changes
  test: DraftTest
  runs: Runs
  states: ThreadStates
  submit: Turns['submit']
  tabs: {
    openThreadTab(threadId: string, title: string): void
    retitleThreadTab(threadId: string, title: string): void
    openReviewTab?(threadId: string, path: string): void
  }
  /** Open the project the app has open, if it is another one by now. */
  sync(): void
  openDesk(): void
  /** Threads that waited can be due. */
  startDue(): void
}) {
  const { providers, threads, next, changes, test, runs, states, tabs } = options
  /** The thread being renamed and its new title so far. */
  const renaming = new Cell<{ id: string; title: string } | null>(null)

  function open(id: string) {
    const thread = threads.findNow(id)
    if (!thread) return
    if (thread.desk) return options.openDesk()
    threads.activeId.set(id)
    providers.remember(thread)
    threads.visit(id)
    tabs.openThreadTab(id, thread.title)
  }

  function addAndOpen(thread: AgentThread) {
    threads.add(thread)
    void threads.save()
    open(thread.id)
  }

  /** Change what the thread's next turn runs with. A running turn keeps what it has. */
  function configure(id: string, recipe: (thread: AgentThread) => Partial<AgentThread>) {
    if (runs.hasNow(id)) return
    threads.patch(id, thread => ({ ...thread, ...recipe(thread), updatedAt: Date.now() }))
    const thread = threads.findNow(id)
    if (thread) providers.remember(thread)
    void threads.save()
  }

  /** The first letter no take of the job has. */
  function nextTake({ draftOver }: AgentThread) {
    const used = threads.list.now.flatMap(
      thread => (thread.draftOver === draftOver && thread.take) || []
    )
    return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(letter => !used.includes(letter)) ?? 'Z'
  }

  return {
    renaming,
    open,
    /** The thread is on screen, until the returned function is called. */
    show(id: string): () => void {
      const hide = threads.show(id)
      changes.checkShown(id)
      return hide
    },

    create() {
      options.sync()
      if (!threads.project.now.key) return
      const thread = createAgentThread(providers.newThreadSettings())
      threads.add(thread)
      threads.activeId.set(thread.id)
      void threads.save()
      tabs.openThreadTab(thread.id, thread.title)
    },

    togglePin(id: string) {
      threads.mark([id], { pinnedAt: threads.findNow(id)?.pinnedAt ? undefined : Date.now() })
    },

    /** Put a thread aside until a time, or until the user wakes it. It keeps working meanwhile. */
    snooze(id: string, until: number | null) {
      const now = Date.now()
      threads.mark(
        [id],
        { snooze: { at: now, until }, visitedAt: now, wokenAt: undefined },
        until ? `Snoozed until ${formatDeadline(until, now)}` : 'Snoozed until you wake it'
      )
    },

    wake(id: string) {
      const waits = threads.findNow(id)?.waits
      threads.mark([id], {
        snooze: undefined,
        resumeAt: undefined,
        ...(waits ? { waits: { prompt: waits.prompt, after: [] } } : {})
      })
      if (waits) options.startDue()
    },

    /** Go on by itself once the plan's limit has reset. */
    resumeAtReset(id: string) {
      const resetsAt = threads.findNow(id)?.messages.findLast(message => message.limit)
        ?.limit?.resetsAt
      if (!resetsAt || runs.hasNow(id)) return
      const at = resetsAt + RESUME_MARGIN_MS
      threads.mark([id], { resumeAt: at, visitedAt: Date.now() }, `Continues ${formatDeadline(at)}`)
    },

    /** A snooze, a limit or a start time has passed. */
    passDeadlines() {
      const now = Date.now()
      const due: string[] = []
      threads.update(original => {
        const thread = expireDeadlines(original, now)
        const snoozed = (thread.snooze?.until ?? Infinity) <= now
        const resumes = (thread.resumeAt ?? Infinity) <= now
        if (!snoozed && !resumes) return thread
        if (resumes) due.push(thread.id)
        return {
          ...thread,
          ...(snoozed ? { snooze: undefined, wokenAt: now } : {}),
          ...(resumes ? { resumeAt: undefined } : {})
        }
      })
      void threads.save()
      options.startDue()
      for (const id of due)
        void options
          .submit(id, 'Continue where you left off.', {
            hidden: 'The usage limit has reset. Continuing…',
            background: true
          })
          .then(() => {
            // It could not start, so it needs the user after all.
            const finishedAt = threads.findNow(id)?.finishedAt ?? 0
            if (!runs.hasNow(id) && finishedAt < now) threads.mark([id], { wokenAt: Date.now() })
          })
    },

    /** Take the thread off the list of those that need the user. */
    settle(id: string) {
      if (runs.hasNow(id) || !threads.findNow(id)) return
      const now = Date.now()
      threads.mark(
        [id],
        { visitedAt: now, settledAt: now, snooze: undefined, resumeAt: undefined },
        'Marked as done'
      )
    },

    /** Open the next thread that waits for the user, going around the list. */
    openNextWaiting() {
      const { sections } = states.statesNow()
      const list = threadList(
        threads.list.now.filter(thread => !thread.desk),
        thread => sections[thread.id]!
      )
      const waiting = [...list.pinned, ...list.needsYou]
        .map(node => node.thread.id)
        .filter(id => sections[id] === 'needsYou')
      const at = waiting.indexOf(threads.activeId.now ?? '') + 1
      const id = waiting[at % (waiting.length || 1)]
      if (id) open(id)
    },

    /**
     * Continue a copy of the conversation, up to and including the reply with this message. The
     * provider copies its own session when the copy starts at the latest reply.
     */
    fork(id: string, messageId?: string) {
      const source = threads.findNow(id)
      if (!source || source.side) return
      const { messages } = source
      const later = (from: number) =>
        messages.findIndex((message, index) => index > from && message.role === 'user')
      const at = messageId ? messages.findIndex(message => message.id === messageId) : -1
      // The reply in progress is not part of the copy.
      const last = runs.hasNow(id) ? messages.findLastIndex(message => message.role === 'user') : -1
      const found = at >= 0 ? later(at) : last
      const end = found < 0 ? messages.length : last >= 0 ? Math.min(found, last) : found
      if (!end) return
      const latest = end === messages.length
      const thread: AgentThread = {
        ...createAgentThread(settingsOf(source)),
        title: `${source.title} (fork)`.slice(0, 80),
        ...(source.mode ? { mode: source.mode } : {}),
        // Built on another thread's files, its copy needs them too. A copied take is one more to
        // choose from.
        ...(source.draftOver ? { parentId: source.parentId, draftOver: source.draftOver } : {}),
        ...(source.take ? { take: nextTake(source), createdAt: source.createdAt } : {}),
        ...(latest && source.sessionReady && source.providerSessionId
          ? { forkSession: source.providerSessionId, context: source.context }
          : {}),
        // Images stay with the thread they were made in.
        messages: messages
          .slice(0, end)
          .map(({ images: _, imageCount: _count, ...message }) => message)
      }
      addAndOpen(thread)
      if (!latest)
        return threads.note(
          thread.id,
          `Forked from an earlier reply. Its files are ${source.draftOver ? 'those it was built on' : 'the project’s'}.`
        )
      const copied = changes.findNow(id)?.entries
      if (!copied) return
      void changes
        .draftFor(thread.id)
        .take(copied)
        .then(() => changes.refresh(thread.id))
        .catch(error =>
          threads.note(
            thread.id,
            `The changes could not be copied: ${errorMessage(error)}`,
            'error'
          )
        )
    },

    /** Ask something beside the thread's work. The answer stays out of the thread. */
    sideChat(id: string, input: { question?: string; draft?: string } = {}) {
      const question = input.question?.trim() ?? ''
      const parent = threads.findNow(id)
      if (!parent) return
      if (parent.side) return open(parent.id)
      const thread: AgentThread = {
        ...createAgentThread(settingsOf(parent)),
        title: question ? titleFromPrompt(question) : 'Side chat',
        parentId: parent.id,
        side: true,
        ...(parent.sessionReady && parent.providerSessionId && !runs.hasNow(id)
          ? { forkSession: parent.providerSessionId }
          : {})
      }
      addAndOpen(thread)
      if (input.draft) next.setDraft(thread.id, input.draft)
      if (question) void options.submit(thread.id, question)
    },

    /**
     * Go back to before a message: the thread ends there and its text returns to the composer. With
     * `files`, the draft returns to that point too; files already kept stay in the project.
     */
    async rewind(id: string, messageId: string, files: boolean) {
      const thread = threads.findNow(id)
      const at = thread?.messages.findIndex(entry => entry.id === messageId) ?? -1
      const message = thread?.messages[at]
      if (!thread || message?.role !== 'user' || runs.hasNow(id) || threads.conflicted(id)) return
      if (files) {
        if (changes.isPendingNow(id)) return
        const draft = changes.draftFor(id)
        // A turn without changes left no state of its own: the next one that did started from it.
        const later = thread.messages.slice(at).filter(entry => entry.role === 'user')
        try {
          for (const { id } of later) if (await draft.restore(id)) break
          await changes.refresh(id)
          void changes.recheck(id)
          test.follow(false, id)
        } catch (error) {
          return threads.note(id, `Files were not restored: ${errorMessage(error)}`, 'error')
        }
        // Somebody can send a message meanwhile, which belongs to what is there now.
        if (runs.hasNow(id))
          return threads.note(
            id,
            'The files were restored. The messages stay, because of the new one.'
          )
      }
      threads.patch(id, current => ({
        ...current,
        messages: current.messages.slice(0, at),
        // The provider remembers what was removed; the next turn starts a new session with a recap.
        providerSessionId: null,
        sessionReady: false,
        updatedAt: Date.now()
      }))
      next.writeAgain(id, message.text, message.context)
      void threads.save()
    },

    beginRename(id: string) {
      const title = threads.titleNow(id)
      if (title !== undefined) renaming.set({ id, title })
    },
    setNewTitle(title: string) {
      if (renaming.now) renaming.set({ ...renaming.now, title })
    },
    commitRename() {
      const renamed = renaming.now
      renaming.set(null)
      const title = renamed?.title.trim().slice(0, 80)
      if (!renamed || !title) return
      threads.patch(renamed.id, thread => ({ ...thread, title }))
      void threads.save()
      tabs.retitleThreadTab(renamed.id, title)
    },
    cancelRename: () => renaming.set(null),

    /** Switching provider starts a new provider session; the next turn carries the transcript over. */
    setProvider: (id: string, provider: AgentProviderId) =>
      configure(id, thread => {
        const models = providers.modelChoicesNow(provider)
        return {
          provider,
          model: models.some(entry => entry.id === thread.model)
            ? thread.model
            : (models[0]?.id ?? defaultModel(provider)),
          effort: effortsFor(provider).includes(thread.effort)
            ? thread.effort
            : defaultEffort(provider),
          ...(provider === thread.provider ? {} : { providerSessionId: null, sessionReady: false })
        }
      }),
    setModel: (id: string, value: string) =>
      configure(id, ({ provider, effort }) => {
        const model = value === 'custom' ? '' : value
        const efforts = providers.modelEffortsNow(provider, model)
        return { model, effort: efforts.includes(effort) ? effort : efforts[0]! }
      }),
    setEffort: (id: string, effort: AgentEffort) => configure(id, () => ({ effort })),
    setMode(id: string, mode: AgentThreadMode) {
      threads.patch(id, thread => ({ ...thread, mode, updatedAt: Date.now() }))
      void threads.save()
      // Full access also answers what waits already.
      if (mode === 'full') void runs.decidePermission(id, true)
    },

    openReview(id: string, path: string) {
      const thread = threads.findNow(id)
      if (!thread) return
      const holds = (id: string) => changes.findNow(id)?.entries.some(entry => entry.path === path)
      // What a part made is reviewed where it went.
      const moved = thread.draftOver && !holds(id) && holds(thread.draftOver)
      tabs.openReviewTab?.(moved ? thread.draftOver! : id, path)
    }
  }
}
