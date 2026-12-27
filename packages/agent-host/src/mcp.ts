import { sanitizeToolResult, type ToolResult } from './toolBroker'
import {
  RESULT_TEXT_PREFIX,
  modelNote,
  type StructuredToolOutput,
  type ToolResultData
} from './toolResults'
import { AGENT_TOOLS, CORE_TOOLS, IDE_TOOLS, toolEffects, type IdeToolSpec } from './tools'

export const MCP_PROTOCOL_VERSIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25'
] as const
export type McpProtocolState = { version?: (typeof MCP_PROTOCOL_VERSIONS)[number] }
export type McpToolSession = {
  tools?: readonly IdeToolSpec[]
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
  /** Keeps what a call reported for its transcript row, so the model need not carry it. */
  record?: (callId: string, data: ToolResultData) => void
  /** Retained by the host's authenticated tool-session owner, never by a request-global variable. */
  protocol?: McpProtocolState
  /** MCP-Protocol-Version from HTTP. Absent headers retain the negotiated/legacy behavior. */
  protocolVersion?: string
}

const INSTRUCTIONS =
  'Salp IDE tools. Paths are project-relative; changes go through IDE review and resource owners.'
const LEGACY_VERSION = '2025-03-26'
function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0' as const, id: id ?? null, result }
}
function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id: id ?? null, error: { code, message } }
}
function supported(version: unknown): version is (typeof MCP_PROTOCOL_VERSIONS)[number] {
  return MCP_PROTOCOL_VERSIONS.includes(version as (typeof MCP_PROTOCOL_VERSIONS)[number])
}
function argumentsOf(params: Record<string, unknown>): Record<string, unknown> | null {
  if (params.arguments === undefined) return {}
  return params.arguments &&
    typeof params.arguments === 'object' &&
    !Array.isArray(params.arguments)
    ? (params.arguments as Record<string, unknown>)
    : null
}

/** How Claude Code and Codex name the call in their own events. */
function providerCallId(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object') return null
  const { 'claudecode/toolUseId': claude, callId: codex } = meta as Record<string, unknown>
  const id = claude ?? codex
  return typeof id === 'string' && id ? id : null
}

/** Annotations describe potential effects; canonical workspace/permission enforcement remains authoritative. */
export function toolAnnotations(tool: IdeToolSpec) {
  const effects = toolEffects(tool)
  const writes = effects.some(effect => ['project_write', 'output_publish'].includes(effect))
  const changesThread = AGENT_TOOLS.has(tool.name) && tool.name !== 'ReadAgents'
  const createsOnly = tool.name === 'CreateModelTexture'
  return {
    readOnlyHint: !writes && !changesThread,
    destructiveHint: writes && !createsOnly,
    idempotentHint: !writes && !changesThread && !effects.includes('user_input'),
    openWorldHint: effects.includes('external_read')
  }
}

async function handleOne(
  message: unknown,
  session: McpToolSession,
  protocol: McpProtocolState
): Promise<unknown | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message))
    return rpcError(null, -32600, 'Invalid MCP request.')
  const body = message as Record<string, unknown>
  const method = typeof body.method === 'string' ? body.method : ''
  const hasId = Object.prototype.hasOwnProperty.call(body, 'id')
  if (!method) return rpcError(body.id, -32600, 'MCP method is missing.')
  if (method.startsWith('notifications/')) return null
  if (!hasId) return null
  const params =
    body.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {}
  if (method === 'initialize') {
    // Missing versions support existing Salp clients; unsupported explicit versions negotiate our latest.
    protocol.version =
      params.protocolVersion === undefined
        ? LEGACY_VERSION
        : supported(params.protocolVersion)
          ? params.protocolVersion
          : MCP_PROTOCOL_VERSIONS.at(-1)!
    return rpcResult(body.id, {
      protocolVersion: protocol.version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'salp', version: '2.0.0' },
      instructions: INSTRUCTIONS
    })
  }
  if (
    session.protocolVersion !== undefined &&
    (!supported(session.protocolVersion) ||
      (protocol.version !== undefined && session.protocolVersion !== protocol.version))
  )
    return rpcError(
      body.id,
      -32600,
      'MCP-Protocol-Version does not match the supported session version.'
    )
  const version =
    protocol.version ??
    (supported(session.protocolVersion) ? session.protocolVersion : LEGACY_VERSION)
  if (method === 'ping') return rpcResult(body.id, {})
  if (method === 'tools/list') {
    return rpcResult(body.id, {
      tools: (session.tools ?? IDE_TOOLS).map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(version >= LEGACY_VERSION
          ? {
              annotations: toolAnnotations(tool),
              _meta: {
                'salp/effects': toolEffects(tool),
                'anthropic/alwaysLoad': CORE_TOOLS.has(tool.name)
              }
            }
          : {})
      }))
    })
  }
  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    if (!(session.tools ?? IDE_TOOLS).some(tool => tool.name === name))
      return rpcError(body.id, -32602, `Unknown tool ${name}.`)
    const args = argumentsOf(params)
    if (!args) return rpcError(body.id, -32602, 'Tool arguments must be an object.')
    let result: ToolResult
    try {
      result = sanitizeToolResult(await session.call(name, args))
    } catch (error) {
      result = sanitizeToolResult({
        ok: false,
        output: error instanceof Error ? error.message : 'The tool failed.',
        data: { version: 1, error: { code: 'TOOL_EXECUTION_FAILED', retryable: false } }
      })
    }
    const structured: StructuredToolOutput = {
      salpResult: 1,
      ok: result.ok,
      ...(result.data ? { data: result.data } : {})
    }
    const callId = providerCallId(params._meta)
    const recorded = !!(result.data && callId && session.record)
    if (recorded) session.record!(callId!, result.data!)
    const note = recorded ? modelNote(result.data!, result.output) : null
    return rpcResult(body.id, {
      content: [
        { type: 'text', text: result.output },
        ...(result.images ?? []).map(image => ({
          type: 'image',
          data: image.data,
          mimeType: image.mimeType
        })),
        ...(note ? [{ type: 'text', text: note }] : []),
        // For a client that does not name its call. As text, not `structuredContent`: Claude Code shows the model only that one when a
        // result has both, so the output above would never reach it.
        ...(result.data && !recorded
          ? [{ type: 'text', text: RESULT_TEXT_PREFIX + JSON.stringify(structured) }]
          : [])
      ],
      isError: !result.ok
    })
  }
  return rpcError(body.id, -32601, `Unknown MCP method ${method}.`)
}

/** Answer one authenticated session's JSON-RPC message or legacy batch. Notifications return null. */
export async function handleMcpRpc(
  body: unknown,
  session: McpToolSession
): Promise<unknown | null> {
  const protocol = session.protocol ?? {}
  if (Array.isArray(body)) {
    const replies = []
    for (const message of body) {
      const reply = await handleOne(message, session, protocol)
      if (reply) replies.push(reply)
    }
    return replies
  }
  return handleOne(body, session, protocol)
}
