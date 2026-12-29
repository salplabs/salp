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
    const liveRun: AgentRun = {
      get startedAt() {
        return run()?.startedAt ?? 0
      },
      get approval() {
        return run()?.approval ?? null
      },
      get approvals() {
        return run()?.approvals ?? 0
      },
      get question() {
        return question()
      },
      get questionAnswers() {
        const asked = question()
        return (asked && session.questionDrafts[asked.requestId]) || NO_ANSWERS
      }
    }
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
      get mode() {
        const { side, desk, mode } = thread()
        return side || desk ? 'ask' : (mode ?? session.defaultMode)
      },
      get parent() {
        return parent()
      },
      get side() {
        return !!thread().side
      },
      get desk() {
        return !!thread().desk
      },
      get job() {
        return !!thread().job
      },
      get over() {
        return over()
      },
      get take() {
        return take()
      },
      get archived() {
        return !!thread().archivedAt
      },
      get updatedAt() {
        return thread().updatedAt
      },
      get rest() {
        return rest()
      },
      get waiting() {
        return !!thread().waits
      },
      get context() {
        return thread().context ?? null
      },
      get resumeAt() {
        return thread().resumeAt ?? null
      },
      get suggestion() {
        return preferences.agentSuggestions() ? (session.suggestions[id] ?? null) : null
      },
      get reviewing() {
        return session.reviewing.includes(id)
      },
      get kept() {
        return session.kept.includes(id)
      },
      get canSteer() {
        return run()?.canSteer ?? false
      },
      get steering() {
        return !!run()?.steeringId
      },
      get settings() {
        return settings()
      },
      get started() {
        return thread().messages.length > 0
      },
      get messages() {
        return messages()
      },
      get draft() {
        return session.drafts[id] ?? ''
      },
      get mentions() {
        return session.mentionMap[id] ?? NO_PATHS
      },
      get queue() {
        return session.queued[id] ?? NO_QUEUE
      },
      get review() {
        return review()
      },
      get visible() {
        return (session.visiblePanes[id] ?? 0) > 0
      }
    }
  }
  const threads = mapArray(() => session.threads, liveThread, { keyed: thread => thread.id })
  const defaults = settingsOf(() => session)
  const icons = createMemo<AgentSnapshot['icons']>(() =>
    Object.fromEntries(
      requestedIcons[0]().map(path => [path, agent.fileIcon(path) ?? { icon: 'file' }])
    )
  )
  const state: AgentSnapshot = {
    native: agent.nativeAgent,
    get owner() {
      return session.projectGeneration
    },
    get canEdit() {
      return session.canEdit
    },
    get testing() {
      return agent.testing()
    },
    get activeId() {
      return session.activeId
    },
    get deskId() {
      return session.deskId
    },
    get panelId() {
      return session.panelId
    },
    get summon() {
      return session.summonSignal
    },
    get defaults() {
      return defaults()
    },
    get newDraft() {
      return session.drafts[NEW_THREAD_KEY] ?? ''
    },
    get newMentions() {
      return session.mentionMap[NEW_THREAD_KEY] ?? NO_PATHS
    },
    get threads() {
      return threads()
    },
    get providers() {
      return session.hostStatus?.providers ?? NO_PROVIDERS
    },
    get hostError() {
      return session.hostError
    },
    get signingIn() {
      return session.signingIn
    },
    get signInError() {
      return session.signInError
    },
    get signInUrl() {
      return session.signInUrl
    },
    get signInAcceptsCode() {
      return session.signInAcceptsCode
    },
    get includeActiveFile() {
      return session.includeActiveFile
    },
    get activeFileName() {
      return session.activeFileName
    },
    get selection() {
      return session.selection
    },
    get webSearch() {
      return session.webSearch
    },
    get activity() {
      return preferences.agentToolActivity()
    },
    get limits() {
      return session.limits
    },
    get reviewLoading() {
      return session.reviewLoading
    },
    get reviewError() {
      return session.reviewStorageError
    },
    get icons() {
      return icons()
    }
  }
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
