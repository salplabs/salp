import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  createAgentRunner,
  createClaudeRunner,
  type ClaudeQuery,
  type ClaudeSession
} from './runners'
import type { CodexSession } from './codex'
import { createWarmSessions } from './warmSessions'
import { createPermissionBroker } from './permissions'
import { createSteeringBroker } from './steering'
import { toolSession } from './test/toolSession'
import { createClaudeMapper } from './claudeMapper'
import { DESK_INSTRUCTIONS, SALP_INSTRUCTIONS } from './instructions'
import type { AgentEvent, AgentTurnRequest, AgentWriting } from './protocol'

afterEach(() => vi.unstubAllEnvs())

const request: AgentTurnRequest = {
  provider: 'claude',
  model: 'sonnet',
  effort: 'low',
  prompt: 'hi',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: 'thread-1',
  access: 'ask',
  webSearch: false
}

function recordingQuery() {
  const calls: Record<string, unknown>[] = []
  const query: ClaudeQuery = ({ options }) => {
    calls.push(options ?? {})
    return (async function* () {
      yield { type: 'result', subtype: 'success', session_id: 'thread-1', result: 'ok' }
    })()
  }
  return { calls, query }
}

describe('Claude Code runner', () => {
  it("runs the user's own Claude Code: their login, settings and tools, minus file tools", async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/home/me/.claude-work')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'the session that started Salp')
    const { calls, query } = recordingQuery()
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker()
    })(request, () => {}, new AbortController().signal)
    const env = calls[0]!.env as Record<string, string>
    expect(env.CLAUDE_CONFIG_DIR).toBe('/home/me/.claude-work')
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined()
    expect(calls[0]).toMatchObject({
      settingSources: ['user', 'project', 'local'],
      tools: { type: 'preset', preset: 'claude_code' },
      permissionMode: 'default',
      disallowedTools: expect.arrayContaining(['Write', 'Edit', 'Bash', 'WebSearch'])
    })
  })

  it('gives the Desk its own instructions and nothing that acts on files or commands', async () => {
    const { calls, query } = recordingQuery()
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker()
    })({ ...request, desk: true, cwd: process.cwd() }, () => {}, new AbortController().signal)
    expect(calls[0]).toMatchObject({
      tools: [],
      systemPrompt: DESK_INSTRUCTIONS,
      settingSources: ['user'],
      strictMcpConfig: true,
      disallowedTools: expect.arrayContaining(['Bash'])
    })
    expect(calls[0]).not.toHaveProperty('hooks')
  })

  it.each([
    ['auto', 'auto'],
    ['full', 'bypassPermissions']
  ] as const)('gives %s access the permission mode %s', async (access, mode) => {
    const { calls, query } = recordingQuery()
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker()
    })({ ...request, access }, () => {}, new AbortController().signal)
    expect(calls[0]!.permissionMode).toBe(mode)
  })

  it('asks before a tool the user added to Claude Code', async () => {
    const permissions = createPermissionBroker()
    let answer: unknown
    const query: ClaudeQuery = ({ options }) =>
      (async function* () {
        const admit = options!.canUseTool as (name: string, input: unknown) => Promise<unknown>
        answer = await admit('mcp__notes__Add', { title: 'Cow' })
        yield { type: 'result', subtype: 'success', session_id: 'thread-1', result: 'ok' }
      })()
    const asked: string[] = []
    await createClaudeRunner(query, permissions, { permissions })(
      request,
      event => {
        if (event.type !== 'permission') return
        asked.push(event.tool)
        permissions.decide(event.requestId, true)
      },
      new AbortController().signal
    )
    expect(asked).toEqual(['mcp__notes__Add'])
    expect(answer).toMatchObject({ behavior: 'allow' })
  })

  it("adds constant instructions to Claude Code's own and sends the facts beside the message as typed", async () => {
    const { calls, query } = recordingQuery()
    const contents: unknown[] = []
    const recording: ClaudeQuery = input => {
      const replies = query(input)
      return (async function* () {
        for await (const message of input.prompt) {
          contents.push(message.message.content)
          yield* replies
        }
      })()
    }
    await createClaudeRunner(recording, createPermissionBroker(), {
      permissions: createPermissionBroker()
    })(
      { ...request, context: 'Open file: BP/entities/cow.json' },
      () => {},
      new AbortController().signal
    )
    expect(contents).toEqual([
      [
        { type: 'text', text: 'hi' },
        { type: 'text', text: '<salp_ide>\nOpen file: BP/entities/cow.json\n</salp_ide>' }
      ]
    ])
    expect(calls[0]!.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: SALP_INSTRUCTIONS
    })
  })

  it('takes messages into the running turn until the reply is complete', async () => {
    const steering = createSteeringBroker()
    const events: AgentEvent[] = []
    const seen: unknown[] = []
    const message = { clientTurnId: 'turn-1', messageId: 'm', prompt: 'smaller', context: null }
    let steered: Promise<boolean> | undefined
    const query: ClaudeQuery = ({ prompt }) =>
      (async function* () {
        for await (const next of prompt) {
          seen.push((next.message.content as { text: string }[])[0]!.text)
          if (seen.length === 1) steered = steering.steer(message)
          else yield { type: 'result', subtype: 'success', session_id: 's', result: 'ok' }
        }
      })()
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker(),
      steering
    })(
      { ...request, clientTurnId: 'turn-1' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(await steered).toBe(true)
    expect(seen).toEqual(['hi', 'smaller'])
    expect(events).toContainEqual({ type: 'capabilities', steering: true })
    expect(await steering.steer({ ...message, messageId: 'late' })).toBe(false)
  })

  it('shows an edit while the model writes it', () => {
    const mapper = createClaudeMapper()
    const stream = (event: unknown) => mapper.push({ type: 'stream_event', event })
    expect(
      stream({
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 't', name: 'mcp__salp__ApplyEdits' }
      })
    ).toMatchObject([{ type: 'tool', id: 't', status: 'running' }])
    const json = JSON.stringify({
      edits: [
        { path: 'BP/a.json', contents: '{\n  "a": 1\n}' },
        { path: 'BP/b.lang', old_string: 'x=1', new_string: 'x=2' }
      ]
    })
    const events = [...json].flatMap(partial_json =>
      stream({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } })
    )
    const writing = events.map(event => (event as { writing: AgentWriting }).writing)
    expect(writing.map(step => `${step.path}:${step.lines}`)).toEqual([
      'BP/a.json:0',
      'BP/a.json:1',
      'BP/a.json:2',
      'BP/a.json:3',
      'BP/b.lang:0',
      'BP/b.lang:1'
    ])
    expect(writing[3]!.tail).toBe('{\n  "a": 1\n')
  })

  it('resumes a session Salp still has', async () => {
    const { calls, query } = recordingQuery()
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker(),
      claudeSessionExists: async () => true
    })({ ...request, resumeSessionId: 'thread-1' }, () => {}, new AbortController().signal)
    expect(calls[0]).toMatchObject({ resume: 'thread-1' })
  })

  it('uses Claude deferred MCP discovery while keeping captured tool admission authoritative', async () => {
    const { calls, query } = recordingQuery()
    const catalog = {
      version: 1 as const,
      project: { state: 'ready' as const },
      analysis: { state: 'pending' as const },
      knowledge: { state: 'unavailable' as const },
      features: {
        state: 'unavailable' as const,
        ids: [],
        vanilla: { state: 'unavailable' as const }
      },
      toolkits: [],
      git: { state: 'unavailable' as const },
      native: { state: 'unavailable' as const },
      rendering: { state: 'unavailable' as const },
      gpu: { state: 'unavailable' as const }
    }
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker(),
      mcpOrigin: 'https://salp.test',
      openToolSession: () => toolSession('session-token')
    })({ ...request, capabilities: catalog }, () => {}, new AbortController().signal)
    const options = calls[0]!
    expect(options.mcpServers).toMatchObject({
      salp: {
        url: 'https://salp.test/api/agent/mcp',
        headers: { Authorization: 'Bearer session-token' }
      }
    })
    expect((options.mcpServers as { salp: Record<string, unknown> }).salp.alwaysLoad).toBe(true)
    const admit = options.canUseTool as (
      name: string,
      input: Record<string, unknown>
    ) => Promise<{ behavior: string }>
    expect(await admit('ToolSearch', {})).toMatchObject({ behavior: 'allow' })
    expect(await admit('mcp__salp__Read', {})).toMatchObject({ behavior: 'allow' })
    expect(await admit('mcp__salp__ReadLints', {})).toMatchObject({ behavior: 'deny' })
    expect(await admit('mcp__salp__BedrockDocs', {})).toMatchObject({ behavior: 'deny' })
  })

  it('can return to Claude in the same IDE thread without reusing an existing native session id', async () => {
    const sessions = new Set<string>()
    const query: ClaudeQuery = ({ options }) =>
      (async function* () {
        const session =
          typeof options?.sessionId === 'string' ? options.sessionId : crypto.randomUUID()
        if (sessions.has(session)) throw new Error('Session ID is already in use')
        sessions.add(session)
        yield { type: 'result', subtype: 'success', session_id: session, result: 'ok' }
      })()
    const run = createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker()
    })
    await run(request, () => {}, new AbortController().signal)
    // Switching providers clears the native session while preserving the IDE thread id.
    await run({ ...request, resumeSessionId: null }, () => {}, new AbortController().signal)
    expect(sessions.size).toBe(2)
  })

  it.each([false, true])('reports a stream ending without a result (partial=%s)', async partial => {
    const events: AgentEvent[] = []
    const run = createAgentRunner({
      permissions: createPermissionBroker(),
      query: () =>
        (async function* () {
          if (partial) {
            yield { type: 'system', subtype: 'init', session_id: 'native' }
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'unfinished' }] }
            }
          }
        })()
    })
    await run(request, event => events.push(event), new AbortController().signal)
    expect(events.slice(-2)).toMatchObject([{ type: 'error' }, { type: 'done' }])
  })

  it('requires a new result when a steered answer starts after a completed reply', async () => {
    const steering = createSteeringBroker()
    const clientTurnId = 'turn-1'
    const events: AgentEvent[] = []
    const run = createAgentRunner({
      permissions: createPermissionBroker(),
      steering,
      query: ({ prompt }) =>
        (async function* () {
          let first = true
          for await (const _ of prompt) {
            if (!first) {
              yield {
                type: 'stream_event',
                event: {
                  type: 'content_block_delta',
                  delta: { type: 'text_delta', text: 'partial' }
                }
              }
              return
            }
            first = false
            await steering.steer({ clientTurnId, messageId: 'm', prompt: 'smaller', context: null })
            yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok' }
          }
        })()
    })
    await run(
      { ...request, clientTurnId },
      event => events.push(event),
      new AbortController().signal
    )
    expect(events.slice(-3)).toMatchObject([
      { type: 'text', text: 'partial' },
      { type: 'error' },
      { type: 'done' }
    ])
  })

  it('retires the active Claude process if the login changes during a turn', async () => {
    const warm = {
      claude: createWarmSessions<ClaudeSession>(),
      codex: createWarmSessions<CodexSession>()
    }
    const permissions = createPermissionBroker()
    const close = vi.fn()
    const query: ClaudeQuery = () =>
      Object.assign(
        (async function* () {
          warm.claude.closeAll()
          yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok' }
        })(),
        { close }
      )
    const run = createClaudeRunner(query, permissions, { permissions, warm })
    try {
      await run.prewarm(request)
      const session = await run(request, () => {}, new AbortController().signal)
      expect(close).toHaveBeenCalledOnce()
      expect(session).toBeNull()
    } finally {
      warm.claude.closeAll()
    }
  })

  it('keeps Claude Code running for the next message', async () => {
    const warm = {
      claude: createWarmSessions<ClaudeSession>(),
      codex: createWarmSessions<CodexSession>()
    }
    const closed = vi.fn()
    const started: unknown[] = []
    let dies = false
    const query: ClaudeQuery = ({ prompt, options }) => {
      started.push(options?.resume ?? null)
      const messages = (async function* () {
        for await (const _ of prompt) {
          if (dies) {
            dies = false
            return
          }
          yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok' }
        }
      })()
      return Object.assign(messages, { close: closed })
    }
    const permissions = createPermissionBroker()
    const run = createClaudeRunner(query, permissions, { permissions, warm })
    const ask = (change: Partial<AgentTurnRequest> = {}) =>
      run({ ...request, ...change }, () => {}, new AbortController().signal)
    await run.prewarm(request)
    await ask()
    await ask({ resumeSessionId: 'native' })
    expect(started).toEqual([null])
    expect(closed).not.toHaveBeenCalled()
    // Permissions are set when the process starts.
    await ask({ resumeSessionId: 'native', access: 'full' })
    expect(started).toEqual([null, 'native'])
    expect(closed).toHaveBeenCalledOnce()
    // One that ended while it waited is replaced without the user noticing.
    dies = true
    const again = ask({ resumeSessionId: 'native', access: 'full' })
    await vi.waitFor(() => expect(started).toHaveLength(3))
    await again
    warm.claude.closeAll()
  })

  it.each(['ends', 'rejects'])(
    'replays accepted steering when a warm first read %s',
    async failure => {
      const warm = {
        claude: createWarmSessions<ClaudeSession>(),
        codex: createWarmSessions<CodexSession>()
      }
      const steering = createSteeringBroker()
      const permissions = createPermissionBroker()
      const clientTurnId = 'turn-1'
      const message = { clientTurnId, messageId: 'm', prompt: 'smaller', context: 'cow' }
      const seen: unknown[] = []
      const accepted: boolean[] = []
      let first = true
      const query: ClaudeQuery = ({ prompt }) =>
        (async function* () {
          if (first) {
            first = false
            accepted.push(await steering.steer(message))
            accepted.push(await steering.steer({ ...message, messageId: 'n', prompt: 'blue' }))
            if (failure === 'rejects') throw new Error('warm session exited')
            return
          }
          // A retry with the same id should not enqueue the message twice.
          accepted.push(await steering.steer(message))
          for await (const next of prompt) {
            seen.push(next.message.content)
            yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok' }
          }
        })()
      const run = createClaudeRunner(query, permissions, { permissions, warm, steering })
      try {
        await run.prewarm(request)
        await run({ ...request, clientTurnId }, () => {}, new AbortController().signal)
        expect(accepted).toEqual([true, true, true])
        expect(seen).toEqual([
          [{ type: 'text', text: 'hi' }],
          [
            { type: 'text', text: 'smaller' },
            { type: 'text', text: '<salp_ide>\ncow\n</salp_ide>' }
          ],
          [
            { type: 'text', text: 'blue' },
            { type: 'text', text: '<salp_ide>\ncow\n</salp_ide>' }
          ]
        ])
      } finally {
        warm.claude.closeAll()
      }
    }
  )

  it('sends a suggestion after the turn, and gives way to a next turn that does not wait', async () => {
    const warm = {
      claude: createWarmSessions<ClaudeSession>(),
      codex: createWarmSessions<CodexSession>()
    }
    let suggest = () => {}
    const started = vi.fn()
    const query: ClaudeQuery = ({ prompt, options }) => {
      started(options?.promptSuggestions)
      const messages = (async function* () {
        for await (const _ of prompt) {
          yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok' }
          await new Promise<void>(resolve => (suggest = resolve))
          yield { type: 'prompt_suggestion', suggestion: 'Now test it' }
        }
      })()
      return Object.assign(messages, { close() {} })
    }
    const permissions = createPermissionBroker()
    const run = createAgentRunner({ query, permissions, warm })
    const turn = (change: Partial<AgentTurnRequest> = {}) => {
      const events: string[] = []
      const ended = run(
        { ...request, suggestions: true, ...change },
        event => events.push(event.type),
        new AbortController().signal
      )
      return { events, ended }
    }
    const first = turn()
    await vi.waitFor(() => expect(first.events).toContain('done'))
    const second = turn({ resumeSessionId: 'native' })
    await first.ended
    expect(first.events).not.toContain('suggestion')
    suggest()
    await vi.waitFor(() => expect(second.events).toContain('done'))
    expect(second.events).not.toContain('suggestion')
    suggest()
    await second.ended
    expect(second.events.slice(-2)).toEqual(['done', 'suggestion'])
    expect(started.mock.calls).toEqual([[true]])
    const { events, ended } = turn({ suggestions: undefined, resumeSessionId: 'native' })
    await ended
    expect(events.at(-1)).toBe('done')
    expect(started).toHaveBeenLastCalledWith(undefined)
    warm.claude.closeAll()
  })

  it('starts a fresh session when Claude Code no longer has the saved one', async () => {
    const { calls, query } = recordingQuery()
    const events: AgentEvent[] = []
    await createClaudeRunner(query, createPermissionBroker(), {
      permissions: createPermissionBroker(),
      claudeSessionExists: async () => false
    })(
      { ...request, resumeSessionId: 'thread-1' },
      event => events.push(event),
      new AbortController().signal
    )
    expect(calls[0]!.resume).toBeUndefined()
    expect(calls[0]!.sessionId).toBeUndefined()
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'status',
        text: expect.stringContaining('new Claude Code session')
      })
    )
  })
})
