import { live } from '../live'
import {
  createContext,
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  mapArray,
  onCleanup,
  setContext,
  untrack
} from '@solidjs/signals'

import type { AgentDependencies } from '../serviceContracts'
import type { AgentEffort, AgentProviderId } from '@salpland/agent-host/protocol'
import type { AgentThread } from '../../../app/workbench/agent/threads'
import type {
  AgentMessageView,
  AgentRun,
  AgentServices,
  AgentSnapshot,
  AgentThreadView
} from '../../agent/contracts'
import { NEW_THREAD_KEY } from '../../../app/workbench/agent/useAgentSidebar'
import { restLabel } from '../../../app/workbench/agent/threadStatus'
import { threadMenu } from '../../../app/workbench/agent/threadMenu'
import { usePreferenceValues } from '../../../app/utils/idePreferences'
import { windowModel } from '../windows/model'
import { dispatchAgent } from './commands'
import { createTranscript, onFirstRead, projectReview, projectSettings } from './projection'

const NO_ANSWERS: Record<string, string> = {}
const NO_PATHS: string[] = []
const NO_QUEUE: AgentThreadView['queue'] = []
const NO_PROVIDERS: AgentSnapshot['providers'] = []
type Settings = { provider: AgentProviderId; model: string; effort: AgentEffort }

