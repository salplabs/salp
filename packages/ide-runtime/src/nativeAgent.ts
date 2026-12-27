import { Channel } from '@tauri-apps/api/core'
import { sanitizeToolResult } from '@salpland/agent-host/toolBroker'
import type { ToolResultData } from '@salpland/agent-host/toolResults'
import type {
  AgentEvent,
  AgentHostEvent,
  AgentHostLimits,
  AgentHostStatus,
  AgentProviderId,
  AgentSteerRequest,
  AgentTurnRequest
} from '@salpland/agent-host/protocol'
import { nativeInvoke } from './nativeInvoke'

const owners = new Map<string, string>()
/** The native operation of the sign-in in progress, which may take a pasted code. */
let signInSession: string | null = null
const turns = new Map<string, string>()
const inputAnswers = new Map<
  string,
  { requestId: string; sessionId: string; finish(accepted: boolean, error?: Error): void }
>()
const steering = new Map<
  string,
  { sessionId: string; finish(accepted: boolean, error?: Error): void }
>()

export function nativeAgentStatus(): Promise<AgentHostStatus> {
  return nativeInvoke('native_agent_status')
}

export function nativeAgentLimits(): Promise<AgentHostLimits> {
  return nativeInvoke('native_agent_limits')
}

async function operation(
  input: Record<string, unknown>,
  onEvent: (event: AgentEvent) => unknown,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  const sessionId = crypto.randomUUID()
  const events = new Channel<AgentHostEvent>()
  let queue = Promise.resolve()
  let callbackError: unknown
  let finished = false
  const cancel = () => {
    void nativeInvoke('cancel_native_agent', { sessionId }).catch(() => {})
  }
  events.onmessage = event => {
    // Also closes the race where abort reached native before admission.
    if (signal.aborted) {
      cancel()
      return
    }
    if (event.type === 'admitted') return
    if (event.type === 'inputResult') {
      const pending = inputAnswers.get(event.submissionId)
      if (pending?.sessionId === sessionId && pending.requestId === event.requestId)
        pending.finish(event.accepted)
      return
    }
    if (event.type === 'steerResult') {
      const pending = steering.get(event.requestId)
      if (pending?.sessionId === sessionId)
        pending.finish(event.accepted, event.error ? new Error(event.error) : undefined)
      return
    }
    if (event.type === 'toolRequest' || event.type === 'permission' || event.type === 'input')
      owners.set(event.requestId, sessionId)
    if (event.type === 'inputResolved' && owners.get(event.requestId) === sessionId)
      owners.delete(event.requestId)
    if (event.type === 'done') finished = true
    queue = queue
      .then(async () => {
        if (!signal.aborted) await onEvent(event)
      })
      .catch(error => {
        callbackError = error
        cancel()
      })
  }
  if (input.type === 'login') signInSession = sessionId
  const request = input.type === 'turn' ? (input.request as AgentTurnRequest) : null
  const clientTurnId = request?.clientTurnId
  if (clientTurnId) turns.set(clientTurnId, sessionId)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await nativeInvoke('run_native_agent', { sessionId, input: { version: 1, ...input }, events })
    await queue
    if (callbackError) throw callbackError
    if (!finished && !signal.aborted)
      throw new Error('The agent connection ended early. Continue this thread to retry.')
  } finally {
    signal.removeEventListener('abort', cancel)
    if (signInSession === sessionId) signInSession = null
    for (const [id, owner] of owners) if (owner === sessionId) owners.delete(id)
    if (clientTurnId && turns.get(clientTurnId) === sessionId) turns.delete(clientTurnId)
    for (const pending of inputAnswers.values())
      if (pending.sessionId === sessionId)
        pending.finish(false, new Error('This agent question has expired.'))
    for (const pending of steering.values())
      if (pending.sessionId === sessionId) pending.finish(false)
  }
}

export function streamNativeAgentTurn(
  request: AgentTurnRequest,
  onEvent: (event: AgentEvent) => unknown,
  signal: AbortSignal
): Promise<void> {
  return operation({ type: 'turn', request }, onEvent, signal)
}

