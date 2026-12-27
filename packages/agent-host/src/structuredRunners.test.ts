import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vite-plus/test'
import { createClaudeMapper } from './claudeMapper'
import { mapAppServerEvent } from './codex'
import { RESULT_TEXT_PREFIX, type ToolResultData } from './toolResults'

const data: ToolResultData = {
  version: 1,
  checks: [{ kind: 'text', state: 'issues', errors: 1 }],
  diagnostics: [{ path: 'BP/a.json', line: 1, severity: 'error', message: 'Unbekannte Komponente' }]
}
const structured = { salpResult: 1 as const, ok: true, data }
const readable = { type: 'text' as const, text: 'Read diagnostics.' }
const compatibility = {
  type: 'text' as const,
  text: RESULT_TEXT_PREFIX + JSON.stringify(structured)
}

function claudeToolResult(content: string | (typeof readable)[], modern = false) {
  const mapper = createClaudeMapper()
  mapper.push({
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tool', name: 'mcp__salp__ReadLints', input: {} }]
    }
  })
  const message: SDKUserMessage = {
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tool', content }]
    },
    ...(modern ? { tool_use_result: { structuredContent: structured } } : {})
  }
  return mapper.push(message)
}

it.each([true, false])(
  'maps pinned Claude SDK tool-result shapes with structured fields available=%s',
  modern => {
    expect(claudeToolResult([readable, compatibility], modern)).toContainEqual({
      type: 'tool',
      id: 'tool',
      name: 'mcp__salp__ReadLints',
      summary: '{}',
      output: 'Read diagnostics.',
      status: 'done',
      data
    })
  }
)

it.each([true, false])(
  'maps Codex app-server fields with structured fields available=%s',
  modern => {
    const result = {
      content: [readable, compatibility],
      ...(modern ? { structuredContent: structured } : {})
    }
    const expected = {
      type: 'tool',
      id: 'tool',
      name: 'ReadLints',
      output: 'Read diagnostics.',
      status: 'done',
      data
    }
    expect(
      mapAppServerEvent('item/completed', {
        item: {
          id: 'tool',
          type: 'mcpToolCall',
          tool: 'ReadLints',
          arguments: {},
          status: 'completed',
          result
        }
      })
    ).toContainEqual(expect.objectContaining(expected))
  }
)

it('honors explicit legacy MCP execution failure and ignores unsupported metadata rather than inventing checks', () => {
  const event = mapAppServerEvent('item/completed', {
    item: {
      id: 'tool',
      type: 'mcpToolCall',
      tool: 'Build',
      status: 'completed',
      result: {
        content: [readable],
        isError: true,
        structuredContent: {
          salpResult: 1,
          ok: false,
          data: { version: 99, checks: [{ kind: 'build', state: 'passed' }] }
        }
      }
    }
  })
  expect(event).toContainEqual(
    expect.objectContaining({ status: 'error', output: 'Read diagnostics.' })
  )
  expect(event[0]).not.toHaveProperty('data')
})

it('retains typed facts when the pinned SDK flattens compatibility blocks into a tool-result string', () => {
  expect(claudeToolResult(readable.text + '\n' + compatibility.text)).toContainEqual(
    expect.objectContaining({ output: 'Read diagnostics.', data })
  )
})

it('ends a turn at a limit only when it is the turn’s own', () => {
  const ended = (parent_tool_use_id: string | null) => {
    const mapper = createClaudeMapper()
    const limit = { type: 'assistant', error: 'rate_limit', parent_tool_use_id, message: {} }
    return [...mapper.push(limit), ...mapper.push({ type: 'result', result: 'Done' })].map(
      event => event.type
    )
  }
  expect(ended(null)).toContain('error')
  expect(ended('subagent')).not.toContain('error')
})
