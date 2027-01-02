// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import type { DraftStore } from '../../../../test/agentDrafts'
import {
  closeAgents,
  loadError,
  resetAgent,
  setup,
  writableSetup,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn } from '../client'
import { createMemoryThreadStore } from './threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

/** A turn that goes on until `end` is called. */
function openTurn() {
  const done = Promise.withResolvers<void>()
  let send!: (event: AgentEvent) => unknown
  vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
    send = emit
    await done.promise
  })
  return { emit: (event: AgentEvent) => send(event), end: () => done.resolve() }
}
const piece = (text: string, id = 'reply'): AgentEvent => ({
  type: 'text',
  id,
  text,
  mode: 'append'
})

describe('what threads must not lose', () => {
  it.each(['switches the project', 'closes the window'])(
    'keeps what was written so far when the user %s while an answer streams',
    async way => {
      const threads = createMemoryThreadStore()
      const { agent, host, id, close } = setup(undefined, undefined, threads)
      const { emit, end } = openTurn()
      const turn = agent.turns.submit(id, 'Explain cows')
      await flushPromises()
      await emit({ type: 'tool', id: 'read', name: 'Read', summary: 'cow.json', status: 'done' })
      await emit(piece('Cows '))
      await emit(piece('spawn in plains.'))
      if (way === 'closes the window') close()
      else host.projectKey = 'second'
      // The old turn has nowhere to write any more.
      await emit(piece(' Late.'))
      end()
      await turn
      await flushPromises()
      const stored = threads.projects.get('first')!.get(id)!
      expect(stored.messages.map(({ role, text }) => [role, text])).toEqual([
        ['user', 'Explain cows'],
        ['tool', 'cow.json'],
        ['assistant', 'Cows spawn in plains.']
      ])
      expect(stored.outcome).toBe('stopped')
      expect(threads.projects.get('second')?.has(id) ?? false).toBe(false)

      const again = setup(undefined, undefined, threads).agent
      await flushPromises()
      expect(again.threads.list.now.find(thread => thread.id === id)?.messages.at(-1)?.text).toBe(
        'Cows spawn in plains.'
      )
    }
  )

  it('keeps the words before and after a tool call in their order', async () => {
    const threads = createMemoryThreadStore()
    const { agent, id } = setup(undefined, undefined, threads)
    const { emit, end } = openTurn()
    const turn = agent.turns.submit(id, 'Explain cows')
    await flushPromises()
    await emit({ type: 'thinking', id: 'thought', text: 'Where ', mode: 'append' })
    await emit({ type: 'thinking', id: 'thought', text: 'to look', mode: 'append' })
    await emit(piece('First I ', 'before'))
    await emit(piece('look.', 'before'))
    await emit({ type: 'tool', id: 'read', name: 'Read', summary: 'cow.json', status: 'running' })
    await emit(piece('Plains'))
    await emit({ type: 'tool', id: 'read', name: 'Read', summary: 'cow.json', status: 'done' })
    await emit(piece(' and forests.'))
    end()
    await turn
    await flushPromises()
    const rows = [
      ['user', 'Explain cows'],
      ['thinking', 'Where to look'],
      ['assistant', 'First I look.'],
      ['tool', 'cow.json'],
      ['assistant', 'Plains and forests.']
    ]
    for (const { messages } of [
      agent.threads.list.now[0]!,
      threads.projects.get('first')!.get(id)!
    ])
      expect(messages.map(({ role, text }) => [role, text])).toEqual(rows)
  })

  it('keeps the changes of a turn whose tool call fails halfway', async () => {
    const threads = createMemoryThreadStore()
    const drafts: DraftStore = new Map()
    const files = { 'BP/a.json': 'old' }
    const { agent, id } = writableSetup(files, { threads, drafts })
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await writes({ 'BP/a.json': 'new' })(request, emit)
      await emit({ type: 'tool', id: 'one', name: 'Write', summary: 'BP/a.json', status: 'done' })
      await emit(piece('Now the second file.'))
      await emit({
        type: 'tool',
        id: 'two',
        name: 'Write',
        summary: 'BP/b.json',
        status: 'running',
        writing: { path: 'BP/b.json', lines: 1, tail: '{ "half"' }
      })
      throw new Error('The connection was lost')
    })
    await agent.turns.submit(id, 'Change both')
    await flushPromises()
    const stored = threads.projects.get('first')!.get(id)!
    expect(stored.messages.map(({ role, text, status }) => [role, text, status])).toEqual([
      ['user', 'Change both', undefined],
      ['tool', 'BP/a.json', 'done'],
      ['assistant', 'Now the second file.', undefined],
      ['tool', 'BP/b.json', 'error'],
      ['error', 'The connection was lost', undefined],
      ['files', '', undefined]
    ])
    expect(stored.outcome).toBe('failed')
    expect(files['BP/a.json']).toBe('old')

    // Another start finds the change, and it can be kept or dropped.
    const again = writableSetup(files, { threads, drafts }).agent
    await vi.waitFor(() => expect(again.changes.findNow(id)?.entries).toHaveLength(1))
    await again.review.accept(id)
    expect(files['BP/a.json']).toBe('new')
    expect(again.changes.findNow(id)).toBeNull()
  })

  it('does not delete a thread while it runs, nor write into one deleted after it stopped', async () => {
    const threads = createMemoryThreadStore()
    const { agent, id } = setup(undefined, undefined, threads)
    const { emit, end } = openTurn()
    const turn = agent.turns.submit(id, 'Explain cows')
    await flushPromises()
    await emit(piece('Cows '))
    await agent.removal.remove(id)
    expect(agent.threads.list.now.map(thread => thread.id)).toEqual([id])
    await emit(piece('spawn.'))
    agent.runs.stop(id)
    end()
    await turn
    await flushPromises()
    await agent.removal.remove(id)
    await emit(piece(' Late.'))
    await flushPromises()
    expect(agent.threads.list.now).toEqual([])
    expect(threads.projects.get('first')!.has(id)).toBe(false)

    agent.threads.undo()
    await flushPromises()
    const restored = threads.projects.get('first')!.get(id)!
    expect(restored.messages.map(message => message.text).slice(0, 2)).toEqual([
      'Explain cows',
      'Cows spawn.'
    ])
  })

  it('keeps the threads of two windows that answer at the same time', async () => {
    const threads = createMemoryThreadStore()
    const first = setup(undefined, undefined, threads)
    const second = setup(undefined, undefined, threads)
    await flushPromises()
    const here = openTurn()
    const turnHere = first.agent.turns.submit(first.id, 'Here')
    await flushPromises()
    const there = openTurn()
    const turnThere = second.agent.turns.submit(second.id, 'There')
    await flushPromises()
    await here.emit(piece('From here'))
    await there.emit(piece('From there'))
    here.end()
    there.end()
    await Promise.all([turnHere, turnThere])
    await flushPromises()
    const said = (id: string) =>
      threads.projects
        .get('first')!
        .get(id)!
        .messages.map(message => message.text)
    expect(said(first.id)).toEqual(['Here', 'From here'])
    expect(said(second.id)).toEqual(['There', 'From there'])
    // Saving again in one window does not take the other one's thread away.
    first.agent.actions.create()
    await flushPromises()
    expect(said(second.id)).toEqual(['There', 'From there'])
  })

  it('leaves the thread alone that another window went on with', async () => {
    const threads = createMemoryThreadStore()
    const first = setup(undefined, undefined, threads)
    await flushPromises()
    const other = setup(undefined, undefined, threads).agent
    await flushPromises()
    const { emit, end } = openTurn()
    const turn = first.agent.turns.submit(first.id, 'Here')
    await flushPromises()
    await emit(piece('From here'))
    // The other window still has the thread as it was before.
    await other.turns.submit(first.id, 'There')
    end()
    await turn
    await flushPromises()
    expect(
      threads.projects
        .get('first')!
        .get(first.id)!
        .messages.map(message => message.text)
    ).toEqual(['Here', 'From here'])
    expect(loadError(other)).toMatch(/changed elsewhere/i)
  })

  it('keeps each thread’s draft and attachments when switching between threads', async () => {
    const { agent, id } = setup()
    agent.next.attach(id, [
      {
        id: 'external',
        name: 'notes.txt',
        read: async () => new TextEncoder().encode('Reference'),
        write: vi.fn()
      }
    ])
    agent.next.setDraft(id, 'Use these notes')
    const attached = agent.next.mentionsNow(id)
    expect(attached).toHaveLength(1)
    agent.actions.create()
    const second = agent.threads.activeId.now!
    agent.next.setDraft(second, 'Something else')
    agent.next.setMentions(second, ['BP/a.json'])
    vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
    await agent.turns.submit(second, 'Something else', { fromDraft: true })
    expect([agent.next.draftNow(second), agent.next.mentionsNow(second)]).toEqual(['', []])
    agent.actions.open(id)
    expect([agent.next.draftNow(id), agent.next.mentionsNow(id)]).toEqual([
      'Use these notes',
      attached
    ])
    expect(new TextDecoder().decode((await agent.next.readAttachment(attached[0]!))!)).toBe(
      'Reference'
    )
  })
})

it('resumes the source and forks its copy after reopening the project', async () => {
  const threads = createMemoryThreadStore()
  const { agent, id, close } = setup(undefined, undefined, threads)
  vi.mocked(streamAgentTurn).mockImplementationOnce(async (_, emit) => {
    await emit({ type: 'session', providerSessionId: 'original' })
    await emit(piece('Answer'))
  })
  await agent.turns.submit(id, 'Question')
  agent.actions.fork(id)
  const copy = agent.threads.activeId.now!
  await agent.threads.save()
  close()
  const again = setup(undefined, undefined, threads).agent
  await flushPromises()
  await again.turns.submit(copy, 'Copied')
  await again.turns.submit(id, 'Original')
  const requests = vi
    .mocked(streamAgentTurn)
    .mock.calls.slice(1)
    .map(([request]) => request)
  expect(requests).toMatchObject([
    { prompt: 'Copied', resumeSessionId: 'original', fork: true },
    { prompt: 'Original', resumeSessionId: 'original' }
  ])
  expect(requests[1]).not.toHaveProperty('fork')
})
