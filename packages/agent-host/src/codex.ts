import { readStructuredToolOutput, readableToolText, readToolImages } from './toolResults'

import { availableTools, type AgentProjectCapabilities } from './capabilities'
import { AppServerRpc, object, string, type Json } from './rpc'
import { providerEnvironment, spawnProvider } from './process'
import { resolveAgentCwd } from './sandbox'
import { codexInstructions, messageContext } from './instructions'
import { QUESTION_TRANSPORT_TIMEOUT_MS } from './questions'

import { summarizeToolInput } from './claudeMapper'
import {
  codexBlockedUntil,
  codexMessageReset,
  codexSnapshot,
  codexWindows,
  mergeCodexLimits,
  UsageLimitError
} from './limits'
import type {
  AgentAccess,
  AgentEvent,
  AgentLimits,
  AgentProviderStatus,
  AgentTurnRequest
} from './protocol'
import type { PermissionBroker } from './permissions'
import { withToolResults, type ToolSession } from './runners'
import { sessionKey, type createWarmSessions } from './warmSessions'

export type CodexRuntime = {
  binary: string
  permissions: PermissionBroker
  steering?: import('./steering').SteeringBroker
  requestInput?: (
    questions: import('./protocol').AgentQuestion[],
    emit: (event: AgentEvent) => void,
    signal: AbortSignal
  ) => Promise<Record<string, { answers: string[] }>>
  mcpOrigin?: string | null
  openToolSession?: (capabilities?: AgentProjectCapabilities, desk?: boolean) => ToolSession
  /** App-servers kept between turns; without it each turn has its own. */
  warm?: { codex: WarmCodex }
}

/** An app-server with one conversation loaded. */
export type CodexSession = {
  rpc: AppServerRpc
  cwd: string
  threadId: string
  tools: ToolSession | null
  /** Why the Salp tools did not connect. */
  toolsFailed: string | null
  /** Codex cannot patch the project past the draft. */
  refusesPatches: boolean
  close: () => void
}
export type WarmCodex = ReturnType<typeof createWarmSessions<CodexSession>>

