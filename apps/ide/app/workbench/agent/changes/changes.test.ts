// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useToast } from '~/shell/notifications/useToast'
import type { DraftStore } from '../../../../test/agentDrafts'
import { closeAgents, resetAgent, writableSetup, writes } from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn, submitAgentTool } from '../client'
import { createMemoryThreadStore } from '../threads/threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('an agent’s changes', () => {
  it('holds writes in the thread’s draft until they are kept', async () => {
    const files: Record<string, string> = { 'BP/entities/cow.json': 'old' }
    const { agent, id, host } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(
      writes({ 'BP/entities/cow.json': 'new', 'RP/entity/cow.entity.json': '{}' })
    )
    await agent.turns.submit(id, 'Change the cow')
    await flushPromises()
    const changeset = agent.changes.findNow(id)!
    expect(changeset.entries.map(entry => entry.path)).toEqual([
      'BP/entities/cow.json',
      'RP/entity/cow.entity.json'
    ])
    expect(changeset.verification.state).toBe('clean')
    expect(agent.changes.touchedPaths().has('BP/entities/cow.json')).toBe(true)
    expect(files).toEqual({ 'BP/entities/cow.json': 'old' })
    await agent.review.accept(id, ['BP/entities/cow.json'])
    expect(files).toEqual({ 'BP/entities/cow.json': 'new' })
    expect(agent.changes.findNow(id)?.entries.map(entry => entry.path)).toEqual([
      'RP/entity/cow.entity.json'
    ])
    expect(host.worktreeChanged).toHaveBeenCalled()
    expect([...agent.review.kept.now]).toEqual([id])
    await agent.review.reject(id)
    expect(files).toEqual({ 'BP/entities/cow.json': 'new' })
    expect(agent.changes.findNow(id)).toBeNull()
  })

  it('asks before keeping another spelling of a dirty file', async () => {
    const files = { 'pig.json': 'saved' }
    const { agent, id, host } = writableSetup(files)
    Object.assign(host, { openEditors: [{ path: 'pig.json', dirty: true }] })
    vi.mocked(host.withFileGuard).mockResolvedValueOnce(false)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'Pig.json': 'agent' }))
    await agent.turns.submit(id, 'Change the pig')
    await flushPromises()
    await agent.review.accept(id, ['Pig.json'])
    expect(vi.mocked(host.withFileGuard).mock.calls.map(([paths]) => paths)).toEqual([['pig.json']])
    expect(files).toEqual({ 'pig.json': 'saved' })
    expect(agent.changes.findNow(id)?.entries[0]?.path).toBe('Pig.json')
  })

  it('leaves a file the user changed too in the draft until a side is chosen', async () => {
    const path = 'BP/items/gem.json'
    const files: Record<string, string> = {}
    const { agent, id } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'agent' }))
    await agent.turns.submit(id, 'Add a gem')
    await flushPromises()
    files[path] = 'user'
    await agent.review.accept(id)
    expect(files[path]).toBe('user')
    expect(agent.changes.findNow(id)?.entries[0]?.conflict).toContain('same lines')
    await agent.review.accept(id, [path], 'draft')
    expect(files[path]).toBe('agent')
    expect(agent.changes.findNow(id)).toBeNull()
  })

  it('reports nothing into a different project when it switches while keeping', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'original' }
    const { agent, host, id, workspace } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'agent' }))
    await agent.turns.submit(id, 'Change the gem')
    await flushPromises()
    const read = Promise.withResolvers<string | null>()
    vi.mocked(workspace.readText).mockImplementationOnce(() => read.promise)
    vi.mocked(host.worktreeChanged).mockClear()
    const keeping = agent.review.accept(id)
    host.projectKey = 'second'
    read.resolve('original')
    await keeping
    expect(host.worktreeChanged).not.toHaveBeenCalled()
    expect(agent.threads.list.now).toEqual([])
    expect(agent.review.inProgress.now.size).toBe(0)
  })

  it('cancels pending verification as soon as rejection starts', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'original' }
    const { agent, id, lint } = writableSetup(files)
    const report = Promise.withResolvers<never[]>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await writes({ [path]: 'broken' })(request, emit)
      await flushPromises()
      lint.mockImplementation(async found => {
        await report.promise
        return found.get(path) === 'broken'
          ? [{ path, line: 1, severity: 'error', message: 'Broken agent edit' }]
          : []
      })
    })
    const turn = agent.turns.submit(id, 'Change the gem')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('running'))
    const rejecting = agent.review.reject(id)
    report.resolve([])
    await Promise.all([rejecting, turn])
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    expect(files[path]).toBe('original')
    expect(agent.changes.findNow(id)).toBeNull()
  })

  it('verifies changed files and starts one silent fix-up turn for errors', async () => {
    const files: Record<string, string> = {}
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found =>
      !found.has('BP/items/gem.json') || found.get('BP/items/gem.json') === 'fixed'
        ? []
        : [
            {
              path: 'BP/items/gem.json',
              line: 1,
              severity: 'error' as const,
              message: 'Missing format_version'
            }
          ]
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ 'BP/items/gem.json': 'broken' }, () => 'a'))
      .mockImplementationOnce(async (request, emit) => {
        expect(request.prompt).toContain('Missing format_version')
        await writes({ 'BP/items/gem.json': 'fixed' }, () => 'b')(request, emit)
      })
    await agent.turns.submit(id, 'Add a gem')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('clean'))
    const thread = agent.threads.list.now.find(entry => entry.id === id)!
    expect(thread.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(
      thread.messages.some(message => message.role === 'status' && message.text.includes('Fixing'))
    ).toBe(true)
    // Both turns land in one changeset whose "before" is the state before the first turn.
    expect(agent.changes.findNow(id)!.entries).toHaveLength(1)
    expect(agent.changes.findNow(id)!.entries[0]!.before).toEqual({ kind: 'missing' })
  })

  it('reports remaining errors instead of looping once the fix-up limit is reached', async () => {
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(found =>
      found.has('BP/items/gem.json')
        ? [{ path: 'BP/items/gem.json', line: 1, severity: 'error', message: 'Still broken' }]
        : []
    )
    vi.mocked(streamAgentTurn).mockImplementation(
      writes({ 'BP/items/gem.json': 'broken' }, () => crypto.randomUUID())
    )
    await agent.turns.submit(id, 'Add a gem')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('issues'))
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledTimes(2)
  })

  it('retains pre-existing errors without starting an unrelated automatic repair', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'old source' }
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found => [
      {
        path,
        line: found.get(path) === 'old source' ? 1 : 10,
        severity: 'error' as const,
        message: 'Existing unsupported component'
      }
    ])
    vi.mocked(streamAgentTurn).mockImplementationOnce(
      writes({ [path]: 'new source' }, () => 'write')
    )
    await agent.turns.submit(id, 'Update an unrelated field')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('clean'))
    expect(streamAgentTurn).toHaveBeenCalledOnce()
  })

  it('checks untouched dependents after deletion and includes introduced reference errors in the repair', async () => {
    const removed = 'RP/animations/firefly.json',
      dependent = 'RP/entity/firefly.json'
    const files: Record<string, string> = {
      [removed]: '{}',
      [dependent]: '{"animation":"animation.firefly"}'
    }
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found =>
      found.has(removed)
        ? []
        : [
            {
              path: dependent,
              line: 1,
              severity: 'error' as const,
              message: 'Referenced animation is missing'
            }
          ]
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'delete',
          name: 'Delete',
          input: { path: removed }
        })
      })
      .mockImplementationOnce(async request => {
        expect(request.prompt).toContain(dependent)
        expect(request.prompt).toContain('files you did not touch included')
      })
    await agent.turns.submit(id, 'Remove the animation')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('issues'))
    expect(files[dependent]).toBe('{"animation":"animation.firefly"}')
  })

  it('restores pending review after a project switch and a controller restart', async () => {
    const stores = { threads: createMemoryThreadStore(), drafts: new Map() as DraftStore }
    const path = 'BP/items/gem.json'
    const files = { [path]: 'before' }
    const { agent, host, id } = writableSetup(files, stores)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'after' }))
    await agent.turns.submit(id, 'Edit the gem')
    await flushPromises()
    host.projectKey = 'second'
    await flushPromises()
    expect(agent.changes.list.now).toEqual([])
    host.projectKey = 'first'
    await flushPromises()
    expect(agent.changes.findNow(id)?.entries[0]?.before).toEqual({ kind: 'text', text: 'before' })
    const reopened = writableSetup(files, stores).agent
    await flushPromises()
    await reopened.review.accept(id)
    expect(files[path]).toBe('after')
    expect(reopened.changes.list.now).toEqual([])
    // Nothing is left to review, so the draft is gone too.
    expect(stores.drafts.size).toBe(0)
  })

  it('shows a draft another tool made as a thread awaiting review', async () => {
    const drafts: DraftStore = new Map([
      [
        'first/add_gem',
        {
          title: 'Add a gem',
          changes: new Map([['BP/items/gem.json', { before: null, after: '{}' }]]),
          checkpoints: new Map()
        }
      ]
    ])
    const { agent } = writableSetup({}, { drafts })
    await flushPromises()
    const thread = agent.threads.list.now.find(entry => entry.title === 'Add a gem')!
    expect(agent.changes.findNow(thread.id)?.entries.map(entry => entry.path)).toEqual([
      'BP/items/gem.json'
    ])
    // A full check waits until somebody looks at the changes.
    expect(agent.changes.findNow(thread.id)?.verification.state).toBe('idle')
    agent.actions.show(thread.id)
    await flushPromises()
    expect(agent.changes.findNow(thread.id)?.verification.state).toBe('clean')
  })

  it('tells the agent when an edit cannot be stored', async () => {
    const { agent, id, draftStore } = writableSetup({})
    draftStore.set = () => {
      throw new Error('Storage quota exceeded')
    }
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'after' }))
    await agent.turns.submit(id, 'Edit the gem')
    await flushPromises()
    expect(submitAgentTool).toHaveBeenCalledWith(
      'BP/a.json',
      false,
      expect.stringContaining('Storage quota exceeded'),
      undefined,
      expect.objectContaining({ error: expect.objectContaining({ code: 'TOOL_FAILED' }) })
    )
    expect(agent.changes.findNow(id)).toBeNull()
  })

  it('keeps pending review reachable when its thread is deleted', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': '{}' }, () => 'write'))
    await agent.turns.submit(id, 'Add a file')
    await flushPromises()
    agent.removal.remove(id)
    expect(agent.threads.list.now.some(thread => thread.id === id)).toBe(true)
    expect(agent.changes.findNow(id)).not.toBeNull()
  })

  it('keeps finished changes while the thread goes on working', async () => {
    const files: Record<string, string> = {}
    const { agent, id } = writableSetup(files)
    const more = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await writes({ 'BP/a.json': 'first' })(request, emit)
      await more.promise
      await writes({ 'BP/b.json': 'second' })(request, emit)
    })
    const turn = agent.turns.submit(id, 'Edit')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.entries).toHaveLength(1))
    await agent.review.accept(id)
    expect(files).toEqual({ 'BP/a.json': 'first' })
    expect(agent.runs.findNow(id)).toBeDefined()
    more.resolve(undefined)
    await turn
    await flushPromises()
    expect(agent.changes.findNow(id)?.entries.map(entry => entry.path)).toEqual(['BP/b.json'])
    expect(files).toEqual({ 'BP/a.json': 'first' })
  })

  it('checks the files again after going back', async () => {
    const path = 'BP/a.json'
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(files =>
      files.get(path) === 'bad' ? [{ path, line: 1, severity: 'warning', message: 'Broken' }] : []
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ [path]: 'bad' }))
      .mockImplementationOnce(writes({ [path]: 'good' }))
    await agent.turns.submit(id, 'First')
    await agent.turns.submit(id, 'Second')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('clean'))
    const second = agent.threads.list.now[0]!.messages.find(message => message.text === 'Second')!
    await agent.actions.rewind(id, second.id, true)
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('issues'))
  })

  it('checks drafts written by a second window even when the first failed to load threads', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const drafts: DraftStore = new Map()
    const { agent, id } = writableSetup({}, { threads, drafts })
    await vi.waitFor(() => expect(threads.projects.get('first')?.has(id)).toBe(true))
    const other = writableSetup({}, { threads, drafts }).agent
    await flushPromises()
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'new' }))
    await other.turns.submit(id, 'Add a file')
    await flushPromises()
    expect(other.changes.findNow(id)?.entries).toHaveLength(1)
    await vi.waitFor(() =>
      expect(threads.projects.get('first')!.get(id)?.messages.length).toBeGreaterThan(0)
    )
    const messages = threads.projects.get('first')!.get(id)!.messages
    await agent.removal.remove(id)
    await agent.removal.remove(id)
    agent.actions.create()
    await vi.waitFor(() =>
      expect(threads.projects.get('first')?.has(agent.threads.activeId.now!)).toBe(true)
    )
    expect(threads.projects.get('first')!.get(id)?.messages).toEqual(messages)
    await flushPromises()
    expect(agent.threads.list.now.map(thread => thread.id)).toContain(id)
    expect(agent.changes.findNow(id)).toBeNull()
    expect(useToast().snapshot().at(-1)?.description).toContain('Reopen the project')
    expect([...drafts.values()][0]?.changes.get('BP/a.json')?.after).toBe('new')
  })
})
