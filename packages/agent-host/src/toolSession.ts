import type { AgentProjectCapabilities } from './capabilities'
import type { AgentEvent } from './protocol'
import type { ToolResultData } from './toolResults'

export type ProviderRuntime = {
  permissions: import('./permissions').PermissionBroker
  steering?: import('./steering').SteeringBroker
  mcpOrigin?: string | null
  openToolSession?: (capabilities?: AgentProjectCapabilities, desk?: boolean) => ToolSession
}

export type ToolTurn = {
  emit: (event: AgentEvent) => void
  signal: AbortSignal
  capabilities?: AgentProjectCapabilities
}

/** The Salp tools of one provider process. */
export type ToolSession = {
  token: string
  /** Answer calls for this turn until the returned function ends it. */
  begin: (turn: ToolTurn) => () => void
  /** What a finished call reported beside its text; the model never sees it. */
  resultOf: (callId: string) => ToolResultData | undefined
  close: () => void
}

/** Finished tool rows carry what the tool reported beside its text. */
export function withToolResults(emit: (event: AgentEvent) => void, tools: ToolSession | null) {
  return (event: AgentEvent) => {
    if (event.type !== 'tool' || event.status === 'running' || event.data) return emit(event)
    const data = tools?.resultOf(event.id)
    emit(data ? { ...event, data } : event)
  }
}
