import {
  createContext,
  createMemo,
  createProjection,
  mapArray,
  setContext,
  untrack
} from '@solidjs/signals'

import type { AgentDependencies } from '../serviceContracts'
import type { AgentEffort, AgentProviderId } from '@salplabs/agent-host/protocol'
import type { AgentThread } from '../../../app/workbench/agent/threads'
import type { AgentController } from '../../../app/workbench/agent/useAgentSidebar'
import type { AgentMessageView, AgentReview } from '../../agent/contracts'
import { sameContents } from '../../../app/workbench/agent/agentState'
import { openSignInPage } from '../../../app/workbench/agent/client'
import { defaultModel } from '../../../app/workbench/agent/models'
import { NEW_THREAD_KEY } from '../../../app/workbench/agent/useAgentSidebar'
import { runThreadMenu, threadMenu } from '../../../app/workbench/agent/threadMenu'
import { restLabel } from '../../../app/workbench/agent/threadStatus'
import { updatePreference, usePreferenceValues } from '../../../app/utils/idePreferences'
import { createTranscript, onFirstRead, projectReview, projectSettings } from './projection'

const NONE: never[] = []
type Settings = { provider: AgentProviderId; model: string; effort: AgentEffort }

export const AgentViewKey = createContext<AgentView | null>(null, 'agent-view')

