import { availableTools, type AgentProjectCapabilities } from './capabilities'
import type { Options as ClaudeOptions, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { QUESTION_TRANSPORT_TIMEOUT_MS } from './questions'

import type { AgentAccess, AgentEffort, AgentEvent, AgentTurnRequest } from './protocol'
import { errorMessage } from './protocol'
import { UsageLimitError } from './limits'
import {
  DESK_INSTRUCTIONS,
  messageContext,
  SALP_INSTRUCTIONS,
  SUBAGENT_INSTRUCTIONS
} from './instructions'
import { createClaudeMapper, summarizeToolInput } from './claudeMapper'
import { createAppServerRunner, type WarmCodex } from './codex'
import type { PermissionBroker } from './permissions'
import { claudeEnvironment } from './process'
import { resolveAgentCwd } from './sandbox'
import type { ToolResultData } from './toolResults'
import { sessionKey, type createWarmSessions } from './warmSessions'

const SHELL_TOOLS = ['Bash', 'PowerShell']
/** Claude Code's own tools that Salp replaces, or that need a session outliving the turn. */
const REPLACED_TOOLS = [
  // They would miss the draft.
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'EnterWorktree',
  'ExitWorktree',
  // AskUser and threads do these in the sidebar.
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'Monitor'
]

const PERMISSION_MODES = {
  ask: 'default',
  auto: 'auto',
  full: 'bypassPermissions'
} as const satisfies Record<AgentAccess, ClaudeOptions['permissionMode']>

export type ClaudeQuery = (input: {
  prompt: AsyncIterable<SDKUserMessage>
  options?: Record<string, unknown>
}) => AsyncIterable<unknown> & { close?: () => void }

type ToolTurn = {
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

type RunnerOptions = {
  permissions: PermissionBroker
  steering?: import('./steering').SteeringBroker
  query?: ClaudeQuery
  codexBinary?: string
  requestInput?: import('./codex').CodexRuntime['requestInput']
  claudeBinary?: string
  mcpOrigin?: string | null
  openToolSession?: (capabilities?: AgentProjectCapabilities, desk?: boolean) => ToolSession
  /** Processes kept between turns; without it each turn has its own. */
  warm?: { claude: WarmClaude; codex: WarmCodex }
  /** Whether Claude Code still has this session. */
  claudeSessionExists?: (id: string) => Promise<boolean>
}

function claudeEffort(effort: AgentEffort): Exclude<AgentEffort, 'minimal'> {
  return effort === 'minimal' ? 'low' : effort
}

/** Finished tool rows carry what the tool reported beside its text. */
export function withToolResults(emit: (event: AgentEvent) => void, tools: ToolSession | null) {
  return (event: AgentEvent) => {
    const data =
      event.type === 'tool' && event.status !== 'running' && !event.data
        ? tools?.resultOf(event.id)
        : undefined
    emit(data ? ({ ...event, data } as AgentEvent) : event)
  }
}

function mcpUrl(origin: string): string {
  return `${origin.replace(/\/$/, '')}/api/agent/mcp`
}

type UserMessage = { prompt: string; context: string | null }

/** What the user sends to one process: a prompt per turn, and messages while it runs. */
function userMessages() {
  const queue: UserMessage[] = []
  let ended = false
  let wake = () => {}
  const toSdk = ({ prompt, context }: UserMessage): SDKUserMessage => {
    const beside = messageContext(context)
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [prompt, ...(beside ? [beside] : [])].map(text => ({ type: 'text', text }))
      },
      parent_tool_use_id: null,
      // Read between two steps, without cutting off the current one.
      priority: 'next'
    }
  }
  return {
    stream: (async function* () {
      while (true) {
        const next = queue.shift()
        if (next) yield toSdk(next)
        else if (ended) return
        else await new Promise<void>(resolve => (wake = resolve))
      }
    })(),
    /** False once the reply is complete. */
    push(message: UserMessage) {
      if (ended) return false
      queue.push(message)
      wake()
      return true
    },
    end() {
      ended = true
      wake()
    }
  }
}

