import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { expect, it } from 'vite-plus/test'
import { handleMcpRpc, type McpProtocolState } from './mcp'
import { RESULT_TEXT_PREFIX } from './toolResults'

it('negotiates and returns readable results through the installed Claude SDK MCP peer without a model turn', async () => {
  const require = createRequire(
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
  )
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const {
    StreamableHTTPClientTransport
  } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const protocol: McpProtocolState = {}
  const methods: string[] = []
  const data = {
    version: 1 as const,
    checks: [{ kind: 'text' as const, state: 'passed' as const }]
  }
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString())
    methods.push(body.method)
    const reply = await handleMcpRpc(body, {
      protocol,
      protocolVersion: request.headers['mcp-protocol-version'] as string | undefined,
      call: async () => ({ ok: true, output: 'No diagnostics.', data })
    })
    if (reply === null) response.writeHead(202).end()
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
  })
  const client = new Client({ name: 'salp-contract-test', version: '1.0.0' }, { capabilities: {} })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test server address')
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`))
    )
    await client.listTools()
    const result = await client.callTool({ name: 'ReadLints', arguments: {} })
    expect(result).toMatchObject({
      isError: false,
      content: [
        { type: 'text', text: 'No diagnostics.' },
        {
          type: 'text',
          text: RESULT_TEXT_PREFIX + JSON.stringify({ salpResult: 1, ok: true, data })
        }
      ]
    })
    expect(methods).toEqual(
      expect.arrayContaining([
        'initialize',
        'notifications/initialized',
        'tools/list',
        'tools/call'
      ])
    )
  } finally {
    await client.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
