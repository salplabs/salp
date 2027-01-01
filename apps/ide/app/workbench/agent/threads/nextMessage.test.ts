// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { closeAgents, loadError, resetAgent, setup } from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { fetchAgentStatus, streamAgentTurn, submitAgentTool } from '../client'
import { createMemoryThreadStore } from './threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('the next message', () => {
  it('passes external attachments into the turn and serves their content through Read', async () => {
    const { agent, id, host } = setup()
    const file = {
      id: 'external',
      name: 'notes.txt',
      read: async () => new TextEncoder().encode('Reference details'),
      write: vi.fn()
    }
    agent.next.attach(id, [file, file])
    const [path] = agent.next.mentionsNow(id)
    expect(agent.next.mentionsNow(id)).toHaveLength(1)
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      expect(request.context).toContain(path)
      expect(request.context).toContain('Use the Salp Read tool')
      await emit({ type: 'toolRequest', requestId: 'attachment', name: 'Read', input: { path } })
    })
    await agent.turns.submit(id, 'Use this reference')
    expect(submitAgentTool).toHaveBeenCalledWith(
      'attachment',
      true,
      expect.stringContaining('Reference details'),
      undefined,
      expect.objectContaining({ version: 1 })
    )
    expect(agent.next.mentionsNow(id)).toEqual([])
    host.projectKey = 'second'
    expect(agent.next.mentions.now).toEqual({})
  })

  it('links native files already inside the project by their existing relative path', () => {
    const { agent, id, host } = setup()
    Object.defineProperty(host, 'projectPath', { value: '/project' })
    agent.next.attach(id, [
      {
        id: 'internal',
        name: 'fox.json',
        path: '/project/BP/fox.json',
        read: vi.fn(),
        write: vi.fn()
      }
    ])
    expect(agent.next.mentionsNow(id)).toEqual(['BP/fox.json'])
  })

  it('queues a message typed while the agent works and sends it next', async () => {
    const { agent, id } = setup()
    const first = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(undefined)
    const running = agent.turns.submit(id, 'Make a firefly')
    await flushPromises()
    await agent.turns.submit(id, 'Make it blue')
    await agent.turns.submit(id, 'Make it blue')
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['Make it blue'])
    first.resolve(undefined)
    await running
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]?.[0].prompt).toContain('Make it blue')
    expect(agent.next.queuedNow(id)).toEqual([])
  })

  it('keeps each queued prompt’s file, selection and attachments from submission', async () => {
    const { agent, host, id } = setup()
    const first = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(undefined)
    const running = agent.turns.submit(id, 'Start')
    await flushPromises()
    Object.assign(host, { activePath: 'BP/a.json' })
    host.editorSelection = () => 'selected A'
    agent.next.captureSelection()
    agent.next.setMentions(id, ['RP/a.png'])
    await agent.turns.submit(id, 'Fix this')
    Object.assign(host, { activePath: 'BP/b.json' })
    host.editorSelection = () => 'selected B'
    agent.next.captureSelection()
    agent.next.setMentions(id, ['RP/b.png'])
    await agent.turns.submit(id, 'Fix this')
    expect(agent.next.queuedNow(id).map(entry => entry.context.activePath)).toEqual([
      'BP/a.json',
      'BP/b.json'
    ])
    expect(agent.next.mentionsNow(id)).toEqual([])
    expect(agent.next.selection.now).toBeNull()
    Object.assign(host, { activePath: 'BP/unrelated.json' })
    first.resolve(undefined)
    await running
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(3))
    const requests = vi
      .mocked(streamAgentTurn)
      .mock.calls.slice(1)
      .map(([request]) => request)
    expect(requests[0]?.context).toContain('looking at BP/a.json')
    expect(requests[0]?.context).toContain('RP/a.png')
    expect(requests[0]?.context).toContain('Selected in BP/a.json:\n```\nselected A')
    expect(requests[1]?.context).toContain('looking at BP/b.json')
    expect(requests[1]?.context).toContain('RP/b.png')
    expect(requests[1]?.context).not.toContain('RP/a.png')
    expect(requests.every(request => !request.context?.includes('unrelated'))).toBe(true)
  })

  it('takes a queued message back with its files and selection', async () => {
    const { agent, id, host } = setup()
    const turn = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockImplementation(() => turn.promise)
    const running = agent.turns.submit(id, 'Working')
    await flushPromises()
    agent.next.setMentions(id, ['RP/reference.png'])
    host.editorSelection = () => 'selected'
    agent.next.captureSelection()
    await agent.turns.submit(id, 'Match this')
    expect(agent.next.mentionsNow(id)).toEqual([])
    Object.assign(host, { activePath: 'BP/other.json' })
    agent.next.editQueued(id, 0)
    expect(agent.next.queuedNow(id)).toEqual([])
    expect(agent.next.draftNow(id)).toBe('Match this')
    expect(agent.next.mentionsNow(id)).toEqual(['BP/entity.json', 'RP/reference.png'])
    await agent.turns.submit(id, 'Match this')
    expect(agent.next.queuedNow(id)[0]!.context.selection).toEqual({
      path: 'BP/entity.json',
      text: 'selected'
    })
    agent.runs.stop(id)
    turn.resolve(undefined)
    await running
  })

  it('retries with the original context after the user navigates elsewhere', async () => {
    const { agent, id, host } = setup()
    agent.next.setMentions(id, ['RP/original.png'])
    vi.mocked(streamAgentTurn)
      .mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValue(undefined)
    await agent.turns.submit(id, 'Fix this')
    const original = vi.mocked(streamAgentTurn).mock.calls[0]![0].context
    Object.assign(host, { activePath: 'BP/unrelated.json' })
    agent.turns.retry(id)
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain(
      'The user is looking at BP/entity.json.'
    )
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain(
      'Files the user attached: RP/original.png.'
    )
    expect(original).toContain('BP/entity.json')
  })

  it('keeps the draft and attachments when retrying to load threads', async () => {
    const store = createMemoryThreadStore()
    store.load = vi.fn(store.load).mockRejectedValueOnce(new Error('Temporarily unavailable'))
    const { agent, id } = setup(undefined, undefined, store)
    await flushPromises()
    agent.next.setDraft(id, 'My next request')
    agent.next.setMentions(id, ['BP/a.json'])
    await agent.retryStorage()
    expect(loadError(agent)).toBeNull()
    expect(agent.next.draftNow(id)).toBe('My next request')
    expect(agent.next.mentionsNow(id)).toEqual(['BP/a.json'])
    expect(agent.threads.activeId.now).toBe(id)
  })

  it('keeps queued context through a provider disconnect', async () => {
    const { agent, id } = setup()
    const finish = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => finish.promise)
      .mockResolvedValue(undefined)
    const turn = agent.turns.submit(id, 'Start')
    await flushPromises()
    agent.next.setMentions(id, ['BP/a.json'])
    await agent.turns.submit(id, 'Follow-up')
    agent.providers.status.now!.providers[0]!.available = false
    finish.resolve(undefined)
    await turn
    await flushPromises()
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['Follow-up'])
    vi.mocked(fetchAgentStatus).mockResolvedValue({
      providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
    })
    await agent.providers.refresh()
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain('BP/a.json')
  })
})
