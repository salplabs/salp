#!/usr/bin/env node
// App-server fixture using the real native host's HTTP MCP endpoint and bidirectional stdio.
import { createInterface } from 'node:readline'
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const config = process.argv.find(value => value.startsWith('mcp_servers.salp={')) ?? ''
const url = JSON.parse(/url=("(?:[^"\\]|\\.)*")/.exec(config)?.[1] ?? '""')
async function mcp(method, params, id) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.SALP_AGENT_MCP_TOKEN}`,
      'content-type': 'application/json',
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': '2025-11-25' })
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  return response.json()
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  const result = value => send({ id: message.id, result: value })
  switch (message.method) {
    case 'initialize':
      result({ userAgent: 'fixture/1' })
      break
    case 'config/read':
      result({ config: { mcp_servers: {} } })
      break
    case 'thread/start':
      result({ thread: { id: 'thread' } })
      break
    case 'turn/start': {
      result({ turn: { id: 'turn' } })
      await mcp(
        'initialize',
        {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fixture', version: '1' }
        },
        1
      )
      const listed = await mcp('tools/list', {}, 2)
      if (!listed.result.tools.some(tool => tool.name === 'ReadLints'))
        throw new Error('ReadLints is not listed')
      const called = await mcp('tools/call', { name: 'ReadLints', arguments: {} }, 3)
      send({
        method: 'item/completed',
        params: {
          threadId: 'thread',
          item: {
            id: 'tool',
            type: 'mcpToolCall',
            tool: 'ReadLints',
            arguments: {},
            status: 'completed',
            result: called.result
          }
        }
      })
      send({
        method: 'item/completed',
        params: {
          threadId: 'thread',
          item: { id: 'reply', type: 'agentMessage', text: 'Metadata round trip complete.' }
        }
      })
      send({
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }
      })
      break
    }
  }
}
