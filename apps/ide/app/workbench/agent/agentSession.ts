import { createAgentAttachments } from './attachments'
import { useToast } from '~/composables/useToast'
import type { OpenedFile } from '~/utils/openedFiles'

import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { mergeLimits } from '@salplabs/agent-host/limits'

import {
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  until
} from '@solidjs/signals'
import { assertPhase } from '@salplabs/task-queue'
import type { SidebarHost } from '~/shared/sidebarHost'
import { detectRuntimeKind, projectPathAliasKey } from '@salplabs/ide-runtime/browser/hub'
import type { FileIconAppearance } from '@salplabs/ide-runtime/protocol'
import { browserStorage } from '~/utils/persistentStorage'
import { usePreferenceValues } from '~/utils/idePreferences'
import {
  decideAgentPermission,
  fetchAgentLimits,
  fetchAgentStatus,
  streamAgentTurn,
  warmAgent,
  steerAgentTurn,
  submitAgentTool,
  signInAgent,
  openSignInPage,
  submitSignInCode,
  answerAgentInput
} from './client'
import { projectMap, turnContext } from './context'
import { projectGuides, readSkills } from './projectGuides'
import { referencedThread } from './references'
import {
  AGENT_DEPTH_LIMIT,
  AGENT_RELAY_LIMIT,
  AGENT_RUNNING_LIMIT,
  lastTurns,
  runThreadTool,
  threadPlace,
  type AgentStartRequest,
  type AgentThreadHost,
  type StartedAgent
} from './agentThreadTools'
import { threadDepth, threadFamily, threadList } from './threadTree'
import { createBrowserToolImageStore, type ToolImageStore } from './toolImageStore'
import {
  createBrowserThreadStore,
  createThreadPersistence,
  ThreadConflict,
  type ThreadStore
} from './threadStore'
import {
  defaultEffort,
  defaultModel,
  effortsFor,
  modelLabel,
  deskModel,
  modelsFor,
  providerLabel
} from './models'
import {
  filesMadeBy,
  DESK_RUNNING_LIMIT,
  DESK_TITLE,
  deskPrompt,
  deskReport,
  newsOf,
  startTime,
  STOPPED_NOTE,
  threadReport
} from './desk'
import type {
  AgentEffort,
  AgentEvent,
  AgentHostLimits,
  AgentHostStatus,
  AgentInputSubmission,
  AgentProviderId,
  AgentTurnRequest
} from '@salplabs/agent-host/protocol'
import { AGENT_ACCESS, errorMessage } from '@salplabs/agent-host/protocol'
import { scopeAgentWorkspace, type AgentProject, type AgentWorkspace } from './workspace'
import { agentDiagnostic, draftIdOf, type AgentDraft } from './drafts'
import {
  formatDeadline,
  restLabel,
  threadSection,
  threadStatus,
  type ThreadSection,
  type ThreadStatus
} from './threadStatus'
import { applyAgentEvent } from './transcript'
import type { TestedDraft } from '~/composables/useBuildSource'
import { isCommandTool } from './outcomes'
import {
  changeAction,
  type ChangeEntry,
  type TurnChangeset,
  type VerificationState
} from './changeset'
import {
  createAgentThread,
  loadUiPrefs,
  saveUiPrefs,
  titleFromPrompt,
  type AgentThread,
  type AgentTranscriptMessage,
  type AgentMessageContext,
  type AgentThreadMode
} from './threads'

type PermissionEvent = Extract<AgentEvent, { type: 'permission' }>
type InputEvent = Extract<AgentEvent, { type: 'input' }>

type SteeringFlight = { id: string; task: Promise<boolean> }

/** One thread's turn. Threads run independently of each other, each in its own draft. */
type ThreadRun = {
  threadId: string
  turnId: string
  abort: AbortController
  startedAt: number
  supportsSteering: boolean
  prompt: string
  context: AgentMessageContext
  flight: SteeringFlight | null
  /** Commands and questions waiting for the user, oldest first. */
  approvals: readonly PermissionEvent[]
  questions: readonly InputEvent[]
  /** Its last word was an error. */
  failed: boolean
}

let toolsModule: Promise<typeof import('./tools')> | undefined

/**
 * The tool dispatcher loads once, when the first turn starts, not with the IDE.
 * A failed load is forgotten so the next tool request tries again.
 */
function loadTools() {
  return (toolsModule ??= import('./tools').catch(error => {
    toolsModule = undefined
    throw error
  }))
}

/** Host/auth readiness for the agent sidebar (unknown → ready | unavailable, with signingIn overlay). */

type AgentHostPhase =
  | { kind: 'unknown' }
  | { kind: 'ready'; status: AgentHostStatus; message: string }
  | {
      kind: 'signingIn'
      provider: AgentProviderId
      /** The provider's sign-in page, once it reports one. */
      url: string | null
      /** Whether that page ends with a code to paste back. */
      acceptsCode: boolean
      /** Why the sign-in failed, or why the provider refused a pasted code. */
      message: string
      abort: AbortController
      status: AgentHostStatus | null
      error: string | null
    }
  | { kind: 'unavailable'; error: string; message: string }

function unknownHost(): AgentHostPhase {
  return { kind: 'unknown' }
}

function hostBecameReady(status: AgentHostStatus, message = ''): AgentHostPhase {
  return { kind: 'ready', status, message }
}

function hostBecameUnavailable(error: string, message = ''): AgentHostPhase {
  return { kind: 'unavailable', error, message }
}

function beginHostSignIn(
  phase: AgentHostPhase,
  provider: AgentProviderId,
  abort: AbortController
): AgentHostPhase {
  assertPhase(phase.kind, ['unknown', 'ready', 'unavailable'] as const, 'beginSignIn')
  return {
    kind: 'signingIn',
    provider,
    url: null,
    acceptsCode: false,
    message: '',
    abort,
    status: phase.kind === 'ready' ? phase.status : null,
    error: null
  }
}

function linkHostSignIn(phase: AgentHostPhase, url: string, acceptsCode: boolean): AgentHostPhase {
  assertPhase(phase.kind, ['signingIn'] as const, 'linkSignIn')
  return phase.kind === 'signingIn' ? { ...phase, url, acceptsCode } : phase
}

function failHostSignIn(phase: AgentHostPhase, message: string): AgentHostPhase {
  assertPhase(phase.kind, ['signingIn'] as const, 'failSignIn')
  return phase.kind === 'signingIn' ? { ...phase, message } : phase
}

function observeHostStatus(phase: AgentHostPhase, status: AgentHostStatus | null): AgentHostPhase {
  if (status) {
    if (phase.kind === 'signingIn') return { ...phase, status, error: null }
    return hostBecameReady(
      status,
      phase.kind === 'ready' || phase.kind === 'unavailable' ? phase.message : ''
    )
  }
  if (phase.kind === 'signingIn') return { ...phase, status: null, error: null }
  return unknownHost()
}

function observeHostFailure(phase: AgentHostPhase, error: string): AgentHostPhase {
  if (phase.kind === 'signingIn') return { ...phase, status: null, error }
  const message = phase.kind === 'ready' || phase.kind === 'unavailable' ? phase.message : ''
  return hostBecameUnavailable(error, message)
}

function finishHostSignIn(phase: AgentHostPhase): AgentHostPhase {
  if (phase.kind !== 'signingIn') return phase
  if (phase.error) return hostBecameUnavailable(phase.error, phase.message)
  if (phase.status) return hostBecameReady(phase.status, phase.message)
  return unknownHost()
}

function clearHostSignInMessage(phase: AgentHostPhase): AgentHostPhase {
  if (phase.kind === 'ready' || phase.kind === 'unavailable') {
    return phase.message ? { ...phase, message: '' } : phase
  }
  if (phase.kind === 'signingIn') return phase.message ? { ...phase, message: '' } : phase
  return phase
}

function hostStatusOf(phase: AgentHostPhase): AgentHostStatus | null {
  if (phase.kind === 'ready') return phase.status
  if (phase.kind === 'signingIn') return phase.status
  return null
}

function hostErrorOf(phase: AgentHostPhase): string | null {
  if (phase.kind === 'unavailable') return phase.error
  if (phase.kind === 'signingIn') return phase.error
  return null
}

function hostSigningInProvider(phase: AgentHostPhase): AgentProviderId | null {
  return phase.kind === 'signingIn' ? phase.provider : null
}

function hostSignInMessage(phase: AgentHostPhase): string {
  if (phase.kind === 'ready' || phase.kind === 'unavailable' || phase.kind === 'signingIn')
    return phase.message
  return ''
}

function hostSignInUrl(phase: AgentHostPhase): string | null {
  return phase.kind === 'signingIn' ? phase.url : null
}

function hostSignInAcceptsCode(phase: AgentHostPhase): boolean {
  return phase.kind === 'signingIn' && phase.acceptsCode
}

function hostNeedsStatus(phase: AgentHostPhase): boolean {
  return phase.kind === 'unknown'
}

function hostLoginAbort(phase: AgentHostPhase): AbortController | null {
  return phase.kind === 'signingIn' ? phase.abort : null
}

/** Abort leaves in-flight rows as errors so the transcript does not look unfinished. */
function failRunningPart(
  status: 'running' | 'done' | 'error' | undefined
): 'running' | 'done' | 'error' | undefined {
  return status === 'running' ? 'error' : status
}

/** Draft and mention key for the composer before a thread exists (the ⌘I bar on a fresh project). */
export const NEW_THREAD_KEY = '__new__'

/** Verification errors trigger at most this many silent fix-up turns per request. */
const AUTO_FIX_LIMIT = 1

/** Plan usage changes slowly; a turn's own events report it as well. */
const LIMITS_AGE_MS = 5 * 60_000
/** A little less than a waiting provider lives. */
const WARM_AGE_MS = 9 * 60_000
/** Clocks differ a little, and a limit that was not reset yet would stop the turn again. */
const RESUME_MARGIN_MS = 30_000
/** A thread that should have gone on this long ago waits for the user instead. */
const RESUME_LATE_MS = 24 * 60 * 60_000
/** The longest delay `setTimeout` takes. */
const TIMER_LIMIT_MS = 2 ** 31 - 1
const UNDO_MS = 8_000
/** Threads often end together; the Desk hears of them at once. */
const NEWS_DELAY_MS = 1_500
const AWAITS_AGENTS = 'Waiting for its agents'

/** Internal turn intent — not part of the public session surface. */
type SubmitIntent = {
  /** An explicit prompt submitted by a composer; consume its matching draft after admission. */
  fromDraft?: boolean
  /** Shown as a status row instead of a user bubble (verification follow-ups). */
  hidden?: string
  /** Continue an auto-fix chain instead of starting a fresh request. */
  autoFixAttempt?: number
  context?: QueuedAgentPrompt['context']
  /** Written by an agent or the IDE; the user keeps looking at the thread they are in. */
  background?: boolean
  /** The turn a waiting thread was made for. */
  begins?: boolean
  /** Sent by an agent: how often agents handed work on since the user wrote. */
  relay?: number
}

export type QueuedAgentPrompt = {
  id: string
  text: string
  context: AgentMessageContext
  relay?: number
}

/** Arrives many times a second while the model writes. */
const isStreamed = (event: AgentEvent) =>
  event.type === 'text' ||
  event.type === 'thinking' ||
  (event.type === 'tool' && event.writing !== undefined)

/** What the user can take back about a thread. */
const THREAD_MARKS = [
  'visitedAt',
  'settledAt',
  'pinnedAt',
  'archivedAt',
  'snooze',
  'wokenAt',
  'resumeAt',
  'waits'
] as const
type ThreadMarks = Partial<Pick<AgentThread, (typeof THREAD_MARKS)[number]>>

/** The state of a job's draft while one take replaces another. */
const BEFORE_TAKE = 'before-take'
const NO_CONTEXT: AgentMessageContext = { activePath: null, files: [], selection: null }

export type AgentTabBridge = {
  openThreadTab(threadId: string, title: string): void
  closeThreadTab(threadId: string): void
  retitleThreadTab(threadId: string, title: string): void
  /** Show one file of a thread's pending changes in the review tab. */
  openReviewTab?(threadId: string, path: string): void
  drafts?: DraftTests
}

/** The app's builds, which can use a thread's draft in place of the project. */
export type DraftTests = {
  /** The thread being tested, for commands. */
  current(): string | null
  /** The same for what shows it; it follows a moment later. */
  shown(): string | null
  /** Build this draft from now on. */
  test(draft: TestedDraft): Promise<void>
  /** What was tested is part of this draft now; it builds as after any other change. */
  move(draft: TestedDraft): void
  /** The tested draft has other files now. */
  changed(id: string): void
  /** Build the project again. With `id`, only if that thread is tested. */
  stop(id?: string, kept?: boolean): Promise<void>
}

export type AgentSession = ReturnType<typeof createAgentSession>

/** What a running thread shows. */
export type AgentRunView = {
  startedAt: number
  canSteer: boolean
  steeringId: string | null
  approval: PermissionEvent | null
  approvals: number
  question: InputEvent | null
}

/**
 * Publish each source object once, so untouched state keeps its published reference.
 * Sources are replaced rather than mutated; call `forget` after an in-place mutation.
 */
