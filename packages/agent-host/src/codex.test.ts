import { capabilityScenarios } from './test/capabilityScenarios'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vite-plus/test'
import {
  codexLogin,
  codexStatus,
  createAppServerRunner,
  createCodexAgents,
  mapAppServerEvent,
  type CodexSession
} from './codex'
import { createPermissionBroker } from './permissions'
import { createQuestionBroker } from './questions'
import { createSteeringBroker } from './steering'
import { UsageLimitError } from './limits'
import { SALP_INSTRUCTIONS } from './instructions'
import type { AgentEvent, AgentTurnRequest } from './protocol'
import { toolSession } from './test/toolSession'
import { createWarmSessions } from './warmSessions'

const binary = fileURLToPath(new URL('./test/fakeCodex.mjs', import.meta.url))
chmodSync(binary, 0o755)
const directory = mkdtempSync(join(tmpdir(), 'salp-codex-test-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const request: AgentTurnRequest = {
  provider: 'codex',
  model: 'test-model',
  effort: 'low',
  prompt: 'describe',
  context: 'Project tools are available.',
  cwd: null,
  resumeSessionId: null,
  clientSessionId: null,
  access: 'ask',
  webSearch: false
}

function parseReply(events: readonly AgentEvent[]) {
  const reply = events.find(event => event.type === 'text')
  if (reply?.type !== 'text') throw new Error('Missing reply')
  return JSON.parse(reply.text)
}

describe('Codex app-server transport', () => {
  it('discovers account models and their supported efforts', async () => {
    const status = await codexStatus(binary)
    expect(status).toMatchObject({
      available: true,
      authenticated: true,
      models: [{ id: 'test-model', efforts: ['low'] }]
    })
  })

  it('refuses its own patches where Codex may write without asking', async () => {
    const turn = async (access: AgentTurnRequest['access']) => {
      const events: AgentEvent[] = []
      const run = createAppServerRunner({ binary, permissions: createPermissionBroker() })
      await run(
        { ...request, access, cwd: directory },
        event => events.push(event),
        new AbortController().signal
      )
      return { ...parseReply(events), warned: events.some(event => event.type === 'status') }
    }
    const auto = await turn('auto')
    expect(auto.args.join(' ')).toContain('hooks.PreToolUse=[{matcher="^apply_patch$"')
    expect(auto.configuration.config.hooks.state).toEqual({
      'flags:pre_tool_use:0:0': { trusted_hash: 'sha256:patch' }
    })
    expect(auto).toMatchObject({ warned: false, turn: { approvalPolicy: 'on-request' } })

    // Without the hook nothing would keep a patch out of the project.
    vi.stubEnv('FAKE_CODEX_HOOKS', 'off')
    try {
      expect(await turn('full')).toMatchObject({
        warned: true,
        turn: { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } }
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('retires the active Codex process if the login changes during a turn', async () => {
    const warm = { codex: createWarmSessions<CodexSession>() }
    const run = createAppServerRunner({ binary, permissions: createPermissionBroker(), warm })
    const pids: number[] = []
    let resumeSessionId: string | null = null
    const turn = () =>
      run(
        { ...request, resumeSessionId },
        event => {
          if (event.type === 'session') resumeSessionId = event.providerSessionId
          if (event.type === 'text') {
            pids.push(JSON.parse(event.text).pid)
            if (pids.length === 1) warm.codex.closeAll()
          }
        },
        new AbortController().signal
      )
    try {
      await turn()
      await turn()
      expect(pids).toHaveLength(2)
      expect(pids[0]).not.toBe(pids[1])
    } finally {
      warm.codex.closeAll()
    }
  })

  it('keeps refusing patches when a waiting provider gets another access mode', async () => {
    const warm = { codex: createWarmSessions<CodexSession>() }
    const run = createAppServerRunner({ binary, permissions: createPermissionBroker(), warm })
    let resumeSessionId: string | null = null
    const turn = async (access: AgentTurnRequest['access']) => {
      const events: AgentEvent[] = []
      await run(
        { ...request, access, resumeSessionId, cwd: directory },
        event => events.push(event),
        new AbortController().signal
      )
      for (const event of events)
        if (event.type === 'session') resumeSessionId = event.providerSessionId
      return parseReply(events)
    }
    try {
      const ask = await turn('ask')
      const full = await turn('full')
      expect(full.pid).toBe(ask.pid)
      expect(full.configuration.config.hooks.state).toBeDefined()
      expect(full.turn.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
    } finally {
      warm.codex.closeAll()
    }
  })

  it('gives the Desk its own instructions and tools, and no shell', async () => {
    const events: AgentEvent[] = []
    const run = createAppServerRunner({
      binary,
      permissions: createPermissionBroker(),
      mcpOrigin: 'http://127.0.0.1:1234',
      openToolSession: () => toolSession('desk')
    })
    await run(
      { ...request, desk: true, cwd: directory },
      event => events.push(event),
      new AbortController().signal
    )
    const { args, configuration, turn } = parseReply(events)
    expect(args).toContain('features.shell_tool=false')
    expect(args.join(' ')).toContain('"StopAgent"')
    expect(args.join(' ')).not.toContain('"ApplyEdits"')
    expect(configuration.developerInstructions).toContain('You are the Desk')
    expect(turn.sandboxPolicy).toEqual({ type: 'readOnly' })
  })

  it('resumes the saved native thread with IDE file tools and no shell without a native project', async () => {
    const events: AgentEvent[] = []
    const run = createAppServerRunner({
      binary,
      permissions: createPermissionBroker(),
      mcpOrigin: 'http://127.0.0.1:9',
      openToolSession: () => toolSession('secret-token')
    })
    await run(
      { ...request, resumeSessionId: 'saved-thread' },
      event => events.push(event),
      new AbortController().signal
    )
    const data = parseReply(events)
    expect(data).toMatchObject({
      thread: 'saved-thread',
      configuration: { excludeTurns: true },
      turn: {
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly' }
      }
    })
    expect(data.args.join(' ')).toContain('default_tools_approval_mode="approve"')
    expect(data.args.join(' ')).toContain('tool_timeout_sec=960')
    // Codex keeps its own instructions and the user's MCP servers.
    expect(data.configuration.baseInstructions).toBeUndefined()
    expect(data.args.join(' ')).not.toContain('mcp_servers={')
    // Once per thread: context sent with a turn would stay in the conversation every time.
    expect(data.configuration.developerInstructions).toContain(SALP_INSTRUCTIONS)
    expect(data.turn.additionalContext).toBeUndefined()
    expect(data.turn.input[0].text).toBe('describe')
    expect(data.args.join(' ')).toContain('"Write"')
    expect(events[0]).toMatchObject({ type: 'session', providerSessionId: 'saved-thread' })
  })

  it.each([true, false])('routes an interactive native approval, allow=%s', async allow => {
    const permissions = createPermissionBroker()
    const events: AgentEvent[] = []
    const run = createAppServerRunner({ binary, permissions })
    await run(
      { ...request, cwd: directory, prompt: 'approval' },
      event => {
        events.push(event)
        if (event.type === 'permission') permissions.decide(event.requestId, allow)
      },
      new AbortController().signal
    )
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'permission', summary: 'write a file' })
    )
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text', text: allow ? 'accept' : 'decline' })
    )
  })

  it('waits for a real answer to a blocking agent question', async () => {
    const requestInput = async (questions: import('./protocol').AgentQuestion[]) => {
      expect(questions).toMatchObject([
        { id: 'choice', question: 'Which namespace?', options: [{ label: 'forest' }] }
      ])
      return { choice: { answers: ['forest'] } }
    }
    const events: AgentEvent[] = []
    await createAppServerRunner({ binary, permissions: createPermissionBroker(), requestInput })(
      { ...request, prompt: 'input' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text', text: '{"choice":{"answers":["forest"]}}' })
    )
  })

  it('releases a native question if the provider completes its turn without answering', async () => {
    const inputs = createQuestionBroker()
    const events: AgentEvent[] = []
    const run = createAppServerRunner({
      binary,
      permissions: createPermissionBroker(),
      requestInput: async (questions, emit, signal) => {
        const result = await inputs.request(questions, emit, signal)
        return result.status === 'answered' ? result.answers : {}
      }
    })
    await run(
      { ...request, prompt: 'input-close' },
      event => events.push(event),
      new AbortController().signal
    )
    const question = events.find(event => event.type === 'input')!
    if (question.type !== 'input') throw new Error('Missing input')
    expect(events).toContainEqual({
      type: 'inputResolved',
      requestId: question.requestId,
      status: 'cancelled'
    })
    expect(inputs.complete(question.requestId, { choice: { answers: ['late'] } })).toBe(false)
  })

  it('denies native approval requests without a native project folder', async () => {
    const events: AgentEvent[] = []
    await createAppServerRunner({ binary, permissions: createPermissionBroker() })(
      { ...request, prompt: 'approval' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(events.some(event => event.type === 'permission')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', text: 'decline' }))
  })

  it('fails a provider exit and releases an interrupted turn', async () => {
    const run = createAppServerRunner({ binary, permissions: createPermissionBroker() })
    await expect(
      run({ ...request, prompt: 'exit' }, () => {}, new AbortController().signal)
    ).rejects.toThrow('Codex exited')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 100)
    await run({ ...request, prompt: 'wait' }, () => {}, controller.signal).catch(error => {
      if (!controller.signal.aborted) throw error
    })
    clearTimeout(timer)
  })

  it("runs in the user's own CODEX_HOME", async () => {
    vi.stubEnv('CODEX_HOME', directory)
    vi.stubEnv('CODEX_THREAD_ID', 'the thread that started Salp')
    try {
      const events: AgentEvent[] = []
      await createAppServerRunner({ binary, permissions: createPermissionBroker() })(
        request,
        event => events.push(event),
        new AbortController().signal
      )
      expect(parseReply(events)).toMatchObject({ home: directory, parent: null })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    ['patch', 'decline', 0],
    ['elicit', 'accept', 1],
    ['elicit-form', 'cancel', 0],
    ['elicit-app:com.apple.Notes', 'accept', 1],
    ['elicit-app:dev.salplabs.ide', 'decline', 0],
    ['elicit-app:/Applications/Salp IDE.app', 'decline', 0]
  ])('answers a request of kind %s with %s', async (prompt, outcome, asked) => {
    const permissions = createPermissionBroker()
    const events: AgentEvent[] = []
    await createAppServerRunner({ binary, permissions })(
      { ...request, cwd: directory, prompt },
      event => {
        events.push(event)
        if (event.type === 'permission') permissions.decide(event.requestId, true)
      },
      new AbortController().signal
    )
    expect(events.filter(event => event.type === 'permission')).toHaveLength(asked)
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', text: outcome }))
  })

  it('forks a saved thread and shows what subagents do below their row', async () => {
    const events: AgentEvent[] = []
    await createAppServerRunner({ binary, permissions: createPermissionBroker() })(
      { ...request, resumeSessionId: 'saved', fork: true, prompt: 'subagent' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(events).toContainEqual({ type: 'session', providerSessionId: 'forked-saved' })
    const rows = events.filter(event => event.type === 'tool')
    expect(rows).toMatchObject([
      { id: 'agent-child', name: 'Agent', summary: 'scout', status: 'running' },
      { name: 'command', summary: 'ls', parentId: 'agent-child' },
      { id: 'agent-child', status: 'done', output: 'Found it' }
    ])
  })

  it('says when a usage limit stopped the turn and until when', async () => {
    const events: AgentEvent[] = []
    const run = createAppServerRunner({ binary, permissions: createPermissionBroker() })
    const failure = await run(
      { ...request, prompt: 'limit' },
      event => events.push(event),
      new AbortController().signal
    ).catch((error: unknown) => error)
    expect(events).toContainEqual({
      type: 'limits',
      windows: [expect.objectContaining({ usedPercent: 100, resetsAt: 2_000_000_000_000 })]
    })
    expect(failure).toBeInstanceOf(UsageLimitError)
    expect(failure).toMatchObject({ resetsAt: 2_000_000_000_000 })
  })

  it('keeps an interrupted child in error when its own completion arrives first', () => {
    const agents = createCodexAgents()
    const item = { type: 'subAgentActivity', agentThreadId: 'child' }
    agents.item('item/completed', { ...item, kind: 'started' })
    const updates = agents.push('child', 'turn/completed', { turn: { status: 'interrupted' } })
    expect(updates).toMatchObject([{ id: 'agent-child', status: 'error' }])
    expect(agents.item('item/completed', { ...item, kind: 'interrupted' })).toEqual([])
  })

  it('does not open a sign-in page after cancellation during initialization', async () => {
    const controller = new AbortController()
    const events: AgentEvent[] = []
    const login = codexLogin(binary, event => events.push(event), controller.signal)
    controller.abort()
    await login
    expect(events).toEqual([])
  })

  it('matches a completion delivered with the login response', async () => {
    vi.stubEnv('FAKE_CODEX_LOGIN', 'immediate')
    try {
      await expect(codexLogin(binary, () => {}, new AbortController().signal)).rejects.toThrow(
        'Immediate failure'
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('signs in through the app-server and hands the IDE the page to open', async () => {
    const events: AgentEvent[] = []
    await codexLogin(binary, event => events.push(event), new AbortController().signal)
    expect(events).toEqual([
      {
        type: 'signIn',
        url: 'https://auth.example.test/oauth/authorize?state=1',
        opened: false,
        acceptsCode: false
      }
    ])
  })

  it('reports a failed or cancelled sign-in', async () => {
    process.env.FAKE_CODEX_LOGIN = 'fail'
    try {
      await expect(codexLogin(binary, () => {}, new AbortController().signal)).rejects.toThrow(
        'Login cancelled'
      )
    } finally {
      delete process.env.FAKE_CODEX_LOGIN
    }
    process.env.FAKE_CODEX_LOGIN = 'wait'
    try {
      const controller = new AbortController()
      const login = codexLogin(binary, () => controller.abort(), controller.signal)
      await expect(login).resolves.toBeUndefined()
    } finally {
      delete process.env.FAKE_CODEX_LOGIN
    }
  })

  it('starts a fresh thread when Codex no longer has the saved one', async () => {
    const events: AgentEvent[] = []
    await createAppServerRunner({ binary, permissions: createPermissionBroker() })(
      { ...request, resumeSessionId: 'missing-thread' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'status',
        text: expect.stringContaining('new Codex session')
      })
    )
    expect(events).toContainEqual({ type: 'session', providerSessionId: 'fresh-thread' })
    expect(events.some(event => event.type === 'text')).toBe(true)
  })

  it('answers the next message of a conversation with the same process', async () => {
    const warm = { codex: createWarmSessions<CodexSession>() }
    const run = createAppServerRunner({ binary, permissions: createPermissionBroker(), warm })
    const ask = async (change: Partial<AgentTurnRequest>) => {
      const events: AgentEvent[] = []
      const signal = new AbortController().signal
      await run({ ...request, ...change }, event => events.push(event), signal)
      return parseReply(events).pid as number
    }
    try {
      const first = await ask({})
      expect(await ask({ resumeSessionId: 'fresh-thread' })).toBe(first)
      expect(await ask({ resumeSessionId: 'fresh-thread', access: 'full' })).toBe(first)
      // Set when the process starts, so it takes a new one.
      const search = await ask({ resumeSessionId: 'fresh-thread', webSearch: true })
      expect(search).not.toBe(first)
      await run.prewarm({ ...request, resumeSessionId: 'another' })
      expect(await ask({ resumeSessionId: 'fresh-thread', webSearch: true })).toBe(search)
    } finally {
      warm.codex.closeAll()
    }
  })

  it('steers the live turn with its exact provider id and expires admission on completion', async () => {
    const steering = createSteeringBroker()
    const events: AgentEvent[] = []
    const message = {
      clientTurnId: 'operation-1',
      messageId: 'message-1',
      prompt: 'Focus on selection',
      context: 'Open file: BP/entity.json'
    }
    expect(await steering.steer(message)).toBe(false)
    let sent!: Promise<boolean>
    const running = createAppServerRunner({
      binary,
      permissions: createPermissionBroker(),
      steering
    })(
      { ...request, prompt: 'wait', clientTurnId: 'operation-1' },
      event => {
        events.push(event)
        if (event.type === 'capabilities' && event.steering) sent = steering.steer(message)
      },
      new AbortController().signal
    )
    await running
    expect(await sent).toBe(true)
    const reply = events.find(event => event.type === 'text')
    if (reply?.type !== 'text') throw new Error('Missing steering reply')
    expect(JSON.parse(reply.text).steering).toMatchObject({
      threadId: 'fresh-thread',
      expectedTurnId: 'turn',
      clientUserMessageId: 'message-1',
      input: [{ text: 'Focus on selection' }, { text: expect.stringContaining('BP/entity.json') }]
    })
    expect(await steering.steer(message)).toBe(false)
  })

  it('streams message deltas and replaces them with the final item', () => {
    expect(mapAppServerEvent('item/agentMessage/delta', { itemId: 'reply', delta: 'Hi' })).toEqual([
      { type: 'text', id: 'reply', text: 'Hi', mode: 'append' }
    ])
    expect(
      mapAppServerEvent('item/completed', {
        item: { id: 'reply', type: 'agentMessage', text: 'Hi!' }
      })
    ).toEqual([{ type: 'text', id: 'reply', text: 'Hi!', mode: 'replace' }])
    // The live Codex path: images the tool showed the model reach the transcript.
    expect(
      mapAppServerEvent('item/completed', {
        item: {
          id: 'view',
          type: 'mcpToolCall',
          tool: 'ViewImage',
          arguments: { path: 'BP/pack_icon.png' },
          status: 'completed',
          result: {
            content: [
              { type: 'text', text: 'BP/pack_icon.png: 1×1 px' },
              { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
            ]
          }
        }
      })[0]
    ).toMatchObject({
      type: 'tool',
      name: 'ViewImage',
      summary: 'BP/pack_icon.png',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    })
  })
})

it('advertises only the captured supported tools to the Codex app-server and its owned MCP session', async () => {
  const capabilities = capabilityScenarios().browser
  const openToolSession = vi.fn(() => toolSession('capability-token'))
  const events: AgentEvent[] = []
  await createAppServerRunner({
    binary,
    permissions: createPermissionBroker(),
    mcpOrigin: 'http://127.0.0.1:9',
    openToolSession
  })({ ...request, capabilities }, event => events.push(event), new AbortController().signal)
  const event = events.find(event => event.type === 'text')
  if (event?.type !== 'text') throw new Error('No fixture configuration response')
  const data = JSON.parse(event.text) as { args: string[] }
  const catalog = data.args.find(value => value.startsWith('mcp_servers.salp=')) ?? ''
  expect(catalog).toContain('"GetCapabilities"')
  expect(catalog).toContain('"EditTexture"')
  expect(catalog).not.toContain('"ReadLints"')
  expect(catalog).not.toContain('"GitStatus"')
  expect(openToolSession).toHaveBeenCalledWith(capabilities, undefined)
})
