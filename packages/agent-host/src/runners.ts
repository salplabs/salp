import { errorMessage, type AgentEvent, type AgentTurnRequest } from './protocol'
import { UsageLimitError } from './limits'
import { createAppServerRunner, codexStatus, codexLimits, type CodexRuntime } from './codex'
import {
  createClaudeRunner,
  claudeStatus,
  claudeUsageLimits,
  type ClaudeQuery,
  type ClaudeRuntime
} from './claude'

type RunnerOptions = ClaudeRuntime &
  Omit<CodexRuntime, 'binary'> & {
    query?: ClaudeQuery
    codexBinary?: string
  }

export const providers = {
  claude: { label: 'Claude Code', status: claudeStatus, limits: claudeUsageLimits },
  codex: { label: 'Codex', status: codexStatus, limits: codexLimits }
}

export function createAgentRunner(options: RunnerOptions) {
  const runners = {
    claude: options.query ? createClaudeRunner(options.query, options) : null,
    codex: options.codexBinary
      ? createAppServerRunner({ ...options, binary: options.codexBinary })
      : null
  }
  async function run(
    request: AgentTurnRequest,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal
  ) {
    if (signal.aborted) return
    const turnId = crypto.randomUUID()
    const send = (event: AgentEvent) => {
      if (signal.aborted) return
      if (!('id' in event)) return emit(event)
      const parent =
        event.type === 'tool' && event.parentId ? { parentId: `${turnId}:${event.parentId}` } : {}
      emit({ ...event, id: `${turnId}:${event.id}`, ...parent })
    }
    try {
      const runner = runners[request.provider]
      if (!runner) {
        const { label } = providers[request.provider]
        throw new Error(`${label} is not installed. Install ${label}, then try again.`)
      }
      const suggestion = await runner(request, send, signal)
      if (signal.aborted) return
      emit({ type: 'done' })
      if (!suggestion) return
      const text = await suggestion()
      if (text && !signal.aborted) emit({ type: 'suggestion', text })
    } catch (error) {
      if (signal.aborted) {
        emit({ type: 'done' })
        return
      }
      emit({
        type: 'error',
        message: errorMessage(error),
        ...(error instanceof UsageLimitError ? { limit: { resetsAt: error.resetsAt } } : {})
      })
      emit({ type: 'done' })
    }
  }
  return Object.assign(run, {
    /** Start a provider before its message; a failure shows when the message is sent. */
    prewarm: async (request: AgentTurnRequest) => {
      await runners[request.provider]?.prewarm(request).catch(() => {})
    }
  })
}
