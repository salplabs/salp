// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { DraftStore } from '../../../../test/agentDrafts'
import { closeAgents, loadError, resetAgent, setup } from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn } from '../client'
import { createAgentThread } from './threads'
import { createMemoryThreadStore } from './threadStore'
import { createMemoryToolImageStore } from '../tools/toolImageStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('the threads of a project', () => {
  it('keeps tool images across a reload, loading them when the thread is shown, and forgets deleted threads', async () => {
    const images = createMemoryToolImageStore()
    const { agent, host, id } = setup(undefined, images)
    const image = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' }
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'tool',
        id: 'view',
        name: 'ViewImage',
        summary: 'RP/pack_icon.png',
        status: 'running'
      })
      await emit({
        type: 'tool',
        id: 'view',
        name: 'ViewImage',
        summary: 'RP/pack_icon.png',
        output: '16×16 px',
        images: [image],
        status: 'done'
      })
    })
    await agent.turns.submit(id, 'Look at the pack icon')
    await flushPromises()
    expect([...images.records.values()]).toEqual([
      { threadId: id, messageId: 'view', images: [image] }
    ])
    // A reload restores the thread from its store, without images.
    host.projectKey = 'second'
    host.projectKey = 'first'
    await flushPromises()
    expect(
      agent.threads.list.now[0]!.messages.find(message => message.id === 'view')
    ).toMatchObject({ imageCount: 1 })
    agent.actions.open(id)
    await flushPromises()
    expect(
      agent.threads.list.now[0]!.messages.find(message => message.id === 'view')?.images
    ).toEqual([image])
    await images.save('first', 'deleted-thread', 'view', [image])
    host.projectKey = 'second'
    // Its tab is on screen before the thread has loaded again.
    agent.actions.show(id)
    host.projectKey = 'first'
    await flushPromises()
    expect(
      agent.threads.list.now[0]!.messages.find(message => message.id === 'view')?.images
    ).toEqual([image])
    expect([...images.records.values()].map(record => record.threadId)).toEqual([id])
  })

  it('adds stored threads to one started while they load', async () => {
    const stored = createMemoryThreadStore()
    const earlier = createAgentThread({
      id: 'earlier',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium'
    })
    await stored.write('first', [earlier], [])
    const gate = Promise.withResolvers<undefined>()
    const load = stored.load
    stored.load = async key => {
      await gate.promise
      return load(key)
    }
    const images = createMemoryToolImageStore()
    const image = { mimeType: 'image/png', data: 'AAAA' } as never
    await images.save('first', 'earlier', 'message', [image])
    const { agent, id } = setup(undefined, images, stored)
    await flushPromises()
    expect(agent.threads.list.now.map(thread => thread.id)).toEqual([id])
    expect(images.records.size).toBe(1)
    gate.resolve(undefined)
    await vi.waitFor(() => expect(agent.threads.list.now).toHaveLength(2))
    await flushPromises()
    expect(agent.threads.activeId.now).toBe(id)
    expect([...stored.projects.get('first')!.keys()].sort()).toEqual(['earlier', id].sort())
    expect(images.records.size).toBe(1)
  })

  it('keeps stored threads and images when they cannot be loaded, until a retry', async () => {
    const stored = createMemoryThreadStore()
    const earlier = {
      ...createAgentThread({
        id: 'earlier',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      }),
      title: 'Add a boss'
    }
    await stored.write('first', [earlier], [])
    const load = stored.load
    stored.load = vi.fn(load).mockRejectedValueOnce(new Error('Database is locked'))
    const drafts: DraftStore = new Map([
      [
        'first/earlier',
        {
          title: '',
          changes: new Map([['BP/a.json', { before: null, after: '{}' }]]),
          checkpoints: new Map()
        }
      ]
    ])
    const images = createMemoryToolImageStore()
    await images.save('first', 'earlier', 'message', [
      { mimeType: 'image/png', data: 'AAAA' } as never
    ])
    const { agent, id } = setup(undefined, images, stored, drafts)
    await flushPromises()
    expect(loadError(agent)).toContain('Agent threads could not be loaded: Database is locked')
    expect(images.records.size).toBe(1)
    expect(stored.projects.get('first')!.get('earlier')!.title).toBe('Add a boss')
    await agent.retryStorage()
    await flushPromises()
    expect(loadError(agent)).toBeNull()
    expect(agent.threads.list.now.map(thread => thread.title)).toContain('Add a boss')
    expect(agent.changes.findNow('earlier')).not.toBeNull()
    expect(stored.projects.get('first')!.get('earlier')!.title).toBe('Add a boss')
    expect(stored.projects.get('first')!.has(id)).toBe(true)
  })

  it('does not bring back a thread deleted before the stored ones loaded', async () => {
    const stored = createMemoryThreadStore()
    stored.load = vi.fn(stored.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, stored)
    await vi.waitFor(() => expect(stored.projects.get('first')?.has(id)).toBe(true))
    await agent.removal.remove(id)
    await agent.retryStorage()
    expect(agent.threads.list.now).toEqual([])
    await vi.waitFor(() => expect(stored.projects.get('first')!.size).toBe(0))
  })

  it('keeps the stored Desk conversation as a thread when another was begun', async () => {
    const stored = createMemoryThreadStore()
    const desk = {
      ...createAgentThread({
        id: 'desk',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      }),
      desk: true,
      messages: [{ id: 'm', role: 'user' as const, text: 'Earlier', createdAt: 1 }]
    }
    await stored.write('first', [desk], [])
    stored.load = vi.fn(stored.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent } = setup(undefined, undefined, stored)
    await flushPromises()
    await agent.desk.send('Hello')
    const begun = agent.threads.deskNow()?.id
    await agent.retryStorage()
    await flushPromises()
    const threads = agent.threads.list.now
    expect(agent.threads.deskNow()?.id).toBe(begun)
    expect(threads.filter(thread => thread.desk)).toHaveLength(1)
    expect(threads.find(thread => thread.id === 'desk')?.messages[0]?.text).toBe('Earlier')
    expect(stored.projects.get('first')!.get('desk')?.messages).toHaveLength(1)
  })

  it('says when threads cannot be saved and clears it after a retry', async () => {
    const stored = createMemoryThreadStore()
    const write = stored.write
    stored.write = vi.fn(async () => {
      throw new Error('Disk full')
    })
    const { agent, id } = setup(undefined, undefined, stored)
    await vi.waitFor(() => expect(agent.threads.saveError.now).toContain('Disk full'))
    stored.write = write
    await agent.retryStorage()
    await vi.waitFor(() => expect(agent.threads.saveError.now).toBeNull())
    expect(stored.projects.get('first')!.has(id)).toBe(true)
  })
})
