import type { ToolResultData, ToolResultImage } from './toolResults'

import { parseProjectCapabilities, type AgentProjectCapabilities } from './projectCapabilities'

/** Wire types shared by the Agent sidebar and the local Claude Code / Codex host. */

export const AGENT_PROVIDERS = ['claude', 'codex'] as const
export type AgentProviderId = (typeof AGENT_PROVIDERS)[number]
/** `ask` before commands, let a reviewer decide (`auto`), or `full` access. */
export type AgentAccess = 'ask' | 'auto' | 'full'
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type AgentEffort = (typeof AGENT_EFFORTS)[number]

export const AGENT_ACCESS: readonly AgentAccess[] = ['ask', 'auto', 'full']
export const PROVIDER_LABELS: Record<AgentProviderId, string> = {
  claude: 'Claude Code',
  codex: 'Codex'
}

export function isProvider(value: unknown): value is AgentProviderId {
  return AGENT_PROVIDERS.some(id => value === id)
}

export function isEffort(value: unknown): value is AgentEffort {
  return AGENT_EFFORTS.some(effort => value === effort)
}

/** The file an edit is being written to, its lines so far and the last of them. */
export type AgentWriting = { path: string | null; lines: number; tail: string }

/** One allowance of the user's plan, e.g. the five-hour session or the week. */
export type AgentLimitWindow = {
  id: string
  label: string
  /** 0 to 100. */
  usedPercent: number
  /** When it starts over, in epoch milliseconds. */
  resetsAt: number | null
}

/** Plan usage by window; empty when the account has no plan limits. */
export type AgentLimits = { windows: AgentLimitWindow[]; checkedAt: number }

export type AgentEvent =
  | { type: 'session'; providerSessionId: string }
  | { type: 'status'; text: string }
  | { type: 'text'; id: string; text: string; mode: 'append' | 'replace' }
  | { type: 'thinking'; id: string; text: string; mode?: 'append' }
  | {
      type: 'tool'
      id: string
      name: string
      summary: string
      output?: string
      data?: ToolResultData
      images?: ToolResultImage[]
      /** The edit as the model writes it, while it is still being written. */
      writing?: AgentWriting
      status: 'running' | 'done' | 'error'
      /** The subagent's tool call this step belongs to. */
      parentId?: string
    }
  | { type: 'toolRequest'; requestId: string; name: string; input: Record<string, unknown> }
  | { type: 'permission'; requestId: string; tool: string; summary: string }
  | { type: 'input'; requestId: string; questions: AgentQuestion[] }
  | { type: 'inputResolved'; requestId: string; status: AgentInputResult['status'] }
  /** How full the conversation is; a null value is not known yet or unchanged. */
  | { type: 'context'; tokens: number | null; window: number | null }
  /** Plan usage reported during a turn; windows it leaves out are unchanged. */
  | { type: 'limits'; windows: AgentLimitWindow[] }
  /** What the user may say next; it follows `done`. */
  | { type: 'suggestion'; text: string }
  | { type: 'capabilities'; steering: boolean }
  /**
   * The page that finishes a provider sign-in; `opened` when the provider already opened it,
   * `acceptsCode` when that page may end with a code to paste back.
   */
  | { type: 'signIn'; url: string; opened: boolean; acceptsCode: boolean }
  | { type: 'done' }
  | {
      type: 'error'
      message: string
      /** The plan's limit stopped the turn; `resetsAt` is when it can continue, if known. */
      limit?: { resetsAt: number | null }
    }

export type AgentInputAnswers = Record<string, { answers: string[] }>
export type AgentInputSubmission = AgentInputAnswers | { status: 'skipped' | 'cancelled' }
export type AgentInputResult = { requestId: string } & (
  | { status: 'answered'; answers: AgentInputAnswers }
  | { status: 'skipped' | 'cancelled' | 'expired' }
)

export type AgentQuestion = {
  id: string
  question: string
  options: { label: string; description: string }[]
  secret: boolean
}

