import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { fetchAgentStatus, streamAgentTurn, steerAgentTurn } from './client'
import type { AgentTurnRequest } from '@salpland/agent-host/protocol'

const request: AgentTurnRequest = {
  provider: 'codex',
  model: 'gpt-6-luna',
  effort: 'low',
  prompt: 'Read a file',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: null,
  access: 'ask',
  webSearch: false
}
afterEach(() => vi.unstubAllGlobals())

describe('agent host reconnect', () => {
  it('waits for explicit browser steering acceptance and preserves a rejected prompt for the caller', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: false })))
    vi.stubGlobal('fetch', fetchMock)
    const message = {
      clientTurnId: 'turn',
      messageId: 'message',
      prompt: 'Focus here',
      context: null
    }
    const control = new AbortController()
    expect(await steerAgentTurn(message, control.signal)).toBe(true)
    expect(await steerAgentTurn(message, control.signal)).toBe(false)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agent/steer',
      expect.objectContaining({ body: JSON.stringify(message), signal: control.signal })
    )
    control.abort()
    expect(await steerAgentTurn(message, control.signal)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('refreshes an expired client token once before retrying a rejected turn', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ providers: [], clientToken: 'old' })))
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ providers: [], clientToken: 'fresh' })))
      .mockResolvedValueOnce(new Response('{"type":"done"}\n'))
    vi.stubGlobal('fetch', fetchMock)
    await fetchAgentStatus()
    await streamAgentTurn(request, () => {}, new AbortController().signal)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls[3]?.[1].headers['x-salp-agent-client']).toBe('fresh')
  })

  it('shows a readable server error without its stack or raw JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            statusMessage: 'The host is disabled.',
            stack: ['/private/server.ts']
          }),
          { status: 403 }
        )
      )
    )
    await expect(streamAgentTurn(request, () => {}, new AbortController().signal)).rejects.toThrow(
      'The host is disabled.'
    )
  })

  it('reports a truncated response instead of treating it as a successful turn', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{"type":"status","text":"Started"}\n'))
    )
    await expect(streamAgentTurn(request, () => {}, new AbortController().signal)).rejects.toThrow(
      'ended early'
    )
  })
})

it('submits bounded optional structured metadata to the browser host', async () => {
  const { submitAgentTool } = await import('./client')
  const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}'))
  vi.stubGlobal('fetch', fetchMock)
  const data = {
    version: 1 as const,
    checks: [{ kind: 'text' as const, state: 'pending' as const }]
  }
  await submitAgentTool('tool', true, 'Written', [], data)
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
    requestId: 'tool',
    ok: true,
    output: 'Written',
    data
  })
})
