import type { McpProtocolState } from './mcp'

import {
  availableTools,
  capabilityReport,
  parseProjectCapabilities,
  toolAvailability,
  unavailableToolResult,
  type AgentProjectCapabilities
} from './capabilities'
import { createAgentRunner, providers as programs } from './runners'
import type { ClaudeQuery, ClaudeSession } from './claude'
import type { ToolSession } from './toolSession'
import { createWarmSessions } from './warmSessions'
import type { ToolResultData } from './toolResults'
import { createSteeringBroker } from './steering'
import { createPermissionBroker } from './permissions'
import { createToolBroker, type ToolResult } from './toolBroker'
import { createQuestionBroker, parseAskUser, QUESTION_TIMEOUT_MS } from './questions'
import type { AgentEvent, AgentHostLimits, AgentHostStatus, AgentProviderStatus } from './protocol'
import { AGENT_PROVIDERS, errorMessage } from './protocol'
import { IDE_TOOLS, type IdeToolSpec } from './tools'
import { providerBinary, providerBinaryOrNull } from './binaries'
import type { CodexSession } from './codex'

export function createAgentHost() {
  const permissions = createPermissionBroker()
  const steering = createSteeringBroker()
  const tools = createToolBroker()
  const inputs = createQuestionBroker()
  type LiveToolSession = {
    /** Calls are answered only while a turn runs. */
    turn: { emit: (event: AgentEvent) => void; signal: AbortSignal } | null
    mcp: McpProtocolState
    record: (callId: string, data: ToolResultData) => void
    capabilities?: AgentProjectCapabilities
    tools: readonly IdeToolSpec[]
  }
  const toolSessions = new Map<string, LiveToolSession>()

  const warm = {
    claude: createWarmSessions<ClaudeSession>(),
    codex: createWarmSessions<CodexSession>()
  }

  function openToolSession(offered?: AgentProjectCapabilities, desk = false): ToolSession {
    const token = crypto.randomUUID()
    const snapshot = (value?: AgentProjectCapabilities) => {
      const capabilities = parseProjectCapabilities(value)
      if (value !== undefined && !capabilities)
        throw new Error('Invalid project capability snapshot.')
      return capabilities
    }
    const capabilities = snapshot(offered)
    const results = new Map<string, ToolResultData>()
    const live: LiveToolSession = {
      turn: null,
      mcp: {},
      record: (callId, data) => void results.set(callId, data),
      capabilities,
      tools: availableTools(capabilities, desk)
    }
    toolSessions.set(token, live)
    return {
      token,
      begin({ emit, signal, capabilities }) {
        live.capabilities = snapshot(capabilities)
        const control = new AbortController()
        const cancel = () => control.abort()
        if (signal.aborted) cancel()
        else signal.addEventListener('abort', cancel, { once: true })
        const turn = { emit, signal: control.signal }
        live.turn = turn
        return () => {
          cancel()
          signal.removeEventListener('abort', cancel)
          results.clear()
          if (live.turn === turn) live.turn = null
        }
      },
      resultOf: callId => results.get(callId),
      close: () => void toolSessions.delete(token)
    }
  }

  return {
    steerAgentTurn: steering.steer,
    decideAgentPermission: (id: string, allow: boolean) => permissions.decide(id, allow),
    completeAgentInput: (id: string, answers: unknown) => inputs.complete(id, answers),
    completeAgentTool: (id: string, result: ToolResult) => tools.complete(id, result),
    getToolSession: (token: string) => toolSessions.get(token) ?? null,
    async callSessionTool(
      token: string,
      name: string,
      input: Record<string, unknown>
    ): Promise<ToolResult> {
      const session = toolSessions.get(token)
      const spec = IDE_TOOLS.find(tool => tool.name === name)
      const turn = session?.turn
      if (!session || !turn || turn.signal.aborted || !spec)
        return Promise.resolve({ ok: false, output: 'This tool session is no longer available.' })
      const availability = toolAvailability(spec, session.capabilities, input)
      if (
        !session.tools.some(tool => tool.name === name) ||
        (session.capabilities && availability.state !== 'ready')
      )
        return Promise.resolve(unavailableToolResult(name, availability))
      if (name === 'GetCapabilities')
        return Promise.resolve({
          ok: true,
          output: JSON.stringify(capabilityReport(session.capabilities))
        })
      if (name === 'AskUser') {
        const question = parseAskUser(input)
        if (!question)
          return {
            ok: false,
            output: 'AskUser needs a non-empty question and optional distinct labeled choices.'
          }
        const result = await inputs.request([question], turn.emit, turn.signal)
        return {
          ok: result.status === 'answered' || result.status === 'skipped',
          output: JSON.stringify({
            version: 1,
            ...result,
            ...(result.status !== 'answered'
              ? { message: 'No answer was provided. Do not infer a choice or approval.' }
              : {})
          })
        }
      }
      const requestId = crypto.randomUUID()
      const result = tools.wait(
        requestId,
        turn.signal,
        name === 'ReadAgents' ? QUESTION_TIMEOUT_MS : undefined
      )
      if (!turn.signal.aborted) turn.emit({ type: 'toolRequest', requestId, name, input })
      return result
    },
    /** Stop the providers that wait for a next message. */
    close() {
      warm.claude.closeAll()
      warm.codex.closeAll()
    },
    async createHostRunner(mcpOrigin: string) {
      const { getSessionInfo, query } = await import('@anthropic-ai/claude-agent-sdk')
      const claudeBinary = providerBinaryOrNull('claude')
      return createAgentRunner({
        permissions,
        steering,
        requestInput: async (questions, emit, signal) => {
          const result = await inputs.request(questions, emit, signal)
          return result.status === 'answered' ? result.answers : {}
        },
        mcpOrigin,
        openToolSession,
        warm,
        query: claudeBinary ? (query as unknown as ClaudeQuery) : undefined,
        claudeSessionExists: async id => !!(await getSessionInfo(id)),
        claudeBinary,
        codexBinary: providerBinaryOrNull('codex')
      })
    }
  }
}

export async function agentHostStatus(): Promise<AgentHostStatus> {
  const providers = await Promise.all(
    AGENT_PROVIDERS.map(async (id): Promise<AgentProviderStatus> => {
      try {
        return await programs[id].status(providerBinary(id))
      } catch (error) {
        return {
          id,
          label: programs[id].label,
          available: false,
          detail: errorMessage(error)
        }
      }
    })
  )
  return { providers }
}

/** Plan usage of each signed-in provider. Usage is extra: a provider that fails is left out. */
export async function agentHostLimits(): Promise<AgentHostLimits> {
  const limits: AgentHostLimits = {}
  await Promise.all(
    AGENT_PROVIDERS.map(async id => {
      try {
        const binary = providerBinary(id)
        limits[id] = await programs[id].limits(binary)
      } catch {
        // Not installed, not signed in, or too old to say.
      }
    })
  )
  return limits
}