export type AgentTurnRequest = {
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  /** Exactly what the user typed. */
  prompt: string
  /** Facts about this turn (open file, selection, recap), sent beside the prompt. */
  context: string | null
  cwd: string | null
  resumeSessionId: string | null
  /** Continue a copy of `resumeSessionId`, which itself stays as it is. */
  fork?: boolean
  clientSessionId: string | null
  /** Correlates steering with this exact operation, independently of the persisted thread. */
  clientTurnId?: string | null
  access: AgentAccess
  webSearch: boolean
  /** Ask Claude Code to predict the next message, which costs a small model request. */
  suggestions?: boolean
  /** The turn belongs to the Desk, which hands work to threads and changes nothing itself. */
  desk?: boolean
  capabilities?: AgentProjectCapabilities
}

export type AgentSteerRequest = {
  clientTurnId: string
  messageId: string
  prompt: string
  context: string | null
}

/** Private native transport acknowledgements; never transcript rows. */
export type AgentHostEvent =
  | AgentEvent
  | { type: 'admitted' }
  | { type: 'inputResult'; requestId: string; submissionId: string; accepted: boolean }
  | { type: 'steerResult'; requestId: string; accepted: boolean; error?: string }

export type AgentProviderStatus = {
  id: AgentProviderId
  label: string
  available: boolean
  detail: string | null
  authenticated?: boolean
  models?: {
    id: string
    label: string
    description: string
    efforts: string[]
    defaultEffort: string
  }[]
}

export type AgentHostStatus = {
  providers: AgentProviderStatus[]
}

/** Plan usage per signed-in provider; one that could not say is left out. */
export type AgentHostLimits = Partial<Record<AgentProviderId, AgentLimits>>

const MAX_PROMPT = 200_000
const MAX_CONTEXT = 60_000
const MAX_MODEL = 128

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' && error.trim() ? error : 'The agent stopped unexpectedly.'
}

function asString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return null
  return trimmed
}

/** Accept only a complete turn payload. Provider auth is the CLI login, never an API key. */
export function parseTurnRequest(value: unknown): AgentTurnRequest | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  const { provider, effort } = body
  const model = asString(body.model, MAX_MODEL)
  const prompt = asString(body.prompt, MAX_PROMPT)
  if (!isProvider(provider) || !isEffort(effort) || !model || !prompt) return null
  const cwd = body.cwd === null || body.cwd === undefined ? null : asString(body.cwd, 1024)
  if (body.cwd != null && !cwd) return null
  const context =
    typeof body.context === 'string' && body.context.trim()
      ? body.context.slice(0, MAX_CONTEXT)
      : null
  const session = (key: string) => {
    if (body[key] == null || body[key] === '') return null
    return asString(body[key], 128)
  }
  if (body.resumeSessionId != null && body.resumeSessionId !== '' && !session('resumeSessionId'))
    return null
  if (body.clientSessionId != null && body.clientSessionId !== '' && !session('clientSessionId'))
    return null
  if (body.clientTurnId != null && body.clientTurnId !== '' && !session('clientTurnId')) return null
  const capabilities =
    body.capabilities === undefined ? undefined : parseProjectCapabilities(body.capabilities)
  if (body.capabilities !== undefined && !capabilities) return null
  return {
    ...(capabilities ? { capabilities } : {}),
    provider,
    model,
    effort,
    prompt,
    context,
    cwd,
    resumeSessionId: session('resumeSessionId'),
    clientSessionId: session('clientSessionId'),
    clientTurnId: session('clientTurnId'),
    ...(body.fork === true && session('resumeSessionId') ? { fork: true } : {}),
    access: AGENT_ACCESS.find(value => value === body.access) ?? 'ask',
    webSearch: body.webSearch === true,
    ...(body.suggestions === true ? { suggestions: true } : {}),
    ...(body.desk === true ? { desk: true } : {})
  }
}

/** A pasted sign-in code: one short line, never forwarded as anything but provider input. */
export function parseSignInCode(value: unknown): string | null {
  const code = asString(value, 512)
  return code && !/[\s]/.test(code) ? code : null
}

/** Steering cannot alter provider, project scope, permissions, or model configuration. */
export function parseSteerRequest(value: unknown): AgentSteerRequest | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  const clientTurnId = asString(body.clientTurnId, 128)
  const messageId = asString(body.messageId, 128)
  const prompt = asString(body.prompt, MAX_PROMPT)
  if (!clientTurnId || !messageId || !prompt) return null
  if (body.context != null && typeof body.context !== 'string') return null
  return {
    clientTurnId,
    messageId,
    prompt,
    context: typeof body.context === 'string' ? body.context.slice(0, MAX_CONTEXT) : null
  }
}
