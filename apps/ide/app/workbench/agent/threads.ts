import {
  sanitizeToolData,
  type ToolResultData,
  type ToolResultImage
} from '@salpland/agent-host/toolResults'
import type { PersistentStorage } from '~/utils/persistentStorage'
import { readStored, writeStored } from '~/utils/persistentStorage'
import { AGENT_ACCESS } from '@salpland/agent-host/protocol'
import type {
  AgentAccess,
  AgentEffort,
  AgentProviderId,
  AgentWriting
} from '@salpland/agent-host/protocol'
import { defaultEffort, defaultModel } from './models'

export type AgentFileSummary = {
  path: string
  action: 'created' | 'edited' | 'deleted'
  added: number
  removed: number
}

/** How far a thread's agent may go without asking. */
export type AgentThreadMode = AgentAccess

/** Put aside until a time, or until the user wakes it. */
type AgentSnooze = { at: number; until: number | null }

/** `at` is null when only the user starts it. */
type AgentWait = {
  prompt: string
  after: string[]
  at?: number | null
  /** How often agents handed work on before it, see `AGENT_RELAY_LIMIT`. */
  relay?: number
}

/** How much of the conversation the model can still take in. */
export type AgentContextUse = { tokens: number; window: number | null }

export type AgentTranscriptMessage = {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'thinking' | 'status' | 'error' | 'files'
  text: string
  toolName?: string
  data?: ToolResultData
  /** Images the tool showed the model. They are kept in the tool image store, not with the thread. */
  images?: ToolResultImage[]
  /** Only while the model is still writing the edit; never stored. */
  writing?: AgentWriting
  /** How many images the tool returned, so a reopened thread knows to load them. */
  imageCount?: number
  status?: 'running' | 'done' | 'error'
  /** What a subagent did, below the tool call that started it. */
  steps?: AgentTranscriptMessage[]
  /** The plan's limit ended the turn. */
  limit?: { resetsAt: number | null }
  /** The files a turn changed. */
  changes?: AgentFileSummary[]
  createdAt: number
  /** When the turn this prompt started ended. */
  finishedAt?: number
  /** The submitted context also travels with retries and persisted conversations. */
  context?: AgentMessageContext
}

export type AgentMessageContext = {
  activePath: string | null
  files: string[]
  selection: { path: string | null; text: string } | null
}

export type AgentThread = {
  id: string
  title: string
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  providerSessionId: string | null
  sessionReady: boolean
  createdAt: number
  updatedAt: number
  /** Unset threads follow the preference for running commands. */
  mode?: AgentThreadMode
  /** When its last turn ended, and when the user last saw it. */
  finishedAt?: number
  /** How that turn ended; notes written later do not change it. */
  outcome?: 'done' | 'failed' | 'stopped'
  visitedAt?: number
  /** When the user marked it done; its next turn opens it again. */
  settledAt?: number
  pinnedAt?: number
  archivedAt?: number
  snooze?: AgentSnooze
  /** When its snooze ran out. */
  wokenAt?: number
  /** Goes on by itself at this time, once the plan's limit has reset. */
  resumeAt?: number
  /** The thread that started this one, which lists above it. */
  parentId?: string
  /** A side chat asks about its parent: it reads the parent's draft and changes nothing. */
  side?: boolean
  /** The conversation behind ⌘I, one per project: it hands work to threads and changes nothing. */
  desk?: boolean
  /** Holds the shared draft of the threads below it. */
  job?: boolean
  /** The thread whose draft this one's is stacked on: its changes go there, not to the project. */
  draftOver?: string
  /** One of several versions of the same work, by letter; the user picks what goes on. */
  take?: string
  /** What the user picked from it, by path. */
  picked?: string[]
  /** Work that has not begun: it needs other threads' results, a time, or the user. */
  waits?: AgentWait
  /** Goes on by itself when a plan limit stops it. */
  unattended?: boolean
  /** The threads that are woken when its work ends: the one that started it, the Desk, or both. */
  reports?: string[]
  /** The provider session to copy when this thread's own starts. */
  forkSession?: string
  context?: AgentContextUse
  messages: AgentTranscriptMessage[]
}

type AgentUiPrefs = {
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  includeActiveFile: boolean
  webSearch: boolean
}

const MESSAGE_LIMIT = 120
/** Per subagent; its report matters more than each step. */
export const STEP_LIMIT = 60
const TEXT_LIMIT = 20_000

const AGENT_UI_STORAGE_KEY = 'salp-ide-agent-ui'

