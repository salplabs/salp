// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useToast } from '~/shell/notifications/useToast'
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
import { createAgentThread } from './threads'
import { createMemoryThreadStore } from './threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('a thread that another window changed', () => {
  it.each([false, true])(
    'protects a conflicted thread until reopen (queued save %s)',
    async queued => {
      const threads = createMemoryThreadStore()
      const load = threads.load
      threads.load = vi.fn(load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, host } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await agent.turns.submit(id, 'Here in this window')
      await flushPromises()
      const local = agent.threads.list.now.find(thread => thread.id === id)!.messages
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      await other.turns.submit(id, 'In the other window')
      await flushPromises()
      const stored = threads.projects.get('first')!.get(id)!
      expect(stored.messages.length).toBeGreaterThan(local.length)
      const gate = Promise.withResolvers<void>()
      threads.load = async key => {
        await gate.promise
        return load(key)
      }
      const retry = agent.retryStorage()
      if (queued) agent.actions.setMode(id, 'ask')
      gate.resolve()
      await retry
      await flushPromises()
      expect(threads.projects.get('first')!.get(id)).toEqual(stored)
      expect(loadError(agent)).toMatch(/copy.*reopen.*other window/i)
      expect(agent.threads.list.now.find(thread => thread.id === id)?.messages).toEqual(local)
      agent.actions.setMode(id, 'full')
      agent.actions.create()
      const next = agent.threads.activeId.now!
      await agent.retryStorage()
      await flushPromises()
      expect(threads.projects.get('first')!.has(next)).toBe(true)
      expect(threads.projects.get('first')!.get(id)).toEqual(stored)
      host.projectKey = 'second'
      host.projectKey = 'first'
      await flushPromises()
      expect(loadError(agent)).toBeNull()
      expect(agent.threads.list.now.find(thread => thread.id === id)?.messages).toEqual(
        stored.messages
      )
      agent.actions.setMode(id, 'ask')
      await flushPromises()
      expect(threads.projects.get('first')!.get(id)?.mode).toBe('ask')
    }
  )

  it('conflict during retry blocks queued prompts before guarded write completes', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const { agent, id, project } = setup(undefined, undefined, threads)
    await flushPromises()
    const finish = Promise.withResolvers<void>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => finish.promise)
      .mockResolvedValue(undefined)
    const turn = agent.turns.submit(id, 'work')
    await flushPromises()
    await agent.turns.submit(id, 'follow up')
    agent.providers.status.now!.providers[0]!.available = false
    finish.resolve()
    await turn
    await flushPromises()
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['follow up'])
    const saved = threads.projects.get('first')!.get(id)!
    const write = threads.write
    vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
    agent.actions.setMode(id, 'full')
    await flushPromises()
    expect(agent.threads.saveError.now).toContain('disk full')
    const gate = Promise.withResolvers<void>()
    vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
      await write('first', [{ ...saved, title: 'new elsewhere' }], [])
      threads.write = async (...args) => {
        await gate.promise
        return write(...args)
      }
      agent.providers.status.now!.providers[0]!.available = true
      return []
    })
    const retry = agent.retryStorage()
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    gate.resolve()
    await retry
    await flushPromises()
    expect(loadError(agent)).toMatch(/copy.*reopen/i)
    expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['follow up'])
  })

  it('conflict during draft listing prevents a scheduled reset from starting', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(async (_request, emit) => {
          await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
        })
        .mockResolvedValue(undefined)
      await agent.turns.submit(id, 'work')
      agent.actions.resumeAtReset(id)
      await flushPromises()
      const saved = threads.projects.get('first')!.get(id)!
      const write = threads.write
      const gate = Promise.withResolvers<void>()
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        await write('first', [{ ...saved, title: 'new elsewhere', resumeAt: undefined }], [])
        threads.write = async (...args) => {
          await gate.promise
          return write(...args)
        }
        return []
      })
      await agent.retryStorage()
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1_300_000)
      gate.resolve()
      await flushPromises()
      expect(loadError(agent)).toMatch(/copy.*reopen/i)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['reject', 'rewind', 'accept'])(
    'shared draft survives stale %s after a known conflict',
    async action => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const drafts: DraftStore = new Map()
      const files = {}
      const { agent, id } = writableSetup(files, { threads, drafts })
      await flushPromises()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(writes({ 'BP/a.json': 'first' }))
        .mockImplementationOnce(writes({ 'BP/a.json': 'second' }))
      await agent.turns.submit(id, 'local')
      await flushPromises()
      const other = writableSetup(files, { threads, drafts }).agent
      await flushPromises()
      await other.turns.submit(id, 'other')
      await flushPromises()
      await agent.retryStorage()
      expect(loadError(agent)).toMatch(/copy.*reopen/i)
      const draft = () => [...drafts.values()][0]?.changes.get('BP/a.json')?.after
      expect(draft()).toBe('second')
      expect(agent.changes.findNow(id)?.entries[0]?.after).toBe('first')
      if (action === 'reject') await agent.review.reject(id)
      if (action === 'accept') await agent.review.accept(id)
      if (action === 'rewind')
        await agent.actions.rewind(
          id,
          agent.threads.list.now.find(t => t.id === id)!.messages[0]!.id,
          true
        )
      await flushPromises()
      expect(files).toEqual({})
      expect(draft()).toBe('second')
    }
  )

  it('protects the newer record on reopen after failed delete and failed close save', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const { agent, id, host } = setup(undefined, undefined, threads)
    await flushPromises()
    const other = setup(undefined, undefined, threads).agent
    await flushPromises()
    const write = threads.write
    threads.write = vi
      .fn(write)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'))
    await agent.removal.remove(id)
    await flushPromises()
    expect(agent.threads.saveError.now).toContain('disk full')
    host.projectKey = 'second'
    await flushPromises()
    expect(threads.write).toHaveBeenCalledTimes(2)
    vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
    await other.turns.submit(id, 'In the other window')
    await flushPromises()
    expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('In the other window')
    host.projectKey = 'first'
    await flushPromises()
    expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('In the other window')
  })

  it('stops work already running on a conflicted thread', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    const finish = Promise.withResolvers<void>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(() => finish.promise)
    const turn = agent.turns.submit(id, 'Inspect the project')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
    await flushPromises()
    const signal = vi.mocked(streamAgentTurn).mock.calls[0]![2]
    const current = threads.projects.get('first')!.get(id)!
    await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
    await agent.retryStorage()
    finish.resolve()
    await turn
    await flushPromises()
    expect(signal.aborted).toBe(true)
    expect(threads.projects.get('first')!.get(id)?.title).toBe('Edited elsewhere')
  })

  it.each(['unchanged', 'failed read', 'listing drafts', 'deletion'])(
    'keeps newer messages on storage retry (%s)',
    async phase => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      if (phase !== 'unchanged') {
        vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('Disk full'))
        if (phase === 'deletion') await agent.removal.remove(id)
        else agent.actions.setMode(id, 'full')
        await flushPromises()
        expect(agent.threads.saveError.now).toContain('Disk full')
      }
      const addMessage = async () => {
        await other.turns.submit(id, 'In the other window')
        await flushPromises()
        return []
      }
      if (phase === 'listing drafts' || phase === 'unchanged')
        vi.spyOn(project.drafts, 'list').mockImplementationOnce(addMessage)
      else await addMessage()
      if (phase === 'failed read')
        vi.mocked(threads.load).mockRejectedValueOnce(new Error('Read failed'))
      await agent.retryStorage()
      await flushPromises()
      const messages = other.threads.list.now.find(thread => thread.id === id)!.messages
      expect(messages.length).toBeGreaterThan(0)
      expect(threads.projects.get('first')!.get(id)?.messages).toEqual(messages)
    }
  )

  it('keeps the copy warning through a later failed retry read', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    await flushPromises()
    const current = threads.projects.get('first')!.get(id)!
    await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
    await agent.retryStorage()
    expect(loadError(agent)).toMatch(/copy.*reopen/i)
    vi.mocked(threads.load).mockRejectedValueOnce(new Error('Read failed'))
    await agent.retryStorage()
    expect(loadError(agent)).toMatch(/copy.*reopen/i)
  })

  it.each(['conflict', 'draft error'])(
    'retries independent failed writes after a %s',
    async problem => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      if (problem === 'conflict') {
        const current = threads.projects.get('first')!.get(id)!
        await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
      } else vi.spyOn(project.drafts, 'list').mockRejectedValue(new Error('Drafts unavailable'))
      await agent.retryStorage()
      vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('Disk full'))
      agent.actions.create()
      const next = agent.threads.activeId.now!
      await flushPromises()
      expect(agent.threads.saveError.now).toContain('Disk full')
      await agent.retryStorage()
      await flushPromises()
      expect(loadError(agent)).toContain(
        problem === 'conflict' ? 'Changed elsewhere' : 'Drafts unavailable'
      )
      expect(threads.projects.get('first')!.has(next)).toBe(true)
      expect(agent.threads.saveError.now).toBeNull()
    }
  )

  it('saves edits queued while retrying an unchanged local thread', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    await flushPromises()
    const retry = agent.retryStorage()
    agent.actions.setMode(id, 'full')
    await retry
    await flushPromises()
    expect(loadError(agent)).toBeNull()
    expect(threads.projects.get('first')!.get(id)?.mode).toBe('full')
  })

  it('does not automatically resume a conflicted thread at reset', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
        await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
      })
      await agent.turns.submit(id, 'Continue my work')
      agent.actions.resumeAtReset(id)
      await flushPromises()
      const current = threads.projects.get('first')!.get(id)!
      await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
      await agent.retryStorage()
      await vi.advanceTimersByTimeAsync(1_300_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
      expect(threads.projects.get('first')!.get(id)?.title).toBe('Edited elsewhere')
    } finally {
      vi.useRealTimers()
    }
  })

  describe('storage recovery with another window', () => {
    it.each(['failed list', 'failed read', 'draft listing', 'failed verification'])(
      'keeps an active turn from overwriting a newer draft (%s)',
      async mode => {
        const threads = createMemoryThreadStore()
        threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
        const drafts: DraftStore = new Map()
        const files = {}
        const { agent, id, project } = writableSetup(files, { threads, drafts })
        const finish = Promise.withResolvers<void>()
        vi.mocked(streamAgentTurn)
          .mockImplementationOnce(async (request, emit) => {
            await finish.promise
            await writes({ 'BP/a.json': 'stale' })(request, emit)
          })
          .mockImplementationOnce(writes({ 'BP/a.json': 'newer' }))
        const turn = agent.turns.submit(id, 'local')
        await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
        const other = writableSetup(files, { threads, drafts }).agent
        await flushPromises()
        const change = async () => {
          await other.turns.submit(id, 'other')
          await flushPromises()
        }
        if (mode === 'failed read' || mode === 'failed list') {
          await change()
          if (mode === 'failed read')
            vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
          else vi.spyOn(project.drafts, 'list').mockRejectedValueOnce(new Error('listing failed'))
        } else {
          const list = project.drafts.list
          vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
            await change()
            if (mode === 'draft listing') {
              finish.resolve()
              await flushPromises()
            } else vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
            return list()
          })
        }
        await agent.retryStorage()
        finish.resolve()
        await turn
        await flushPromises()
        expect([...drafts.values()][0]?.changes.get('BP/a.json')?.after).toBe('newer')
      }
    )

    it('runs queued prompts and keeps changes in a new thread after a conflict', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const files = {}
      const { agent, id } = writableSetup(files, { threads })
      await flushPromises()
      const saved = threads.projects.get('first')!.get(id)!
      await threads.write('first', [{ ...saved, title: 'other window' }], [])
      await agent.retryStorage()
      expect(loadError(agent)).toMatch(/copy.*reopen/i)
      agent.actions.create()
      const clean = agent.threads.activeId.now!
      const finish = Promise.withResolvers<void>()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(() => finish.promise)
        .mockImplementationOnce(writes({ 'BP/new.json': 'new' }))
      const turn = agent.turns.submit(clean, 'unrelated work')
      await flushPromises()
      await agent.turns.submit(clean, 'follow up')
      finish.resolve()
      await turn
      await flushPromises()
      await agent.retryStorage()
      expect(agent.next.queuedNow(clean)).toEqual([])
      await agent.review.accept(clean)
      expect(files).toEqual({ 'BP/new.json': 'new' })
    })

    it.each(['pending guard', 'draft listing', 'failed read', 'refresh', 'second retry'])(
      'protects the shared draft during %s',
      async mode => {
        const threads = createMemoryThreadStore()
        threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
        const drafts: DraftStore = new Map()
        const files = {}
        const { agent, id, host, project } = writableSetup(files, { threads, drafts })
        const open = vi.spyOn(project.drafts, 'open')
        await flushPromises()
        vi.mocked(streamAgentTurn)
          .mockImplementationOnce(writes({ 'BP/a.json': 'first' }))
          .mockImplementationOnce(writes({ 'BP/a.json': 'second' }))
        await agent.turns.submit(id, 'local')
        await flushPromises()
        const other = writableSetup(files, { threads, drafts }).agent
        await flushPromises()
        const gate = Promise.withResolvers<boolean>()
        let accept
        if (mode === 'pending guard') {
          Object.assign(host, { openEditors: [{ path: 'BP/a.json', dirty: true }] })
          vi.mocked(host.withFileGuard).mockImplementationOnce(() => gate.promise)
          accept = agent.review.accept(id)
          await flushPromises()
          expect(host.withFileGuard).toHaveBeenCalledOnce()
        }
        const change = async () => {
          await other.turns.submit(id, 'other')
          await flushPromises()
        }
        if (mode === 'refresh' || mode === 'second retry') {
          const draft = open.mock.results[0]!.value
          const changes = draft.changes
          vi.spyOn(draft, 'changes').mockImplementationOnce(async () => {
            if (mode === 'second retry') throw new Error('busy')
            await change()
            return changes()
          })
          if (mode === 'second retry') {
            await agent.retryStorage()
            expect(loadError(agent)).toContain('busy')
            await change()
          }
        } else if (mode === 'draft listing') {
          const list = project.drafts.list
          vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
            await change()
            return list()
          })
        } else await change()
        if (mode === 'failed read')
          vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
        await agent.retryStorage()
        const draft = () => [...drafts.values()][0]?.changes.get('BP/a.json')?.after
        expect(draft()).toBe('second')
        if (mode === 'pending guard') {
          expect(loadError(agent)).toMatch(/copy.*reopen/i)
          gate.resolve(true)
          await accept
        } else {
          await agent.actions.rewind(
            id,
            agent.threads.list.now.find(t => t.id === id)!.messages[0]!.id,
            true
          )
        }
        await flushPromises()
        expect(files).toEqual({})
        expect(draft()).toBe('second')
      }
    )

    it('does not send queued follow-up when guarded recovery write fails again', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      const finish = Promise.withResolvers<void>()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(() => finish.promise)
        .mockResolvedValue(undefined)
      const turn = agent.turns.submit(id, 'work')
      await flushPromises()
      await agent.turns.submit(id, 'follow up')
      agent.providers.status.now!.providers[0]!.available = false
      finish.resolve()
      await turn
      await flushPromises()
      expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['follow up'])
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        await other.turns.submit(id, 'other')
        await flushPromises()
        vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
        agent.providers.status.now!.providers[0]!.available = true
        return []
      })
      await agent.retryStorage()
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledTimes(2)
      expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['follow up'])
    })

    it('does not start a turn in a thread another window deleted', async () => {
      const threads = createMemoryThreadStore()
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      await threads.write('first', [], [id])
      await agent.turns.submit(id, 'Continue')
      expect(streamAgentTurn).not.toHaveBeenCalled()
      expect(threads.projects.get('first')!.has(id)).toBe(false)
      expect(loadError(agent)).toMatch(/copy.*reopen/i)
    })

    it('does not undo a deletion over a restored thread after retry', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      agent.actions.sideChat(id, { question: 'Side question' })
      const side = agent.threads.activeId.now!
      await flushPromises()
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      const original = threads.projects.get('first')!.get(id)!
      await agent.removal.remove(id)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await threads.write('first', [original], [])
      await other.turns.submit(id, 'other window')
      await flushPromises()
      await agent.retryStorage()
      agent.threads.undo()
      await flushPromises()
      expect(agent.threads.list.now.filter(thread => thread.id === id)).toHaveLength(1)
      expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('other window')
      expect(threads.projects.get('first')!.get(side)?.messages[0]?.text).toBe('Side question')
    })

    it('does not save a second owner for a draft created during listing', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const drafts: DraftStore = new Map()
      const files = {}
      const { agent, project } = writableSetup(files, { threads, drafts })
      await flushPromises()
      const other = writableSetup(files, { threads, drafts }).agent
      await flushPromises()
      const list = project.drafts.list
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        other.actions.create()
        vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/new.json': 'newer' }))
        await other.turns.submit(other.threads.activeId.now!, 'distinct message')
        await flushPromises()
        return list()
      })
      await agent.retryStorage()
      await flushPromises()
      const id = other.threads.activeId.now!
      const stored = threads.projects.get('first')!
      expect(stored.get(id)?.messages[0]?.text).toBe('distinct message')
      expect(stored.has(id.replaceAll('-', ''))).toBe(false)
    })

    it.each([false, true])(
      'protects transcript on retry with simultaneous undo of deletion (write failure %s)',
      async fail => {
        const threads = createMemoryThreadStore()
        const load = threads.load
        threads.load = vi.fn(load).mockRejectedValueOnce(new Error('locked'))
        const { agent, id } = setup(undefined, undefined, threads)
        await flushPromises()
        const other = setup(undefined, undefined, threads).agent
        await flushPromises()
        if (fail) vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
        const original = threads.projects.get('first')!.get(id)!
        await agent.removal.remove(id)
        await flushPromises()
        if (fail) expect(agent.threads.saveError.now).toContain('disk full')
        vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
        if (!fail) await threads.write('first', [original], [])
        await other.turns.submit(id, 'other window')
        await flushPromises()
        const saved = threads.projects.get('first')!.get(id)!
        expect(saved.messages[0]?.text).toBe('other window')
        const gate = Promise.withResolvers<void>()
        threads.load = async key => {
          await gate.promise
          return load(key)
        }
        const retry = agent.retryStorage()
        await flushPromises()
        expect(agent.changes.loading.now).toBe(true)
        agent.threads.undo()
        gate.resolve()
        await retry
        await flushPromises()
        expect(threads.projects.get('first')!.get(id)?.messages).toEqual(saved.messages)
        expect(loadError(agent)).toMatch(/copy.*reopen/i)
      }
    )
  })

  it('keeps a job when another window has added a take since the last listing', async () => {
    const threads = createMemoryThreadStore()
    const drafts: DraftStore = new Map()
    const job = createAgentThread({
      id: 'job',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium'
    })
    await threads.write('first', [job], [])
    const { agent } = writableSetup({}, { threads, drafts })
    await flushPromises()
    const take = {
      ...job,
      id: 'take-a',
      title: 'Ghost A',
      archivedAt: Date.now(),
      take: 'A',
      parentId: job.id,
      draftOver: job.id
    }
    await threads.write('first', [take], [])
    drafts.set('first/takea', {
      title: take.title,
      over: job.id,
      changes: new Map([['RP/ghost.json', { before: null, after: '{}' }]]),
      checkpoints: new Map()
    })
    await agent.removal.remove(job.id)
    await flushPromises()
    expect(agent.threads.list.now.map(thread => thread.id)).toContain(job.id)
    expect(threads.projects.get('first')?.has(job.id)).toBe(true)
    expect(useToast().snapshot().at(-1)?.description).toContain('Ghost A')
    expect(drafts.get('first/takea')?.changes.get('RP/ghost.json')?.after).toBe('{}')
  })
})
