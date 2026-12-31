import { sanitizeToolResult } from '@salplabs/agent-host/toolBroker'
import type { ToolResultData } from '@salplabs/agent-host/toolResults'
import type {
  AgentEvent,
  AgentHostLimits,
  AgentHostStatus,
  AgentInputSubmission,
  AgentProviderId,
  AgentSteerRequest,
  AgentTurnRequest
} from '@salplabs/agent-host/protocol'
import { detectRuntimeKind } from '@salplabs/ide-runtime/browser/hub'
import { openExternalUri } from '@salplabs/ide-runtime/browser/shell'
import { readNdjson } from './ndjson'
import { LOCAL_HOST_UNAVAILABLE } from './hostAccess'

const nativeHost = () => detectRuntimeKind() === 'tauri'

let clientToken = ''

function clientHeaders() {
  return { 'content-type': 'application/json', 'x-salp-agent-client': clientToken }
}

export async function fetchAgentStatus(signal?: AbortSignal): Promise<AgentHostStatus> {
  if (nativeHost()) return (await import('@salplabs/ide-runtime/agent')).nativeAgentStatus()
  const response = await fetch('/api/agent/status', {
    signal,
    headers: { accept: 'application/json' }
  })
  if (!response.ok) throw new Error(LOCAL_HOST_UNAVAILABLE)
  const body: unknown = await response.json()
  if (!body || typeof body !== 'object' || !Array.isArray((body as AgentHostStatus).providers)) {
    throw new Error('Agent host returned an unreadable status.')
  }
  const token = (body as { clientToken?: unknown }).clientToken
  clientToken = typeof token === 'string' ? token : ''
  return body as AgentHostStatus
}

/** Plan usage per provider. It starts the providers, so ask for it beside the user's work. */
export async function fetchAgentLimits(): Promise<AgentHostLimits> {
  if (nativeHost()) return (await import('@salplabs/ide-runtime/agent')).nativeAgentLimits()
  const response = await fetch('/api/agent/limits', { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(LOCAL_HOST_UNAVAILABLE)
  return (await response.json()) as AgentHostLimits
}

export async function streamAgentTurn(
  request: AgentTurnRequest,
  onEvent: (event: AgentEvent) => unknown,
  signal: AbortSignal
): Promise<void> {
  if (nativeHost())
    return (await import('@salplabs/ide-runtime/agent')).streamNativeAgentTurn(
      request,
      onEvent,
      signal
    )
  const post = () =>
    fetch('/api/agent/turn', {
      method: 'POST',
      headers: { ...clientHeaders(), accept: 'application/x-ndjson' },
      body: JSON.stringify(request),
      signal
    })
  let response = await post()
  // A local host restart rotates its in-memory token. A rejected request has
  // not started a provider, so refreshing and retrying it once is safe.
  if (response.status === 401 && !signal.aborted) {
    await response.body?.cancel()
    await fetchAgentStatus(signal)
    response = await post()
  }
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '')
    let message = `Agent host returned ${response.status}. Check the local host connection.`
    try {
      const body = JSON.parse(text) as { statusMessage?: unknown; message?: unknown }
      const detail = body.statusMessage ?? body.message
      if (typeof detail === 'string') message = detail
    } catch {
      // A proxy's HTML/error body is not conversation content.
    }
    throw new Error(message)
  }
  let finished = false
  await readNdjson(response.body, async event => {
    if (event.type === 'done') finished = true
    await onEvent(event)
  })
  if (!finished && !signal.aborted)
    throw new Error('The agent connection ended early. Retry to continue this thread.')
}

/** Start the provider of a coming turn. Without it the turn starts one itself. */
export async function warmAgent(request: AgentTurnRequest): Promise<void> {
  if (nativeHost()) return (await import('@salplabs/ide-runtime/agent')).warmNativeAgent(request)
  await fetch('/api/agent/warm', {
    method: 'POST',
    headers: clientHeaders(),
    body: JSON.stringify(request)
  })
}

type AgentToolImage = { mimeType: 'image/png'; data: string }

export async function submitAgentTool(
  requestId: string,
  ok: boolean,
  output: string,
  images: readonly AgentToolImage[] = [],
  data?: ToolResultData
): Promise<void> {
  const result = sanitizeToolResult({ ok, output, images, data })
  if (nativeHost())
    return (await import('@salplabs/ide-runtime/agent')).completeNativeAgentTool(
      requestId,
      result.ok,
      result.output,
      result.images,
      result.data
    )
  const response = await fetch('/api/agent/tool', {
    method: 'POST',
    headers: clientHeaders(),
    body: JSON.stringify({ requestId, ...result })
  })
  if (!response.ok || !(await response.json()).ok)
    throw new Error('The agent no longer accepts this tool result.')
}

export async function decideAgentPermission(requestId: string, allow: boolean): Promise<void> {
  if (nativeHost())
    return (await import('@salplabs/ide-runtime/agent')).decideNativeAgentPermission(
      requestId,
      allow
    )
  const response = await fetch('/api/agent/permission', {
    method: 'POST',
    headers: clientHeaders(),
    body: JSON.stringify({ requestId, allow })
  })
  if (!response.ok || !(await response.json()).ok)
    throw new Error('The command approval expired. Retry the turn.')
}

export async function signInAgent(
  provider: AgentProviderId,
  onEvent: (event: AgentEvent) => unknown,
  signal: AbortSignal
): Promise<void> {
  if (!nativeHost())
    throw new Error('Sign in with the provider CLI on this server, then check the connection.')
  return (await import('@salplabs/ide-runtime/agent')).signInNativeAgent(provider, onEvent, signal)
}

export async function submitSignInCode(code: string): Promise<void> {
  if (!nativeHost()) throw new Error('Sign in with the provider CLI on this server.')
  return (await import('@salplabs/ide-runtime/agent')).submitNativeSignInCode(code)
}

/** Opens a provider's sign-in page in the system browser. */
export async function openSignInPage(url: string): Promise<void> {
  await openExternalUri(url)
}

export async function answerAgentInput(
  requestId: string,
  answers: AgentInputSubmission
): Promise<void> {
  if (nativeHost())
    return (await import('@salplabs/ide-runtime/agent')).answerNativeAgentInput(requestId, answers)
  const response = await fetch('/api/agent/input', {
    method: 'POST',
    headers: clientHeaders(),
    body: JSON.stringify({ requestId, answers })
  })
  if (!response.ok || !(await response.json()).ok)
    throw new Error('The agent question has expired.')
}

/** A false acknowledgement leaves the prompt queued; no second provider is started. */
export async function steerAgentTurn(
  request: AgentSteerRequest,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return false
  if (nativeHost())
    return (await import('@salplabs/ide-runtime/agent')).steerNativeAgentTurn(request, signal)
  const response = await fetch('/api/agent/steer', {
    method: 'POST',
    headers: clientHeaders(),
    body: JSON.stringify(request),
    signal
  })
  if (!response.ok)
    throw new Error('The agent could not accept this message now. It remains queued.')
  return (await response.json()).accepted === true
}
