import { defineHandler, readBody } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { callSessionTool, getToolSession } from '../../utils/agentHost'
import { handleMcpRpc } from '@salplabs/agent-host/mcp'

export default defineHandler(async event => {
  requireAgentAccess(event, 'mcp')
  const header = event.req.headers.get('authorization') ?? ''
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
  const session = token ? getToolSession(token) : null
  if (!session) {
    event.res.status = 401
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'Salp tool session is not active.' }
    }
  }
  const reply = await handleMcpRpc(await readBody(event), {
    tools: session.tools,
    call: (name, args) => callSessionTool(token, name, args),
    record: session.record,
    protocol: session.mcp,
    protocolVersion: event.req.headers.get('mcp-protocol-version') ?? undefined
  })
  if (reply == null) {
    event.res.status = 202
    return null
  }
  return reply
})