export function createAgentThread(input: {
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  now?: number
  id?: string
}): AgentThread {
  const now = input.now ?? Date.now()
  return {
    id: input.id ?? crypto.randomUUID(),
    title: 'New thread',
    provider: input.provider,
    model: input.model,
    effort: input.effort,
    providerSessionId: null,
    sessionReady: false,
    createdAt: now,
    updatedAt: now,
    messages: []
  }
}

export function titleFromPrompt(prompt: string): string {
  const line =
    prompt
      .split('\n')
      .map(part => part.trim())
      .find(Boolean) ?? 'New thread'
  return line.length > 48 ? `${line.slice(0, 47)}…` : line
}

function defaultUiPrefs(): AgentUiPrefs {
  return {
    provider: 'claude',
    model: defaultModel('claude'),
    effort: defaultEffort('claude'),
    includeActiveFile: true,
    webSearch: false
  }
}

function isProvider(value: unknown): value is AgentProviderId {
  return value === 'claude' || value === 'codex'
}

function isEffort(value: unknown): value is AgentEffort {
  return (
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  )
}

function sanitizeSummary(value: unknown): AgentFileSummary[] {
  const change = value as Partial<AgentFileSummary> | null
  if (typeof change?.path !== 'string') return []
  const { path, action, added, removed } = change
  return [
    {
      path,
      action: action === 'created' || action === 'deleted' ? action : 'edited',
      added: typeof added === 'number' ? added : 0,
      removed: typeof removed === 'number' ? removed : 0
    }
  ]
}

const time = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** The entries that are set, so absent ones stay absent. */
function present<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined)
  ) as Partial<T>
}

function sanitizeSnooze(value: unknown): AgentSnooze | undefined {
  const snooze = value as Partial<AgentSnooze> | null | undefined
  const at = time(snooze?.at)
  return at === undefined ? undefined : { at, until: time(snooze?.until) ?? null }
}

function sanitizeWait(value: unknown): AgentWait | undefined {
  const wait = value as Partial<AgentWait> | null | undefined
  if (typeof wait?.prompt !== 'string') return undefined
  const at = wait.at === null ? null : time(wait.at)
  const relay = time(wait.relay)
  return {
    prompt: wait.prompt.slice(0, 50_000),
    after: Array.isArray(wait.after) ? wait.after.filter(id => typeof id === 'string') : [],
    ...(at === undefined ? {} : { at }),
    ...(relay === undefined ? {} : { relay })
  }
}

function sanitizeContextUse(value: unknown): AgentContextUse | undefined {
  const context = value as Partial<AgentContextUse> | null | undefined
  const tokens = time(context?.tokens)
  return tokens === undefined ? undefined : { tokens, window: time(context?.window) ?? null }
}

function sanitizeMessage(value: unknown): AgentTranscriptMessage | null {
  if (!value || typeof value !== 'object') return null
  const message = value as Partial<AgentTranscriptMessage>
  if (
    typeof message.id !== 'string' ||
    typeof message.text !== 'string' ||
    typeof message.createdAt !== 'number'
  )
    return null
  const role = message.role
  if (
    role !== 'user' &&
    role !== 'assistant' &&
    role !== 'tool' &&
    role !== 'thinking' &&
    role !== 'status' &&
    role !== 'error' &&
    role !== 'files'
  )
    return null
  // Older hosts announced admission as a status row; the live activity indicator already covers it.
  if (role === 'status' && message.text === 'Starting agent…') return null
  return {
    id: message.id,
    role,
    text: message.text.slice(0, TEXT_LIMIT),
    toolName: typeof message.toolName === 'string' ? message.toolName : undefined,
    ...(sanitizeToolData(message.data) ? { data: sanitizeToolData(message.data) } : {}),
    ...(typeof message.imageCount === 'number' &&
    Number.isInteger(message.imageCount) &&
    message.imageCount > 0 &&
    message.imageCount <= 4
      ? { imageCount: message.imageCount }
      : {}),
    status:
      message.status === 'running' || message.status === 'done' || message.status === 'error'
        ? message.status
        : undefined,
    ...(Array.isArray(message.steps)
      ? {
          steps: message.steps
            .slice(-STEP_LIMIT)
            .flatMap(step => sanitizeMessage({ ...step, steps: undefined }) ?? [])
        }
      : {}),
    ...(message.limit && typeof message.limit === 'object'
      ? { limit: { resetsAt: time(message.limit.resetsAt) ?? null } }
      : {}),
    ...(Array.isArray(message.changes)
      ? { changes: message.changes.flatMap(sanitizeSummary).slice(0, 200) }
      : {}),
    createdAt: message.createdAt,
    ...(typeof message.finishedAt === 'number' ? { finishedAt: message.finishedAt } : {}),
    ...(message.context && typeof message.context === 'object'
      ? {
          context: {
            activePath:
              typeof message.context.activePath === 'string' ? message.context.activePath : null,
            files: Array.isArray(message.context.files)
              ? message.context.files
                  .filter((path): path is string => typeof path === 'string')
                  .slice(0, 40)
              : [],
            selection:
              message.context.selection && typeof message.context.selection.text === 'string'
                ? {
                    path:
                      typeof message.context.selection.path === 'string'
                        ? message.context.selection.path
                        : null,
                    text: message.context.selection.text.slice(0, 8_000)
                  }
                : null
          }
        }
      : {})
  }
}