export type ClaudeSession = {
  messages: ReturnType<typeof userMessages>
  stream: AsyncIterator<unknown>
  /** A read that nobody has used yet: what follows a reply may only come with the next one. */
  ahead: Promise<IteratorResult<unknown>> | null
  /** Stop waiting for a suggestion. */
  endSuggestion: (() => void) | null
  tools: ToolSession | null
  /** Who asks and hears about permissions; null between turns. */
  turn: ToolTurn | null
  close: () => void
}
type WarmClaude = ReturnType<typeof createWarmSessions<ClaudeSession>>

const SUGGESTION_TIMEOUT_MS = 15_000

/** Claude Code predicts the next message after its reply. The next turn may begin before that. */
async function suggestionOf(session: ClaudeSession, signal: AbortSignal): Promise<string | null> {
  if (session.turn || signal.aborted) return null
  let end = () => {}
  const ended = new Promise<null>(resolve => (end = () => resolve(null)))
  session.endSuggestion = end
  const timer = setTimeout(end, SUGGESTION_TIMEOUT_MS)
  signal.addEventListener('abort', end, { once: true })
  try {
    while (true) {
      const read = (session.ahead ??= session.stream.next())
      const next = await Promise.race([read.catch(() => null), ended])
      // Whatever was not a suggestion's stays for the next turn, an ended process included.
      if (!next || next.done || session.turn) return null
      session.ahead = null
      const message = next.value as { type?: unknown; suggestion?: unknown } | null
      if (message?.type === 'prompt_suggestion')
        return typeof message.suggestion === 'string' ? message.suggestion : null
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', end)
    if (session.endSuggestion === end) session.endSuggestion = null
  }
}

export function createClaudeRunner(
  query: ClaudeQuery,
  permissions: PermissionBroker,
  options: RunnerOptions
) {
  const keyOf = (request: AgentTurnRequest) =>
    sessionKey(request, availableTools(request.capabilities, request.desk), [
      !!request.desk,
      request.model,
      request.effort,
      request.access,
      !!request.suggestions
    ])

  /** Claude Code deletes old sessions, and older Salp versions kept theirs elsewhere. */
  async function resumable(request: AgentTurnRequest): Promise<boolean> {
    if (!request.resumeSessionId) return false
    if (!options.claudeSessionExists) return true
    return options.claudeSessionExists(request.resumeSessionId).catch(() => true)
  }

  function start(request: AgentTurnRequest, resume: boolean): ClaudeSession {
    const { cwd, writable, cleanup } = resolveAgentCwd(request.cwd)
    const shell = writable && !request.desk
    const tools =
      options.mcpOrigin && options.openToolSession
        ? options.openToolSession(request.capabilities, request.desk)
        : null
    const catalog = availableTools(request.capabilities, request.desk)
    const disallowed = [...REPLACED_TOOLS]
    if (!request.webSearch) disallowed.push('WebSearch', 'WebFetch')
    if (!shell) disallowed.push(...SHELL_TOOLS)
    const queryOptions: ClaudeOptions = {
      cwd,
      ...(options.claudeBinary ? { pathToClaudeCodeExecutable: options.claudeBinary } : {}),
      model: request.model,
      effort: claudeEffort(request.effort),
      includePartialMessages: true,
      ...(request.suggestions ? { promptSuggestions: true } : {}),
      permissionMode: PERMISSION_MODES[request.access],
      ...(request.access === 'full' ? { allowDangerouslySkipPermissions: true } : {}),
      // The user's Claude Code as they set it up, with Salp's instructions and tools on top.
      settingSources: ['user', 'project', 'local'],
      settings: { showThinkingSummaries: true },
      thinking: { type: 'adaptive', display: 'summarized' },
      tools: { type: 'preset', preset: 'claude_code' },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SALP_INSTRUCTIONS },
      hooks: {
        SubagentStart: [
          {
            hooks: [
              async () => ({
                hookSpecificOutput: {
                  hookEventName: 'SubagentStart',
                  additionalContext: SUBAGENT_INSTRUCTIONS
                }
              })
            ]
          }
        ]
      },
      disallowedTools: disallowed,
      allowedTools: ['mcp__salp__*'],
      env: claudeEnvironment({
        // Nothing may go on after the turn, so the turn waits for what it starts.
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
        // A resumed session would otherwise begin before the Salp tools connect.
        ...(request.resumeSessionId ? { MCP_CONNECTION_NONBLOCKING: '0' } : {})
      }),
      canUseTool: async (
        toolName: string,
        input: Record<string, unknown>,
        toolOptions?: { signal?: AbortSignal }
      ) => {
        if (toolName.startsWith('mcp__salp__'))
          return catalog.some(tool => toolName === `mcp__salp__${tool.name}`)
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'This Salp tool is not ready in this turn.' }
        if (disallowed.includes(toolName))
          return { behavior: 'deny', message: 'Use the Salp IDE tools for project files.' }
        if (request.access === 'full' || toolName === 'ToolSearch' || toolName === 'Agent')
          return { behavior: 'allow', updatedInput: input }
        if (request.webSearch && (toolName === 'WebSearch' || toolName === 'WebFetch'))
          return { behavior: 'allow', updatedInput: input }
        const { turn } = session
        if (!turn) return { behavior: 'deny', message: 'The turn has ended.' }
        const requestId = crypto.randomUUID()
        const summary = summarizeToolInput(input) || toolName
        const decision = permissions.wait(requestId, toolOptions?.signal ?? turn.signal)
        if (!turn.signal.aborted)
          turn.emit({ type: 'permission', requestId, tool: toolName, summary })
        const allow = await decision
        return allow
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Denied in Salp IDE' }
      }
    }
    if (request.desk) {
      // Hands out work and nothing else: no tools of Claude Code's own, nor the user's servers.
      queryOptions.tools = request.webSearch ? ['WebSearch', 'WebFetch'] : []
      queryOptions.systemPrompt = DESK_INSTRUCTIONS
      queryOptions.settingSources = ['user']
      queryOptions.strictMcpConfig = true
      queryOptions.promptSuggestions = false
      delete queryOptions.hooks
    }
    if (tools) {
      queryOptions.mcpServers = {
        salp: {
          type: 'http',
          url: mcpUrl(options.mcpOrigin ?? ''),
          headers: { Authorization: `Bearer ${tools.token}` },
          // Everyday tools are in the first prompt; the rest opt out one by one (see CORE_TOOLS).
          alwaysLoad: true,
          timeout: QUESTION_TRANSPORT_TIMEOUT_MS
        }
      }
    }
    // Without `resume` the SDK creates a session. The same IDE thread can return to Claude after a
    // provider switch, when its previous native id still exists.
    if (resume) {
      queryOptions.resume = request.resumeSessionId!
      if (request.fork) queryOptions.forkSession = true
    }
    const messages = userMessages()
    let close = () => {
      close = () => {}
      messages.end()
      handle?.close?.()
      tools?.close()
      cleanup()
    }
    const session: ClaudeSession = {
      messages,
      stream: { next: async () => ({ done: true, value: undefined }) },
      ahead: null,
      endSuggestion: null,
      tools,
      turn: null,
      close: () => close()
    }
    let handle: ReturnType<ClaudeQuery> | undefined
    try {
      handle = query({ prompt: messages.stream, options: queryOptions })
    } catch (error) {
      close()
      throw error
    }
    session.stream = handle[Symbol.asyncIterator]()
    return session
  }

  /** The process if it stays open; `replace` if one from the pool had ended before its turn. */
  async function play(
    session: ClaudeSession,
    request: AgentTurnRequest,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal,
    reused: boolean,
    replay: Map<string, UserMessage> | undefined,
    current: (() => boolean) | undefined
  ): Promise<ClaudeSession | 'replace' | null> {
    const mapper = createClaudeMapper()
    const show = withToolResults(emit, session.tools)
    const turn = {
      emit,
      signal,
      ...(request.capabilities ? { capabilities: request.capabilities } : {})
    }
    session.turn = turn
    session.endSuggestion?.()
    const endTools = session.tools?.begin(turn)
    const onAbort = () => session.close()
    signal.addEventListener('abort', onAbort, { once: true })
    let closeSteering: (() => void) | undefined
    let sessionId: string | null = null
    let started = false
    let receivedResult = false
    let steered = !!replay?.size
    let keep = false
    try {
      session.messages.push(request)
      if (replay) for (const message of replay.values()) session.messages.push(message)
      if (request.clientTurnId && options.steering) {
        closeSteering = options.steering.register(
          request.clientTurnId,
          async message => {
            if (replay?.has(message.messageId)) return true
            if (!session.messages.push(message)) return false
            // Until the first event the warm process may still need replacing.
            if (reused && !started) replay?.set(message.messageId, message)
            steered = true
            return true
          },
          signal
        )
        emit({ type: 'capabilities', steering: true })
      }
      while (true) {
        let next: IteratorResult<unknown>
        try {
          const read = session.ahead ?? session.stream.next()
          session.ahead = null
          next = await read
        } catch (error) {
          if (reused && !started && !signal.aborted) return 'replace'
          throw error
        }
        if (signal.aborted) return null
        if (next.done) {
          if (reused && !started) return 'replace'
          if (!receivedResult) throw new Error('Claude Code ended before returning a result.')
          return null
        }
        started = true
        for (const event of mapper.push(next.value)) show(event)
        const message = next.value as {
          type?: unknown
          session_id?: unknown
          is_error?: unknown
        } | null
        // A steered answer can begin after an earlier result on the same stream.
        if (message?.type === 'assistant' || message?.type === 'stream_event')
          receivedResult = false
        if (message?.type !== 'result') continue
        receivedResult = true
        sessionId = typeof message.session_id === 'string' ? message.session_id : null
        if (options.warm && sessionId && !steered && message.is_error !== true) {
          if (!current?.()) return null
          keep = true
          return session
        }
        // A message sent at the last moment may still wait for its answer: without an open stream,
        // Claude Code finishes everything and exits.
        session.messages.end()
      }
    } finally {
      closeSteering?.()
      signal.removeEventListener('abort', onAbort)
      endTools?.()
      session.turn = null
      if (keep && !signal.aborted && current?.())
        options.warm!.claude.keep(keyOf(request), sessionId, session)
      else {
        session.close()
        if (current?.()) options.warm?.claude.drop(sessionId ?? request.resumeSessionId)
      }
    }
  }

  async function run(
    request: AgentTurnRequest,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal
  ): Promise<ClaudeSession | null> {
    // Once per conversation: it stays true for every later turn.
    if (request.cwd === null && !request.resumeSessionId && !request.desk)
      emit({
        type: 'status',
        text: 'This project has no folder on disk, so the agent edits its files but runs no commands.'
      })
    const current = options.warm?.claude.captureLifetime()
    const waiting = request.fork
      ? null
      : await options.warm?.claude.take(keyOf(request), request.resumeSessionId)
    if (signal.aborted) {
      waiting?.close()
      return null
    }
    const replay = waiting && options.steering ? new Map<string, UserMessage>() : undefined
    const played = waiting
      ? await play(waiting, request, emit, signal, true, replay, current)
      : 'replace'
    if (played !== 'replace') return played
    const resume = await resumable(request)
    if (request.resumeSessionId && !resume)
      emit({
        type: 'status',
        text: 'Started a new Claude Code session. Earlier messages stay in this transcript, but Claude no longer remembers them.'
      })
    if (signal.aborted) return null
    const fresh = await play(start(request, resume), request, emit, signal, false, replay, current)
    return fresh === 'replace' ? null : fresh
  }

  /** Start the process a coming turn will use. */
  async function prewarm(request: AgentTurnRequest) {
    const { resumeSessionId: id } = request
    if (request.fork) return
    await options.warm?.claude.prepare(keyOf(request), id, async () => {
      const resume = await resumable(request)
      return id && !resume ? null : start(request, resume)
    })
  }

  return Object.assign(run, { prewarm })
}

export function createAgentRunner(options: RunnerOptions) {
  const claude = options.query
    ? createClaudeRunner(options.query, options.permissions, options)
    : null
  const codex = options.codexBinary
    ? createAppServerRunner({ ...options, binary: options.codexBinary })
    : null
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
    let open: ClaudeSession | null = null
    try {
      if (request.provider === 'claude') {
        if (!claude)
          throw new Error('Claude Code is not installed. Install Claude Code, then try again.')
        open = await claude(request, send, signal)
      } else {
        if (!codex) throw new Error('Codex is not installed. Install Codex, then try again.')
        await codex(request, send, signal)
      }
      if (signal.aborted) return
      emit({ type: 'done' })
      if (!open || !request.suggestions) return
      const text = await suggestionOf(open, signal)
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
      await (request.provider === 'claude' ? claude : codex)?.prewarm(request).catch(() => {})
    }
  })
}