async function connectCodex(
  binary: string,
  cwd?: string,
  config: string[] = [],
  env = providerEnvironment(),
  signal?: AbortSignal
): Promise<AppServerRpc> {
  const rpc = new AppServerRpc(
    spawnProvider(
      binary,
      ['app-server', '--listen', 'stdio://', ...config.flatMap(value => ['-c', value])],
      cwd,
      env
    )
  )
  const onAbort = () => rpc.close()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'salp_ide', title: 'Salp IDE', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    })
    rpc.notify('initialized')
    return rpc
  } catch (error) {
    rpc.close()
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function codexStatus(binary: string): Promise<AgentProviderStatus> {
  const rpc = await connectCodex(binary)
  try {
    const result = await rpc.request('account/read', {})
    const authenticated = !!result.account
    const catalog = authenticated
      ? await rpc.request('model/list', { limit: 100, includeHidden: false })
      : {}
    return {
      id: 'codex',
      label: 'Codex',
      available: authenticated,
      authenticated,
      detail: authenticated
        ? 'Connected to your Codex account.'
        : 'Sign in to Codex to start a conversation.',
      models: (Array.isArray(catalog.data) ? catalog.data : [])
        .map(entry => {
          const model = object(entry)
          return {
            id: string(model.model),
            label: string(model.displayName),
            description: string(model.description),
            efforts: (Array.isArray(model.supportedReasoningEfforts)
              ? model.supportedReasoningEfforts
              : []
            )
              .map(value => string(object(value).reasoningEffort))
              .filter(Boolean),
            defaultEffort: string(model.defaultReasoningEffort)
          }
        })
        .filter(model => model.id)
    }
  } finally {
    rpc.close()
  }
}

/** Plan usage of the signed-in account; reading it costs nothing. */
export async function codexLimits(binary: string): Promise<AgentLimits> {
  const rpc = await connectCodex(binary)
  try {
    const response = await rpc.request('account/rateLimits/read', {})
    return { windows: codexWindows(codexSnapshot(response)), checkedAt: Date.now() }
  } finally {
    rpc.close()
  }
}

/**
 * ChatGPT sign-in through the app-server, which returns the page to open and reports the outcome,
 * instead of scraping `codex login` terminal output. The IDE opens the page.
 */
export async function codexLogin(
  binary: string,
  emit: (event: AgentEvent) => void,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  let rpc: AppServerRpc
  try {
    rpc = await connectCodex(binary, undefined, [], providerEnvironment(), signal)
  } catch (error) {
    if (signal.aborted) return
    throw error
  }
  if (signal.aborted) return rpc.close()
  let loginId = ''
  // The RPC reader can dispatch completion in the same chunk as the start reply.
  const early: Json[] = []
  const completed = new Promise<Json>((resolve, reject) => {
    rpc.onNotification = (method, params) => {
      if (method !== 'account/login/completed') return
      if (!loginId) early.push(params)
      else if (params.loginId === loginId) resolve(params)
    }
    rpc.onClose = reject
  })
  completed.catch(() => {})
  // Closing stops the app-server and with it the local callback server.
  const onAbort = () => rpc.close()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    // Another sign-in holding the callback port makes Codex wait before it picks a free one.
    const started = await rpc.request('account/login/start', { type: 'chatgpt' }, 60_000)
    loginId = string(started.loginId)
    const url = string(started.authUrl)
    if (!loginId || !/^https:\/\//.test(url))
      throw new Error('Codex did not return a sign-in page. Update Codex, then try again.')
    if (signal.aborted) return
    const immediate = early.find(params => params.loginId === loginId)
    if (!immediate) emit({ type: 'signIn', url, opened: false, acceptsCode: false })
    const outcome = immediate ?? (await completed)
    if (outcome.success !== true)
      throw new Error(string(outcome.error) || 'Sign-in did not complete. Try again.')
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
    rpc.close()
  }
}

/** Translate app-server notifications; final items replace accumulated deltas. */
export function mapAppServerEvent(method: string, params: Json): AgentEvent[] {
  const id = string(params.itemId)
  if (method === 'item/agentMessage/delta' || method === 'item/plan/delta')
    return [{ type: 'text', id, text: string(params.delta), mode: 'append' }]
  if (method === 'thread/tokenUsage/updated') {
    const usage = object(params.tokenUsage)
    const tokens = Number(object(usage.last).totalTokens)
    if (!(tokens > 0)) return []
    return [{ type: 'context', tokens, window: Number(usage.modelContextWindow) || null }]
  }
  if (method === 'turn/plan/updated') {
    const plan = Array.isArray(params.plan) ? params.plan : []
    return [
      {
        type: 'status',
        text: plan
          .map(
            entry =>
              `${object(entry).status === 'completed' ? '[x]' : '[ ]'} ${string(object(entry).step)}`
          )
          .join('\n')
      }
    ]
  }
  if (!['item/started', 'item/completed'].includes(method)) return []
  const item = object(params.item)
  const itemId = string(item.id)
  const completed = method === 'item/completed'
  if (item.type === 'agentMessage' || item.type === 'plan')
    return completed ? [{ type: 'text', id: itemId, text: string(item.text), mode: 'replace' }] : []
  if (item.type === 'reasoning')
    return completed
      ? [
          {
            type: 'thinking',
            id: itemId,
            text: (Array.isArray(item.summary) ? item.summary : []).map(string).join('\n')
          }
        ]
      : []
  const status =
    item.status === 'failed' || item.status === 'declined'
      ? 'error'
      : completed
        ? 'done'
        : 'running'
  if (item.type === 'commandExecution')
    return [
      {
        type: 'tool',
        id: itemId,
        name: 'command',
        summary: string(item.command),
        output: string(item.aggregatedOutput).slice(0, 8000) || undefined,
        status
      }
    ]
  if (item.type === 'mcpToolCall') {
    const result = object(item.result)
    const output = readableToolText(result.content)
    const structured = readStructuredToolOutput(result.structuredContent, result.content)
    const images = readToolImages(result.content)
    return [
      {
        type: 'tool',
        id: itemId,
        name: string(item.tool),
        summary: summarizeToolInput(item.arguments),
        output: (string(object(item.error).message) || output).slice(0, 8000) || undefined,
        ...(structured?.data ? { data: structured.data } : {}),
        ...(images.length ? { images } : {}),
        status: result.isError === true || structured?.ok === false ? 'error' : status
      }
    ]
  }
  if (item.type === 'fileChange') {
    const paths = (Array.isArray(item.changes) ? item.changes : [])
      .map(entry => string(object(entry).path))
      .filter(Boolean)
    return [{ type: 'tool', id: itemId, name: 'edit', summary: paths.join(', '), status }]
  }
  if (item.type === 'webSearch')
    return [{ type: 'tool', id: itemId, name: 'web_search', summary: string(item.query), status }]
  return []
}

type CodexAgent = { row: Extract<AgentEvent, { type: 'tool' }>; result: string }

const AGENT_FAILED = new Set(['errored', 'shutdown', 'notFound', 'interrupted'])

/**
 * Codex runs each subagent as a thread of its own. Give every one a row in the turn, with what it
 * does below it. Older versions announce them as a tool call, newer ones as an activity.
 */
export function createCodexAgents() {
  const agents = new Map<string, CodexAgent>()
  function start(thread: string, title: string): AgentEvent[] {
    if (!thread || agents.has(thread)) return []
    const row: CodexAgent['row'] = {
      type: 'tool',
      id: `agent-${thread}`,
      name: 'Agent',
      summary: title,
      status: 'running'
    }
    agents.set(thread, { row, result: '' })
    return [row]
  }
  function end(thread: string, failed: boolean, result = ''): AgentEvent[] {
    const agent = agents.get(thread)
    if (!agent || agent.row.status !== 'running') return []
    const output = (result || agent.result).slice(0, 8000)
    agent.row = { ...agent.row, status: failed ? 'error' : 'done', ...(output ? { output } : {}) }
    return [agent.row]
  }
  return {
    has: (thread: string) => agents.has(thread),
    /** Rows for an item of the main thread; null when it is not about subagents. */
    item(method: string, item: Json): AgentEvent[] | null {
      if (item.type === 'subAgentActivity') {
        const thread = string(item.agentThreadId)
        if (item.kind === 'started')
          return start(thread, string(item.agentPath).split('/').pop() || 'Subagent')
        return item.kind === 'interrupted' || item.kind === 'completed'
          ? end(thread, item.kind === 'interrupted')
          : []
      }
      if (item.type !== 'collabAgentToolCall') return null
      const events: AgentEvent[] = []
      if (item.tool === 'spawnAgent' && method === 'item/completed')
        for (const thread of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [])
          events.push(
            ...start(string(thread), string(item.prompt).trim().split('\n')[0]!.slice(0, 200))
          )
      for (const [thread, value] of Object.entries(object(item.agentsStates))) {
        const state = object(value)
        const failed = AGENT_FAILED.has(string(state.status))
        if (failed || state.status === 'completed')
          events.push(...end(thread, failed, string(state.message)))
      }
      return events
    },
    /** What a subagent's own thread reports. */
    push(thread: string, method: string, params: Json): AgentEvent[] {
      const agent = agents.get(thread)
      if (!agent) return []
      if (method === 'turn/started' && agent.row.status !== 'running') {
        agent.row = { ...agent.row, status: 'running' }
        return [agent.row]
      }
      if (method === 'turn/completed') {
        const turn = object(params.turn)
        return end(
          thread,
          turn.status === 'failed' || turn.status === 'interrupted',
          string(object(turn.error).message)
        )
      }
      return mapAppServerEvent(method, params).flatMap(event => {
        if (event.type === 'text' && event.mode === 'replace') agent.result = event.text
        return event.type === 'tool' ? [{ ...event, parentId: agent.row.id }] : []
      })
    }
  }
}

/** What the user typed, then what the IDE knows beside it. */
function userInput(message: { prompt: string; context: string | null }) {
  const context = messageContext(message.context)
  return [message.prompt, ...(context ? [context] : [])].map(text => ({
    type: 'text',
    text,
    text_elements: []
  }))
}

/** A yes-or-no question from an MCP server; a form with fields to fill in is not one. */
function answerableElicitation(params: Json): boolean {
  if (params.mode !== undefined && params.mode !== 'form') return false
  return !Object.keys(object(object(params.requestedSchema).properties)).length
}

/**
 * Computer use asks once per app. An agent that clicks through Salp could approve its own commands
 * and keep its own changes, so that is refused whatever the access.
 */
function operatesSalp(params: Json): boolean {
  const { connector_id, tool_params, tool_params_display } = object(params._meta)
  // By bundle id on macOS, by what Windows calls the app there.
  const named = JSON.stringify([tool_params, tool_params_display, params.message])
  return connector_id === 'computer-use' && /salp[ -]ide|dev\.salplabs\.ide/i.test(named)
}

/** How far Codex may go by itself; the same choices as Codex's own approval presets. */
const ACCESS: Record<
  AgentAccess,
  { approvalPolicy: unknown; approvalsReviewer: string; sandboxPolicy: Json }
> = {
  ask: {
    approvalPolicy: 'untrusted',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'readOnly' }
  },
  auto: {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandboxPolicy: { type: 'workspaceWrite' }
  },
  full: {
    // `never` would also reject what MCP servers and apps ask, before Salp sees it.
    approvalPolicy: {
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false
      }
    },
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'dangerFullAccess' }
  }
}

