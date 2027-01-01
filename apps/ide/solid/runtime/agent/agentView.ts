import { createMemo, mapArray, untrack } from '@solidjs/signals'

import type { AgentEffort, AgentProviderId } from '@salplabs/agent-host/protocol'
import type { AgentThread } from '../../../app/workbench/agent/threads'
import type { AgentController } from '../../../app/workbench/agent/agentController'
import type { AgentReview } from '../../agent/contracts'
import { sameContents } from '~/utils/publication'
import { openSignInPage } from '../../../app/workbench/agent/client'
import { defaultModel } from '../../../app/workbench/agent/models'
import { NEW_THREAD_KEY } from '../../../app/workbench/agent/nextMessage'
import { questionOf, runView } from '../../../app/workbench/agent/run'
import { runThreadMenu, threadMenu } from '../../../app/workbench/agent/threadMenu'
import { restLabel } from '../../../app/workbench/agent/threadStatus'
import { updatePreference, usePreferenceValues } from '../../../app/utils/idePreferences'
import { createTranscript, onFirstRead, projectReview, projectSettings } from './projection'

const NONE: never[] = []
type Settings = { provider: AgentProviderId; model: string; effort: AgentEffort }

const settingsOf = (agent: AgentController, of: () => Settings) =>
  onFirstRead(() => {
    const provider = createMemo(() => of().provider)
    const model = createMemo(() => of().model)
    const effort = createMemo(() => of().effort)
    return createMemo(() => {
      // Runs again with the providers' status, which `projectSettings` reads as it is now.
      void agent.providers.status.value
      return projectSettings(agent, { provider: provider(), model: model(), effort: effort() })
    })
  })

/** Lives as long as its thread. A piece of a reply changes only the messages of its own thread. */
function createThreadView(
  source: {
    agent: AgentController
    preferences: ReturnType<typeof usePreferenceValues>
    reviewOf(id: string): AgentReview | null
    threadOf(id: string | undefined): { id: string; title: string } | undefined
    titleOf(id: string): string | undefined
  },
  thread: () => AgentThread
) {
  const { agent, preferences, reviewOf, threadOf, titleOf } = source
  const { threads, next, runs, review: reviewing } = agent
  const { id } = untrack(thread)
  const run = createMemo(() => runs.view(id), { equals: sameContents })
  const settings = settingsOf(agent, thread)
  const rest = onFirstRead(() => createMemo(() => restLabel(thread(), titleOf)))
  const take = onFirstRead(() =>
    createMemo(() => {
      const { take: letter, picked, messages } = thread()
      return letter
        ? {
            letter,
            picked: picked ?? NONE,
            image: messages.findLast(message => message.images?.length)?.images?.at(-1) ?? null
          }
        : null
    })
  )
  const messages = onFirstRead(() =>
    createTranscript(
      createMemo(() => thread().messages),
      createMemo(() => threads.growing.value[id] ?? NONE)
    )
  )
  const review = createMemo(() => reviewOf(id))
  return {
    id,
    get title() {
      return thread().title
    },
    get status() {
      return agent.states.statuses()[id] ?? null
    },
    /** Its running turn, with what waits for the user. */
    get run() {
      return run()
    },
    get mode() {
      return threads.modeOf(thread())
    },
    /** The thread that started it. */
    get parent() {
      return threadOf(thread().parentId) ?? null
    },
    /** Its changes go into this thread's draft instead of the project. */
    get over() {
      return threadOf(thread().draftOver) ?? null
    },
    /** A side chat asks about its parent and changes nothing. */
    get side() {
      return !!thread().side
    },
    /** The conversation behind ⌘I. */
    get desk() {
      return !!thread().desk
    },
    /** Holds what the threads below it made. */
    get job() {
      return !!thread().job
    },
    /** One of several versions of the same work: its letter, what was picked from it and its picture. */
    get take() {
      return take()
    },
    get archived() {
      return !!thread().archivedAt
    },
    get updatedAt() {
      return thread().updatedAt
    },
    /** Why it rests, such as "Starts 02:00"; null while it does not. */
    get rest() {
      return rest()
    },
    /** Its work has not begun. */
    get waiting() {
      return !!thread().waits
    },
    get context() {
      return thread().context ?? null
    },
    /** Goes on by itself then. */
    get resumeAt() {
      return thread().resumeAt ?? null
    },
    get suggestion() {
      return preferences.agentSuggestions() ? (next.suggestions.value[id] ?? null) : null
    },
    get settings() {
      return settings()
    },
    /** Has messages. Unlike reading those, this does not prepare them for display. */
    get started() {
      return thread().messages.length > 0
    },
    get messages() {
      return messages()
    },
    get queue() {
      return next.queued.value[id] ?? NONE
    },
    get review() {
      return review()
    },
    /** Changes are being kept or rejected. */
    get reviewing() {
      return reviewing.inProgress.value.has(id)
    },
    /** Its changes were just kept. */
    get kept() {
      return reviewing.kept.value.has(id)
    },
    get visible() {
      return !!threads.visible.value[id]
    }
  }
}
export type AgentThreadView = ReturnType<typeof createThreadView>

/**
 * What the agent's threads show. Everything else is read from the modules of `agent`, and done by
 * them.
 */
