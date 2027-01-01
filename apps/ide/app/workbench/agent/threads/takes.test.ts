// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useToast } from '~/shell/notifications/useToast'
import type { DraftStore } from '../../../../test/agentDrafts'
import {
  call,
  closeAgents,
  paths,
  resetAgent,
  script,
  titled,
  writableSetup,
  write,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn } from '../client'
import { createAgentThread } from './threads'
import { createMemoryThreadStore } from './threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('takes', () => {
  it('protects the destination of a take after a failed retry', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const drafts: DraftStore = new Map()
    const files = {}
    const { agent } = writableSetup(files, { threads, drafts })
    await flushPromises()
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.json', 'stale'),
      'take B of 2': write('RP/ghost.json', 'blue')
    })
    await agent.desk.send('Two looks')
    const take = titled(agent, 'Look A').id
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, take)).toHaveLength(1))
    await flushPromises()
    const other = writableSetup(files, { threads, drafts }).agent
    await flushPromises()
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'RP/ghost.json': 'newer' }))
    await other.turns.submit(job, 'change job')
    await flushPromises()
    const draft = () =>
      drafts.get('first/' + job.replaceAll('-', ''))?.changes.get('RP/ghost.json')?.after
    expect(draft()).toBe('newer')
    vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
    await agent.retryStorage()
    await agent.review.accept(take)
    await flushPromises()
    expect(draft()).toBe('newer')
  })

  it.each(['take', 'job', 'loading', 'failed', 'stale take', 'stale job', 'read error'])(
    'blocks deletion of an archived take with changes (%s)',
    async scenario => {
      const threads = createMemoryThreadStore()
      const job = createAgentThread({
        id: 'job',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      })
      const take = {
        ...job,
        id: 'take-a',
        title: 'Ghost A',
        archivedAt: Date.now(),
        take: 'A',
        parentId: job.id,
        draftOver: job.id
      }
      await threads.write('first', [job, take], [])
      const drafts: DraftStore = new Map([
        [
          'first/takea',
          {
            title: take.title,
            over: job.id,
            changes: new Map([['RP/ghost.json', { before: null, after: '{}' }]]),
            checkpoints: new Map()
          }
        ]
      ])
      const stored = drafts.get('first/takea')!
      const stale = scenario.startsWith('stale') || scenario === 'read error'
      if (stale) drafts.clear()
      const { agent, project } = writableSetup({}, { threads, drafts })
      const gate = Promise.withResolvers<void>()
      const list = project.drafts.list
      if (scenario === 'loading')
        vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
          await gate.promise
          return list()
        })
      if (scenario === 'failed')
        vi.spyOn(project.drafts, 'list').mockRejectedValueOnce(new Error('Storage unavailable'))
      await flushPromises()
      expect(titled(agent, take.title).id).toBe(take.id)
      if (stale) {
        expect(agent.changes.findNow(take.id)).toBeNull()
        // Another window has written to the take since the initial listing.
        drafts.set('first/takea', stored)
      }
      if (scenario === 'read error') {
        const open = project.drafts.open
        vi.spyOn(project.drafts, 'open').mockImplementation((...args) => {
          const draft = open(...args)
          if (args[0] === take.id)
            vi.spyOn(draft, 'changes').mockRejectedValueOnce(new Error('Read failed'))
          return draft
        })
      }
      if (scenario === 'job') {
        agent.removal.archive(job.id)
        expect(agent.threads.list.now.find(thread => thread.id === job.id)?.archivedAt).toBeTruthy()
      }
      const target = scenario.endsWith('job') ? job.id : take.id
      await agent.removal.remove(target)
      if (scenario === 'read error') {
        expect(agent.threads.list.now.map(thread => thread.id)).toContain(take.id)
        expect(useToast().snapshot().at(-1)?.description).toContain('Read failed')
        await agent.removal.remove(target)
      }
      gate.resolve()
      if (scenario === 'failed') await agent.retryStorage()
      await flushPromises()
      expect(agent.threads.list.now.map(thread => thread.id)).toContain(take.id)
      expect(agent.threads.list.now.map(thread => thread.id)).toContain(job.id)
      expect(drafts.get('first/takea')?.changes.get('RP/ghost.json')?.after).toBe('{}')
      if (stale) {
        // A stale transcript cannot safely record Use or Reject for another window's turn.
        expect(agent.changes.findNow(take.id)).toBeNull()
        expect(useToast().snapshot().at(-1)?.description).toContain('Reopen the project')
        const reopened = writableSetup({}, { threads, drafts }).agent
        await flushPromises()
        expect(paths(reopened, take.id)).toEqual(['RP/ghost.json'])
        return
      }
      expect(paths(agent, take.id)).toEqual(['RP/ghost.json'])
      await agent.review.reject(take.id)
      agent.removal.remove(take.id)
      await flushPromises()
      expect(titled(agent, take.title)).toBeUndefined()
      agent.threads.undo()
      expect(titled(agent, take.title).id).toBe(take.id)
      expect(agent.changes.findNow(take.id)).toBeNull()
    }
  )

  it('mixes takes in the job and lets the user change their mind', async () => {
    const { agent, draftStore } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': async emit => {
        await write('RP/ghost.geo.json', '"a"')(emit)
        await write('RP/ghost.texture.json', '"a"')(emit)
      },
      'take B of 2': async emit => {
        await write('RP/ghost.geo.json', '"b"')(emit)
        await write('RP/ghost.texture.json', '"b"')(emit)
      }
    })
    await agent.desk.send('Two looks')
    const [a, b, job] = ['Look A', 'Look B', 'Ghost'].map(title => titled(agent, title).id)
    await vi.waitFor(() => {
      expect(paths(agent, a!)).toHaveLength(2)
      expect(paths(agent, b!)).toHaveLength(2)
    })
    await flushPromises()
    expect(paths(agent, job!)).toEqual([])
    const mixed = () =>
      Object.fromEntries(
        [...draftStore.get(`first/${job!.replace(/-/g, '')}`)!.changes].map(([path, change]) => [
          path,
          change.after
        ])
      )
    await agent.review.useTake(a!)
    await agent.review.useTake(b!, ['RP/ghost.texture.json'])
    expect(mixed()).toEqual({ 'RP/ghost.geo.json': '"a"', 'RP/ghost.texture.json': '"b"' })
    expect(titled(agent, 'Look A').picked).toEqual(['RP/ghost.geo.json'])
    await agent.review.useTake(a!, ['RP/ghost.texture.json'])
    expect(mixed()).toEqual({ 'RP/ghost.geo.json': '"a"', 'RP/ghost.texture.json': '"a"' })
    agent.review.closeTakes(job!)
    expect(titled(agent, 'Look B').archivedAt).toBeTruthy()
    expect(paths(agent, job!)).toHaveLength(2)
  })

  it('finds jobs, takes and the Desk again after a restart', async () => {
    const stores = { threads: createMemoryThreadStore(), drafts: new Map() as DraftStore }
    const { agent: first, close } = writableSetup({}, stores)
    script({
      'Two looks': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw', job: 'Ghost', takes: 2 })
      },
      'Build it': write('BP/ghost.json', '{}'),
      'take A of 2': write('RP/ghost.json', '"a"')
    })
    await first.desk.send('Two looks')
    await vi.waitFor(() => expect(paths(first, titled(first, 'Ghost').id)).toHaveLength(1))
    await vi.waitFor(() => expect(paths(first, titled(first, 'Look A').id)).toHaveLength(1))
    await flushPromises()
    const deskId = first.threads.deskNow()?.id
    close()

    const { agent } = writableSetup({}, stores)
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Look A').id)).toHaveLength(1))
    expect(agent.threads.deskNow()?.id).toBe(deskId)
    expect(paths(agent, titled(agent, 'Ghost').id)).toEqual(['BP/ghost.json'])
    await agent.review.useTake(titled(agent, 'Look A').id)
    expect(paths(agent, titled(agent, 'Ghost').id)).toHaveLength(2)
  })

  it('keeps what an earlier round of takes gave the job', async () => {
    const { agent } = writableSetup({})
    script({
      'Two bodies': emit =>
        call(emit, 'StartAgent', { title: 'Body', prompt: 'Shape', job: 'Ghost', takes: 2 }),
      'Two hats': emit =>
        call(emit, 'StartAgent', { title: 'Hat', prompt: 'Sew', job: 'Ghost', takes: 2 }),
      Shape: write('RP/body.json', '"body"'),
      Sew: write('RP/hat.json', '"hat"')
    })
    await agent.desk.send('Two bodies')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Body A').id)).toHaveLength(1))
    await flushPromises()
    await agent.review.useTake(titled(agent, 'Body A').id)
    await new Promise(resolve => setTimeout(resolve, 5))
    await agent.desk.send('Two hats')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Hat B').id)).toHaveLength(1))
    await flushPromises()
    await agent.review.useTake(titled(agent, 'Hat B').id)
    expect(paths(agent, titled(agent, 'Ghost').id).sort()).toEqual(['RP/body.json', 'RP/hat.json'])
    expect(titled(agent, 'Body A').picked).toEqual(['RP/body.json'])
  })

  it('keeps the take in use when another cannot replace it', async () => {
    const { agent, draftStore } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.geo.json', '"a"'),
      'take B of 2': write('RP/ghost.geo.json', '"b"')
    })
    await agent.desk.send('Two looks')
    const [a, b, job] = ['Look A', 'Look B', 'Ghost'].map(title => titled(agent, title).id)
    await vi.waitFor(() => {
      expect(paths(agent, a!)).toHaveLength(1)
      expect(paths(agent, b!)).toHaveLength(1)
    })
    await agent.review.useTake(a!)
    const stored = draftStore.get(`first/${b!.replace(/-/g, '')}`)!
    const { changes } = stored
    Object.defineProperty(stored, 'changes', {
      configurable: true,
      get: () => {
        throw new Error('disk full')
      }
    })
    await agent.review.useTake(b!)
    Object.defineProperty(stored, 'changes', { value: changes, writable: true })
    expect(
      draftStore.get(`first/${job!.replace(/-/g, '')}`)!.changes.get('RP/ghost.geo.json')?.after
    ).toBe('"a"')
    expect(titled(agent, 'Look A').picked).toEqual(['RP/ghost.geo.json'])
  })
})
