import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  setContext
} from '@solidjs/signals'

import type { AgentDependencies } from '../serviceContracts'
import type { AgentRunView } from '../../../app/workbench/agent/agentSession'
import type { AgentRun, AgentServices, AgentSnapshot } from '../../agent/contracts'
import { NEW_THREAD_KEY } from '../../../app/workbench/agent/useAgentSidebar'
import { restLabel } from '../../../app/workbench/agent/threadStatus'
import { threadMenu } from '../../../app/workbench/agent/threadMenu'
import { usePreferenceValues } from '../../../app/utils/idePreferences'
import { windowModel } from '../windows/model'
import { dispatchAgent } from './commands'
import { createTranscripts, projectReview, projectSettings } from './projection'

function projectRun(
  run: AgentRunView | undefined,
  answers: Record<string, Record<string, string>>
): AgentRun | null {
  if (!run) return null
  const { startedAt, approval, approvals, question } = run
  return {
    startedAt,
    approval: approval && { ...approval },
    approvals,
    question: question && {
      ...question,
      questions: question.questions.map(entry => ({
        ...entry,
        options: entry.options.map(option => ({ ...option }))
      }))
    },
    questionAnswers: { ...(question && answers[question.requestId]) }
  }
}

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
  const projectGeneration = createMemo(() => agent.read().projectGeneration)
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
  const transcripts = createTranscripts()
  const snapshot = createMemo<AgentSnapshot>(() => {
    const state = agent.read()
    const messagesOf = transcripts(state.threads)
    const reviews = new Map(state.changesets.map(change => [change.threadId, change]))
    const reviewOf = (id: string) => {
      const change = reviews.get(id)
      return change ? projectReview(change) : null
    }
    const parentOf = (id: string | undefined) => {
      const parent = id && state.threads.find(thread => thread.id === id)
      return parent ? { id: parent.id, title: parent.title } : null
    }
    return {
      owner: state.projectGeneration,
      canEdit: state.canEdit,
      native: agent.nativeAgent,
      testing: agent.testing(),
      activeId: state.activeId,
      deskId: state.deskId,
      panelId: state.panelId,
      summon: state.summonSignal,
      defaults: projectSettings(agent, {
        provider: state.provider,
        model: state.model,
        effort: state.effort
      }),
      newDraft: state.drafts[NEW_THREAD_KEY] ?? '',
      newMentions: [...(state.mentionMap[NEW_THREAD_KEY] ?? [])],
      threads: state.threads.map(thread => ({
        id: thread.id,
        title: thread.title,
        status: state.statuses[thread.id] ?? null,
        run: projectRun(state.runs[thread.id], state.questionDrafts),
        mode: thread.side || thread.desk ? 'ask' : (thread.mode ?? state.defaultMode),
        parent: parentOf(thread.parentId),
        side: !!thread.side,
        desk: !!thread.desk,
        job: !!thread.job,
        over: parentOf(thread.draftOver),
        take: thread.take
          ? {
              letter: thread.take,
              picked: [...(thread.picked ?? [])],
              image:
                thread.messages.findLast(message => message.images?.length)?.images?.at(-1) ?? null
            }
          : null,
        archived: !!thread.archivedAt,
        updatedAt: thread.updatedAt,
        rest: restLabel(thread, id => state.threads.find(entry => entry.id === id)?.title),
        waiting: !!thread.waits,
        context: thread.context ? { ...thread.context } : null,
        resumeAt: thread.resumeAt ?? null,
        suggestion: preferences.agentSuggestions() ? (state.suggestions[thread.id] ?? null) : null,
        reviewing: state.reviewing.includes(thread.id),
        kept: state.kept.includes(thread.id),
        canSteer: state.runs[thread.id]?.canSteer ?? false,
        steering: !!state.runs[thread.id]?.steeringId,
        settings: projectSettings(agent, thread),
        messages: messagesOf(thread.id),
        draft: state.drafts[thread.id] ?? '',
        mentions: [...(state.mentionMap[thread.id] ?? [])],
        queue: (state.queued[thread.id] ?? []).map(entry => ({
          id: entry.id,
          text: entry.text,
          context: {
            activePath: entry.context.activePath,
            files: [...entry.context.files],
            selection: entry.context.selection ? { ...entry.context.selection } : null
          }
        })),
        review: reviewOf(thread.id),
        visible: (state.visiblePanes[thread.id] ?? 0) > 0
      })),
      providers:
        state.hostStatus?.providers.map(provider => ({
          ...provider,
          models: provider.models?.map(model => ({ ...model, efforts: [...model.efforts] }))
        })) ?? [],
      hostError: state.hostError,
      signingIn: state.signingIn,
      signInError: state.signInError,
      signInUrl: state.signInUrl,
      signInAcceptsCode: state.signInAcceptsCode,
      includeActiveFile: state.includeActiveFile,
      activeFileName: state.activeFileName,
      selection: state.selection,
      webSearch: state.webSearch,
      activity: preferences.agentToolActivity(),
      limits: structuredClone(state.limits),
      reviewLoading: state.reviewLoading,
      reviewError: state.reviewStorageError,
      icons: Object.fromEntries(
        requestedIcons[0]().map(path => [path, agent.fileIcon(path) ?? { icon: 'file' }])
      )
    }
  })
  const model = windowModel(snapshot, {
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