export const NativeAgentKey = createContext<AgentServices | null>(null, 'native-agent')
/** Adapter only: this borrows the session's single Agent controller and its canonical operations. */
export function useNativeAgent(
  page: AgentDependencies,
  reportError: (cause: unknown) => void
): AgentServices {
  const agent = page.shell.agent
  const preferences = usePreferenceValues()
  const requestedIcons = createSignal<string[]>([])
  let iconPaths: string[] = []
  let active = true
  const projectGeneration = () => agent.state.projectGeneration
  createEffect(
    projectGeneration,
    () => {
      iconPaths = []
      requestedIcons[1]([])
    },
    { defer: true }
  )
  onCleanup(() => {
    active = false
  })
  const current = (id: number) => active && id === agent.snapshot().projectGeneration
  const session = agent.state
  const reviews = createMemo(
    () => new Map(session.changesets.map(change => [change.threadId, change]))
  )
  const settingsOf = (of: () => Settings) =>
    onFirstRead(() => {
      const provider = createMemo(() => of().provider)
      const model = createMemo(() => of().model)
      const effort = createMemo(() => of().effort)
      return createMemo(() => {
        // The models a provider offers come with its status.
        void session.hostStatus
        return projectSettings(agent, { provider: provider(), model: model(), effort: effort() })
      })
    })
  const titleOf = (id: string) => session.threads.find(thread => thread.id === id)?.title
  /** A thread another one names. */
  const named = (of: () => string | undefined) =>
    onFirstRead(() =>
      createMemo(
        () => {
          const id = of()
          const title = id && titleOf(id)
          return id && title !== undefined ? { id, title } : null
        },
        { equals: (before, next) => before?.id === next?.id && before?.title === next?.title }
      )
    )
  /** Lives as long as its thread. A piece of a reply changes only the messages of its own thread. */
  const liveThread = (thread: () => AgentThread): AgentThreadView => {
    const id = untrack(thread).id
    const run = () => session.runs[id]
    const running = createMemo(() => !!run())
    const question = () => run()?.question ?? null
    // Read only while the thread runs.
    const liveRun: AgentRun = live({
      startedAt: () => run()?.startedAt ?? 0,
      approval: () => run()?.approval ?? null,
      approvals: () => run()?.approvals ?? 0,
      question,
      questionAnswers: () => {
        const asked = question()
        return (asked && session.questionDrafts[asked.requestId]) || NO_ANSWERS
      }
    })
    const settings = settingsOf(thread)
    const parent = named(() => thread().parentId)
    const over = named(() => thread().draftOver)
    const rest = onFirstRead(() => createMemo(() => restLabel(thread(), titleOf)))
    const take = onFirstRead(() =>
      createMemo<AgentThreadView['take']>(() => {
        const { take: letter, picked, messages } = thread()
        return letter
          ? {
              letter,
              picked: picked ?? [],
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
    const review = createMemo(() => {
      const change = reviews().get(id)
      return change ? projectReview(change) : null
    })
    return live({
      id,
      title: () => thread().title,
      status: () => session.statuses[id] ?? null,
      run: () => (running() ? liveRun : null),
      mode: () => {
        const { side, desk, mode } = thread()
        return side || desk ? 'ask' : (mode ?? session.defaultMode)
      },
      parent,
      side: () => !!thread().side,
      desk: () => !!thread().desk,
      job: () => !!thread().job,
      over,
      take,
      archived: () => !!thread().archivedAt,
      updatedAt: () => thread().updatedAt,
      rest,
      waiting: () => !!thread().waits,
      context: () => thread().context ?? null,
      resumeAt: () => thread().resumeAt ?? null,
      suggestion: () => (preferences.agentSuggestions() ? (session.suggestions[id] ?? null) : null),
      reviewing: () => session.reviewing.includes(id),
      kept: () => session.kept.includes(id),
      canSteer: () => run()?.canSteer ?? false,
      steering: () => !!run()?.steeringId,
      settings,
      started: () => thread().messages.length > 0,
      messages,
      draft: () => session.drafts[id] ?? '',
      mentions: () => session.mentionMap[id] ?? NO_PATHS,
      queue: () => session.queued[id] ?? NO_QUEUE,
      review,
      visible: () => (session.visiblePanes[id] ?? 0) > 0
    })
  }
  const threads = mapArray(() => session.threads, liveThread, { keyed: thread => thread.id })
  const defaults = settingsOf(() => session)
  const icons = createMemo<AgentSnapshot['icons']>(() =>
    Object.fromEntries(
      requestedIcons[0]().map(path => [path, agent.fileIcon(path) ?? { icon: 'file' }])
    )
  )
  const state: AgentSnapshot = live({
    native: agent.nativeAgent,
    owner: () => session.projectGeneration,
    canEdit: () => session.canEdit,
    testing: () => agent.testing(),
    activeId: () => session.activeId,
    deskId: () => session.deskId,
    panelId: () => session.panelId,
    summon: () => session.summonSignal,
    defaults,
    newDraft: () => session.drafts[NEW_THREAD_KEY] ?? '',
    newMentions: () => session.mentionMap[NEW_THREAD_KEY] ?? NO_PATHS,
    threads,
    providers: () => session.hostStatus?.providers ?? NO_PROVIDERS,
    hostError: () => session.hostError,
    signingIn: () => session.signingIn,
    signInError: () => session.signInError,
    signInUrl: () => session.signInUrl,
    signInAcceptsCode: () => session.signInAcceptsCode,
    includeActiveFile: () => session.includeActiveFile,
    activeFileName: () => session.activeFileName,
    selection: () => session.selection,
    webSearch: () => session.webSearch,
    activity: () => preferences.agentToolActivity(),
    limits: () => session.limits,
    reviewLoading: () => session.reviewLoading,
    reviewError: () => session.reviewStorageError,
    icons
  })
  const model = windowModel(state, {
    async dispatch(id, action) {
      if (!current(id)) return
      try {
        await dispatchAgent(agent, action)
      } catch (cause) {
        if (current(id)) reportError(cause)
      }
    },
    showPane(id, thread) {
      if (!current(id) || !agent.snapshot().threads.some(entry => entry.id === thread))
        return () => {}
      agent.activateThread(thread)
      if (!agent.snapshot().hostStatus) void agent.refreshStatus()
      return agent.showPane(thread)
    },
    async readAttachment(id, path) {
      return current(id) ? agent.readAttachment(path) : null
    },
    async listFiles(id, signal) {
      if (!current(id) || signal.aborted) return []
      const files = await agent.listProjectFiles()
      return current(id) && !signal.aborted ? [...files] : []
    },
    async listSkills(id) {
      return current(id) ? agent.listSkills() : []
    },
    threadMenu(id, thread) {
      return current(id) ? threadMenu(agent, thread) : []
    },
    requestIcon(id, path) {
      if (current(id) && !iconPaths.includes(path)) {
        iconPaths = [...iconPaths.slice(-255), path]
        requestedIcons[1](iconPaths)
      }
    }
  } satisfies AgentServices['commands'])
  setContext(NativeAgentKey, model)
  return model
}
