import { expect, it, vi } from 'vite-plus/test'
import { toolEffects } from './tools'
import { toolAnnotations, handleMcpRpc, MCP_PROTOCOL_VERSIONS, type McpToolSession } from './mcp'
import type { ToolResult } from './toolBroker'
import { RESULT_TEXT_PREFIX } from './toolResults'

function session(): McpToolSession {
  return {
    protocol: {},
    call: vi.fn(async (): Promise<ToolResult> => ({
      ok: true,
      output: 'Readable result.',
      data: { version: 1, checks: [{ kind: 'text', state: 'passed' }] }
    }))
  }
}
const request = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 1, method, params })
async function result(session: McpToolSession, method: string, params?: unknown) {
  return (
    (await handleMcpRpc(request(method, params), session)) as { result: Record<string, unknown> }
  ).result
}

it.each(MCP_PROTOCOL_VERSIONS)(
  'negotiates %s per authenticated session and sends every result as readable content',
  async version => {
    const owner = session()
    expect(
      await result(owner, 'initialize', {
        protocolVersion: version,
        capabilities: { sampling: {}, tasks: {} }
      })
    ).toMatchObject({ protocolVersion: version, capabilities: { tools: { listChanged: false } } })
    const called = await result(owner, 'tools/call', { name: 'ReadLints', arguments: {} })
    // Claude Code hides `content` from the model when this is present.
    expect(called).not.toHaveProperty('structuredContent')
    expect(called.content).toEqual(
      expect.arrayContaining([
        { type: 'text', text: 'Readable result.' },
        expect.objectContaining({ type: 'text', text: expect.stringContaining(RESULT_TEXT_PREFIX) })
      ])
    )
    expect(owner.protocol?.version).toBe(version)
  }
)

it('falls back to its latest supported version and rejects mismatched HTTP headers before effects', async () => {
  const owner = session()
  expect(await result(owner, 'initialize', { protocolVersion: '2099-01-01' })).toMatchObject({
    protocolVersion: '2025-11-25'
  })
  owner.protocolVersion = '2025-03-26'
  expect(
    await handleMcpRpc(request('tools/call', { name: 'Read', arguments: {} }), owner)
  ).toMatchObject({ error: { code: -32600 } })
  expect(owner.call).not.toHaveBeenCalled()
})

it('preserves legacy clients without initialization, handles notifications, and validates argument containers', async () => {
  const owner = session()
  expect(await handleMcpRpc({ method: 'notifications/initialized' }, owner)).toBeNull()
  expect(
    await handleMcpRpc(request('tools/call', { name: 'Read', arguments: [] }), owner)
  ).toMatchObject({ error: { code: -32602 } })
  expect(await handleMcpRpc(request('tools/call', { name: 'Unknown' }), owner)).toMatchObject({
    error: { code: -32602 }
  })
  expect(owner.call).not.toHaveBeenCalled()
})

it('reports execution errors with readable metadata and truthful effect annotations', async () => {
  const owner = session()
  await result(owner, 'initialize', { protocolVersion: '2025-11-25' })
  owner.call = async () => {
    throw new Error('Storage failed')
  }
  const failed = await result(owner, 'tools/call', { name: 'Read', arguments: {} })
  expect(failed).toMatchObject({
    isError: true,
    content: [
      { type: 'text', text: 'Storage failed' },
      { type: 'text', text: expect.stringContaining('TOOL_EXECUTION_FAILED') }
    ]
  })
  const list = (await result(owner, 'tools/list')) as {
    tools: { name: string; annotations: unknown }[]
  }
  const annotations = (name: string) => list.tools.find(tool => tool.name === name)?.annotations
  expect(annotations('Read')).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  })
  expect(annotations('CreateModelTexture')).toMatchObject({
    readOnlyHint: false,
    destructiveHint: false
  })
  expect(annotations('Write')).toMatchObject({ destructiveHint: true })
  expect(annotations('Build')).toMatchObject({ readOnlyHint: false, destructiveHint: true })
  for (const name of ['StartAgent', 'MessageAgent', 'StopAgent']) {
    expect(annotations(name), name).toMatchObject({ readOnlyHint: false, idempotentHint: false })
  }
  expect(annotations('ReadAgents')).toMatchObject({ readOnlyHint: true, idempotentHint: true })
  expect(annotations('BedrockDocs')).toMatchObject({ openWorldHint: true })
})

it('declares isolated visual execution separately from project writes and output publication', () => {
  const tool = { name: 'PreviewParticle', mutating: false, inputSchema: {}, description: 'Preview' }
  expect(toolEffects(tool)).toEqual(['project_read', 'project_execute'])
  expect(toolAnnotations(tool)).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  })
})

it('keeps what a call reports beside its text in the host, and sends only what the next call needs', async () => {
  const owner = session()
  const data = {
    version: 1 as const,
    checks: [{ kind: 'text' as const, state: 'passed' as const }],
    revisions: [{ path: 'BP/a.json', after: 'rev_1a2b3c4d' }]
  }
  owner.call = async () => ({ ok: true, output: 'Written.', data })
  owner.record = vi.fn()
  for (const _meta of [{ 'claudecode/toolUseId': 'call' }, { callId: 'call' }]) {
    const { content } = await result(owner, 'tools/call', { name: 'Write', arguments: {}, _meta })
    const text = (content as { text: string }[]).map(part => part.text).join('\n')
    expect(text).toContain('Written.')
    expect(text).toContain('rev_1a2b3c4d')
    expect(text).not.toContain('checks')
    expect(owner.record).toHaveBeenLastCalledWith('call', data)
  }
})
