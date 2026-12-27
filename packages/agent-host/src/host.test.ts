import { expect, it, vi } from 'vite-plus/test'
import type { AgentEvent, AgentTurnRequest } from './protocol'
import type { ClaudeQuery } from './runners'
import { createAgentHost } from './host'

// The SDK is mocked; the host only needs a Claude Code path, not an installed CLI.
vi.stubEnv('SALP_AGENT_CLAUDE', '/not/spawned/claude')
const sdk = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: sdk.query,
  getSessionInfo: async () => null
}))
const request: AgentTurnRequest = {
  provider: 'claude',
  model: 'sonnet',
  effort: 'low',
  prompt: 'Help',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: null,
  access: 'ask',
  webSearch: false
}

it.each(['forest', 'free text namespace'])(
  'routes Claude AskUser directly to the sidebar and waiting provider (%s)',
  async answer => {
    const host = createAgentHost()
    const events: AgentEvent[] = []
    let result: unknown
    const query: ClaudeQuery = ({ options }) =>
      (async function* () {
        const servers = options!.mcpServers as { salp: { headers: { Authorization: string } } }
        expect(servers.salp).toMatchObject({ timeout: 960_000 })
        const token = servers.salp.headers.Authorization.replace('Bearer ', '')
        result = await host.callSessionTool(token, 'AskUser', {
          question: 'Which namespace?',
          options: [{ label: 'forest' }]
        })
        yield { type: 'result', subtype: 'success', result: 'Continuing with answer' }
      })()
    sdk.query.mockImplementation(query)
    const runner = await host.createHostRunner('http://127.0.0.1:1234')
    await runner(
      request,
      event => {
        events.push(event)
        if (event.type === 'input')
          host.completeAgentInput(event.requestId, { question: { answers: [answer] } })
      },
      new AbortController().signal
    )
    expect(events.filter(event => event.type === 'input')).toHaveLength(1)
    expect(events.some(event => event.type === 'toolRequest' || event.type === 'permission')).toBe(
      false
    )
    expect(result).toMatchObject({ ok: true })
    expect(JSON.parse((result as { output: string }).output)).toMatchObject({
      version: 1,
      status: 'answered',
      answers: { question: { answers: [answer] } }
    })
  }
)

it('releases a pending question when its provider session closes and rejects the expired token', async () => {
  const host = createAgentHost()
  let pending: ReturnType<typeof host.callSessionTool> | undefined
  let token = ''
  let id = ''
  sdk.query.mockImplementation(({ options }) =>
    (async function* () {
      const servers = options.mcpServers as { salp: { headers: { Authorization: string } } }
      token = servers.salp.headers.Authorization.replace('Bearer ', '')
      pending = host.callSessionTool(token, 'AskUser', { question: 'Choose?' })
      yield { type: 'result', subtype: 'success', result: 'Provider closed early' }
    })()
  )
  const runner = await host.createHostRunner('http://127.0.0.1:1234')
  await runner(
    request,
    event => {
      if (event.type === 'input') id = event.requestId
    },
    new AbortController().signal
  )
  expect(JSON.parse((await pending)!.output)).toMatchObject({ status: 'cancelled' })
  expect(host.completeAgentInput(id, { question: { answers: ['late'] } })).toBe(false)
  expect(await host.callSessionTool(token, 'AskUser', { question: 'New?' })).toMatchObject({
    ok: false
  })
})

it('omits the retired art guide and rejects stale calls', async () => {
  const host = createAgentHost()
  const events: AgentEvent[] = []
  let result: unknown
  const query: ClaudeQuery = ({ options }) =>
    (async function* () {
      const servers = options!.mcpServers as { salp: { headers: { Authorization: string } } }
      const token = servers.salp.headers.Authorization.replace('Bearer ', '')
      expect(host.getToolSession(token)?.tools.map(tool => tool.name)).not.toContain('ArtGuide')
      result = await host.callSessionTool(token, 'ArtGuide', {})
      yield { type: 'result', subtype: 'success', result: 'Done' }
    })()
  sdk.query.mockImplementation(query)
  const runner = await host.createHostRunner('http://127.0.0.1:1234')
  await runner(
    request,
    event => {
      events.push(event)
    },
    new AbortController().signal
  )
  expect(result).toMatchObject({ ok: false })
  expect(events.some(event => event.type === 'toolRequest' || event.type === 'permission')).toBe(
    false
  )
})