export function sanitizeThread(value: unknown): AgentThread | null {
  if (!value || typeof value !== 'object') return null
  const thread = value as Partial<AgentThread>
  if (typeof thread.id !== 'string' || !isProvider(thread.provider) || !isEffort(thread.effort))
    return null
  if (typeof thread.model !== 'string' || typeof thread.title !== 'string') return null
  const messages = Array.isArray(thread.messages)
    ? thread.messages
        .map(sanitizeMessage)
        .filter((message): message is AgentTranscriptMessage => !!message)
        .slice(-MESSAGE_LIMIT)
    : []
  return {
    id: thread.id,
    title: thread.title.slice(0, 80) || 'New thread',
    provider: thread.provider,
    model: thread.model.slice(0, 128),
    effort: thread.effort === 'minimal' ? 'low' : thread.effort,
    providerSessionId:
      typeof thread.providerSessionId === 'string' ? thread.providerSessionId : null,
    sessionReady: thread.sessionReady === true,
    createdAt: typeof thread.createdAt === 'number' ? thread.createdAt : Date.now(),
    updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt : Date.now(),
    ...(thread.mode && AGENT_ACCESS.includes(thread.mode) ? { mode: thread.mode } : {}),
    ...present({
      finishedAt: time(thread.finishedAt),
      outcome: (['done', 'failed', 'stopped'] as const).find(entry => entry === thread.outcome),
      visitedAt: time(thread.visitedAt),
      settledAt: time(thread.settledAt),
      pinnedAt: time(thread.pinnedAt),
      archivedAt: time(thread.archivedAt),
      snooze: sanitizeSnooze(thread.snooze),
      wokenAt: time(thread.wokenAt),
      resumeAt: time(thread.resumeAt),
      parentId: typeof thread.parentId === 'string' ? thread.parentId : undefined,
      side: thread.side === true ? true : undefined,
      desk: thread.desk === true ? true : undefined,
      job: thread.job === true ? true : undefined,
      draftOver: typeof thread.draftOver === 'string' ? thread.draftOver : undefined,
      take: typeof thread.take === 'string' ? thread.take.slice(0, 1) : undefined,
      picked: Array.isArray(thread.picked)
        ? thread.picked.filter(path => typeof path === 'string')
        : undefined,
      waits: sanitizeWait(thread.waits),
      unattended: thread.unattended === true ? true : undefined,
      reports: Array.isArray(thread.reports)
        ? thread.reports.filter(id => typeof id === 'string')
        : undefined,
      forkSession: typeof thread.forkSession === 'string' ? thread.forkSession : undefined,
      context: sanitizeContextUse(thread.context)
    }),
    messages
  }
}

export function loadUiPrefs(storage: PersistentStorage | null): AgentUiPrefs {
  const fallback = defaultUiPrefs()
  const raw = readStored(storage, AGENT_UI_STORAGE_KEY)
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as Partial<AgentUiPrefs>
    const provider = isProvider(parsed.provider) ? parsed.provider : fallback.provider
    return {
      provider,
      model:
        typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model
          : defaultModel(provider),
      effort:
        parsed.effort === 'minimal'
          ? 'low'
          : isEffort(parsed.effort)
            ? parsed.effort
            : defaultEffort(provider),
      includeActiveFile: parsed.includeActiveFile !== false,
      webSearch: parsed.webSearch === true
    }
  } catch {
    return fallback
  }
}

export function saveUiPrefs(storage: PersistentStorage | null, prefs: AgentUiPrefs): void {
  writeStored(storage, AGENT_UI_STORAGE_KEY, JSON.stringify(prefs))
}
