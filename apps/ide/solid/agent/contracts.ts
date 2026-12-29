import type { GitTextureDiff } from '@salpland/ide-runtime/protocol'
import type {
  AgentEffort,
  AgentEvent,
  AgentHostLimits,
  AgentProviderId,
  AgentProviderStatus
} from '@salpland/agent-host/protocol'
import type { ToolResultImage } from '@salpland/agent-host/toolResults'
import type {
  AgentContextUse,
  AgentMessageContext,
  AgentThreadMode
} from '../../app/workbench/agent/threads'
import type { ThreadStatus } from '../../app/workbench/agent/threadStatus'
import type { OutcomePart, ToolActivity } from '../../app/workbench/agent/outcomes'
import type { ThreadMenuItem } from '../../app/workbench/agent/threadMenu'
import type { ProjectSkill } from '../../app/workbench/agent/projectGuides'
import type { LiveModel } from '../editor/nativePane'

export type AgentSettings = {
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  models: Array<{ value: string; label: string }>
  efforts: AgentEffort[]
}
export type AgentReviewFile = {
  path: string
  action: 'created' | 'edited' | 'deleted'
  concept: string
  added: number
  removed: number
  /** Why it could not be kept. */
  error: string | null
  text: { before: string; after: string } | null
  texture: GitTextureDiff | null
  beforeSize: string
  afterSize: string
}
export type AgentReview = {
  id: string
  title: string
  groups: Array<{ id: string; title: string; kind: string; files: AgentReviewFile[] }>
  verification: {
    label: string
    detail: string
  }
  verificationRunning: boolean
  issues: string[]
}
/** A thread's running turn, with what waits for the user. */
export type AgentRun = {
  startedAt: number
  approval: Extract<AgentEvent, { type: 'permission' }> | null
  approvals: number
  question: Extract<AgentEvent, { type: 'input' }> | null
  /** Answers typed so far for `question`, shared by every view of it. */
  questionAnswers: Record<string, string>
}
export type AgentMessageView = {
  id: string
  role: 'user' | 'assistant'
  parts: OutcomePart[]
  /** How long a finished reply took. */
  elapsed: number | null
}
export type AgentThreadView = {
  id: string
  title: string
  status: ThreadStatus | null
  run: AgentRun | null
  mode: AgentThreadMode
  /** The thread that started it. */
  parent: { id: string; title: string } | null
  /** A side chat asks about its parent and changes nothing. */
  side: boolean
  /** The conversation behind ⌘I. */
  desk: boolean
  /** Holds what the threads below it made. */
  job: boolean
  /** Its changes go into this thread's draft instead of the project. */
  over: { id: string; title: string } | null
  /** One of several versions of the same work: its letter, what was picked from it and its picture. */
  take: { letter: string; picked: string[]; image: ToolResultImage | null } | null
  archived: boolean
  updatedAt: number
  /** Why it rests, such as "Starts 02:00"; null while it does not. */
  rest: string | null
  /** Its work has not begun. */
  waiting: boolean
  context: AgentContextUse | null
  /** Goes on by itself then. */
  resumeAt: number | null
  suggestion: string | null
  settings: AgentSettings
  /** Has messages. Unlike reading those, this does not prepare them for display. */
  started: boolean
  messages: AgentMessageView[]
  draft: string
  mentions: string[]
  queue: Array<{ id: string; text: string; context: AgentMessageContext }>
  review: AgentReview | null
  /** Changes are being kept or rejected. */
  reviewing: boolean
  /** Its changes were just kept. */
  kept: boolean
  visible: boolean
  canSteer: boolean
  steering: boolean
}
export type AgentSnapshot = {
  owner: number
  canEdit: boolean
  native: boolean
  /** The thread whose changes builds use. */
  testing: string | null
  activeId: string | null
  deskId: string | null
  /** The thread ⌘I shows instead of the Desk. */
  panelId: string | null
  summon: number
  defaults: AgentSettings
  newDraft: string
  newMentions: string[]
  threads: AgentThreadView[]
  providers: AgentProviderStatus[]
  hostError: string | null
  signingIn: AgentProviderId | null
  /** Why the last sign-in failed, or why the provider refused a pasted code. */
  signInError: string
  /** The page that finishes the sign-in in progress. */
  signInUrl: string | null
  /** Whether the sign-in page may end with a code to paste here. */
  signInAcceptsCode: boolean
  includeActiveFile: boolean
  activeFileName: string | null
  selection: string | null
  webSearch: boolean
  /** How much of the agents' work shows. */
  activity: ToolActivity
  /** Plan usage of each provider. */
  limits: AgentHostLimits
  reviewLoading: boolean
  reviewError: string | null
  icons: Record<string, { icon: string; color?: string }>
}
export type AgentAction =
  | {
      type: 'attachFiles'
      thread: string | null
      files: import('../../app/utils/openedFiles').OpenedFile[]
    }
  | { type: 'draft'; thread: string | null; value: string }
  | { type: 'mentions'; thread: string | null; paths: string[] }
  | { type: 'send'; thread: string; text: string; /** Into the running turn. */ now?: boolean }
  | {
      type:
        | 'retry'
        | 'suggestion'
        | 'openThread'
        | 'stop'
        | 'test'
        | 'wake'
        | 'resume'
        | 'takesDone'
      thread: string
    }
  | { type: 'mode'; thread: string; value: AgentThreadMode }
  /** Continue in a copy, up to the reply with this message. */
  | { type: 'fork'; thread: string; message?: string }
  /** Ask beside the thread; `draft` waits in the composer. */
  | { type: 'side'; thread: string; question?: string; draft?: string }
  | { type: 'snooze'; thread: string; until: number | null }
  /** An item of `threadMenu`. */
  | { type: 'threadMenu'; thread: string; item: string }
  | { type: 'activity'; value: ToolActivity }
  /** Return to before a message, optionally with the files as they were. */
  | { type: 'rewind'; thread: string; message: string; files: boolean }
  | { type: 'summon'; text: string }
  /** Show a thread in the ⌘I panel; without one, the Desk. */
  | { type: 'panel'; thread: string | null }
  /** Put a take's files, or these of them, into its job. */
  | { type: 'useTake'; thread: string; paths?: string[] }
  | {
      type:
        | 'openDesk'
        | 'clearDesk'
        | 'newThread'
        | 'refresh'
        | 'openSourceControl'
        | 'cancelSignIn'
        | 'retryStorage'
        | 'captureSelection'
        | 'clearSelection'
        | 'toggleActiveFile'
        | 'toggleWebSearch'
        | 'refreshLimits'
    }
  | { type: 'openFile'; path: string }
  | { type: 'openReview'; thread: string; path: string }
  | { type: 'provider'; thread: string | null; value: AgentProviderId }
  | { type: 'model'; thread: string | null; value: string }
  | { type: 'effort'; thread: string | null; value: AgentEffort }
  | { type: 'sendQueuedNow'; thread: string; id: string }
  | { type: 'signIn'; provider: AgentProviderId }
  | { type: 'signInCode'; code: string }
  | { type: 'openSignInPage' }
  | {
      type: 'permission'
      thread: string
      request: string
      allow: boolean
      /** Also run this thread's later commands without asking. */
      always?: boolean
    }
  | { type: 'skipQuestion'; thread: string; request: string }
  | {
      type: 'answer' | 'questionDraft'
      thread: string
      request: string
      answers: Record<string, string>
    }
  /** With `edit`, it goes back into the composer. */
  | { type: 'unqueue'; thread: string; index: number; text: string; edit?: boolean }
  | {
      type: 'review'
      changeset: string
      decision: 'keep' | 'reject' | 'recheck'
      paths?: string[]
      /** Settles a conflict. */
      prefer?: 'draft' | 'project'
    }
export type AgentCommands = {
  dispatch(owner: number, action: AgentAction): Promise<void>
  showPane(owner: number, thread: string): () => void
  listFiles(owner: number, signal: AbortSignal): Promise<string[]>
  listSkills(owner: number): Promise<ProjectSkill[]>
  threadMenu(owner: number, thread: string): ThreadMenuItem[][]
  requestIcon(owner: number, path: string): void
  /** Null for files that are not attachments. */
  readAttachment(owner: number, path: string): Promise<Uint8Array | null>
}
export type AgentServices = LiveModel<AgentSnapshot, AgentCommands>
export type AgentPaneModel = LiveModel<{ agent: AgentSnapshot; threadId: string }, AgentCommands>
export type AgentReviewPaneModel = LiveModel<
  { agent: AgentSnapshot; threadId: string; file: string },
  AgentCommands
>