/** Start the provider of a coming turn. */
export function warmNativeAgent(request: AgentTurnRequest): Promise<void> {
  return operation({ type: 'warm', request }, () => {}, new AbortController().signal)
}

export function signInNativeAgent(
  provider: AgentProviderId,
  onEvent: (event: AgentEvent) => unknown,
  signal: AbortSignal
): Promise<void> {
  return operation({ type: 'login', provider }, onEvent, signal)
}

/** Hands a code from the provider's sign-in page to the sign-in in progress. */
export async function submitNativeSignInCode(code: string): Promise<void> {
  if (!signInSession) throw new Error('This sign-in has ended. Start it again.')
  await nativeInvoke('answer_native_agent', {
    sessionId: signInSession,
    message: { type: 'signInCode', code }
  })
}

async function answer(requestId: string, message: Record<string, unknown>): Promise<void> {
  const sessionId = owners.get(requestId)
  if (!sessionId) throw new Error('This agent request has expired.')
  await nativeInvoke('answer_native_agent', { sessionId, message: { requestId, ...message } })
  owners.delete(requestId)
}

export function completeNativeAgentTool(
  requestId: string,
  ok: boolean,
  output: string,
  images: readonly { mimeType: 'image/png'; data: string }[] = [],
  data?: ToolResultData
): Promise<void> {
  return answer(requestId, { type: 'tool', ...sanitizeToolResult({ ok, output, images, data }) })
}

export function decideNativeAgentPermission(requestId: string, allow: boolean): Promise<void> {
  return answer(requestId, { type: 'permission', allow })
}

export function answerNativeAgentInput(
  requestId: string,
  answers: import('@salpland/agent-host/protocol').AgentInputSubmission
): Promise<void> {
  const sessionId = owners.get(requestId)
  if (!sessionId) return Promise.reject(new Error('This agent question has expired.'))
  if ([...inputAnswers.values()].some(pending => pending.requestId === requestId))
    return Promise.reject(new Error('This answer is already being submitted.'))
  const submissionId = crypto.randomUUID()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => finish(false, new Error('The agent did not acknowledge this answer. Try again.')),
      30_000
    )
    const finish = (accepted: boolean, error?: Error) => {
      if (!inputAnswers.delete(submissionId)) return
      clearTimeout(timer)
      if (accepted) {
        if (owners.get(requestId) === sessionId) owners.delete(requestId)
        resolve()
      } else
        reject(
          error ??
            new Error('The agent did not accept this answer. Check the answer and try again.')
        )
    }
    inputAnswers.set(submissionId, { requestId, sessionId, finish })
    void nativeInvoke('answer_native_agent', {
      sessionId,
      message: { type: 'input', requestId, submissionId, answers }
    }).catch(error => finish(false, error instanceof Error ? error : new Error(String(error))))
  })
}

/** Wait for the provider's acknowledgement, not merely a successful stdin write. */
export function steerNativeAgentTurn(
  request: AgentSteerRequest,
  signal: AbortSignal
): Promise<boolean> {
  const sessionId = turns.get(request.clientTurnId)
  if (!sessionId || signal.aborted) return Promise.resolve(false)
  const requestId = crypto.randomUUID()
  return new Promise<boolean>((resolve, reject) => {
    const cancel = () => finish(false)
    const timer = setTimeout(
      () =>
        finish(false, new Error('The agent did not acknowledge this message. It remains queued.')),
      35_000
    )
    const finish = (accepted: boolean, error?: Error) => {
      if (!steering.delete(requestId)) return
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve(accepted)
    }
    steering.set(requestId, { sessionId, finish })
    signal.addEventListener('abort', cancel, { once: true })
    void nativeInvoke('answer_native_agent', {
      sessionId,
      message: { type: 'steer', requestId, request }
    }).catch(error => finish(false, error instanceof Error ? error : new Error(String(error))))
  })
}
