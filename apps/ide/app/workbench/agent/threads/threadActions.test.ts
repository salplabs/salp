// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  answers,
  closeAgents,
  lastTurn,
  resetAgent,
  setup,
  writableSetup,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn, submitAgentTool } from '../client'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('thread actions', () => {
  it('goes back to before a message with the files as they were', async () => {
    const path = 'BP/a.json'
    const { agent, id, host } = writableSetup({ [path]: 'v0' })
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ [path]: 'v1' }))
      .mockImplementationOnce(writes({ [path]: 'v2', 'BP/b.json': '{}' }))
    await agent.turns.submit(id, 'First')
    await flushPromises()
    await agent.turns.submit(id, 'Second')
    await flushPromises()
    const summaries = () =>
      agent.threads.list.now[0]!.messages.filter(message => message.role === 'files').map(message =>
        message.changes?.map(change => change.path)
      )
    // Each turn lists only what it changed.
    expect(summaries()).toEqual([[path], [path, 'BP/b.json']])
    const second = agent.threads.list.now[0]!.messages.find(message => message.text === 'Second')!
    await agent.actions.rewind(id, second.id, true)
    expect(agent.changes.findNow(id)?.entries.map(entry => [entry.path, entry.after])).toEqual([
      [path, 'v1']
    ])
    expect(agent.next.draftNow(id)).toBe('Second')
    expect(agent.next.mentionsNow(id)).toContain(host.activePath)
    expect(summaries()).toEqual([[path]])
  })

  it('keeps the messages if one is sent while the files go back', async () => {
    const path = 'BP/a.json'
    const { agent, id } = writableSetup({ [path]: 'v0' })
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'v1' }))
    await agent.turns.submit(id, 'First')
    await flushPromises()
    const first = agent.threads.list.now[0]!.messages.find(message => message.text === 'First')!
    const draft = agent.changes.draftFor(id)
    const restore = draft.restore.bind(draft)
    vi.spyOn(draft, 'restore').mockImplementationOnce(async message => {
      const restored = await restore(message)
      vi.mocked(streamAgentTurn).mockImplementationOnce(() => new Promise(() => {}))
      void agent.turns.submit(id, 'Second')
      await flushPromises()
      return restored
    })
    await agent.actions.rewind(id, first.id, true)
    const texts = agent.threads.list.now[0]!.messages.map(message => message.text)
    expect(texts).toEqual(expect.arrayContaining(['First', 'Second']))
    expect(texts.at(-1)).toContain('The files were restored.')
  })

  it('snoozes a thread until its time and takes the step back', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const { agent, id } = setup()
      agent.actions.snooze(id, 1_060_000)
      expect(agent.states.statesNow().sections[id]).toBe('snoozed')
      expect(agent.threads.undoable.now?.text).toContain('Snoozed until')
      agent.threads.undo()
      expect(agent.states.statesNow().sections[id]).toBe('done')
      expect(agent.threads.undoable.now).toBeNull()
      agent.actions.snooze(id, 1_060_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(agent.states.statesNow().statuses[id]).toMatchObject({ kind: 'woke' })
      expect(agent.states.statesNow().sections[id]).toBe('needsYou')
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues by itself once the usage limit has reset', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const { agent, id } = setup()
      vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
        await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
      })
      await agent.turns.submit(id, 'Add a firefly')
      expect(agent.states.statesNow().statuses[id]).toMatchObject({ kind: 'limited' })
      agent.actions.resumeAtReset(id)
      expect(agent.states.statesNow().sections[id]).toBe('snoozed')
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(900_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(400_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(2)
      expect(lastTurn().prompt).toBe('Continue where you left off.')
      // It went on by itself, so there is no snooze to report.
      expect(agent.states.statesNow().statuses[id]?.kind).not.toBe('woke')
    } finally {
      vi.useRealTimers()
    }
  })

  it('forks the conversation with its changes and leaves the source alone', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await emit({ type: 'session', providerSessionId: 'session-1' })
      await writes({ 'BP/a.json': '{}' })(request, emit)
      await emit({ type: 'text', id: 'reply', text: 'Done', mode: 'replace' })
    })
    await agent.turns.submit(id, 'Add a file')
    await vi.waitFor(() => expect(agent.runs.findNow(id)).toBeUndefined())
    agent.actions.fork(id)
    const fork = agent.threads.activeId.now!
    expect(fork).not.toBe(id)
    await vi.waitFor(() =>
      expect(agent.changes.findNow(fork)?.entries.map(entry => entry.path)).toEqual(['BP/a.json'])
    )
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/b.json': '{}' }))
    await agent.turns.submit(fork, 'And another')
    await flushPromises()
    expect(lastTurn()).toMatchObject({ resumeSessionId: 'session-1', fork: true })
    expect(agent.changes.findNow(fork)?.entries).toHaveLength(2)
    expect(agent.changes.findNow(id)?.entries).toHaveLength(1)
  })

  it('asks in a side chat that cannot change the project', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(answers('session-1', 'Done'))
    await agent.turns.submit(id, 'Add a file')
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': '{}' }))
    agent.actions.sideChat(id, { question: 'Why this way?' })
    const side = agent.threads.activeId.now!
    expect(side).not.toBe(id)
    await vi.waitFor(() => expect(submitAgentTool).toHaveBeenCalled())
    await flushPromises()
    expect(vi.mocked(submitAgentTool).mock.calls[0]!.slice(0, 2)).toEqual(['BP/a.json', false])
    expect(agent.threads.list.now.find(thread => thread.id === side)).toMatchObject({
      parentId: id,
      side: true
    })
    expect(agent.changes.findNow(id)).toBeNull()
    expect(agent.changes.findNow(side)).toBeNull()
  })

  it('archives a thread with those below it and brings them back', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
    await agent.turns.submit(id, 'Hello')
    agent.actions.sideChat(id)
    const archived = () => agent.threads.list.now.filter(thread => thread.archivedAt).length
    agent.removal.archive(id)
    expect(archived()).toBe(2)
    agent.threads.undo()
    expect(archived()).toBe(0)
  })
})

it.each(['switch', 'rewind'])('discards the pending fork session on %s', async action => {
  const { agent, id } = setup()
  vi.mocked(streamAgentTurn).mockImplementationOnce(answers('original', 'Prior answer'))
  await agent.turns.submit(id, 'First prompt')
  agent.actions.fork(id)
  const copy = agent.threads.activeId.now!
  if (action === 'switch') {
    agent.providers.observe({
      providers: [{ id: 'codex', label: 'Codex', available: true, detail: null }]
    })
    agent.actions.setProvider(copy, 'codex')
  } else {
    await agent.actions.rewind(copy, agent.threads.findNow(copy)!.messages[0]!.id, false)
  }
  await agent.turns.submit(copy, 'Next prompt')
  expect(lastTurn().prompt).toBe('Next prompt')
  expect(lastTurn().resumeSessionId).toBeNull()
  expect(lastTurn()).not.toHaveProperty('fork')
  if (action === 'switch') expect(lastTurn().context).toContain('Prior answer')
  else expect(lastTurn().context).not.toContain('Prior answer')
})