function publishOnce<T extends object>(detach: (source: T) => T) {
  const published = new WeakMap<T, T>()
  const publish = (source: T): T => {
    let value = published.get(source)
    if (!value) {
      value = detach(source)
      published.set(source, value)
    }
    return value
  }
  return Object.assign(publish, { forget: (source: T) => void published.delete(source) })
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

const frozenClone = <T>(value: T): T => deepFreeze(structuredClone(value))

const publishList = <T extends object>(publishItem: (item: T) => T) =>
  publishOnce<T[]>(list => Object.freeze(list.map(publishItem)) as T[])

const publishRecord = <T>(publishValue: (value: T) => T) =>
  publishOnce<Record<string, T>>(record =>
    Object.freeze(
      Object.fromEntries(Object.entries(record).map(([id, value]) => [id, publishValue(value)]))
    )
  )

const publishMessages = publishList(publishOnce<AgentTranscriptMessage>(frozenClone))
const publishThread = publishOnce<AgentThread>(thread =>
  Object.freeze({ ...thread, messages: publishMessages(thread.messages) })
)
const publishThreads = publishList(publishThread)
const publishMentionMap = publishRecord(publishOnce<string[]>(frozenClone))
const publishQueued = publishRecord(publishList(publishOnce<QueuedAgentPrompt>(frozenClone)))
const publishDrafts = publishRecord<string>(draft => draft)
const publishVisiblePanes = publishRecord<number>(count => count)

export function createAgentSession(
  host: SidebarHost,
  bridge: AgentTabBridge,
  workspace: AgentProject,
  imageStore: ToolImageStore = createBrowserToolImageStore(),
  threadStore: ThreadStore = createBrowserThreadStore()
) {
  let active = true
  const owner = getOwner()
  const attachments = createAgentAttachments()
  const storage = browserStorage()
  const preferences = usePreferenceValues()
  const saved = loadUiPrefs(storage)
  let provider: AgentProviderId = saved.provider
  let model = saved.model
  let effort: AgentEffort = saved.effort
  let includeActiveFile = saved.includeActiveFile
  let webSearch = saved.webSearch
  let threads: AgentThread[] = []
  /** Whether `threads` includes the project's stored ones; until then it has only new ones. */
  let threadsLoaded = false
  let threadStorageError: string | null = null
  const threadPersistence = createThreadPersistence(threadStore, (key, error) => {
    if (!active || key !== loadedProjectKey) return
    const message = error ? `Threads could not be saved: ${errorMessage(error)}.` : null
    if (threadPersistence.warning(key)) {
      for (const [id, run] of runs) if (conflicted(id)) run.abort.abort()
    } else if (message === threadStorageError) return
    threadStorageError = message
    publish()
  })
  /** Threads whose stored tool images were already requested for this project load. */
  let hydrated = new Set<string>()
  let activeId: string | null = null
  let drafts: Record<string, string> = {}
  let mentionMap: Record<string, string[]> = {}
  let selection: string | null = null
  /** The file it was selected in, which need not be the open one any more. */
  let selectionPath: string | null = null
  function select(text: string | null, path = host.activePath) {
    selection = text
    selectionPath = text ? path : null
    publish()
  }
  let lastCapturedSelection: string | null = null
  let undoable: { text: string; run: () => void } | null = null
  let undoTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  /** Plan usage of each provider. */
  let limits: AgentHostLimits = {}
  let limitsReadAt = 0
  /** Agents waiting for other agents look again at every publication. */
  const watchers = new Set<() => void>()
  const runs = new Map<string, ThreadRun>()
  let hostPhase: AgentHostPhase = unknownHost()
  const nativeAgent = detectRuntimeKind() === 'tauri'
  /** Answers typed into the pending question, kept here so closing its view or switching tabs does not lose them. */
  let questionAnswers: Record<string, Record<string, string>> = {}
  /** What the user may say next in a thread, as its provider sees it. */
  let suggestions: Record<string, string> = {}
  let renamingId: string | null = null
  let renameDraft = ''
  /** Each thread's changes, read from its draft. Replaced, never mutated. */
  let changesets: TurnChangeset[] = []
  const threadDrafts = new Map<string, AgentDraft>()
  /** The latest check of a thread wins. */
  const verificationRuns = new Map<string, symbol>()
  let queued: Record<string, QueuedAgentPrompt[]> = {}
  let reviewLoading = false
  /** Threads whose changes are being kept or rejected. */
  const reviewing = new Map<string, Promise<void>>()
  /** Threads whose last step was keeping their changes; committing them comes next. */
  const kept = new Set<string>()
  let reviewError: string | null = null
  // A failed retry cannot establish ownership of these drafts. Threads
  // created afterwards can still work independently.
  const unverified = new Set<string>()
  const reviewPending = (id: string) => reviewLoading || unverified.has(draftOwner(id))
  let reviewReady = Promise.resolve()
  let loadedProjectKey: string | undefined
  let projectGeneration = 0

  /** Threads whose turn is over while their changes are still checked and handed on. */
  const settling = new Set<string>()
  /** Threads on their way to their first turn. */
  const starting = new Set<string>()
  /** The thread the ⌘I panel shows instead of the Desk. */
  let panelId: string | null = null
  /** The thread last tested in Minecraft, until the user tells the Desk how it was. */
  let testedId: string | null = null
  /** Results of threads that have ended, by the thread to wake with them. */
  const news = new Map<string, { id: string; title: string; text: string; relay: number }[]>()
  /** How often agents handed work on since the user wrote, by the thread it reached. */
  const relays = new Map<string, number>()
  let newsTimer: ReturnType<typeof setTimeout> | undefined

  const deskThread = () => threads.find(thread => thread.desk) ?? null
  const runOf = (threadId: string | null) => (threadId ? runs.get(threadId) : undefined)
  const running = (threadId: string | null = activeId) => runs.has(threadId ?? '')
  /** A run waiting for this question or approval. */
  const runWaitingFor = (requestId: string) =>
    [...runs.values()].find(run =>
      [...run.approvals, ...run.questions].some(entry => entry.requestId === requestId)
    )
  const hostStatus = () => hostStatusOf(hostPhase)
  const hostError = () => hostErrorOf(hostPhase)
  const signingIn = () => hostSigningInProvider(hostPhase)
  const signInError = () => hostSignInMessage(hostPhase)
  const signInUrl = () => hostSignInUrl(hostPhase)
  const signInAcceptsCode = () => hostSignInAcceptsCode(hostPhase)
  const activeThread = () => threads.find(thread => thread.id === activeId) ?? null
  const canEdit = () => !!host.projectKey
  const activeFileName = () => host.activePath?.split('/').pop() ?? null
  const description = () => {
    if (hostError()) return 'Host unavailable'
    const current = activeThread()
    const parts = [
      providerLabel(current?.provider ?? provider),
      modelLabel(current?.provider ?? provider, current?.model ?? model)
    ]
    return parts.join(' · ')
  }

  function modelChoices(id: AgentProviderId) {
    return hostStatus()?.providers.find(entry => entry.id === id)?.models ?? modelsFor(id)
  }

  function modelEfforts(id: AgentProviderId, modelId: string): readonly AgentEffort[] {
    const catalog = hostStatus()
      ?.providers.find(entry => entry.id === id)
      ?.models?.find(entry => entry.id === modelId)
    const supported = effortsFor(id).filter(value => catalog?.efforts.includes(value))
    return supported.length ? supported : effortsFor(id)
  }

  async function signIn(id: AgentProviderId) {
    if (!active || signingIn()) return
    const control = new AbortController()
    hostPhase = beginHostSignIn(hostPhase, id, control)
    publish()
    const fail = (text: string) => {
      if (!active || control.signal.aborted) return
      hostPhase = failHostSignIn(hostPhase, text)
      publish()
    }
    try {
      await signInAgent(
        id,
        event => {
          if (event.type === 'error') fail(event.message)
          if (event.type === 'status') fail(event.text)
          if (event.type !== 'signIn' || !active || control.signal.aborted) return
          hostPhase = linkHostSignIn(hostPhase, event.url, event.acceptsCode)
          publish()
          if (!event.opened) void openSignInPage(event.url).catch(() => {})
        },
        control.signal
      )
      await refreshStatus()
      // Signed in: the progress has done its job.
      if (hostStatus()?.providers.find(entry => entry.id === id)?.available) {
        hostPhase = clearHostSignInMessage(hostPhase)
        publish()
      }
    } catch (error) {
      if (control.signal.aborted) {
        hostPhase = clearHostSignInMessage(hostPhase)
        publish()
      } else fail(errorMessage(error))
    } finally {
      hostPhase = finishHostSignIn(hostPhase)
      publish()
    }
  }

  /** A wrong code ends the provider's sign-in; its reason then shows like any other failure. */
  async function submitCode(code: string) {
    const trimmed = code.trim()
    if (!active || !signInAcceptsCode() || !trimmed) return
    hostPhase = failHostSignIn(hostPhase, '')
    publish()
    try {
      await submitSignInCode(trimmed)
    } catch (error) {
      hostPhase = failHostSignIn(hostPhase, errorMessage(error))
      publish()
    }
  }

  function persistUi() {
    saveUiPrefs(storage, {
      provider: provider,
      model: model,
      effort: effort,
      includeActiveFile: includeActiveFile,
      webSearch: webSearch
    })
  }

  function conflicted(id: string) {
    const key = loadedProjectKey
    if (!key || !threadPersistence.warning(key)) return false
    // A side chat writes its parent's draft. A take can replace files in its job.
    const owner = draftOwner(id)
    const over = threads.find(thread => thread.id === owner)?.draftOver
    return (
      threadPersistence.conflicted(key, id) ||
      threadPersistence.conflicted(key, owner) ||
      (!!over && threadPersistence.conflicted(key, over))
    )
  }

  function persistThreads() {
    const key = loadedProjectKey
    if (key) return threadPersistence.save(key, threads, threadsLoaded)
  }

  function expireDeadlines(thread: AgentThread, now: number): AgentThread {
    const late = now - RESUME_LATE_MS
    if (thread.resumeAt && thread.resumeAt < late)
      return { ...thread, resumeAt: undefined, wokenAt: now }
    if (thread.waits?.at && thread.waits.at < late)
      return { ...thread, waits: { ...thread.waits, at: null } }
    return thread
  }

  /** Add the project's stored threads to the ones started while they loaded. */
  async function restoreThreads(key: string, generation: number, retry: boolean) {
    if (threadsLoaded) return
    const stored = await threadPersistence.load(key, retry ? threads : undefined)
    if (generation !== projectGeneration) return
    threadsLoaded = true
    const started = new Set(threads.map(thread => thread.id))
    const now = Date.now()
    threads = [
      ...threads,
      ...stored
        .filter(thread => !started.has(thread.id))
        .map(thread => expireDeadlines(thread, now))
    ]
    // One Desk per project: a conversation begun meanwhile goes on, an unused one gives way, and
    // any other conversation stays as a thread of its own.
    const desks = threads.filter(thread => thread.desk)
    const desk = desks.find(thread => thread.messages.length) ?? desks.at(-1)
    threads = threads.flatMap(thread => {
      if (!thread.desk || thread === desk) return [thread]
      if (!thread.messages.length) return []
      // Its session was started as a Desk; the next turn starts a new one with a recap.
      return [{ ...thread, desk: undefined, providerSessionId: null, sessionReady: false }]
    })
    watchDeadlines()
    publish()
    // Only a complete list may decide which images have lost their thread.
    void imageStore.prune(key, new Set(threads.map(thread => thread.id))).catch(() => {})
  }

  async function retryStorage() {
    if (reviewError) {
      reviewReady = loadReview(loadedProjectKey, projectGeneration, true)
      await reviewReady
      runQueued()
    }
    // Retry unrelated writes even if loading drafts or checking conflicts failed.
    if (threadStorageError) persistThreads()
  }

  /** The thread whose draft this one works in; a side chat reads its parent's. */
  function draftOwner(threadId: string): string {
    const thread = threads.find(entry => entry.id === threadId)
    return thread?.side && threads.some(entry => entry.id === thread.parentId)
      ? thread.parentId!
      : threadId
  }

  function draftFor(id: string): AgentDraft {
    const threadId = draftOwner(id)
    let draft = threadDrafts.get(threadId)
    if (!draft) {
      const thread = threads.find(thread => thread.id === threadId)
      draft = workspace.drafts.open(
        threadId,
        thread?.title ?? '',
        thread?.draftOver ? draftFor(thread.draftOver) : undefined
      )
      threadDrafts.set(threadId, draft)
    }
    return draft
  }

  /** Load the threads and the drafts they left, plus those other tools made. */
  async function loadReview(key: string | undefined, generation: number, retry = false) {
    reviewError = null
    unverified.clear()
    reviewLoading = !!key
    publish()
    if (!key) return
    let loading = 'Agent threads'
    try {
      await restoreThreads(key, generation, retry)
      if (generation !== projectGeneration) return
      loading = 'Changes'
      try {
        const stored = (await workspace.drafts.list()).filter(draft => draft.files > 0)
        if (generation !== projectGeneration) return
        const owners = new Map(
          threads.filter(thread => !thread.side).map(thread => [draftIdOf(thread.id), thread.id])
        )
        for (const draft of stored) {
          if (owners.has(draft.id)) continue
          const thread = createAgentThread({ id: draft.id, provider, model, effort })
          thread.title = draft.title || 'Changes awaiting review'
          if (draft.over) {
            thread.draftOver = owners.get(draft.over) ?? draft.over
            thread.parentId = thread.draftOver
          }
          threads = [...threads, thread]
          owners.set(draft.id, thread.id)
        }
        await Promise.all(stored.map(draft => refreshChanges(owners.get(draft.id)!)))
      } finally {
        // Changes in another window during either read invalidate the draft,
        // even if the listing or one of its refreshes failed.
        if (retry && generation === projectGeneration)
          await threadPersistence.load(key, threads, 'verify')
      }
      if (generation !== projectGeneration) return
      await persistThreads()
      if (generation !== projectGeneration) return
      for (const id of Object.keys(visiblePanes)) checkShown(id)
    } catch (error) {
      if (generation === projectGeneration) {
        for (const [id, run] of runs) if (conflicted(id)) run.abort.abort()
        if (retry && !(error instanceof ThreadConflict))
          for (const thread of threads) unverified.add(thread.id)
        reviewError = `${loading} could not be loaded: ${errorMessage(error)}.`
      }
    } finally {
      if (generation === projectGeneration) {
        reviewLoading = false
        publish()
        // What became due while the project was closed has no timer any more.
        startDue()
      }
    }
  }

  const reading = new Map<string, { again: boolean; task: Promise<void> }>()
  /** Read a thread's changes from its draft; calls made meanwhile share one more read. */
  function refreshChanges(threadId: string): Promise<void> {
    const current = reading.get(threadId)
    if (current) {
      current.again = true
      return current.task
    }
    const generation = projectGeneration
    const flight = { again: true, task: Promise.resolve() }
    reading.set(threadId, flight)
    flight.task = (async () => {
      try {
        while (flight.again && generation === projectGeneration) {
          flight.again = false
          const draft = draftFor(threadId)
          const entries = await draft.changes()
          if (generation === projectGeneration) setChanges(threadId, draft.id, entries)
        }
      } finally {
        if (reading.get(threadId) === flight) reading.delete(threadId)
      }
    })()
    return flight.task
  }

  /**
   * Check changes from an earlier session once somebody looks at them: the project may have changed
   * since, and a full check of every waiting draft would keep the machine busy at each start.
   */
  function checkShown(threadId: string) {
    const changeset = changesetFor(threadId)
    if (changeset?.verification.state === 'idle') void recheckChanges(changeset.id)
  }

  function setChanges(threadId: string, id: string, entries: ChangeEntry[]) {
    const known = changesets.find(entry => entry.threadId === threadId)
    const conflicts = new Map(known?.entries.map(entry => [entry.path, entry.conflict]))
    const next: TurnChangeset = {
      id,
      threadId,
      entries: entries.map(entry => {
        const conflict = conflicts.get(entry.path)
        return conflict ? { ...entry, conflict } : entry
      }),
      verification: known?.verification ?? { state: 'idle' }
    }
    changesets = !entries.length
      ? changesets.filter(entry => entry !== known)
      : known
        ? changesets.map(entry => (entry === known ? next : entry))
        : [...changesets, next]
    publish()
  }

  function setVerification(threadId: string, verification: VerificationState) {
    changesets = changesets.map(entry =>
      entry.threadId === threadId ? { ...entry, verification } : entry
    )
    publish()
  }

  function patch(id: string, recipe: (thread: AgentThread) => AgentThread) {
    void (
      (threads = threads.map(thread => (thread.id === id ? recipe(thread) : thread))),
      publish()
    )
  }

  function remember(thread: AgentThread) {
    // The Desk's fast model is not what its threads should work with.
    if (thread.desk) return
    void ((provider = thread.provider), publish())
    void ((model = thread.model), publish())
    void ((effort = thread.effort), publish())
    persistUi()
  }

  function loadProjectThreads() {
    persistThreads()
    projectGeneration += 1
    for (const run of runs.values()) run.abort.abort()
    runs.clear()
    settling.clear()
    starting.clear()
    panelId = null
    testedId = null
    news.clear()
    relays.clear()
    clearTimeout(newsTimer)
    for (const thread of threads) bridge.closeThreadTab(thread.id)
    loadedProjectKey = host.projectKey
    threadDrafts.clear()
    verificationRuns.clear()
    reading.clear()
    reviewing.clear()
    kept.clear()
    clearTimeout(undoTimer)
    undoable = null
    clearTimeout(deadline)
    attachments.clear()
    hydrated = new Set()
    threadsLoaded = false
    threadStorageError = null
    void ((threads = []), publish())
    void ((activeId = null), publish())
    void ((drafts = {}), publish())
    suggestions = {}
    void ((mentionMap = {}), publish())
    select(null)
    lastCapturedSelection = null
    void ((changesets = []), publish())
    void ((queued = {}), publish())
    reviewReady = loadReview(loadedProjectKey, projectGeneration)
  }

  function draftOf(id: string) {
    return drafts[id] ?? ''
  }

  function setDraft(id: string, value: string) {
    if (!active) return
    void ((drafts = { ...drafts, [id]: value }), publish())
    if (value.trim()) warm(id)
  }

  let warmed = { key: '', at: 0 }
  /** A message is being written: start its provider now, so that sending it does not wait for one. */
  function warm(id: string) {
    const thread =
      id === NEW_THREAD_KEY
        ? createAgentThread({ provider, model: model || defaultModel(provider), effort })
        : threads.find(entry => entry.id === id)
    if (!thread || running(id) || !host.projectKey || host.projectKey !== loadedProjectKey) return
    if (!hostStatus()?.providers.find(entry => entry.id === thread.provider)?.available) return
    // A copied session begins with its first message.
    if (thread.forkSession && !thread.sessionReady) return
    const settings = providerSettings(thread)
    const key = JSON.stringify([host.projectKey, settings])
    if (warmed.key === key && Date.now() - warmed.at < WARM_AGE_MS) return
    warmed = { key, at: Date.now() }
    void (async () => {
      const capabilities = await workspace.capabilities?.()
      if (warmed.key !== key || running(id)) return
      await warmAgent({
        ...settings,
        ...(capabilities ? { capabilities } : {}),
        // Requests need one; a warm-up does not send it.
        prompt: 'warm',
        context: null,
        clientSessionId: null
      })
    })().catch(() => {})
  }

  /** What a provider process is started with. */
  function providerSettings(thread: AgentThread) {
    const efforts = modelEfforts(thread.provider, thread.model)
    return {
      provider: thread.provider,
      model: thread.model || defaultModel(thread.provider),
      effort: efforts.includes(thread.effort) ? thread.effort : efforts[0]!,
      cwd: host.projectPath,
      // A copied session knows the project as well as its own conversation.
      resumeSessionId: thread.sessionReady
        ? thread.providerSessionId
        : (thread.forkSession ?? null),
      access: modeOf(thread),
      webSearch,
      ...(thread.desk ? { desk: true } : {}),
      ...(thread.provider === 'claude' && !thread.desk && preferences.agentSuggestions()
        ? { suggestions: true }
        : {})
    }
  }

  function setQuestionAnswers(requestId: string, answers: Record<string, string>) {
    if (!active || !runWaitingFor(requestId)) return
    void ((questionAnswers = { ...questionAnswers, [requestId]: { ...answers } }), publish())
  }

  function mentionsOf(id: string) {
    return mentionMap[id] ?? []
  }

  function attachFiles(id: string, files: readonly OpenedFile[]) {
    if (!active || !host.projectKey) return
    if (host.projectKey !== loadedProjectKey) loadProjectThreads()
    if (id !== NEW_THREAD_KEY && !threads.some(thread => thread.id === id)) return
    const root = host.projectPath?.replace(/\\/g, '/').replace(/\/+$/, '')
    const paths = files.map(file => {
      const nativePath = file.path?.replace(/\\/g, '/')
      return root && nativePath?.startsWith(`${root}/`)
        ? nativePath.slice(root.length + 1)
        : attachments.add(file)
    })
    setMentions(id, [...new Set([...mentionsOf(id), ...paths])])
  }

  function setMentions(id: string, paths: string[]) {
    if (!active) return
    void ((mentionMap = { ...mentionMap, [id]: paths.slice() }), publish())
  }

  function openThread(id: string) {
    if (!active) return
    const thread = threads.find(entry => entry.id === id)
    if (!thread) return
    if (thread.desk) return requestSummon()
    activeId = id
    remember(thread)
    visit(id)
    publish()
    bridge.openThreadTab(thread.id, thread.title)
  }

  function newThread() {
    if (!active) return
    if (host.projectKey !== loadedProjectKey) loadProjectThreads()
    const thread = createAgentThread({
      provider: provider,
      model: model || defaultModel(provider),
      effort: effort
    })
    void ((threads = [thread, ...threads]), publish())
    void ((activeId = thread.id), publish())
    persistThreads()
    bridge.openThreadTab(thread.id, thread.title)
  }

  const familyOf = (id: string) => threadFamily(threads, id)

  /** Offer to take a step back for a moment. */
  function offerUndo(text: string, run: () => void) {
    clearTimeout(undoTimer)
    undoable = { text, run }
    undoTimer = setTimeout(() => {
      undoable = null
      publish()
    }, UNDO_MS)
    publish()
  }

  function undo() {
    if (!active || !undoable) return
    const { run } = undoable
    clearTimeout(undoTimer)
    undoable = null
    run()
    publish()
  }

  /** Set marks on some threads; with `text`, the user can take it back. */
  function mark(ids: readonly string[], marks: ThreadMarks, text?: string) {
    const chosen = new Set(ids)
    const before = new Map(threads.filter(thread => chosen.has(thread.id)).map(t => [t.id, t]))
    threads = threads.map(thread => (chosen.has(thread.id) ? { ...thread, ...marks } : thread))
    persistThreads()
    watchDeadlines()
    if (!text) return publish()
    offerUndo(text, () => {
      threads = threads.map(thread => {
        const known = before.get(thread.id)
        return known
          ? { ...thread, ...Object.fromEntries(THREAD_MARKS.map(key => [key, known[key]])) }
          : thread
      })
      persistThreads()
      watchDeadlines()
      startDue()
    })
  }

  function removalDrafts(family: AgentThread[], step: 'archiving' | 'deleting') {
    const ids = new Set(family.map(thread => thread.id))
    return threads.filter(thread => {
      if (thread.side) return false
      // Archived takes stand alone in the list, but still need their job to use their version.
      if (thread.take && thread.archivedAt) {
        if (step === 'archiving') return false
        if (thread.draftOver && ids.has(thread.draftOver)) return true
      }
      return ids.has(thread.id)
    })
  }

  /** Why the thread and those below it cannot leave the list yet. */
  function blocksRemoval(id: string, step: 'archiving' | 'deleting') {
    const family = familyOf(id)
    if (family.some(thread => conflicted(thread.id))) return { kind: 'storage' } as const
    if (family.some(thread => running(thread.id))) return { kind: 'running' } as const
    // Restored threads can appear before their drafts have been listed.
    if (step === 'deleting' && threadsLoaded && (reviewLoading || reviewError))
      return { kind: 'storage' } as const
    const pending = removalDrafts(family, step).find(thread => changesetFor(thread.id))
    return pending ? ({ kind: 'changes', thread: pending } as const) : null
  }

  function removable(id: string, step: 'archiving' | 'deleting'): boolean {
    const blocked = blocksRemoval(id, step)
    if (blocked?.kind === 'changes')
      note(
        id,
        `Keep or reject the pending changes in “${blocked.thread.title}” before ${step} this thread.`,
        'error'
      )
    return !blocked
  }

  async function deleteThread(id: string) {
    if (!active || !removable(id, 'deleting')) return
    const generation = projectGeneration
    const current = () => active && generation === projectGeneration
    // Never append to a stale transcript. Saving a refusal there can overwrite another window's turn.
    const refuse = (description: string) => {
      if (current())
        useToast().add({ title: 'Thread could not be deleted', description, color: 'error' })
    }
    // Another window or a failed end-of-turn read can leave the local list stale.
    const owners = removalDrafts(familyOf(id), 'deleting')
    const checked = new Set(owners.map(thread => draftIdOf(thread.id)))
    if (checked.size) {
      try {
        const stored = await workspace.drafts.list()
        if (!current()) return
        const unseen = stored.find(
          draft => draft.files && draft.over && checked.has(draft.over) && !checked.has(draft.id)
        )
        if (unseen)
          return refuse(`Reopen the project to review changes in “${unseen.title || unseen.id}”.`)
        // Importing another window's changes here would let Use or Reject save our stale transcript.
        const pending = await Promise.all(
          owners.map(async thread => ((await draftFor(thread.id).changes()).length ? thread : null))
        )
        const changed = pending.find(thread => thread !== null)
        if (changed) return refuse(`Reopen the project to review changes in “${changed.title}”.`)
      } catch (error) {
        return refuse(`Could not check pending changes: ${errorMessage(error)}`)
      }
    }
    if (!current()) return
    const blocked = blocksRemoval(id, 'deleting')
    if (blocked?.kind === 'changes')
      return refuse(
        `Keep or reject the pending changes in “${blocked.thread.title}” before deleting this thread.`
      )
    if (blocked) return
    const family = familyOf(id)
    if (
      !family.length ||
      removalDrafts(family, 'deleting').some(thread => !checked.has(draftIdOf(thread.id)))
    )
      return
    const ids = new Set(family.map(thread => thread.id))
    for (const thread of family) bridge.closeThreadTab(thread.id)
    // Without changes a draft only holds the states its turns started from. Those stacked on
    // another go first.
    const left = family
      .filter(thread => !thread.side)
      .map(thread => draftFor(thread.id))
      .reverse()
    for (const id of ids) threadDrafts.delete(id)
    void (async () => {
      for (const draft of left) await draft.discard().catch(() => {})
    })()
    if (panelId && ids.has(panelId)) panelId = null
    threads = threads.filter(thread => !ids.has(thread.id))
    if (activeId && ids.has(activeId)) activeId = null
    if (loadedProjectKey) threadPersistence.remove(loadedProjectKey, ids)
    persistThreads()
    watchDeadlines()
    offerUndo('Thread deleted', () => {
      // A retry can already have restored a newer version from disk.
      const restored = new Set(threads.map(thread => thread.id))
      threads = [...family.filter(thread => !restored.has(thread.id)), ...threads]
      persistThreads()
      watchDeadlines()
      openThread(id)
      startDue()
    })
    dropped(family)
  }

  /** Threads left the list: what waited for them, or for the last part of a job, goes on. */
  function dropped(family: readonly AgentThread[]) {
    startDue()
    followTest(false, ...family.map(thread => thread.id))
    for (const { waits, draftOver } of family)
      if (waits && threads.some(thread => thread.id === draftOver && thread.job))
        void jobEnded(draftOver!)
  }

  function archiveThread(id: string) {
    if (!active || !removable(id, 'archiving')) return
    const family = familyOf(id)
    const ids = family.map(thread => thread.id)
    for (const entry of ids) bridge.closeThreadTab(entry)
    if (activeId && ids.includes(activeId)) activeId = null
    mark(
      ids,
      { archivedAt: Date.now(), pinnedAt: undefined, snooze: undefined, resumeAt: undefined },
      'Thread archived'
    )
    dropped(family)
  }

  function unarchiveThread(id: string) {
    if (!active) return
    mark(
      familyOf(id).map(thread => thread.id),
      { archivedAt: undefined }
    )
  }

  function togglePin(id: string) {
    if (!active) return
    const pinned = threads.find(thread => thread.id === id)?.pinnedAt
    mark([id], { pinnedAt: pinned ? undefined : Date.now() })
  }

  /** Put a thread aside until a time, or until the user wakes it. It keeps working meanwhile. */
  function snooze(id: string, until: number | null) {
    if (!active) return
    const now = Date.now()
    mark(
      [id],
      { snooze: { at: now, until }, visitedAt: now, wokenAt: undefined },
      until ? `Snoozed until ${formatDeadline(until, now)}` : 'Snoozed until you wake it'
    )
  }

  function wake(id: string) {
    if (!active) return
    const waits = threads.find(thread => thread.id === id)?.waits
    mark([id], {
      snooze: undefined,
      resumeAt: undefined,
      ...(waits ? { waits: { prompt: waits.prompt, after: [] } } : {})
    })
    if (waits) startDue()
  }

  /** Go on by itself once the plan's limit has reset. */
  function resumeAtReset(id: string) {
    const thread = threads.find(entry => entry.id === id)
    const resetsAt = thread?.messages.findLast(message => message.limit)?.limit?.resetsAt
    if (!active || !resetsAt || running(id)) return
    const at = resetsAt + RESUME_MARGIN_MS
    mark([id], { resumeAt: at, visitedAt: Date.now() }, `Continues ${formatDeadline(at)}`)
  }

  /** One timer for the next snooze or resume that runs out. */
  function watchDeadlines() {
    clearTimeout(deadline)
    const now = Date.now()
    const times = threads.flatMap(thread => [
      thread.snooze?.until,
      thread.resumeAt,
      // Once its time has come, a thread only waits for others.
      (thread.waits?.at ?? 0) > now ? thread.waits!.at : undefined
    ])
    const next = Math.min(...times.filter((at): at is number => typeof at === 'number'))
    if (!active || !Number.isFinite(next)) return
    deadline = setTimeout(
      () => void passDeadlines(),
      Math.min(Math.max(0, next - Date.now()), TIMER_LIMIT_MS)
    )
  }

  function passDeadlines() {
    const now = Date.now()
    const due: AgentThread[] = []
    threads = threads.map(original => {
      const thread = expireDeadlines(original, now)
      const snoozed = (thread.snooze?.until ?? Infinity) <= now
      const resumes = (thread.resumeAt ?? Infinity) <= now
      if (!snoozed && !resumes) return thread
      if (resumes) due.push(thread)
      return {
        ...thread,
        ...(snoozed ? { snooze: undefined, wokenAt: now } : {}),
        ...(resumes ? { resumeAt: undefined } : {})
      }
    })
    persistThreads()
    watchDeadlines()
    publish()
    startDue()
    for (const { id } of due)
      void submit(id, 'Continue where you left off.', {
        hidden: 'The usage limit has reset. Continuing…',
        background: true
      }).then(() => {
        // It could not start, so it needs the user after all.
        const finishedAt = threads.find(thread => thread.id === id)?.finishedAt ?? 0
        if (!runs.has(id) && finishedAt < now) mark([id], { wokenAt: Date.now() })
      })
  }

  const settingsOf = ({ provider, model, effort }: AgentThread) => ({ provider, model, effort })

  /** The first letter no take of the job has. */
  function nextTake({ draftOver }: AgentThread) {
    const used = threads.flatMap(thread => (thread.draftOver === draftOver && thread.take) || [])
    return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(letter => !used.includes(letter)) ?? 'Z'
  }

  /**
   * Continue a copy of the conversation, up to and including the reply with this message. The
   * provider copies its own session when the copy starts at the latest reply.
   */
  function forkThread(id: string, messageId?: string) {
    const source = threads.find(thread => thread.id === id)
    if (!active || !source || source.side) return
    const { messages } = source
    const later = (from: number) =>
      messages.findIndex((message, index) => index > from && message.role === 'user')
    const at = messageId ? messages.findIndex(message => message.id === messageId) : -1
    // The reply in progress is not part of the copy.
    const last = running(id) ? messages.findLastIndex(message => message.role === 'user') : -1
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
    threads = [thread, ...threads]
    persistThreads()
    openThread(thread.id)
    const changes = latest ? changesetFor(id)?.entries : undefined
    if (!changes) {
      if (!latest)
        note(
          thread.id,
          `Forked from an earlier reply. Its files are ${source.draftOver ? 'those it was built on' : 'the project’s'}.`
        )
      return
    }
    void draftFor(thread.id)
      .take(changes)
      .then(() => refreshChanges(thread.id))
      .catch(error =>
        note(thread.id, `The changes could not be copied: ${errorMessage(error)}`, 'error')
      )
  }

  /** Ask something beside the thread's work. The answer stays out of the thread. */
  function sideChat(id: string, input: { question?: string; draft?: string } = {}) {
    const question = input.question?.trim() ?? ''
    const parent = threads.find(thread => thread.id === id)
    if (!active || !parent) return
    if (parent.side) return openThread(parent.id)
    const thread: AgentThread = {
      ...createAgentThread(settingsOf(parent)),
      title: question ? titleFromPrompt(question) : 'Side chat',
      parentId: parent.id,
      side: true,
      ...(parent.sessionReady && parent.providerSessionId && !running(id)
        ? { forkSession: parent.providerSessionId }
        : {})
    }
    threads = [thread, ...threads]
    persistThreads()
    openThread(thread.id)
    if (input.draft) setDraft(thread.id, input.draft)
    if (question) void submit(thread.id, question)
  }

  /** Its turn runs, is about to, or its result is still being handed on. */
  const busy = (id: string) =>
    runs.has(id) || starting.has(id) || settling.has(id) || queuedEntriesOf(id).length > 0

  const titleOf = (id: string) => threads.find(thread => thread.id === id)?.title

  /** Provider, model and effort a new thread asks for, or `fallback`'s. */
  function settingsFor(
    request: AgentStartRequest,
    fallback: { provider: AgentProviderId; model: string; effort: AgentEffort }
  ) {
    const provider = request.provider ?? fallback.provider
    const ready = (hostStatus()?.providers ?? []).filter(entry => entry.available)
    if (!ready.some(entry => entry.id === provider))
      throw new Error(
        `${provider} is not connected. Available: ${ready.map(entry => entry.id).join(', ')}.`
      )
    const models = modelChoices(provider).map(entry => entry.id)
    const model =
      request.model ?? (provider === fallback.provider ? fallback.model : defaultModel(provider))
    if (request.model && !models.includes(request.model))
      throw new Error(`${provider} has no model ${request.model}. Use: ${models.join(', ')}.`)
    const efforts = modelEfforts(provider, model)
    if (request.effort && !efforts.includes(request.effort))
      throw new Error(`${model} has no effort ${request.effort}. Use: ${efforts.join(', ')}.`)
    return {
      provider,
      model,
      effort:
        request.effort ??
        (efforts.includes(fallback.effort) ? fallback.effort : defaultEffort(provider))
    }
  }

  /** The job with this id or title, made when there is none. */
  function jobFor(name: string, settings: ReturnType<typeof settingsFor>): AgentThread {
    const wanted = name.toLowerCase()
    const known = threads.find(
      thread =>
        thread.job &&
        !thread.archivedAt &&
        (thread.id === name || thread.title.toLowerCase() === wanted)
    )
    if (known) return known
    const job: AgentThread = { ...createAgentThread(settings), title: name, job: true }
    threads = [job, ...threads]
    return job
  }

  /** Hand work to new threads. They begin at once, or when what they wait for has happened. */
  function startFromDesk(request: AgentStartRequest, relay: number): AgentThread[] {
    const settings = settingsFor(request, {
      provider,
      model: model || defaultModel(provider),
      effort
    })
    if (request.takes && !request.job) throw new Error('takes needs a job.')
    const missing = request.after?.find(id => !threads.some(thread => thread.id === id))
    if (missing) throw new Error(`There is no thread ${missing}. Call ReadAgents.`)
    const at = request.start ? startTime(request.start, limits[settings.provider]) : undefined
    const job = request.job ? jobFor(request.job, settings) : null
    // The job is only done once this part is.
    if (job && request.after?.includes(job.id))
      throw new Error('after names the job this is a part of. Name the parts it needs.')
    const takes = request.takes ? [...'ABCD'].slice(0, request.takes) : [undefined]
    // Takes of one round share it, which tells them from other takes in the same job.
    const createdAt = Date.now()
    const made = takes.map((take): AgentThread => ({
      ...createAgentThread(settings),
      createdAt,
      title: take ? `${request.title} ${take}` : request.title,
      ...(job ? { parentId: job.id, draftOver: job.id } : {}),
      ...(take ? { take } : {}),
      ...(at ? { unattended: true } : {}),
      reports: [deskThread()!.id],
      waits: {
        prompt: request.prompt,
        after: request.after ?? [],
        relay,
        ...(at ? { at: request.start === 'reset' ? at + RESUME_MARGIN_MS : at } : {})
      }
    }))
    threads = [...made, ...threads]
    persistThreads()
    watchDeadlines()
    publish()
    startDue()
    return made
  }

  /** What a thread waits for has come about. A failed or stopped one gave no result to build on. */
  function resultReady(id: string): boolean {
    const thread = threads.find(entry => entry.id === id)
    // Nothing will come of one that is gone, or was put away before it began.
    if (!thread || (thread.waits && thread.archivedAt)) return true
    if (thread.job)
      return threads.every(entry => entry.draftOver !== id || resultReady(entry.id)) && !busy(id)
    return (
      !unfinished(id) &&
      !thread.waits &&
      !!thread.finishedAt &&
      thread.outcome !== 'failed' &&
      thread.outcome !== 'stopped'
    )
  }

  /** Begin the threads that need nothing any more, oldest first, while there is room. */
  function startDue() {
    if (!active) return
    const now = Date.now()
    const due = threads
      .filter(
        ({ waits, archivedAt }) =>
          waits && !archivedAt && waits.at !== null && (waits.at ?? 0) <= now
      )
      .filter(
        thread =>
          !conflicted(thread.id) && !busy(thread.id) && thread.waits!.after.every(resultReady)
      )
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const thread of due) {
      const working = new Set([...runs.keys(), ...starting])
      working.delete(deskThread()?.id ?? '')
      if (working.size >= DESK_RUNNING_LIMIT) return
      const beside = threads.filter(
        entry => entry.draftOver && entry.draftOver === thread.draftOver && entry !== thread
      )
      const prompt = deskPrompt(thread.waits!.prompt, {
        job: (thread.draftOver && titleOf(thread.draftOver)) || null,
        beside: beside.map(entry => entry.title),
        take: thread.take,
        takes: beside.filter(entry => entry.take && entry.createdAt === thread.createdAt).length + 1
      })
      starting.add(thread.id)
      void submit(thread.id, prompt, {
        context: NO_CONTEXT,
        background: true,
        begins: true,
        relay: thread.waits!.relay ?? 0
      }).finally(() => starting.delete(thread.id))
    }
  }

  /** The threads an agent works with, as its tools see them: those it started, or all for the Desk. */
  function threadHost(run: ThreadRun, current: () => boolean): AgentThreadHost {
    const desk = run.threadId === deskThread()?.id
    const others = () =>
      threads.filter(thread => !thread.desk && !thread.side && thread.id !== run.threadId)
    /** Those it started, and those below them. */
    const below = () =>
      desk
        ? others()
        : familyOf(run.threadId).filter(thread => thread.id !== run.threadId && !thread.side)
    const isOwn = (id: string) => below().some(thread => thread.id === id)
    const self = () => {
      const thread = threads.find(thread => thread.id === run.threadId)
      if (!thread || !current()) throw new Error('The turn was stopped.')
      return thread
    }
    const known = (named: string) => {
      const id = named === 'parent' ? self().parentId : named
      if (!id)
        throw new Error('This thread has no parent. ReadAgents without ids lists the others.')
      if (id === run.threadId) throw new Error('That is this thread itself.')
      const thread = others().find(entry => entry.id === id)
      if (!thread)
        throw new Error(`There is no thread ${id}. ReadAgents without ids lists all of them.`)
      return thread
    }
    /** A job is where its threads' work comes together; the user talks to the threads. */
    const recipient = (named: string) => {
      const thread = known(named)
      if (!thread.job || thread.id === self().parentId) return thread
      const parts = others().filter(entry => entry.draftOver === thread.id && !entry.archivedAt)
      if (parts.length > 1)
        throw new Error(
          `"${thread.title}" is a job with several threads. Message the one concerned:\n${parts.map(part => `- ${part.id} "${part.title}"`).join('\n')}`
        )
      return parts[0] ?? thread
    }
    /** One step further from what the user asked; without an end, agents could go on forever. */
    const nextRelay = () => {
      const relay = (relays.get(run.threadId) ?? 0) + 1
      if (relay > AGENT_RELAY_LIMIT)
        throw new Error(
          'Agents have handed work to each other many times since the user last wrote. End your turn and tell the user what should happen next.'
        )
      return relay
    }
    const view = (thread: AgentThread, turns = 1): StartedAgent => {
      const live = runs.get(thread.id)
      const status = threadStatus(thread, live ? runView(live) : null)
      const changeset = changesetFor(thread.id)
      return {
        id: thread.id,
        title: thread.title,
        state:
          (thread.waits && restLabel(thread, titleOf)) ??
          (live || !awaitsAgents(thread.id) ? status?.label : AWAITS_AGENTS) ??
          (starting.has(thread.id) ? 'Working' : 'Done'),
        working: !!live || unfinished(thread.id) || changeset?.verification.state === 'running',
        waiting: status?.kind === 'approval' || status?.kind === 'question',
        own: isOwn(thread.id),
        answer: lastTurns(thread.messages, turns),
        // Once its changes have moved on, what its last turn changed says what it made.
        files:
          changeset?.entries.map(entry => ({
            path: entry.path,
            action: changeAction(entry),
            added: entry.added,
            removed: entry.removed
          })) ??
          thread.messages.findLast(message => message.changes)?.changes ??
          []
      }
    }
    return {
      desk,
      overview(query) {
        if (desk && !query) return reportToDesk()
        return threadReport({
          ...threadStates,
          threads: query || desk ? threads : threads.filter(thread => !isOwn(thread.id)),
          ...(desk ? {} : { viewer: self() }),
          ...(query ? { query } : {})
        })
      },
      stop(named) {
        const { id, title, waits, resumeAt } = known(named)
        if (!isOwn(id))
          throw new Error(`You did not start "${title}", so only the user can stop it.`)
        if (!runs.has(id) && !waits && !resumeAt) throw new Error(`"${title}" is not working.`)
        // Whoever stops it knows.
        forget(run.threadId, [id])
        if (runs.has(id) || waits) return stop(id)
        mark([id], { resumeAt: undefined })
      },
      start(request) {
        const parent = self()
        if (desk) return startFromDesk(request, nextRelay()).map(thread => view(known(thread.id)))
        if (parent.side) throw new Error('A side chat cannot start agents.')
        if (threadDepth(threads, parent.id) >= AGENT_DEPTH_LIMIT)
          throw new Error('This thread is too deep to start more agents. Do the work yourself.')
        if (below().filter(thread => running(thread.id)).length >= AGENT_RUNNING_LIMIT)
          throw new Error(
            `${AGENT_RUNNING_LIMIT} agents run already. Wait for one with ReadAgents first.`
          )
        const relay = nextRelay()
        const thread: AgentThread = {
          ...createAgentThread(settingsFor(request, parent)),
          title: request.title,
          parentId: parent.id,
          draftOver: parent.id,
          mode: modeOf(parent),
          reports: [parent.id]
        }
        threads = [thread, ...threads]
        persistThreads()
        void submit(thread.id, request.prompt, { context: NO_CONTEXT, background: true, relay })
        return [view(thread)]
      },
      list: (ids, turns) => (ids ? ids.map(known) : below()).map(thread => view(thread, turns)),
      seen(ids) {
        const read = new Set(ids.filter(id => !unfinished(id)))
        forget(run.threadId, [...read])
        const left = news.get(run.threadId)?.filter(entry => !read.has(entry.id))
        if (left?.length) news.set(run.threadId, left)
        else news.delete(run.threadId)
      },
      async message(named, text) {
        const sender = self()
        if (sender.side)
          throw new Error('A side chat does not message threads. Put the message in your answer.')
        const { id, title, waits, archivedAt } = recipient(named)
        const own = isOwn(id)
        const to = { id, title, own }
        if (!desk) {
          if (archivedAt)
            throw new Error(`The user archived "${title}". Tell them what you wanted to send.`)
          const access = (thread: AgentThread | undefined) => AGENT_ACCESS.indexOf(modeOf(thread))
          if (access(threads.find(thread => thread.id === id)) > access(sender))
            throw new Error(
              `The user lets "${title}" do more without asking than this thread, so it takes no messages from here. Put the message in your answer; the user can pass it on.`
            )
        }
        const relay = nextRelay()
        // The Desk speaks for the user.
        const message = desk
          ? text
          : `Message from the thread "${sender.title}" (${sender.id}):\n\n${text}`
        if (waits) {
          const prompt = `${waits.prompt}\n\n${message}`
          patch(id, value => ({
            ...value,
            waits: value.waits && {
              ...value.waits,
              prompt,
              relay: Math.max(value.waits.relay ?? 0, relay)
            }
          }))
          persistThreads()
          return to
        }
        // Whoever already waits for it still does.
        if (own)
          patch(id, value => ({
            ...value,
            reports: [...new Set([...(value.reports ?? []), run.threadId])]
          }))
        const intent = { context: NO_CONTEXT, background: true, relay }
        // An idle agent starts a turn, which outlives this call; ReadAgents waits for its result.
        if (running(id)) await submitNow(id, message, intent)
        else void submit(id, message, intent)
        return to
      },
      wait: (ready, ms) =>
        new Promise(resolve => {
          const look = () => {
            if (current() && !ready()) return
            clearTimeout(timer)
            watchers.delete(look)
            resolve()
          }
          const timer = setTimeout(() => {
            watchers.delete(look)
            resolve()
          }, ms)
          watchers.add(look)
          look()
        })
    }
  }

  function beginRename(id: string) {
    if (!active) return
    const thread = threads.find(entry => entry.id === id)
    if (!thread) return
    void ((renamingId = id), publish())
    void ((renameDraft = thread.title), publish())
  }

  function commitRename() {
    if (!active) return
    const id = renamingId
    void ((renamingId = null), publish())
    if (!id) return
    const title = renameDraft.trim().slice(0, 80)
    if (!title) return
    patch(id, thread => ({ ...thread, title }))
    persistThreads()
    bridge.retitleThreadTab(id, title)
  }

  function cancelRename() {
    if (!active) return
    void ((renamingId = null), publish())
  }

  /** Switching provider starts a new provider session; the next turn carries the transcript over. */
  function setProvider(threadId: string, value: AgentProviderId) {
    if (!active) return
    if (running(threadId)) return
    patch(threadId, current => {
      const changed = value !== current.provider
      const nextModel = modelChoices(value).some(entry => entry.id === current.model)
        ? current.model
        : (modelChoices(value)[0]?.id ?? defaultModel(value))
      const nextEffort = effortsFor(value).includes(current.effort)
        ? current.effort
        : defaultEffort(value)
      return {
        ...current,
        provider: value,
        model: nextModel,
        effort: nextEffort,
        updatedAt: Date.now(),
        providerSessionId: changed ? null : current.providerSessionId,
        sessionReady: changed ? false : current.sessionReady
      }
    })
    const thread = threads.find(entry => entry.id === threadId)
    if (thread) remember(thread)
    persistThreads()
  }

  function setModel(threadId: string, value: string) {
    if (!active) return
    if (running(threadId)) return
    const next = value === 'custom' ? '' : value
    patch(threadId, current => ({
      ...current,
      model: next,
      effort: modelEfforts(current.provider, next).includes(current.effort)
        ? current.effort
        : modelEfforts(current.provider, next)[0]!,
      updatedAt: Date.now()
    }))
    const thread = threads.find(entry => entry.id === threadId)
    if (thread) remember(thread)
    persistThreads()
  }

  function setEffort(threadId: string, value: AgentEffort) {
    if (!active) return
    if (running(threadId)) return
    patch(threadId, current => ({ ...current, effort: value, updatedAt: Date.now() }))
    const thread = threads.find(entry => entry.id === threadId)
    if (thread) remember(thread)
    persistThreads()
  }

  /** Threads without a choice of their own follow the preference. */
  function modeOf(thread: AgentThread | undefined): AgentThreadMode {
    // A side chat changes nothing by itself.
    return thread?.side || thread?.desk ? 'ask' : (thread?.mode ?? preferences.agentAccess())
  }

  function setMode(threadId: string, mode: AgentThreadMode) {
    if (!active) return
    patch(threadId, current => ({ ...current, mode, updatedAt: Date.now() }))
    persistThreads()
    if (mode === 'full' && runOf(threadId)?.approvals.length) void decidePermission(true, threadId)
  }

  /** The thread is on screen, so its result counts as seen. */
  function visit(threadId: string) {
    const thread = threads.find(entry => entry.id === threadId)
    if (!thread) return
    if (Math.max(thread.finishedAt ?? 0, thread.wokenAt ?? 0) <= (thread.visitedAt ?? 0)) return
    patch(threadId, current => ({ ...current, visitedAt: Date.now() }))
    persistThreads()
  }

  /** Take the thread off the list of those that need the user. */
  function settle(threadId: string) {
    if (runOf(threadId) || !threads.some(entry => entry.id === threadId)) return
    const now = Date.now()
    mark(
      [threadId],
      { visitedAt: now, settledAt: now, snooze: undefined, resumeAt: undefined },
      'Marked as done'
    )
  }

  function sections(status = statuses()): Record<string, ThreadSection> {
    const changed = new Set(changesets.map(entry => entry.threadId))
    const section: Record<string, ThreadSection> = {}
    for (const thread of threads)
      section[thread.id] = threadSection(thread, status[thread.id]!, changed.has(thread.id))
    return section
  }

  /** Open the next thread that waits for the user, going around the list. */
  function openNextWaiting(): boolean {
    const section = sections()
    const list = threadList(
      threads.filter(thread => !thread.desk),
      thread => section[thread.id]!
    )
    const waiting = [...list.pinned, ...list.needsYou]
      .map(node => node.thread.id)
      .filter(id => section[id] === 'needsYou')
    const next = waiting[(waiting.indexOf(activeId ?? '') + 1) % (waiting.length || 1)]
    if (next) openThread(next)
    return !!next
  }

  function toggleWebSearch() {
    if (!active) return
    void ((webSearch = !webSearch), publish())
    persistUi()
  }

  function toggleActiveFile() {
    if (!active) return
    void ((includeActiveFile = !includeActiveFile), publish())
    persistUi()
  }

  function captureSelection() {
    if (!active) return
    const next = host.editorSelection()
    if (next !== lastCapturedSelection) select(next)
    lastCapturedSelection = next
  }

  /** The file definition's icon, as the explorer shows it. */
  function fileIcon(path: string): FileIconAppearance | null {
    try {
      return host.resolveFileIcon?.(path) ?? null
    } catch {
      return null
    }
  }

  function setDefaultEffort(value: AgentEffort) {
    if (!active) return
    void ((effort = value), publish())
    persistUi()
  }

  /** Model for the next new thread, e.g. from the summon bar before a thread exists. */
  function setDefaultModel(value: AgentProviderId, modelId: string) {
    if (!active) return
    void ((provider = value), publish())
    void ((model = modelId), publish())
    if (!modelEfforts(value, modelId).includes(effort))
      void ((effort = modelEfforts(value, modelId)[0] ?? defaultEffort(value)), publish())
    persistUi()
  }

  function openProjectFile(path: string) {
    void host.openFile(path)
  }

  function openReview(threadId: string, path: string) {
    const thread = threads.find(thread => thread.id === threadId)
    if (!active || !thread) return
    const holds = (id: string) => changesetFor(id)?.entries.some(entry => entry.path === path)
    // What a part made is reviewed where it went.
    const moved = thread.draftOver && !holds(threadId) && holds(thread.draftOver)
    bridge.openReviewTab?.(moved ? thread.draftOver! : threadId, path)
  }

  /**
   * Tools run side by side, except that everything waits for the changes requested before it:
   * two edits of one file apply in order, and a read sees the edits it follows.
   */
  function toolRunner(run: ThreadRun, tools: AgentWorkspace, current: () => boolean) {
    let changes: Promise<unknown> = Promise.resolve()
    /** Tools at work. A settled one leaves, so its result is not kept for the rest of the turn. */
    const earlier = new Set<Promise<void>>()
    const { side, desk } = threads.find(thread => thread.id === run.threadId) ?? {}
    const agents = threadHost(run, current)
    async function whenReady(execute: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
      if (reviewLoading) await reviewReady
      if (!current()) return { ok: false, output: 'The turn was stopped.' }
      if (reviewPending(run.threadId))
        return {
          ok: false,
          output: 'Could not verify this draft. Retry loading changes before continuing.'
        }
      return execute()
    }
    return (event: Extract<AgentEvent, { type: 'toolRequest' }>) => {
      const answer = loadTools().then(({ AGENT_TOOLS, executeIdeTool, MUTATING_TOOLS }) => {
        // Other agents work in their own drafts, so nothing here waits for them.
        if (AGENT_TOOLS.has(event.name))
          return whenReady(() => runThreadTool(agents, event.name, event.input))
        const mutating = MUTATING_TOOLS.has(event.name)
        const ready = mutating ? Promise.all(earlier) : changes
        const result = ready.then(() =>
          whenReady(() => {
            if (mutating && side)
              return {
                ok: false,
                output:
                  'A side chat changes nothing. Describe the change for the main thread instead.'
              }
            if (mutating && desk)
              return { ok: false, output: 'The Desk changes nothing itself. Use StartAgent.' }
            return executeIdeTool(tools, event.name, event.input)
          })
        )
        const settled = () => void earlier.delete(done)
        const done: Promise<void> = result.then(settled, settled)
        if (mutating) {
          changes = done.then(() => void refreshChanges(run.threadId).catch(() => {}))
          earlier.clear()
        }
        earlier.add(done)
        return result
      })
      return answer
        .catch((error): ToolResult => ({ ok: false, output: errorMessage(error) }))
        .then(async result => {
          if (!current()) return
          if (result.data)
            await submitAgentTool(
              event.requestId,
              result.ok,
              result.output,
              result.images,
              result.data
            )
          else await submitAgentTool(event.requestId, result.ok, result.output, result.images)
        })
        .catch(error => {
          if (current()) note(run.threadId, errorMessage(error), 'error')
        })
    }
  }

  function apply(run: ThreadRun, event: AgentEvent) {
    const id = run.threadId
    switch (event.type) {
      case 'capabilities':
        run.supportsSteering = event.steering
        return publish()
      case 'session':
        return patch(id, thread => ({
          ...thread,
          providerSessionId: event.providerSessionId,
          sessionReady: true,
          forkSession: undefined
        }))
      case 'context':
        return patch(id, thread => ({
          ...thread,
          context: {
            tokens: event.tokens ?? thread.context?.tokens ?? 0,
            window: event.window ?? thread.context?.window ?? null
          }
        }))
      case 'limits': {
        const { provider } = threads.find(thread => thread.id === id) ?? {}
        if (provider)
          limits = { ...limits, [provider]: mergeLimits(limits[provider], event.windows) }
        return publish()
      }
      case 'permission':
        run.approvals = [...run.approvals, event]
        publish()
        if (modeOf(threads.find(thread => thread.id === id)) === 'full')
          void decidePermission(true, id)
        return
      case 'input':
        run.questions = [...run.questions, event]
        return publish()
      case 'inputResolved':
        run.questions = run.questions.filter(entry => entry.requestId !== event.requestId)
        return publish()
      case 'suggestion': {
        // It follows the turn, and another one may have begun.
        const current = runs.get(id)
        if (current && current !== run) return
        suggestions = { ...suggestions, [id]: event.text }
        return publish()
      }
      case 'done':
        return
    }
    run.failed = event.type === 'error'
    threads = threads.map(thread =>
      thread.id === id
        ? {
            ...thread,
            messages: applyAgentEvent(thread.messages, event),
            updatedAt: Date.now()
          }
        : thread
    )
    if (isStreamed(event)) publishSoon()
    else publish()
    if (event.type !== 'tool' || event.status === 'running') return
    storeToolImages(id, event.id)
    // A command may have changed the draft's folder.
    if (isCommandTool(event.name) && draftOwner(id) === id)
      void draftFor(id)
        .takeFolder()
        .then(taken => (taken ? refreshChanges(id) : undefined))
        .catch(() => {})
  }

  /** Keep what a tool showed the model, so the thread still shows it after a reload. */
  function storeToolImages(threadId: string, messageId: string) {
    const images = threads
      .find(thread => thread.id === threadId)
      ?.messages.find(message => message.id === messageId)?.images
    if (loadedProjectKey && images?.length)
      void imageStore.save(loadedProjectKey, threadId, messageId, images).catch(() => {})
  }

  /** Load a reopened thread's tool images once, when it is shown. */
  function hydrateToolImages(threadId: string) {
    if (hydrated.has(threadId) || !loadedProjectKey) return
    const shown = threads.find(thread => thread.id === threadId)
    // A restored tab can be on screen before its thread has loaded.
    if (!shown) return
    hydrated.add(threadId)
    if (!shown.messages.some(message => message.imageCount && !message.images?.length)) return
    const generation = projectGeneration
    void imageStore
      .load(loadedProjectKey, threadId)
      .then(found => {
        if (!active || generation !== projectGeneration || !found.size) return
        patch(threadId, thread => ({
          ...thread,
          messages: thread.messages.map(message =>
            message.images?.length || !found.has(message.id)
              ? message
              : { ...message, images: found.get(message.id) }
          )
        }))
      })
      .catch(() => {})
  }

  function stop(threadId: string | null = activeId) {
    const run = runOf(threadId)
    const waits = threads.find(thread => thread.id === threadId)?.waits
    if (!run && waits) {
      // One on its way to its first turn finds that it may not begin.
      starting.delete(threadId!)
      return mark([threadId!], { waits: { ...waits, at: null } })
    }
    if (!run) return hostLoginAbort(hostPhase)?.abort()
    run.supportsSteering = false
    run.approvals = []
    run.questions = []
    run.abort.abort()
    publish()
  }

  async function decidePermission(allow: boolean, threadId: string | null = activeId) {
    const run = runOf(threadId)
    const request = run?.approvals[0]
    if (!run || !request) return
    // A command can change files outside the editor.
    if (allow && host.openEditors?.some(editor => editor.dirty)) {
      const ready = await host.withDirtyGuard(
        async () => {},
        'Save files before running a command',
        'The agent command can change files outside the editor. Save or discard unsaved changes before allowing it.'
      )
      if (!ready) return
    }
    if (runOf(threadId) !== run || run.approvals[0] !== request) return
    run.approvals = run.approvals.slice(1)
    publish()
    try {
      await decideAgentPermission(request.requestId, allow)
    } catch (error) {
      if (runOf(threadId) === run) note(run.threadId, errorMessage(error), 'error')
    }
    // Full access answers everything that waits, not only the request it was given on.
    const thread = threads.find(entry => entry.id === run.threadId)
    if (allow && runOf(threadId) === run && modeOf(thread) === 'full')
      await decidePermission(true, threadId)
  }

  async function answerQuestion(answers: AgentInputSubmission, threadId: string | null = activeId) {
    const run = runOf(threadId)
    const question = run?.questions[0]
    if (!run || !question) return
    try {
      await answerAgentInput(question.requestId, answers)
      run.questions = run.questions.filter(entry => entry !== question)
      publish()
    } catch (error) {
      if (runOf(threadId) === run && run.questions[0] === question)
        note(run.threadId, errorMessage(error), 'error')
    }
  }

  const changesetFor = (threadId: string): TurnChangeset | null =>
    changesets.find(entry => entry.threadId === threadId) ?? null

  /** Paths with unreviewed agent changes, for explorer and tab decorations. */
  const touchedPaths = () => {
    const paths = new Set<string>()
    const archived = new Set(threads.filter(thread => thread.archivedAt).map(thread => thread.id))
    for (const changeset of changesets)
      if (!archived.has(changeset.threadId))
        for (const entry of changeset.entries) paths.add(entry.path)
    return paths
  }

  function queuedEntriesOf(threadId: string): readonly QueuedAgentPrompt[] {
    return queued[threadId] ?? []
  }

  function unqueue(threadId: string, index: number) {
    if (!active) return
    const steering = runOf(threadId)?.flight?.id
    if (steering && queuedEntriesOf(threadId)[index]?.id === steering) return
    const next = queuedEntriesOf(threadId).filter((_, position) => position !== index)
    void ((queued = { ...queued, [threadId]: next }), publish())
  }

  /** Take a queued message back into the composer, with everything that went along. */
  function editQueued(threadId: string, index: number) {
    const entry = queuedEntriesOf(threadId)[index]
    if (!active || !entry) return
    unqueue(threadId, index)
    if (queuedEntriesOf(threadId).includes(entry)) return
    const { files, selection: selected } = entry.context
    // The open file goes along by itself.
    const own = files.filter(path => !includeActiveFile || path !== host.activePath)
    setMentions(threadId, [...new Set([...mentionsOf(threadId), ...own])])
    if (selected && !selection) select(selected.text, selected.path)
    const draft = draftOf(threadId).trim()
    setDraft(threadId, draft ? `${entry.text}\n\n${draft}` : entry.text)
  }

  function consumeSubmission(
    threadId: string,
    prompt: string,
    context: AgentMessageContext,
    consumeDraft: boolean
  ) {
    // Async connection/hydration must not erase a newer draft or its attachments.
    if (consumeDraft && draftOf(threadId).trim() === prompt) setDraft(threadId, '')
    if (mentionsOf(threadId).every(path => context.files.includes(path))) setMentions(threadId, [])
    if (selection === context.selection?.text) select(null)
  }

  function queueSubmission(
    threadId: string,
    prompt: string,
    context: AgentMessageContext,
    consumeDraft: boolean,
    relay?: number
  ) {
    const last = queuedEntriesOf(threadId).at(-1)
    const sameContext = (other: AgentMessageContext | null | undefined) =>
      JSON.stringify(other) === JSON.stringify(context)
    const run = runOf(threadId)
    if (
      (prompt === run?.prompt && sameContext(run.context)) ||
      (last?.text === prompt && sameContext(last.context))
    )
      return
    void (
      (queued = {
        ...queued,
        [threadId]: [
          ...queuedEntriesOf(threadId),
          {
            id: crypto.randomUUID(),
            text: prompt,
            context,
            ...(relay === undefined ? {} : { relay })
          }
        ]
      }),
      publish()
    )
    consumeSubmission(threadId, prompt, context, consumeDraft)
  }

  /** Continue a thread with its oldest queued message. */
  function runNextQueued(id: string): boolean {
    if (!active || running(id) || reviewPending(id) || conflicted(id) || hostError()) return false
    const thread = threads.find(entry => entry.id === id)
    const next = queuedEntriesOf(id)[0]
    const provider = hostStatus()?.providers.find(entry => entry.id === thread?.provider)
    if (!thread || !next || !provider?.available) return false
    unqueue(id, 0)
    void submit(id, next.text, { context: next.context, relay: next.relay })
    return true
  }

  function runQueued() {
    for (const id of Object.keys(queued)) runNextQueued(id)
    tellAllNews()
  }

  function canSteer(threadId: string): boolean {
    const run = runOf(threadId)
    return (
      active &&
      host.projectKey === loadedProjectKey &&
      !!run?.supportsSteering &&
      !run.abort.signal.aborted
    )
  }

  /** Deliver exactly this queued message to the active turn; rejection leaves it queued. */
  function steer(threadId: string, id: string): Promise<boolean> {
    const entry = queuedEntriesOf(threadId).find(entry => entry.id === id)
    const run = runOf(threadId)
    if (!entry || !run || !canSteer(threadId) || run.flight) return Promise.resolve(false)
    const current = () => active && runOf(threadId) === run && !run.abort.signal.aborted
    const flight: SteeringFlight = { id, task: Promise.resolve(false) }
    run.flight = flight
    publish()
    flight.task = (async () => {
      try {
        const accepted = await steerAgentTurn(
          {
            clientTurnId: run.turnId,
            messageId: entry.id,
            prompt: entry.text,
            context: turnContext({
              nativeProject: !!host.projectPath,
              ...entry.context,
              history: []
            })
          },
          run.abort.signal
        )
        if (!accepted || !current()) return false
        relays.set(
          threadId,
          entry.relay === undefined ? 0 : Math.max(entry.relay, relays.get(threadId) ?? 0)
        )
        // Identity protects a replaced queue and acknowledgements arriving after another command.
        if (!queuedEntriesOf(threadId).includes(entry)) return false
        queued = { ...queued, [threadId]: queuedEntriesOf(threadId).filter(item => item !== entry) }
        patch(threadId, thread => ({
          ...thread,
          messages: [
            ...thread.messages,
            {
              id: entry.id,
              role: 'user',
              text: entry.text,
              context: entry.context,
              createdAt: Date.now()
            }
          ],
          updatedAt: Date.now()
        }))
        persistThreads()
        return true
      } catch (error) {
        if (current()) note(threadId, `Message remains queued: ${errorMessage(error)}`, 'error')
        return false
      } finally {
        run.flight = null
        publish()
      }
    })()
    return flight.task
  }

  /** Send a message into the running turn; it waits its turn when the provider cannot take it. */
  async function submitNow(
    threadId: string,
    text: string,
    options: SubmitIntent = { fromDraft: true }
  ) {
    const known = new Set(queuedEntriesOf(threadId).map(entry => entry.id))
    await submit(threadId, text, options)
    const added = queuedEntriesOf(threadId).find(entry => !known.has(entry.id))
    if (added) await steer(threadId, added.id)
  }

  function note(threadId: string, text: string, role: 'status' | 'error' = 'status') {
    patch(threadId, value => ({
      ...value,
      messages: [...value.messages, { id: crypto.randomUUID(), role, text, createdAt: Date.now() }],
      updatedAt: Date.now()
    }))
  }

  /**
   * Run every check on the thread's draft. Errors it adds start one bounded fix-up turn.
   */
  async function verify(
    threadId: string,
    attempt: number,
    current: () => boolean
  ): Promise<boolean> {
    if (!changesetFor(threadId)) return false
    const check = Symbol('verification')
    verificationRuns.set(threadId, check)
    const isCurrent = () =>
      current() && verificationRuns.get(threadId) === check && !!changesetFor(threadId)
    setVerification(threadId, { state: 'running' })
    try {
      const report = await draftFor(threadId).check()
      const entries = changesetFor(threadId)?.entries ?? []
      if (!isCurrent()) return false
      const hits = report.introduced.map(agentDiagnostic)
      const line = (hit: (typeof hits)[number]) =>
        `${hit.path}${hit.line ? `:${hit.line}` : ''} ${hit.severity}: ${hit.message}`
      const errors = hits.filter(hit => hit.severity === 'error')
      const warnings = hits.filter(hit => hit.severity === 'warning')
      const checkedFiles = entries.filter(entry => !entry.deleted && !entry.binary).length
      const uncheckedFiles = entries.length - checkedFiles
      setVerification(
        threadId,
        errors.length || warnings.length
          ? {
              state: 'issues',
              errors: errors.length,
              warnings: warnings.length,
              lines: [...errors, ...warnings].slice(0, 20).map(line),
              checkedFiles,
              uncheckedFiles
            }
          : { state: 'clean', checkedFiles, uncheckedFiles }
      )
      if (!errors.length || attempt >= AUTO_FIX_LIMIT) return false
      const count = `${errors.length} error${errors.length === 1 ? '' : 's'}`
      void submit(
        threadId,
        `Salp checked your changes. They add ${count} to the project, files you did not touch included:\n${errors.slice(0, 20).map(line).join('\n')}\nFix them and leave problems that were there before.`,
        { hidden: `Found ${count} while verifying. Fixing…`, autoFixAttempt: attempt + 1 }
      )
      return true
    } catch (error) {
      if (isCurrent()) setVerification(threadId, { state: 'failed', message: errorMessage(error) })
      return false
    }
  }

  async function submit(threadId: string, text?: string, options: SubmitIntent = {}) {
    const typed = (text ?? draftOf(threadId)).trim()
    const waits = threads.find(entry => entry.id === threadId)?.waits
    // Writing to a thread that waits begins its work, with the message on top.
    const prompt =
      waits && typed && !options.begins && !options.hidden ? `${waits.prompt}\n\n${typed}` : typed
    const clearDraft = text === undefined || options.fromDraft === true
    if (!active || !prompt || !host.projectKey) return
    if (host.projectKey !== loadedProjectKey) loadProjectThreads()
    const submittedContext: QueuedAgentPrompt['context'] = options.context ?? {
      activePath: !options.hidden && includeActiveFile ? host.activePath : null,
      files: options.hidden
        ? []
        : [
            ...new Set([
              ...(includeActiveFile && host.activePath ? [host.activePath] : []),
              ...mentionsOf(threadId)
            ])
          ],
      selection: !options.hidden && selection ? { path: selectionPath, text: selection } : null
    }
    if (running(threadId)) {
      // Typing while the agent works queues the message as the next step instead of being dropped.
      if (!options.hidden)
        queueSubmission(threadId, prompt, submittedContext, clearDraft, options.relay)
      return
    }
    const initialProject = host.projectKey
    const generation = projectGeneration
    if (!threads.some(entry => entry.id === threadId)) return
    if (reviewLoading) await reviewReady
    if (generation !== projectGeneration) return
    if (hostNeedsStatus(hostPhase)) await refreshStatus()
    const thread = threads.find(entry => entry.id === threadId)
    if (generation !== projectGeneration || !thread || conflicted(threadId)) return
    // Stopped before it began.
    if (options.begins && !starting.has(threadId)) return
    if (running(threadId)) {
      if (!options.hidden)
        queueSubmission(threadId, prompt, submittedContext, clearDraft, options.relay)
      return
    }
    const state = hostStatus()?.providers.find(entry => entry.id === thread.provider)
    if (!state?.available || hostError() || initialProject !== host.projectKey) return
    // Fetch the tool dispatcher while the provider starts, so the first tool call does not wait.
    void loadTools().catch(() => {})
    const projectKey = host.projectKey
    const control = new AbortController()
    const current = () =>
      generation === projectGeneration && host.projectKey === projectKey && !control.signal.aborted
    const run: ThreadRun = {
      threadId,
      turnId: crypto.randomUUID(),
      abort: control,
      startedAt: Date.now(),
      supportsSteering: false,
      prompt,
      context: submittedContext,
      flight: null,
      approvals: [],
      questions: [],
      failed: false
    }
    // Reserve the turn first; a double submit must not start two providers.
    runs.set(threadId, run)
    // A turn the IDE starts goes on with what came before; only the user begins anew.
    if (options.relay !== undefined) relays.set(threadId, options.relay)
    else if (!options.hidden) relays.delete(threadId)
    kept.delete(threadId)
    verificationRuns.delete(threadId)
    const { [threadId]: _suggestion, ...otherSuggestions } = suggestions
    suggestions = otherSuggestions
    // The provider's session moves on, so copies that have not started get a recap instead.
    if (thread.providerSessionId)
      threads = threads.map(entry =>
        entry.forkSession === thread.providerSessionId
          ? { ...entry, forkSession: undefined }
          : entry
      )
    // A thread the user is not looking at keeps running beside the one they are.
    if (!options.hidden && !options.context && !options.background && !thread.desk)
      activeId = threadId
    const messageId = crypto.randomUUID()
    const cwd = host.projectPath
    try {
      const draft = draftFor(threadId)
      // A fix-up belongs to the turn it fixes.
      if (!options.hidden && !thread.side && !thread.desk) draft.beginTurn(messageId)
      if (changesetFor(threadId)) setVerification(threadId, { state: 'idle' })
      const tools = scopeAgentWorkspace(attachments.wrap(draft.workspace), current, control.signal)
      const withPrompt: AgentThread = {
        ...thread,
        title: thread.title === 'New thread' ? titleFromPrompt(prompt) : thread.title,
        messages: [
          ...thread.messages,
          options.hidden
            ? { id: messageId, role: 'status', text: options.hidden, createdAt: run.startedAt }
            : {
                id: messageId,
                role: 'user',
                text: prompt,
                context: submittedContext,
                createdAt: run.startedAt
              }
        ],
        updatedAt: run.startedAt,
        // Going on with a thread takes it back from wherever it was put.
        snooze: options.hidden ? thread.snooze : undefined,
        resumeAt: undefined,
        waits: undefined,
        wokenAt: undefined,
        archivedAt: undefined,
        // Until it ends otherwise: closing the project cuts it off.
        outcome: 'stopped'
      }
      patch(threadId, () => withPrompt)
      watchDeadlines()
      if (activeId === threadId) remember(withPrompt)
      if (withPrompt.title !== thread.title) bridge.retitleThreadTab(threadId, withPrompt.title)
      if (!options.hidden && !options.context)
        consumeSubmission(threadId, typed, submittedContext, clearDraft)
      await persistThreads()
      if (!current()) return
      const capabilities = tools.capabilities ? await tools.capabilities() : undefined
      if (!current()) return
      const settings = providerSettings(thread)
      const session = settings.resumeSessionId
      const [map, guides] = session
        ? []
        : await Promise.all([
            tools.listFiles().then(projectMap, () => null),
            projectGuides(tools, cwd ? thread.provider : null).catch(() => null)
          ])
      if (!current()) return
      const parent = thread.side && !session ? thread.parentId : null
      const references = [parent, ...submittedContext.files.map(referencedThread)]
      const unsaved = (host.openEditors ?? []).filter(editor => editor.dirty)
      const request: AgentTurnRequest = {
        ...settings,
        ...(capabilities ? { capabilities } : {}),
        // The message goes as typed; what is open, selected or attached travels beside it.
        prompt,
        context: turnContext({
          nativeProject: !!cwd,
          ...submittedContext,
          map,
          guides,
          side: thread.side,
          // The provider's session remembers it, unless that session is another thread's.
          place: session && thread.sessionReady ? null : threadPlace(threads, threadId),
          desk: thread.desk ? reportToDesk() : null,
          threads: threads.filter(entry => references.includes(entry.id)),
          unsaved: unsaved.flatMap(editor => (editor.path ? [editor.path] : [])),
          // A thread without a live provider session (new provider, or a session that could not start)
          // hands its recent transcript to the new session so the conversation continues.
          history: session ? [] : thread.messages
        }),
        ...(session && !thread.sessionReady ? { fork: true } : {}),
        clientSessionId: thread.id,
        clientTurnId: run.turnId
      }
      if (thread.desk) testedId = bridge.drafts?.current() ?? null
      const answer = toolRunner(run, tools, current)
      const answering = new Set<Promise<void>>()
      let end!: () => void
      const ended = new Promise<void>(resolve => (end = resolve))
      const stream = streamAgentTurn(
        request,
        event => {
          if (!current()) return
          if (event.type === 'done') end()
          if (event.type === 'toolRequest') {
            const task = answer(event).finally(() => answering.delete(task))
            answering.add(task)
            return
          }
          apply(run, event)
          // Text and edits stream piece by piece; they are saved with the next step.
          if (!isStreamed(event)) persistThreads()
        },
        control.signal
      )
      // Only a suggestion can follow the end of the turn, so nothing waits for the connection.
      stream.catch(() => {})
      await Promise.race([stream, ended])
      await Promise.all(answering)
    } catch (error) {
      run.failed = true
      if (current()) note(threadId, errorMessage(error), 'error')
    } finally {
      // An old turn cannot clear a new project's running state or save its transcript there.
      if (generation === projectGeneration && runs.get(threadId) === run)
        await finish(run, { attempt: options.autoFixAttempt ?? 0, hidden: !!options.hidden })
    }
  }

  /** Close a turn: settle its rows, summarise its files, then check them or continue the queue. */
  async function finish(run: ThreadRun, turn: { attempt: number; hidden: boolean }) {
    const { threadId } = run
    const generation = projectGeneration
    // An acknowledgement still on its way decides whether its message stays queued.
    if (run.flight) await run.flight.task
    if (generation !== projectGeneration) return
    const stopped = run.abort.signal.aborted
    if (stopped)
      note(
        threadId,
        conflicted(threadId)
          ? 'This conversation changed in another window. The turn stopped and its draft was kept.'
          : STOPPED_NOTE
      )
    let changed: ChangeEntry[] = []
    const side = draftOwner(threadId) !== threadId || threadId === deskThread()?.id
    try {
      if (!side) {
        changed = await draftFor(threadId).turnChanges()
        await refreshChanges(threadId)
      }
    } catch (error) {
      run.failed = true
      if (generation === projectGeneration)
        note(threadId, `Changes could not be read: ${errorMessage(error)}`, 'error')
    }
    if (generation !== projectGeneration) return
    const now = Date.now()
    patch(threadId, value => {
      // The summary of a fix-up replaces the one of the turn it belongs to.
      const start = value.messages.findLastIndex(message => message.role === 'user')
      const messages = value.messages
        .filter((message, index) => index < start || message.role !== 'files')
        .map((message, index) => {
          const status = failRunningPart(message.status)
          if (index === start) return { ...message, finishedAt: now }
          return status === message.status ? message : { ...message, status }
        })
      if (changed.length)
        messages.push({
          id: crypto.randomUUID(),
          role: 'files',
          text: '',
          changes: changed.map(entry => ({
            path: entry.path,
            action: changeAction(entry),
            added: entry.added,
            removed: entry.removed
          })),
          createdAt: now
        })
      return {
        ...value,
        messages,
        finishedAt: now,
        outcome: stopped ? 'stopped' : run.failed ? 'failed' : 'done',
        ...(visiblePanes[threadId] ? { visitedAt: now } : {})
      }
    })
    settling.add(threadId)
    starting.delete(threadId)
    runs.delete(threadId)
    publish()
    persistThreads()
    persistUi()
    void refreshLimits(LIMITS_AGE_MS)
    const ended = await settleTurn(threadId, turn.attempt, stopped)
    if (generation !== projectGeneration) return
    settling.delete(threadId)
    publish()
    // A turn that goes on, such as a repair, builds once it is over.
    if (!side && !busy(threadId)) followTest(false, threadId)
    // Its result is on its way to the threads that wait for it before others build on theirs.
    const handedOn = ended ? workEnded(threadId, stopped) : null
    // Whatever ended, a side chat included, there is room for another thread.
    startDue()
    await handedOn
  }

  /** Check what a turn left and hand it on. False when the thread goes on by itself. */
  async function settleTurn(threadId: string, attempt: number, stopped: boolean) {
    const generation = projectGeneration
    if (stopped) {
      setVerification(threadId, {
        state: 'unchecked',
        reason: 'Turn stopped before the check ran.'
      })
      return true
    }
    const current = () => active && generation === projectGeneration && !running(threadId)
    if (!current() || runNextQueued(threadId)) return false
    const thread = threads.find(entry => entry.id === threadId)
    // Part of a larger result: what it misses may still come from another thread, so only the
    // whole is repaired.
    const part = !!thread?.draftOver && !thread.take
    if (await verify(threadId, part ? AUTO_FIX_LIMIT : attempt, current)) return false
    if (!current() || runNextQueued(threadId)) return false
    if (!thread || thread.outcome === 'failed') {
      // Only what ended this turn counts: going on after any other error would fail again at once.
      const resetsAt = thread?.messages.findLast(message => message.role === 'error')?.limit
        ?.resetsAt
      if (!thread?.unattended || !resetsAt || resetsAt <= Date.now()) return true
      mark([threadId], { resumeAt: resetsAt + RESUME_MARGIN_MS })
      return false
    }
    // What the user is keeping or rejecting right now is settled first.
    if (part) await reviewing.get(threadId)?.catch(() => {})
    if (part && current() && changesetFor(threadId))
      try {
        await merge(threadId)
        followTest(true, thread.draftOver)
      } catch (error) {
        if (current()) note(threadId, errorMessage(error), 'error')
      }
    return current()
  }

  /** Agents it started still work, or have ended without it knowing: it will be woken. */
  function awaitsAgents(id: string): boolean {
    const thread = threads.find(entry => entry.id === id)
    if (thread?.outcome !== 'done' || thread.archivedAt) return false
    return (
      !!news.get(id)?.length ||
      threads.some(entry => entry.reports?.includes(id) && unfinished(entry.id))
    )
  }

  const unfinished = (id: string) => busy(id) || awaitsAgents(id)

  /** These threads need not wake `hearer` any more. */
  function forget(hearer: string, ids: readonly string[]) {
    const told = (thread: AgentThread) =>
      !!thread.reports?.includes(hearer) && ids.includes(thread.id)
    if (!threads.some(told)) return
    threads = threads.map(thread => {
      if (!told(thread)) return thread
      const reports = thread.reports!.filter(id => id !== hearer)
      return { ...thread, reports: reports.length ? reports : undefined }
    })
    persistThreads()
  }

  /** A thread's work is over: look after its job and tell whoever started it. */
  async function workEnded(threadId: string, stopped: boolean) {
    const thread = threads.find(entry => entry.id === threadId)
    if (!thread || thread.side) return
    if (tellNews(threadId) || thread.desk || awaitsAgents(threadId)) return
    const over = threads.find(entry => entry.id === thread.draftOver)
    const desk = deskThread()?.id
    for (const hearer of thread.reports ?? []) {
      // It was stopped on purpose, which only an agent that counts on it has to know.
      if (stopped && hearer === desk) forget(hearer, [threadId])
      // The Desk hears of a job as a whole.
      else if (hearer !== desk || !over?.job || thread.outcome === 'failed')
        report(threadId, hearer)
    }
    if (over?.job) await jobEnded(over.id)
    // Its last check knew nothing of the files that have just joined it.
    else if (over && !busy(over.id)) await recheck(over.id)
  }

  /** Once every part of a job is in, check the whole; its own thread repairs what does not fit. */
  async function jobEnded(jobId: string) {
    const generation = projectGeneration
    const parts = () => threads.filter(thread => thread.draftOver === jobId && !thread.side)
    const open = (part: AgentThread) => unfinished(part.id) || (part.waits && !part.archivedAt)
    if (busy(jobId) || parts().some(open)) return
    const desk = deskThread()?.id
    const reports = !!desk && parts().some(part => part.reports?.includes(desk))
    if (reports) {
      forget(
        desk,
        parts().map(part => part.id)
      )
      patch(jobId, job => ({
        ...job,
        reports: [...new Set([...(job.reports ?? []), desk])],
        updatedAt: Date.now()
      }))
      persistThreads()
    }
    const current = () => active && generation === projectGeneration && !busy(jobId)
    if (await verify(jobId, 0, current)) return
    if (current() && reports) report(jobId, desk)
  }

  /** Tell a thread that work it handed out has ended. */
  function report(threadId: string, to: string) {
    const thread = threads.find(entry => entry.id === threadId)
    if (!thread) return
    const pending = (id: string) => changesetFor(id)?.entries.length ?? 0
    const parts = thread.job ? threads.filter(entry => entry.draftOver === threadId) : []
    news.set(to, [
      ...(news.get(to) ?? []),
      {
        id: threadId,
        title: thread.title,
        text: [thread, ...parts].map(entry => newsOf(entry, pending(entry.id))).join('\n'),
        relay: Math.max(...[thread, ...parts].map(entry => relays.get(entry.id) ?? 0)) + 1
      }
    ])
    forget(to, [threadId])
    clearTimeout(newsTimer)
    newsTimer = setTimeout(tellAllNews, NEWS_DELAY_MS)
  }

  function tellAllNews() {
    for (const id of [...news.keys()]) tellNews(id)
  }

  /** Wake a thread with the results that came in for it. False when it has none or cannot go on. */
  function tellNews(id: string): boolean {
    const told = news.get(id)
    if (!active || !told?.length || busy(id)) return false
    const thread = threads.find(entry => entry.id === id)
    // It stays until the provider is back; `runQueued` comes by then.
    const state = hostStatus()?.providers.find(entry => entry.id === thread?.provider)
    if (thread && (hostError() || (hostStatus() && !state?.available))) return false
    news.delete(id)
    // One that the user stopped, or that failed, does not go on by itself.
    if (!thread || (!thread.desk && (thread.outcome !== 'done' || thread.archivedAt))) return false
    const text = told.map(entry => entry.text).join('\n')
    const label =
      told.length > 1 ? `${told.length} threads have news` : `News from ${told[0]!.title}`
    const generation = projectGeneration
    const known = new Set(thread.messages.map(message => message.id))
    void submit(id, `News from your threads:\n${text}`, {
      hidden: label,
      background: true,
      relay: Math.max(...told.map(entry => entry.relay))
    }).then(() => {
      if (generation !== projectGeneration) return
      const messages = threads.find(entry => entry.id === id)?.messages
      // Its provider was not available: tell it with the next news or after its next turn.
      if (messages && !messages.some(({ id, text }) => text === label && !known.has(id)))
        news.set(id, [...told, ...(news.get(id) ?? [])])
    })
    return true
  }

  /** What the reports about threads need to know of each. */
  const threadStates = {
    stateOf: (thread: AgentThread) => {
      const run = runs.get(thread.id)
      if (thread.job)
        return `${threads.filter(entry => entry.draftOver === thread.id).length} parts`
      return (
        restLabel(thread, titleOf) ??
        (!run && awaitsAgents(thread.id) ? AWAITS_AGENTS : undefined) ??
        threadStatus(thread, run ? runView(run) : null)?.label ??
        (busy(thread.id) ? 'Working' : 'Done')
      )
    },
    pending: (id: string) => changesetFor(id)?.entries.length ?? 0
  }

  function reportToDesk(): string {
    return deskReport({
      ...threadStates,
      threads,
      tested: threads.find(thread => thread.id === testedId) ?? null,
      testing: !!testedId && bridge.drafts?.current() === testedId
    })
  }

  /** The project's Desk, made when it is first needed. */
  async function openDesk(): Promise<AgentThread | null> {
    if (!active || !host.projectKey) return null
    if (host.projectKey !== loadedProjectKey) loadProjectThreads()
    const generation = projectGeneration
    if (reviewLoading) await reviewReady
    if (!active || generation !== projectGeneration) return null
    const known = deskThread()
    const id = known?.provider ?? provider
    const choices = modelChoices(id)
    // Only the model picked here is picked again; the user's own may be one the list lacks.
    const automatic = known?.model === deskModel(id, modelsFor(id))
    if (known && (!automatic || choices.some(choice => choice.id === known.model))) return known
    const fast = deskModel(id, choices)
    const settings = { provider: id, model: fast, effort: modelEfforts(id, fast)[0]! }
    const desk: AgentThread = known
      ? { ...known, ...settings }
      : { ...createAgentThread(settings), title: DESK_TITLE, desk: true }
    threads = known ? threads.map(thread => (thread === known ? desk : thread)) : [...threads, desk]
    if (!known) {
      // What was written before there was a Desk to write to.
      setDraft(desk.id, draftOf(NEW_THREAD_KEY))
      setMentions(desk.id, mentionsOf(NEW_THREAD_KEY))
      setMentions(NEW_THREAD_KEY, [])
      setDraft(NEW_THREAD_KEY, '')
    }
    persistThreads()
    publish()
    return desk
  }

  /** Forget the Desk's conversation. Its threads stay. */
  function clearDesk() {
    const desk = deskThread()
    if (!active || !desk || busy(desk.id)) return
    patch(desk.id, thread => ({
      ...thread,
      messages: [],
      providerSessionId: null,
      sessionReady: false,
      context: undefined
    }))
    persistThreads()
  }

  /** One review step per thread at a time; the thread itself may keep working. */
  async function review(threadId: string, step: () => Promise<void>, keeps = true) {
    if (!active || reviewing.has(threadId) || conflicted(threadId)) return
    const generation = projectGeneration
    const task = step()
    reviewing.set(threadId, task)
    verificationRuns.delete(threadId)
    publish()
    try {
      await task
    } catch (error) {
      if (generation === projectGeneration) note(threadId, errorMessage(error), 'error')
    } finally {
      if (generation === projectGeneration) {
        reviewing.delete(threadId)
        persistThreads()
        publish()
        void recheck(threadId)
        followTest(keeps, threadId, threads.find(thread => thread.id === threadId)?.draftOver)
      }
    }
  }

  /**
   * Merge the thread's changes into the project's files. With `paths`, only those. Files the
   * project changed at the same lines stay in the draft until `prefer` settles them.
   */
  async function merge(
    threadId: string,
    paths?: readonly string[],
    prefer?: 'draft' | 'project'
  ): Promise<void> {
    const generation = projectGeneration
    const over = threads.find(thread => thread.id === threadId)?.draftOver
    const draft = draftFor(threadId)
    const take = threads.some(thread => thread.id === threadId && thread.take)
    const result = await draft.keep(paths, prefer, take)
    if (generation !== projectGeneration) return
    const conflicts = new Map(result.conflicts.map(entry => [entry.path, entry.reason]))
    changesets = changesets.map(entry =>
      entry.threadId === threadId
        ? {
            ...entry,
            entries: entry.entries.map(change => ({
              ...change,
              conflict: conflicts.get(change.path)
            }))
          }
        : entry
    )
    const count = result.written.length + result.deleted.length
    if (over && count) {
      // Every draft on top of that one has other files below it now.
      for (const thread of threads)
        if (thread.id === over || thread.draftOver === over)
          threadDrafts.get(thread.id)?.outdated?.()
      await refreshChanges(over)
    }
    await refreshChanges(threadId)
    if (generation !== projectGeneration) return
    if (count && !over) {
      void host.worktreeChanged()
      void host.refreshGitStatus()
    }
    if (count) {
      kept.add(threadId)
      const files = `${count} file${count === 1 ? '' : 's'}`
      note(
        threadId,
        over
          ? `Added ${files} to “${titleOf(over) ?? 'the thread above'}”.`
          : `Kept changes to ${files}.`
      )
    }
    // Everything has moved on; the draft has nothing left to hold.
    if (!changesetFor(threadId) && !running(threadId)) {
      await draft.discard()
      threadDrafts.delete(threadId)
    }
  }

  async function acceptChanges(
    changesetId: string,
    paths?: readonly string[],
    prefer?: 'draft' | 'project'
  ) {
    const changeset = changesets.find(entry => entry.id === changesetId)
    if (!changeset) return
    const { threadId } = changeset
    if (threads.some(thread => thread.id === threadId && thread.take))
      return useTake(threadId, paths)
    const chosen = new Set(
      (paths ?? changeset.entries.map(entry => entry.path)).map(projectPathAliasKey)
    )
    await review(threadId, async () => {
      const generation = projectGeneration
      const over = threads.find(thread => thread.id === threadId)?.draftOver
      const unsaved = (host.openEditors ?? []).filter(
        editor => editor.dirty && editor.path && chosen.has(projectPathAliasKey(editor.path))
      )
      if (!over && unsaved.length) {
        const ready = await host.withFileGuard(
          unsaved.map(editor => editor.path),
          async () => {},
          'Save files before keeping changes',
          'Some of these files have unsaved edits. Save or discard them, then the agent’s changes are merged in.'
        )
        if (!ready || generation !== projectGeneration) return
      }
      // A retry can discover another writer while the save prompt is open.
      if (reviewPending(threadId) || conflicted(threadId)) return
      await merge(threadId, paths, prefer)
      if (over && !busy(over)) void recheck(over)
    })
  }

  /** Drop the thread's changes. The project never had them, so nothing needs restoring. */
  async function rejectChanges(changesetId: string, paths?: readonly string[]) {
    const changeset = changesets.find(entry => entry.id === changesetId)
    if (!changeset) return
    const { threadId } = changeset
    if (reviewPending(threadId)) return
    const count = paths?.length ?? changeset.entries.length
    await review(
      threadId,
      async () => {
        // Also the whole draft goes by path: earlier turns stay available to go back to.
        await draftFor(threadId).discard(paths ?? changeset.entries.map(entry => entry.path))
        await refreshChanges(threadId)
        note(threadId, `Rejected changes to ${count} file${count === 1 ? '' : 's'}.`)
      },
      false
    )
  }

  async function recheckChanges(changesetId: string) {
    const changeset = changesets.find(entry => entry.id === changesetId)
    if (changeset) await recheck(changeset.threadId)
  }

  /** Check a thread's changes again, without starting a repair. */
  async function recheck(threadId: string) {
    if (running(threadId)) return
    const generation = projectGeneration
    await verify(
      threadId,
      AUTO_FIX_LIMIT,
      () => generation === projectGeneration && !running(threadId)
    )
  }

  const testedDraft = ({ id, title }: AgentThread): TestedDraft => ({
    id,
    title,
    root: async () => {
      const { stored } = draftFor(id)
      if (!stored) throw new Error('This draft cannot be built.')
      return stored.root()
    }
  })

  /** Let builds use the thread's draft, so it can be tried before it is kept. */
  async function testDraft(threadId: string) {
    const id = draftOwner(threadId)
    const thread = threads.find(entry => entry.id === id)
    if (!active || !bridge.drafts || !thread || !changesetFor(id)) return
    const generation = projectGeneration
    testedId = id
    try {
      await bridge.drafts.test(testedDraft(thread))
    } catch (error) {
      if (generation === projectGeneration) note(id, errorMessage(error), 'error')
    }
  }

  /**
   * A step changed these threads' drafts: the one being tested, if among them, builds again.
   * `keeps` when the step moved changes on instead of dropping them.
   */
  function followTest(keeps: boolean, ...changed: (string | undefined)[]) {
    const tests = bridge.drafts
    const id = tests?.current()
    if (!tests || !id) return
    // A draft on top of another one also has that one's files.
    let below: string | undefined = id
    while (below && !changed.includes(below))
      below = threads.find(thread => thread.id === below)?.draftOver
    if (!below) return
    const thread = threads.find(entry => entry.id === id)
    if (thread && !thread.archivedAt && changesetFor(id)) return tests.changed(id)
    const over = keeps && threads.find(entry => entry.id === thread?.draftOver)
    if (over && changesetFor(over.id)) {
      // Handed to its job, it is tried there.
      testedId = over.id
      return tests.move(testedDraft(over))
    }
    const generation = projectGeneration
    tests.stop(id, keeps).catch(error => {
      if (generation === projectGeneration) note(id, errorMessage(error), 'error')
    })
  }

  /**
   * Put a take's version of `paths`, or all of it, into its job in place of what other takes gave.
   * Every take keeps its files, so the user can mix and change their mind.
   */
  async function useTake(threadId: string, paths?: readonly string[]) {
    const thread = threads.find(entry => entry.id === threadId)
    const over = thread?.draftOver
    const changeset = changesetFor(threadId)
    if (!active || !thread?.take || !over || !changeset || busy(threadId) || busy(over)) return
    if (reviewPending(threadId) || reviewPending(over)) return
    const chosen = paths ?? changeset.entries.map(entry => entry.path)
    const beside = threads.filter(entry => entry.draftOver === over && entry !== thread)
    // Files the job's other parts work on, such as shared lists, are merged instead.
    const shared = new Set(
      [
        ...beside.filter(entry => !entry.take),
        ...threads.filter(entry => entry.id === over)
      ].flatMap(filesMadeBy)
    )
    // A whole take replaces the others of its round; those of another round only file by file.
    const gives = (entry: AgentThread) =>
      (entry.picked ?? []).filter(
        path => chosen.includes(path) || (!paths && entry.createdAt === thread.createdAt)
      )
    const replaced = beside.flatMap(gives).filter(path => !shared.has(path))
    const generation = projectGeneration
    let done = false
    await review(threadId, async () => {
      const job = draftFor(over)
      if (replaced.length) await job.stored?.checkpoint(BEFORE_TAKE)
      try {
        if (replaced.length) {
          await job.discard(replaced)
          // The merge reads them again only when it has something to add.
          await refreshChanges(over)
        }
        await merge(threadId, chosen, 'draft')
      } catch (error) {
        if (replaced.length) {
          await job.restore(BEFORE_TAKE)
          await refreshChanges(over)
        }
        throw error
      }
      done = true
    })
    if (!done || generation !== projectGeneration) return
    threads = threads.map(entry => {
      if (entry.id === threadId)
        return {
          ...entry,
          picked: [...new Set([...(paths ? (entry.picked ?? []) : []), ...chosen])]
        }
      if (entry.draftOver !== over || !entry.picked) return entry
      const gone = gives(entry)
      const left = entry.picked.filter(path => !gone.includes(path))
      return { ...entry, picked: left.length ? left : undefined }
    })
    persistThreads()
    publish()
    await recheck(over)
  }

  /** The user has what they want from a job's takes. */
  function closeTakes(jobId: string) {
    const left = threads.filter(
      thread => thread.draftOver === jobId && thread.take && !thread.archivedAt && !busy(thread.id)
    )
    if (active && left.length)
      mark(
        left.map(thread => thread.id),
        { archivedAt: Date.now() },
        'Takes archived'
      )
    followTest(false, ...left.map(thread => thread.id))
  }

  /**
   * Go back to before a message: the thread ends there and its text returns to the composer. With
   * `files`, the draft returns to that point too; files already kept stay in the project.
   */
  async function rewind(threadId: string, messageId: string, files: boolean) {
    const thread = threads.find(entry => entry.id === threadId)
    const at = thread?.messages.findIndex(entry => entry.id === messageId) ?? -1
    const message = thread?.messages[at]
    if (!thread || message?.role !== 'user' || running(threadId) || conflicted(threadId)) return
    if (files) {
      if (reviewPending(threadId)) return
      const draft = draftFor(threadId)
      // A turn without changes left no state of its own: the next one that did started from it.
      const later = thread.messages.slice(at).filter(entry => entry.role === 'user')
      try {
        for (const { id } of later) if (await draft.restore(id)) break
        await refreshChanges(threadId)
        void recheck(threadId)
        followTest(false, threadId)
      } catch (error) {
        note(threadId, `Files were not restored: ${errorMessage(error)}`, 'error')
        return
      }
    }
    patch(threadId, current => ({
      ...current,
      messages: current.messages.slice(0, at),
      // The provider remembers what was removed; the next turn starts a new session with a recap.
      providerSessionId: null,
      sessionReady: false,
      updatedAt: Date.now()
    }))
    queued = { ...queued, [threadId]: [] }
    drafts = { ...drafts, [threadId]: message.text }
    mentionMap = { ...mentionMap, [threadId]: message.context?.files.slice() ?? [] }
    publish()
    persistThreads()
  }

  /**
   * What the ⌘I panel sends goes to the Desk, with two exceptions: a selection asks about just
   * that, so it gets a thread of its own, and a single mentioned thread is written to directly.
   */
  async function summon(text: string): Promise<string | null> {
    const prompt = text.trim()
    if (!active || !prompt || !host.projectKey) return null
    const desk = await openDesk()
    if (!desk) return null
    const mentions = mentionsOf(desk.id)
    const named = mentions.flatMap(entry => referencedThread(entry) ?? [])
    const target = named.length === 1 && threads.find(thread => thread.id === named[0])
    if (!selection && !target) {
      await submit(desk.id, prompt, { fromDraft: true })
      return desk.id
    }
    const files = mentions.filter(entry => !target || referencedThread(entry) !== target.id)
    const context: AgentMessageContext = {
      activePath: includeActiveFile ? host.activePath : null,
      files: [
        ...new Set([...(includeActiveFile && host.activePath ? [host.activePath] : []), ...files])
      ],
      selection: selection ? { path: selectionPath, text: selection } : null
    }
    let id = target ? target.id : null
    if (!id) {
      const thread = createAgentThread({ provider, model: model || defaultModel(provider), effort })
      threads = [thread, ...threads]
      id = thread.id
      activeId = id
    }
    if (draftOf(desk.id).trim() === prompt) setDraft(desk.id, '')
    setMentions(desk.id, [])
    select(null)
    panelId = id
    publish()
    persistThreads()
    const generation = projectGeneration
    const known = new Set(threads.find(thread => thread.id === id)?.messages.map(({ id }) => id))
    await submitNow(id, prompt, { context })
    if (!active || generation !== projectGeneration) return id
    // Without its provider the thread could not take the message, so it waits in the composer.
    const taken =
      queuedEntriesOf(id).some(entry => entry.text.endsWith(prompt)) ||
      threads
        .find(thread => thread.id === id)
        ?.messages.some(message => message.role === 'user' && !known.has(message.id))
    if (!taken && !draftOf(id)) {
      setDraft(id, prompt)
      setMentions(id, files)
    }
    return id
  }

  /** Threads whose tab is on screen. Editor tabs unmount when hidden, so mounted means visible. */
  let visiblePanes: Record<string, number> = {}
  function showPane(threadId: string): () => void {
    if (!active) return () => {}
    visit(threadId)
    void (
      (visiblePanes = { ...visiblePanes, [threadId]: (visiblePanes[threadId] ?? 0) + 1 }),
      publish()
    )
    checkShown(threadId)
    return () => {
      const count = (visiblePanes[threadId] ?? 1) - 1
      void (
        (visiblePanes = Object.fromEntries(
          Object.entries({ ...visiblePanes, [threadId]: count }).filter(([, open]) => open > 0)
        )),
        publish()
      )
    }
  }

  /** Bumped to ask the ⌘I bar to open, e.g. from the sidebar's ask button. */
  let summonSignal = 0
  function requestSummon() {
    if (!active) return
    void ((summonSignal = summonSignal + 1), publish())
  }

  /** Show a thread in the ⌘I panel, or the Desk again. */
  function showInPanel(id: string | null) {
    if (!active) return
    panelId = threads.some(thread => thread.id === id && !thread.desk) ? id : null
    if (panelId) checkShown(panelId)
    publish()
  }

  function retry(threadId: string) {
    if (!active) return
    const thread = threads.find(entry => entry.id === threadId)
    const last = [...(thread?.messages ?? [])].reverse().find(message => message.role === 'user')
    if (!last) return
    void submit(threadId, last.text, { context: last.context })
  }

  function useSuggestion(threadId: string) {
    if (!active) return
    const suggestion = suggestions[threadId]
    if (suggestion && !running(threadId)) setDraft(threadId, suggestion)
  }

  type StatusRequest = {
    controller: AbortController
    waiter: AbortController
    task: Promise<void>
    cancel(): void
  }
  const [statusRequest, setStatusRequest] = createSignal<StatusRequest | null>(null)
  let statusFlight: StatusRequest | null = null
  const statusRead = createMemo(() => {
    const request = statusRequest()
    if (!request) return null
    onCleanup(() => request.controller.abort())
    return fetchAgentStatus(request.controller.signal).then(status => ({ request, status }))
  })
  function refreshStatus(): Promise<void> {
    if (!active) return Promise.resolve()
    // Concurrent senders share connection admission; replacing its waiter would
    // make an earlier prompt resume without an available provider and disappear.
    if (statusFlight) return statusFlight.task
    const controller = new AbortController(),
      waiter = new AbortController()
    const request: StatusRequest = {
      controller,
      waiter,
      task: Promise.resolve(),
      cancel() {
        controller.abort()
        waiter.abort()
      }
    }
    statusFlight = request
    runWithOwner(null, () => setStatusRequest(request))
    request.task = settleStatus(request)
    return request.task
  }
  /** Plan usage is extra: a provider that cannot say shows none. */
  async function refreshLimits(maxAge = 0) {
    if (!active || Date.now() - limitsReadAt < maxAge) return
    if (!hostStatus()?.providers.some(entry => entry.available)) return
    const before = limitsReadAt
    limitsReadAt = Date.now()
    try {
      limits = { ...limits, ...(await fetchAgentLimits()) }
      publish()
    } catch {
      limitsReadAt = before
    }
  }
  async function settleStatus(request: StatusRequest) {
    const { waiter } = request
    try {
      const answer = await runWithOwner(owner, () =>
        until(
          () => {
            const value = statusRead()
            return value?.request === request ? value : null
          },
          { signal: waiter.signal }
        )
      )
      if (!active || statusFlight !== request) return
      const status = answer.status
      hostPhase = observeHostStatus(hostPhase, status)
      // Signed in elsewhere or after a retry: old sign-in output no longer applies.
      const activeProvider = activeThread()?.provider ?? provider
      if (!signingIn() && status.providers.find(entry => entry.id === activeProvider)?.available) {
        hostPhase = clearHostSignInMessage(hostPhase)
      }
      publish()
      runQueued()
      startDue()
      void refreshLimits(LIMITS_AGE_MS)
    } catch (error) {
      if (!active || waiter.signal.aborted || statusFlight !== request) return
      hostPhase = observeHostFailure(hostPhase, errorMessage(error))
      publish()
    } finally {
      if (statusFlight === request) statusFlight = null
    }
  }

  function runView(run: ThreadRun): AgentRunView {
    return {
      startedAt: run.startedAt,
      canSteer: canSteer(run.threadId),
      steeringId: run.flight?.id ?? null,
      approval: run.approvals[0] ?? null,
      approvals: run.approvals.length,
      question: run.questions[0] ?? null
    }
  }

  function statuses(): Record<string, ThreadStatus | null> {
    const status: Record<string, ThreadStatus | null> = {}
    for (const thread of threads) {
      const run = runs.get(thread.id)
      status[thread.id] = threadStatus(thread, run ? runView(run) : null)
    }
    return status
  }

  function snapshot() {
    const run = runOf(activeId)
    const question = run?.questions[0] ?? null
    const status = statuses()
    return {
      /** Every running thread, by id. The fields below it describe the active one. */
      runs: Object.fromEntries([...runs.values()].map(run => [run.threadId, runView(run)])),
      statuses: status,
      sections: sections(status),
      limits,
      defaultMode: modeOf(undefined),
      provider,
      model,
      effort,
      includeActiveFile,
      suggestions,
      webSearch,
      threads,
      activeId,
      drafts,
      mentionMap,
      selection,
      undoText: undoable?.text ?? null,
      running: !!run,
      hostStatus: hostStatus(),
      hostError: hostError(),
      signingIn: signingIn(),
      signInError: signInError(),
      signInUrl: signInUrl(),
      signInAcceptsCode: signInAcceptsCode(),
      approvals: run?.approvals ?? [],
      /** Typed answers of the question they belong to. */
      questionDrafts: questionAnswers,
      renamingId,
      renameDraft,
      changesets,
      queued,
      reviewLoading,
      reviewing: [...reviewing.keys()],
      kept: [...kept],
      reviewStorageError: loadedProjectKey
        ? (threadPersistence.warning(loadedProjectKey) ?? reviewError)
        : reviewError,
      threadStorageError,
      visiblePanes,
      summonSignal,
      deskId: deskThread()?.id ?? null,
      panelId,
      activeThread: activeThread(),
      pending: run?.approvals[0] ?? null,
      question,
      canEdit: canEdit(),
      activeFileName: activeFileName(),
      description: description(),
      touchedPaths: touchedPaths(),
      projectGeneration
    }
  }
  // UI publications detach from command-owned state while preserving
  // published references for untouched collections.
  function publication() {
    const value = snapshot()
    const publishedThreadsList = publishThreads(value.threads)
    const publishedActiveThread =
      value.activeId === null
        ? null
        : (publishedThreadsList.find(thread => thread.id === value.activeId) ?? null)
    return {
      ...value,
      threads: publishedThreadsList,
      activeThread: publishedActiveThread,
      drafts: publishDrafts(value.drafts),
      mentionMap: publishMentionMap(value.mentionMap),
      queued: publishQueued(value.queued),
      visiblePanes: publishVisiblePanes(value.visiblePanes)
    }
  }
  const [read, setRead] = createSignal(publication())
  function publish() {
    // Answers to a resolved question, including secret ones, are not kept.
    if (Object.keys(questionAnswers).some(id => !runWaitingFor(id)))
      questionAnswers = Object.fromEntries(
        Object.entries(questionAnswers).filter(([id]) => runWaitingFor(id))
      )
    cancelFrame?.()
    // Takes are compared by the picture each of them ended with.
    const takes = threads.filter(thread => thread.take && !thread.archivedAt).map(({ id }) => id)
    for (const id of [activeId, panelId, ...takes, ...Object.keys(visiblePanes)])
      if (id) hydrateToolImages(id)
    if (active) runWithOwner(null, () => setRead(publication()))
    for (const look of [...watchers]) look()
  }
  let cancelFrame: (() => void) | null = null
  /** Streamed text shows once per frame, however many pieces arrive between two. */
  function publishSoon() {
    if (typeof requestAnimationFrame !== 'function') return publish()
    if (cancelFrame) return
    const frame = requestAnimationFrame(() => {
      cancelFrame = null
      publish()
    })
    // Frames pause in a hidden window; the next step must still show.
    cancelFrame = () => {
      cancelAnimationFrame(frame)
      cancelFrame = null
    }
  }
  loadProjectThreads()
  if (getOwner()) {
    createEffect(
      () => [host.projectKey, host.activePath] as const,
      ([key]) =>
        untrack(() => {
          if (key !== loadedProjectKey) loadProjectThreads()
          else publish()
        })
    )
    onCleanup(() => {
      attachments.clear()
      active = false
      projectGeneration++
      cancelFrame?.()
      for (const run of runs.values()) run.abort.abort()
      for (const look of [...watchers]) look()
      clearTimeout(undoTimer)
      clearTimeout(deadline)
      clearTimeout(newsTimer)
      hostLoginAbort(hostPhase)?.abort()
      statusFlight?.cancel()
    })
    const unsubscribe = host.subscribeProjectChange?.(() => {
      if (active) loadProjectThreads()
    })
    if (unsubscribe) onCleanup(unsubscribe)
  }

  return {
    // Publication seam for the Solid sidebar wrapper.
    read,
    snapshot,
    publish,
    // Commands
    activateThread: (id: string) => {
      if (active) void ((activeId = id), publish())
    },
    nativeAgent,
    signIn,
    submitSignInCode: submitCode,
    modelChoices,
    modelEfforts,
    answerQuestion,
    draftOf,
    setDraft,
    setQuestionAnswers,
    attachFiles,
    mentionsOf,
    setMentions,
    setProvider,
    setModel,
    setEffort,
    toggleWebSearch,
    toggleActiveFile,
    captureSelection,
    clearSelection: () => select(null),
    openProjectFile,
    openReview,
    fileIcon,
    setDefaultModel,
    setDefaultEffort,
    openThread,
    newThread,
    deleteThread,
    undo,
    archiveThread,
    unarchiveThread,
    togglePin,
    snooze,
    wake,
    resumeAtReset,
    forkThread,
    sideChat,
    blocksRemoval,
    openNextWaiting,
    refreshLimits,
    listSkills: () => readSkills(workspace),
    beginRename,
    commitRename,
    cancelRename,
    submit,
    summon,
    openDesk,
    clearDesk,
    showInPanel,
    useTake,
    closeTakes,
    requestSummon,
    settle,
    showPane,
    paneVisible: (threadId: string) => (visiblePanes[threadId] ?? 0) > 0,
    stop,
    retryStorage,
    changesetFor,
    acceptChanges,
    rejectChanges,
    recheckChanges,
    testDraft,
    rewind,
    setMode,
    submitNow,
    cancelSignIn: () => hostLoginAbort(hostPhase)?.abort(),
    openSourceControl: () => host.showPane('sourceControl'),
    readAttachment: attachments.read,
    running,
    queuedEntriesOf,
    canSteer,
    steer,
    unqueue,
    editQueued,
    decidePermission,
    retry,
    useSuggestion,
    refreshStatus,
    setRenameDraft: (value: string) => {
      if (!active) return
      renameDraft = value
      publish()
    },
    observeHostStatus: (value: AgentHostStatus | null) => {
      if (!active) return
      hostPhase = observeHostStatus(hostPhase, value)
      publish()
    },
    listProjectFiles: () => host.listProjectFiles()
  }
}
