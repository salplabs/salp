import { beforeEach, expect, it, vi } from 'vite-plus/test'
import type { McpProtocolState } from '@salpland/agent-host/mcp'

const ports = vi.hoisted(() => ({
  session: { mcp: {} as McpProtocolState },
  call: vi.fn(),
  access: vi.fn()
}))
vi.mock('h3', () => ({
  defineHandler: (handler: unknown) => handler,
  readBody: async (event: { body: unknown }) => event.body
}))
vi.mock('../../../server/utils/agentAccess', () => ({ requireAgentAccess: ports.access }))
vi.mock('../../../server/utils/agentHost', () => ({
  getToolSession: (token: string) => (token === 'owned-session' ? ports.session : null),
  callSessionTool: ports.call
}))
import route from '../../../server/api/agent/mcp.post'

function event(body: unknown, headers: Record<string, string> = {}) {
  return {
    body,
    req: { headers: new Headers({ authorization: 'Bearer owned-session', ...headers }) },
    res: { status: 200 }
  }
}
const request = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 1, method, params })
beforeEach(() => {
  ports.session.mcp = {}
  vi.clearAllMocks()
})

it('retains session negotiation and modern structured data through the h3 Request headers', async () => {
  expect(
    await route(event(request('initialize', { protocolVersion: '2025-11-25' })) as never)
  ).toMatchObject({ result: { protocolVersion: '2025-11-25' } })
  expect(ports.session.mcp.version).toBe('2025-11-25')
  const data = { version: 1, checks: [{ kind: 'text', state: 'passed' }] }
  ports.call.mockResolvedValue({ ok: true, output: 'No new issues.', data })
  expect(
    await route(
      event(request('tools/call', { name: 'ReadLints', arguments: {} }), {
        'mcp-protocol-version': '2025-11-25'
      }) as never
    )
  ).toMatchObject({
    result: {
      content: [
        { type: 'text', text: 'No new issues.' },
        { type: 'text', text: expect.stringContaining(JSON.stringify(data)) }
      ],
      isError: false
    }
  })
  expect(ports.call).toHaveBeenCalledWith('owned-session', 'ReadLints', {})
  expect(ports.access).toHaveBeenCalledWith(expect.anything(), 'mcp')
})

it('rejects a mismatched protocol header before effects', async () => {
  ports.session.mcp.version = '2025-11-25'
  expect(
    await route(
      event(request('tools/call', { name: 'Read', arguments: { path: 'state.json' } }), {
        'mcp-protocol-version': '2025-03-26'
      }) as never
    )
  ).toMatchObject({ error: { code: -32600 } })
  expect(ports.call).not.toHaveBeenCalled()
})

it('uses h3 response statuses for expired sessions and notifications', async () => {
  const expired = event(request('tools/list'), { authorization: 'Bearer expired' })
  expect(await route(expired as never)).toMatchObject({ error: { code: -32001 } })
  expect(expired.res.status).toBe(401)
  const notification = event({ jsonrpc: '2.0', method: 'notifications/initialized' })
  expect(await route(notification as never)).toBeNull()
  expect(notification.res.status).toBe(202)
  expect(ports.call).not.toHaveBeenCalled()
})
