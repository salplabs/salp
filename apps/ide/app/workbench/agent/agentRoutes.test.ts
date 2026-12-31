import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { agentListener } from '../../../server/agent'
import { agentClientToken } from '../../../server/utils/agentAccess'
import type { AgentEvent, AgentTurnRequest } from '@salplabs/agent-host/protocol'

const host = vi.hoisted(() => ({
  agentHostStatus: vi.fn(),
  createHostRunner: vi.fn(),
  getToolSession: vi.fn(),
  callSessionTool: vi.fn(),
  steerAgentTurn: vi.fn(),
  decideAgentPermission: vi.fn(),
  completeAgentInput: vi.fn(),
  completeAgentTool: vi.fn()
}))
vi.mock('../../../server/utils/agentHost', () => host)

let server: Server
let origin: string
const turn = { provider: 'codex', model: 'test', effort: 'medium', prompt: 'Hello' }
const headers = () => ({
  'content-type': 'application/json',
  'x-salp-agent-client': agentClientToken,
  origin
})
const post = (path: string, body: unknown) =>
  fetch(`${origin}${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) })

beforeEach(async () => {
  vi.resetAllMocks()
  vi.stubEnv('SALP_AGENT_HOST', '1')
  host.agentHostStatus.mockResolvedValue({ providers: [] })
  server = createServer(agentListener)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close(error => (error ? reject(error) : resolve()))
  )
  vi.unstubAllEnvs()
})

describe('local agent HTTP routes', () => {
  it('serves status with an uncached client token and leaves unknown paths unmatched', async () => {
    const response = await fetch(`${origin}/status`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ providers: [], clientToken: agentClientToken })
    const missing = await fetch(`${origin}/missing`)
    expect(missing.status).toBe(404)
  })

  it('rejects disabled hosts and cross-origin requests before consulting the provider', async () => {
    vi.stubEnv('SALP_AGENT_HOST', '0')
    expect((await fetch(`${origin}/status`)).status).toBe(403)
    vi.stubEnv('SALP_AGENT_HOST', '1')
    expect(
      (await fetch(`${origin}/status`, { headers: { origin: 'https://elsewhere.example' } })).status
    ).toBe(403)
    expect(
      (await fetch(`${origin}/status`, { headers: { 'sec-fetch-site': 'cross-site' } })).status
    ).toBe(403)
    expect(host.agentHostStatus).not.toHaveBeenCalled()
  })

  it('checks the client token before reading bodies and preserves actionable validation errors', async () => {
    const denied = await fetch(`${origin}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{'
    })
    expect(denied.status).toBe(401)
    expect(await denied.json()).toMatchObject({ message: 'Refresh the Agent host connection.' })
    const invalid = await post('/turn', {})
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('cache-control')).toBe('no-store')
    expect(await invalid.json()).toMatchObject({ message: 'Invalid agent request.' })
    const malformed = await fetch(`${origin}/turn`, {
      method: 'POST',
      headers: headers(),
      body: '{'
    })
    expect(malformed.status).toBe(400)
    expect(host.createHostRunner).not.toHaveBeenCalled()
  })

  it('handles tool, permission, input and steering requests with their existing payload contracts', async () => {
    host.completeAgentTool.mockReturnValue(true)
    expect(
      await (
        await post('/tool', { requestId: 'tool', ok: true, output: 'x'.repeat(100_001) })
      ).json()
    ).toEqual({ ok: true })
    expect(host.completeAgentTool).toHaveBeenCalledWith(
      'tool',
      expect.objectContaining({
        ok: true,
        data: expect.objectContaining({
          completeness: expect.objectContaining({ complete: false })
        })
      })
    )
    const sanitized = host.completeAgentTool.mock.calls.at(-1)![1] as {
      output: string
      images?: unknown
    }
    expect(new TextEncoder().encode(JSON.stringify(sanitized.output)).length).toBeLessThanOrEqual(
      100_000
    )
    expect(sanitized.output).toMatch(/\n…\[truncated\]$/)
    expect(sanitized).not.toHaveProperty('images')
    const invalidPermission = await post('/permission', {})
    expect(invalidPermission.status).toBe(400)
    expect(await invalidPermission.json()).toEqual({ ok: false })
    host.decideAgentPermission.mockReturnValue(true)
    expect(
      await (await post('/permission', { requestId: 'permission', allow: false })).json()
    ).toEqual({ ok: true })
    expect(host.decideAgentPermission).toHaveBeenCalledWith('permission', false)
    host.completeAgentInput.mockReturnValue(true)
    const answers = { question: { answers: ['yes'] } }
    expect(await (await post('/input', { requestId: 'input', answers })).json()).toEqual({
      ok: true
    })
    expect(host.completeAgentInput).toHaveBeenCalledWith('input', answers)
    host.steerAgentTurn.mockResolvedValue(true)
    const steer = { clientTurnId: 'turn', messageId: 'message', prompt: 'Continue', context: null }
    expect(await (await post('/steer', steer)).json()).toEqual({ accepted: true })
    expect(host.steerAgentTurn).toHaveBeenCalledWith(steer)
  })

  it('starts a provider ahead of its turn', async () => {
    const prewarm = vi.fn(async () => {})
    host.createHostRunner.mockResolvedValue({ prewarm })
    expect(await (await post('/warm', turn)).json()).toEqual({ ok: true })
    expect(prewarm).toHaveBeenCalledWith(expect.objectContaining({ model: 'test' }))
    expect((await post('/warm', {})).status).toBe(400)
  })

  it('keeps MCP bearer authentication separate and acknowledges notifications without a body', async () => {
    const denied = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    expect(denied.status).toBe(401)
    expect(await denied.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32001 } })
    host.getToolSession.mockReturnValue({})
    const accepted = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer session' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    })
    expect(host.getToolSession).toHaveBeenCalledWith('session')
    expect(accepted.status).toBe(202)
    expect(accepted.headers.get('cache-control')).toBe('no-store')
    expect(await accepted.text()).toBe('')
  })

  it('streams a complete turn after the request body has finished', async () => {
    let runSignal: AbortSignal | undefined
    host.createHostRunner.mockResolvedValue(
      async (
        _request: AgentTurnRequest,
        send: (event: AgentEvent) => void,
        signal: AbortSignal
      ) => {
        runSignal = signal
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(signal.aborted).toBe(false)
        send({ type: 'text', id: 'reply', text: 'Ready', mode: 'replace' })
        send({ type: 'done' })
      }
    )
    const response = await post('/turn', turn)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store, no-transform')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    expect(
      (await response.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    ).toEqual([{ type: 'text', id: 'reply', text: 'Ready', mode: 'replace' }, { type: 'done' }])
    expect(host.createHostRunner).toHaveBeenCalledWith(origin)
    expect(runSignal?.aborted).toBe(true)
  })

  it('aborts the provider when the HTTP response disconnects', async () => {
    let stopped = false
    host.createHostRunner.mockResolvedValue(
      async (
        _request: AgentTurnRequest,
        send: (event: AgentEvent) => void,
        signal: AbortSignal
      ) => {
        send({ type: 'status', text: 'Running' })
        await new Promise<void>(resolve =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        stopped = true
      }
    )
    const control = new AbortController()
    const response = await fetch(`${origin}/turn`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(turn),
      signal: control.signal
    })
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('Running')
    control.abort()
    await reader.cancel().catch(() => {})
    await vi.waitFor(() => expect(stopped).toBe(true))
  })
})
