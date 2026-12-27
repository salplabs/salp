import { expect, it, vi } from 'vite-plus/test'
import type { ClaudeQuery } from './runners'
import { createAgentHost } from './host'
import type { AgentEvent, AgentTurnRequest } from './protocol'
import { capabilityScenarios } from './test/capabilityScenarios'

// The SDK is mocked; the host only needs a Claude Code path, not an installed CLI.
vi.stubEnv('SALP_AGENT_CLAUDE', '/not/spawned/claude')
const sdk = vi.hoisted(() => ({ query: vi.fn(), getSessionInfo: vi.fn(async () => null) }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => sdk)

it('captures and enforces the same turn catalog in a real host session, including direct calls', async () => {
  const host = createAgentHost()
  let admitted!: () => void
  const started = new Promise<void>(resolve => {
    admitted = resolve
  })
  let complete!: () => void
  const finished = new Promise<void>(resolve => {
    complete = resolve
  })
  let token = ''
  let admittedOptions: Record<string, unknown> = {}
  const query: ClaudeQuery = ({ options }) =>
    (async function* () {
      admittedOptions = options!
      token = (
        options!.mcpServers as Record<string, { headers: { Authorization: string } }>
      ).salp!.headers.Authorization.slice(7)
      admitted()
      await finished
      yield { type: 'result', subtype: 'success', result: 'done' }
    })()
  sdk.query.mockImplementation(query)
  const run = await host.createHostRunner('http://127.0.0.1:9')
  const events: AgentEvent[] = []
  const capabilities = capabilityScenarios().browser
  const request: AgentTurnRequest = {
    provider: 'claude',
    model: 'model',
    effort: 'low',
    prompt: 'Inspect',
    context: null,
    cwd: null,
    resumeSessionId: null,
    clientSessionId: null,
    access: 'ask',
    webSearch: false,
    capabilities
  }
  const running = run(request, event => events.push(event), new AbortController().signal)
  try {
    await started
    const canUseTool = admittedOptions.canUseTool as (
      name: string,
      input: Record<string, unknown>
    ) => Promise<{ behavior: string }>
    expect(await canUseTool('mcp__salp__Read', {})).toMatchObject({ behavior: 'allow' })
    expect(await canUseTool('mcp__salp__ReadLints', {})).toMatchObject({ behavior: 'deny' })
    capabilities.analysis.state = 'ready'
    expect(host.getToolSession(token)?.tools.map(tool => tool.name)).not.toContain('ReadLints')
    const denied = await host.callSessionTool(token, 'ReadLints', {})
    expect(denied).toMatchObject({ ok: false, data: { error: { code: 'CAPABILITY_UNAVAILABLE' } } })
    expect(events.filter(event => event.type === 'toolRequest')).toHaveLength(0)
    const report = JSON.parse((await host.callSessionTool(token, 'GetCapabilities', {})).output)
    expect(report.capabilities.analysis.state).toBe('pending')
    const read = host.callSessionTool(token, 'Read', { path: 'BP/a.json' })
    const event = events.find(event => event.type === 'toolRequest')
    if (event?.type !== 'toolRequest') throw new Error('Missing admitted read')
    host.completeAgentTool(event.requestId, { ok: true, output: 'contents' })
    expect(await read).toMatchObject({ ok: true, output: 'contents' })
  } finally {
    complete()
    await running
  }
  expect(host.getToolSession(token)).toBeNull()
})