function toolsFailure(method: string, params: Json): string | null {
  return method === 'mcpServer/startupStatus/updated' &&
    params.name === 'salp' &&
    params.status === 'failed'
    ? string(params.error) || 'unknown reason'
    : null
}

const PATCH_MESSAGE =
  'Not available here: files change in the draft. Use the Salp ApplyEdits or Write tool instead.'

/**
 * Where Codex may write by itself it applies its own patches without asking, straight to the
 * project and past the draft. No setting removes that tool, so a hook refuses it.
 */
const PATCH_HOOKS = [
  {
    matcher: '^apply_patch$',
    hooks: [
      {
        type: 'command',
        command: `echo '${PATCH_MESSAGE}' >&2; exit 2`,
        commandWindows: `echo ${PATCH_MESSAGE} 1>&2 & exit /b 2`,
        timeout: 10,
        onFailure: 'block'
      }
    ]
  }
]

const patchHooks = (entries: unknown) =>
  (Array.isArray(entries) ? entries : [])
    .flatMap(entry => {
      const { hooks } = object(entry)
      return Array.isArray(hooks) ? hooks.map(object) : []
    })
    .filter(hook => hook.source === 'sessionFlags' && hook.matcher === PATCH_HOOKS[0]!.matcher)

/** Session settings with that hook, trusted by its hash; no other hook gains trust. */
async function refusePatches(rpc: AppServerRpc, cwd: string): Promise<Json | null> {
  const listed = await rpc.request('hooks/list', { cwds: [cwd] }).catch(() => null)
  const state = Object.fromEntries(
    patchHooks(listed?.data).map(hook => [string(hook.key), { trusted_hash: hook.currentHash }])
  )
  return Object.keys(state).length ? { hooks: { PreToolUse: PATCH_HOOKS, state } } : null
}