export function createAgentView(agent: AgentController, reportError: (cause: unknown) => void) {
  const { providers, next, runs, actions, changes } = agent
  const preferences = usePreferenceValues()
  const reviews = createMemo(
    () => new Map(changes.list.value.map(change => [change.threadId, change]))
  )
  const reviewOf = (id: string) => {
    const change = reviews().get(id)
    return change ? projectReview(change) : null
  }
  const threads = mapArray(
    () => agent.threads.list.value,
    (thread: () => AgentThread) =>
      createThreadView({ agent, preferences, reviewOf, threadOf, titleOf }, thread),
    { keyed: thread => thread.id }
  )
  const byId = createMemo(
    (): ReadonlyMap<string, AgentThreadView> =>
      new Map(threads().map(thread => [thread.id, thread]))
  )
  // Declared, not assigned: stored threads get their views while this is still being made.
  function threadOf(id: string | null | undefined): AgentThreadView | undefined {
    return id ? byId().get(id) : undefined
  }
  function titleOf(id: string): string | undefined {
    return threadOf(id)?.title
  }
  const known = () => providers.status.value?.providers ?? NONE

  /** Runs something of the agent and reports when it fails, unless its project is gone by then. */
  async function run(work: () => unknown) {
    const sameProject = agent.threads.during()
    try {
      await untrack(work)
    } catch (cause) {
      if (sameProject()) reportError(cause)
    }
  }
  /** The question or approval on screen; the thread may have moved on to the next one. */
  const asks = (thread: string, kind: 'approval' | 'question', request: string) => {
    const run = runs.findNow(thread)
    return !!run && runView(run)[kind]?.requestId === request
  }

  return {
    agent,
    run,
    threads,
    thread: threadOf,
    titleOf,
    providers: known,
    connected: (id: AgentProviderId | undefined) =>
      !providers.error.value && known().some(entry => entry.id === id && entry.available),
    /** What new threads start with. */
    defaults: settingsOf(agent, () => providers.defaults.value),
    /** How much of the agents' work shows. */
    activity: preferences.agentToolActivity,
    setActivity: (value: ReturnType<typeof preferences.agentToolActivity>) =>
      updatePreference('agentToolActivity', value),

    // The composer writes to no thread until there is one.
    draft: (id: string | null) => next.drafts.value[id ?? NEW_THREAD_KEY] ?? '',
    setDraft: (id: string | null, text: string) => next.setDraft(id ?? NEW_THREAD_KEY, text),
    mentions: (id: string | null) => next.mentions.value[id ?? NEW_THREAD_KEY] ?? NONE,
    setMentions: (id: string | null, paths: readonly string[]) =>
      next.setMentions(id ?? NEW_THREAD_KEY, paths),
    attachFiles: (id: string | null, files: Parameters<typeof next.attach>[1]) =>
      next.attach(id ?? NEW_THREAD_KEY, files),
    setProvider: (id: string | null, value: AgentProviderId) =>
      id
        ? actions.setProvider(id, value)
        : providers.setDefaultModel(
            value,
            providers.modelChoicesNow(value)[0]?.id ?? defaultModel(value)
          ),
    setModel: (id: string | null, value: string) =>
      id
        ? actions.setModel(id, value)
        : providers.setDefaultModel(
            providers.defaults.now.provider,
            value === 'custom' ? '' : value
          ),
    setEffort: (id: string | null, value: AgentEffort) =>
      id ? actions.setEffort(id, value) : providers.setDefaults({ effort: value }),

    /** What goes along with every message. */
    toggle: (option: 'includeActiveFile' | 'webSearch') =>
      providers.setDefaults({ [option]: !providers.defaults.now[option] }),

    menu: (id: string) => threadMenu(agent, id),
    runMenu: (id: string, item: string) => runThreadMenu(agent, id, item),
    /** Shows a thread until the returned function runs. */
    showPane(id: string) {
      if (!agent.threads.findNow(id)) return
      agent.threads.activeId.set(id)
      if (!providers.status.now) void run(providers.refresh)
      return actions.show(id)
    },
    openSignInPage() {
      const url = providers.signingIn.now?.url
      if (url) void run(() => openSignInPage(url))
    },
    decidePermission(id: string, request: string, allow: boolean, always = false) {
      if (!asks(id, 'approval', request)) return
      // Switching the mode answers what waits already.
      if (allow && always) actions.setMode(id, 'full')
      else void run(() => runs.decidePermission(id, allow))
    },
    skipQuestion(id: string, request: string) {
      if (asks(id, 'question', request))
        void run(() => runs.answerQuestion(id, { status: 'skipped' }))
    },
    answerQuestion(id: string, request: string) {
      if (!asks(id, 'question', request)) return
      const { questions } = questionOf(runs.findNow(id)!)!
      const answers = runs.answers.now[request] ?? {}
      if (questions.every(entry => answers[entry.id]?.trim()))
        void run(() =>
          runs.answerQuestion(
            id,
            Object.fromEntries(
              questions.map(entry => [entry.id, { answers: [answers[entry.id]!] }])
            )
          )
        )
    },
    /** With `edit`, it goes back into the composer. */
    unqueue(id: string, entry: string, edit = false) {
      const index = next.queuedNow(id).findIndex(queued => queued.id === entry)
      if (index >= 0) (edit ? next.editQueued : next.unqueue)(id, index)
    },
    /** Decides a review, or these files of it. `prefer` settles a conflict. */
    decide(
      changeset: string,
      decision: 'keep' | 'reject' | 'recheck',
      paths?: string[],
      prefer?: 'draft' | 'project'
    ) {
      const change = changes.list.now.find(entry => entry.id === changeset)
      if (changes.loading.now || !change) return
      const { threadId } = change
      const known = new Set(paths && change.entries.map(entry => entry.path))
      if (paths?.some(path => !known.has(path))) return
      return run(() =>
        decision === 'keep'
          ? agent.review.accept(threadId, paths, prefer)
          : decision === 'reject'
            ? agent.review.reject(threadId, paths)
            : changes.recheck(threadId)
      )
    }
  }
}
export type AgentView = ReturnType<typeof createAgentView>