const settingsOf = (agent: AgentController, of: () => Settings) =>
  onFirstRead(() => {
    const provider = createMemo(() => of().provider)
    const model = createMemo(() => of().model)
    const effort = createMemo(() => of().effort)
    return createMemo(() => {
      // The models a provider offers come with its status.
      void agent.state.hostStatus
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
  const { state } = agent
  const { id } = untrack(thread)
  const run = createMemo(() => state.runs[id] ?? null, { equals: sameContents })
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
  const messages = onFirstRead(() => {
    const transcript = createTranscript()
    const rows = createMemo(() => thread().messages)
    const view = createProjection<{ list: AgentMessageView[] }>(
      // What it returns is merged by id, so a message on screen updates in place.
      () => ({ list: transcript(rows()) }),
      { list: [] }
    )
    return () => view.list
  })
  const review = createMemo(() => reviewOf(id))
  return {
    id,
    get title() {
      return thread().title
    },
    get status() {
      return state.statuses[id] ?? null
    },
    /** Its running turn, with what waits for the user. */
    get run() {
      return run()
    },
    get mode() {
      const { side, desk, mode } = thread()
      return side || desk ? 'ask' : (mode ?? state.defaultMode)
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
      return preferences.agentSuggestions() ? (state.suggestions[id] ?? null) : null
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
      return state.queued[id] ?? NONE
    },
    get review() {
      return review()
    },
    /** Changes are being kept or rejected. */
    get reviewing() {
      return state.reviewing.includes(id)
    },
    /** Its changes were just kept. */
    get kept() {
      return state.kept.includes(id)
    },
    get visible() {
      return (state.visiblePanes[id] ?? 0) > 0
    }
  }
}
export type AgentThreadView = ReturnType<typeof createThreadView>

/**
 * What the agent's threads show. Everything else is read from the session's one Agent controller,
 * `agent`, and done by it.
 */
export function createAgentView(page: AgentDependencies, reportError: (cause: unknown) => void) {
  const { agent } = page.shell
  const { state } = agent
  const preferences = usePreferenceValues()
  const reviews = createMemo(
    () => new Map(state.changesets.map(change => [change.threadId, change]))
  )
  const reviewOf = (id: string) => {
    const change = reviews().get(id)
    return change ? projectReview(change) : null
  }
  const threads = mapArray(
    () => state.threads,
    (thread: () => AgentThread) =>
      createThreadView({ agent, preferences, reviewOf, threadOf, titleOf }, thread),
    { keyed: thread => thread.id }
  )
  const byId = createMemo(
    (): ReadonlyMap<string, AgentThreadView> =>
      new Map(threads().map(thread => [thread.id, thread]))
  )
  const threadOf = (id: string | null | undefined): AgentThreadView | undefined =>
    id ? byId().get(id) : undefined
  const titleOf = (id: string): string | undefined => threadOf(id)?.title
  const providers = () => state.hostStatus?.providers ?? NONE

  /** Runs something of the agent and reports when it fails, unless its project is gone by then. */
  async function run(work: () => unknown) {
    const { projectGeneration } = agent.snapshot()
    try {
      await untrack(work)
    } catch (cause) {
      if (projectGeneration === agent.snapshot().projectGeneration) reportError(cause)
    }
  }
  /** The question or approval on screen; the thread may have moved on to the next one. */
  const asks = (thread: string, kind: 'approval' | 'question', request: string) =>
    agent.snapshot().runs[thread]?.[kind]?.requestId === request

  const view = {
    agent,
    state,
    run,
    threads,
    thread: threadOf,
    titleOf,
    providers,
    connected: (id: AgentProviderId | undefined) =>
      !state.hostError && providers().some(entry => entry.id === id && entry.available),
    /** What new threads start with. */
    defaults: settingsOf(agent, () => state),
    /** How much of the agents' work shows. */
    activity: preferences.agentToolActivity,
    setActivity: (value: ReturnType<typeof preferences.agentToolActivity>) =>
      updatePreference('agentToolActivity', value),

    // The composer writes to no thread until there is one.
    draft: (id: string | null) => state.drafts[id ?? NEW_THREAD_KEY] ?? '',
    setDraft: (id: string | null, text: string) => agent.setDraft(id ?? NEW_THREAD_KEY, text),
    mentions: (id: string | null) => state.mentionMap[id ?? NEW_THREAD_KEY] ?? NONE,
    setMentions: (id: string | null, paths: string[]) =>
      agent.setMentions(id ?? NEW_THREAD_KEY, paths),
    attachFiles: (id: string | null, files: Parameters<typeof agent.attachFiles>[1]) =>
      agent.attachFiles(id ?? NEW_THREAD_KEY, files),
    setProvider: (id: string | null, value: AgentProviderId) =>
      id
        ? agent.setProvider(id, value)
        : agent.setDefaultModel(value, agent.modelChoices(value)[0]?.id ?? defaultModel(value)),
    setModel: (id: string | null, value: string) =>
      id
        ? agent.setModel(id, value)
        : agent.setDefaultModel(agent.snapshot().provider, value === 'custom' ? '' : value),
    setEffort: (id: string | null, value: AgentEffort) =>
      id ? agent.setEffort(id, value) : agent.setDefaultEffort(value),

    menu: (id: string) => threadMenu(agent, id),
    runMenu: (id: string, item: string) => runThreadMenu(agent, id, item),
    /** Shows a thread until the returned function runs. */
    showPane(id: string) {
      if (!agent.snapshot().threads.some(thread => thread.id === id)) return
      agent.activateThread(id)
      if (!agent.snapshot().hostStatus) void run(agent.refreshStatus)
      return agent.showPane(id)
    },
    openSignInPage() {
      const url = agent.snapshot().signInUrl
      if (url) void run(() => openSignInPage(url))
    },
    decidePermission(id: string, request: string, allow: boolean, always = false) {
      if (!asks(id, 'approval', request)) return
      // Switching the mode answers what waits already.
      if (allow && always) agent.setMode(id, 'full')
      else void run(() => agent.decidePermission(allow, id))
    },
    skipQuestion(id: string, request: string) {
      if (asks(id, 'question', request))
        void run(() => agent.answerQuestion({ status: 'skipped' }, id))
    },
    answerQuestion(id: string, request: string) {
      if (!asks(id, 'question', request)) return
      const { questions } = agent.snapshot().runs[id]!.question!
      const answers = agent.snapshot().questionDrafts[request] ?? {}
      if (questions.every(entry => answers[entry.id]?.trim()))
        void run(() =>
          agent.answerQuestion(
            Object.fromEntries(
              questions.map(entry => [entry.id, { answers: [answers[entry.id]!] }])
            ),
            id
          )
        )
    },
    /** With `edit`, it goes back into the composer. */
    unqueue(id: string, entry: string, edit = false) {
      const index = agent.queuedEntriesOf(id).findIndex(queued => queued.id === entry)
      if (index >= 0) (edit ? agent.editQueued : agent.unqueue)(id, index)
    },
    /** Decides a review, or these files of it. `prefer` settles a conflict. */
    decide(
      changeset: string,
      decision: 'keep' | 'reject' | 'recheck',
      paths?: string[],
      prefer?: 'draft' | 'project'
    ) {
      const { reviewLoading, changesets } = agent.snapshot()
      const change = changesets.find(entry => entry.id === changeset)
      if (reviewLoading || !change) return
      const known = new Set(paths && change.entries.map(entry => entry.path))
      if (paths?.some(path => !known.has(path))) return
      return run(() =>
        decision === 'keep'
          ? agent.acceptChanges(changeset, paths, prefer)
          : decision === 'reject'
            ? agent.rejectChanges(changeset, paths)
            : agent.recheckChanges(changeset)
      )
    }
  }
  setContext(AgentViewKey, view)
  return view
}
export type AgentView = ReturnType<typeof createAgentView>