/** Whether the thread runs the hook. The user can have switched hooks off, or have an older Codex. */
async function patchesRefused(rpc: AppServerRpc, threadId: string): Promise<boolean> {
  const listed = await rpc.request('hooks/list', { threadId }).catch(() => null)
  return patchHooks(listed?.data).some(
    hook => hook.enabled === true && hook.trustStatus === 'trusted'
  )
}

/** A value as TOML writes it inline. */
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .map(([key, entry]) => `${key}=${toml(entry)}`)
      .join(',')}}`
  return JSON.stringify(value)
}

export function createAppServerRunner(runtime: CodexRuntime) {
  const keyOf = (request: AgentTurnRequest) =>
    sessionKey(request, availableTools(request.capabilities, request.desk), [!!request.desk])

  async function start(
    request: AgentTurnRequest,
    signal: AbortSignal,
    emit: (event: AgentEvent) => void
  ): Promise<CodexSession | null> {
    const { cwd, writable, cleanup } = resolveAgentCwd(request.cwd)
    const shell = writable && !request.desk
    const tools = runtime.openToolSession?.(request.capabilities, request.desk) ?? null
    let rpc: AppServerRpc | undefined
    let close = () => {
      close = () => {}
      rpc?.close()
      tools?.close()
      cleanup()
    }
    // Closing also cancels initialize/resume and pending server requests.
    const onAbort = () => close()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const config = [
        `features.shell_tool=${shell}`,
        `features.unified_exec=${shell}`,
        `web_search=${JSON.stringify(request.webSearch ? 'live' : 'disabled')}`,
        ...(shell ? [`hooks.PreToolUse=${toml(PATCH_HOOKS)}`] : []),
        ...(tools && runtime.mcpOrigin
          ? [
              `mcp_servers.salp={url=${JSON.stringify(`${runtime.mcpOrigin}/api/agent/mcp`)},bearer_token_env_var="SALP_AGENT_MCP_TOKEN",tool_timeout_sec=${QUESTION_TRANSPORT_TIMEOUT_MS / 1000},default_tools_approval_mode="approve",required=true,enabled_tools=[${availableTools(
                request.capabilities,
                request.desk
              )
                .map(tool => JSON.stringify(tool.name))
                .join(',')}]}`
            ]
          : [])
      ]
      rpc = await connectCodex(
        runtime.binary,
        cwd,
        config,
        providerEnvironment(tools ? { SALP_AGENT_MCP_TOKEN: tools.token } : {})
      )
      if (signal.aborted) {
        rpc.close()
        return null
      }
      const session: CodexSession = {
        rpc,
        cwd,
        threadId: '',
        tools,
        toolsFailed: null,
        refusesPatches: false,
        close: () => close()
      }
      rpc.onNotification = (method, params) => {
        session.toolsFailed ??= toolsFailure(method, params)
      }
      const own = object(object(await rpc.request('config/read', {})).config)
      const refusal = shell ? await refusePatches(rpc, cwd) : null
      const threadParams = {
        model: request.model,
        cwd,
        ...(refusal ? { config: refusal } : {}),
        // Codex keeps these with the thread, also when it is resumed or compacted.
        developerInstructions: codexInstructions(string(own.developer_instructions), request.desk)
      }
      const id = request.resumeSessionId
      const opened = id
        ? await rpc
            .request(request.fork ? 'thread/fork' : 'thread/resume', {
              ...threadParams,
              threadId: id,
              excludeTurns: true
            })
            .catch((error: unknown) => {
              // Deleted since, or saved by a Salp version that kept its threads elsewhere.
              if (signal.aborted) throw error
              emit({
                type: 'status',
                text: 'Started a new Codex session. Earlier messages stay in this transcript, but Codex no longer remembers them.'
              })
              return rpc!.request('thread/start', threadParams)
            })
        : await rpc.request('thread/start', threadParams)
      session.threadId = string(object(opened.thread).id)
      if (!session.threadId) throw new Error('Codex did not return a thread identifier.')
      session.refusesPatches = !!refusal && (await patchesRefused(rpc, session.threadId))
      return session
    } catch (error) {
      close()
      if (signal.aborted) return null
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async function run(
    request: AgentTurnRequest,
    send: (event: AgentEvent) => void,
    signal: AbortSignal
  ) {
    const current = runtime.warm?.codex.captureLifetime()
    const waiting = request.fork
      ? null
      : await runtime.warm?.codex.take(keyOf(request), request.resumeSessionId)
    if (signal.aborted) return waiting?.close()
    if (waiting && !waiting.rpc.alive) waiting.close()
    const session = waiting?.rpc.alive ? waiting : await start(request, signal, send)
    if (!session) return
    const { rpc, cwd, threadId, tools } = session
    const emit = withToolResults(send, tools)
    const shell = request.cwd !== null && !request.desk
    let access = request.access
    let turnId = ''
    let closeSteering: (() => void) | undefined
    let completed = false
    let keep = false
    const inputControl = new AbortController()
    let finish!: (error?: Error) => void
    // Resolves with an error rather than rejecting before a turn has started.
    const finished = new Promise<Error | undefined>(resolve => {
      finish = resolve
    })
    const onAbort = () => {
      inputControl.abort()
      finish()
      if (turnId) void rpc.request('turn/interrupt', { threadId, turnId }, 1000).catch(() => {})
      rpc.close()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const endTools = tools?.begin({
      emit: send,
      signal,
      ...(request.capabilities ? { capabilities: request.capabilities } : {})
    })
    try {
      if (signal.aborted) return
      const toolsError = (reason: string) =>
        new Error(`Salp project tools could not connect: ${reason}`)
      rpc.onClose = error => finish(error)
      const agents = createCodexAgents()
      let limits: Json | null = null
      const failure = (error: Json, fallback: string) => {
        const message = string(error.message) || fallback
        const blocked = codexBlockedUntil(limits)
        if (error.codexErrorInfo !== 'usageLimitExceeded') return new Error(message)
        return new UsageLimitError(message, blocked?.resetsAt ?? codexMessageReset(message))
      }
      rpc.onNotification = (method, params) => {
        if (threadId && params.threadId && params.threadId !== threadId) {
          for (const event of agents.push(string(params.threadId), method, params)) emit(event)
          return
        }
        if (method === 'account/rateLimits/updated') {
          limits = mergeCodexLimits(limits, object(params.rateLimits))
          const windows = codexWindows(limits)
          if (windows.length) emit({ type: 'limits', windows })
        }
        const agentRows = method.startsWith('item/')
          ? agents.item(method, object(params.item))
          : null
        for (const event of agentRows ?? mapAppServerEvent(method, params)) emit(event)
        const unavailable = toolsFailure(method, params)
        if (unavailable) finish(toolsError(unavailable))
        if (method === 'turn/started') turnId = string(object(params.turn).id)
        if (method === 'turn/completed') {
          completed = true
          closeSteering?.()
          const turn = object(params.turn)
          finish(
            turn.status === 'failed'
              ? failure(object(turn.error), 'Codex could not complete this turn.')
              : undefined
          )
        }
        if (method === 'error' && params.willRetry !== true)
          finish(failure(object(params.error), 'Codex stopped unexpectedly.'))
      }
      rpc.onRequest = async (method, params) => {
        const known = params.threadId === threadId || agents.has(string(params.threadId))
        if (!threadId || !known || signal.aborted)
          throw new Error('This request does not belong to the active turn.')
        if (method === 'item/tool/requestUserInput') {
          const questions = (Array.isArray(params.questions) ? params.questions : []).map(value => {
            const question = object(value)
            return {
              id: string(question.id),
              question: string(question.question),
              secret: question.isSecret === true,
              options: (Array.isArray(question.options) ? question.options : []).map(value => ({
                label: string(object(value).label),
                description: string(object(value).description)
              }))
            }
          })
          if (!runtime.requestInput) return { answers: {} }
          return { answers: await runtime.requestInput(questions, emit, inputControl.signal) }
        }
        // Patches would change the project behind the draft; the Salp tools edit files.
        if (method === 'item/fileChange/requestApproval') return { decision: 'decline' }
        const elicitation = method === 'mcpServer/elicitation/request'
        if (elicitation && !answerableElicitation(params)) return { action: 'cancel' }
        if (elicitation && operatesSalp(params)) return { action: 'decline' }
        if (
          !elicitation &&
          !['item/commandExecution/requestApproval', 'item/permissions/requestApproval'].includes(
            method
          )
        )
          throw new Error('Unsupported Codex request.')
        const requestId = crypto.randomUUID()
        const allowed =
          (shell || elicitation) &&
          (access === 'full' ||
            (await (() => {
              const decision = runtime.permissions.wait(requestId, signal)
              emit({
                type: 'permission',
                requestId,
                tool: elicitation
                  ? string(params.serverName)
                  : method.includes('commandExecution')
                    ? 'command'
                    : 'permissions',
                summary:
                  string(params.command) ||
                  string(params.message) ||
                  string(params.reason) ||
                  summarizeToolInput(params.permissions) ||
                  'Allow Codex to change project files?'
              })
              return decision
            })()))
        if (elicitation) return allowed ? { action: 'accept', content: {} } : { action: 'decline' }
        if (method === 'item/permissions/requestApproval')
          return { permissions: allowed ? object(params.permissions) : {}, scope: 'turn' }
        return { decision: allowed ? 'accept' : 'decline' }
      }
      emit({ type: 'session', providerSessionId: threadId })
      if (session.toolsFailed) throw toolsError(session.toolsFailed)
      // Without the hook, only a mode that asks keeps patches out of the project.
      access = !shell || session.refusesPatches ? request.access : 'ask'
      if (access !== request.access)
        emit({
          type: 'status',
          text: 'Codex runs with "Ask first" this turn: its hooks are off or it is too old, so Salp could not keep its own edits out of your project.'
        })
      const effort = request.effort === 'minimal' ? 'low' : request.effort
      const started = await rpc.request('turn/start', {
        threadId,
        cwd,
        model: request.model,
        effort,
        summary: 'auto',
        ...ACCESS[access],
        // Without a project folder there is nothing for a command to change.
        ...(shell ? {} : { sandboxPolicy: { type: 'readOnly' } }),
        collaborationMode: {
          mode: 'default',
          settings: { model: request.model, reasoning_effort: effort }
        },
        input: userInput(request)
      })
      turnId = string(object(started.turn).id)
      if (request.clientTurnId && turnId && !completed && !signal.aborted && runtime.steering) {
        const expectedTurnId = turnId
        closeSteering = runtime.steering.register(
          request.clientTurnId,
          async message => {
            if (signal.aborted || completed || !rpc || turnId !== expectedTurnId) return false
            const result = await rpc.request('turn/steer', {
              threadId,
              expectedTurnId,
              clientUserMessageId: message.messageId,
              input: userInput(message)
            })
            return string(result.turnId) === expectedTurnId
          },
          signal
        )
        emit({ type: 'capabilities', steering: true })
      }
      const error = await finished
      if (error && !signal.aborted) throw error
      keep = completed
    } finally {
      inputControl.abort()
      closeSteering?.()
      signal.removeEventListener('abort', onAbort)
      endTools?.()
      rpc.onClose = () => {}
      rpc.onNotification = () => {}
      rpc.onRequest = async () => {
        throw new Error('No turn is active.')
      }
      if (keep && runtime.warm && current?.() && !signal.aborted && rpc.alive)
        runtime.warm.codex.keep(keyOf(request), threadId, session)
      else {
        session.close()
        if (current?.()) runtime.warm?.codex.drop(threadId)
      }
    }
  }

  /** Start the app-server a coming turn will use. */
  async function prewarm(request: AgentTurnRequest) {
    const { resumeSessionId: id } = request
    if (request.fork) return
    await runtime.warm?.codex.prepare(keyOf(request), id, async () => {
      const session = await start(request, new AbortController().signal, () => {})
      if (!session || !id || session.threadId === id) return session
      session.close()
      return null
    })
  }

  return Object.assign(run, { prewarm })
}
