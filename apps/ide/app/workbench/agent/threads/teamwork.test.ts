// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import {
  call,
  closeAgents,
  paths,
  resetAgent,
  script,
  titled,
  turnOf,
  writableSetup,
  write,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { fetchAgentStatus, streamAgentTurn, submitAgentTool } from '../client'
import type { AgentController } from '../agentController'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('agents that work together', () => {
  const replies = () =>
    vi.mocked(submitAgentTool).mock.calls.map(([, ok, output]) => ({ ok, output }))
  const threadOf = (agent: AgentController, id: string) =>
    agent.threads.list.now.find(thread => thread.id === id)!
  const woken = () =>
    vi
      .mocked(streamAgentTurn)
      .mock.calls.filter(([request]) => request.prompt.includes('News from your threads'))
      .map(([request]) => request.clientSessionId)

  it('checks a thread again when an agent it started adds files after its turn', async () => {
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(files =>
      files.has('RP/bad.json')
        ? [{ path: 'RP/bad.json', line: 1, severity: 'error', message: 'Broken' }]
        : []
    )
    const painted = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
        await writes({ 'BP/good.json': '{}' })(request, emit)
      })
      .mockImplementationOnce(async (request, emit) => {
        await painted.promise
        await writes({ 'RP/bad.json': '{}' })(request, emit)
      })
    await agent.turns.submit(id, 'Split this up')
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('clean'))
    painted.resolve(undefined)
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.verification.state).toBe('issues'))
    expect(streamAgentTurn).toHaveBeenCalledTimes(2)
  })

  it('brings the parts of a job together in one draft and tells the Desk once', async () => {
    const files: Record<string, string> = {}
    const { agent } = writableSetup(files)
    script({
      'Add a firefly': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Firefly' })
        await call(emit, 'StartAgent', { title: 'Texture', prompt: 'Paint it', job: 'Firefly' })
      },
      'Build it': write('RP/firefly.geo.json', '{}'),
      'Paint it': write('RP/firefly.texture.json', '{}')
    })
    await agent.desk.send('Add a firefly')
    const job = titled(agent, 'Firefly')
    expect(job).toMatchObject({ job: true })
    await vi.waitFor(() => expect(paths(agent, job.id)).toHaveLength(2))
    expect(titled(agent, 'Model')).toMatchObject({ parentId: job.id, draftOver: job.id })
    expect(paths(agent, titled(agent, 'Model').id)).toEqual([])
    expect(files).toEqual({})
    await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy(), 4_000)
    const news = vi
      .mocked(streamAgentTurn)
      .mock.calls.filter(([request]) => request.prompt.includes('News from'))
    expect(news).toHaveLength(1)
    expect(news[0]![0].prompt).toContain('"Texture" is finished')
    await agent.review.accept(job.id)
    expect(Object.keys(files)).toHaveLength(2)
  })

  it('starts a thread once what it waits for is done', async () => {
    const { agent } = writableSetup({})
    const modelled = Promise.withResolvers<undefined>()
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          job: 'Ghost',
          after: [titled(agent, 'Model').id]
        })
      },
      'Build it': async emit => {
        await modelled.promise
        await write('RP/ghost.geo.json', '{}')(emit)
      },
      'Move it': emit => call(emit, 'Read', { path: 'RP/ghost.geo.json' })
    })
    await agent.desk.send('Add a ghost')
    await flushPromises()
    expect(turnOf('Move it')).toBeUndefined()
    modelled.resolve(undefined)
    await vi.waitFor(() => expect(turnOf('Move it')).toBeTruthy())
    await vi.waitFor(() =>
      expect(vi.mocked(submitAgentTool).mock.calls.at(-1)!.slice(1, 3)).toEqual([
        true,
        expect.stringContaining('{}')
      ])
    )
  })

  it('does not build on a thread the user stopped', async () => {
    const { agent } = writableSetup({})
    const long = Promise.withResolvers<undefined>()
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it' })
        await call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          after: [titled(agent, 'Model').id]
        })
      },
      'Build it': () => long.promise
    })
    await agent.desk.send('Add a ghost')
    await vi.waitFor(() => expect(turnOf('Build it')).toBeTruthy())
    agent.runs.stop(titled(agent, 'Model').id)
    long.resolve(undefined)
    await vi.waitFor(() => expect(titled(agent, 'Model').finishedAt).toBeTruthy())
    await flushPromises()
    expect(turnOf('Move it')).toBeUndefined()
  })

  it('keeps the result of a turn apart from notes written later', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': emit => call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it' }),
      'Build it': write('RP/ghost.geo.json', '{}'),
      'Now move': emit =>
        call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          after: [titled(agent, 'Model').id]
        })
    })
    await agent.desk.send('Add a ghost')
    await vi.waitFor(() => expect(titled(agent, 'Model').outcome).toBe('done'))
    // Refused with an error note.
    agent.removal.remove(titled(agent, 'Model').id)
    expect(titled(agent, 'Model').messages.at(-1)?.role).toBe('error')
    await agent.desk.send('Now move')
    await vi.waitFor(() => expect(turnOf('Move it')).toBeTruthy())
  })

  it('goes on when what others wait for is deleted, and finishes the job', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', {
          title: 'Sounds',
          prompt: 'Add sounds',
          job: 'Ghost',
          start: '23:59'
        })
        await call(emit, 'StartAgent', {
          title: 'Trailer',
          prompt: 'Film it',
          after: [titled(agent, 'Sounds').id]
        })
      },
      'Build it': write('RP/ghost.geo.json', '{}')
    })
    await agent.desk.send('Add a ghost')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Ghost').id)).toHaveLength(1))
    expect(titled(agent, 'Model').reports).toEqual([agent.threads.deskNow()?.id])
    agent.removal.remove(titled(agent, 'Sounds').id)
    await vi.waitFor(() => expect(turnOf('Film it')).toBeTruthy())
    await vi.waitFor(() => expect(titled(agent, 'Model').reports).toBeUndefined())
  })

  it('does not begin a thread that is stopped on its way to its first turn', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', start: '23:59' })
    })
    await agent.desk.send('Add a ghost')
    await flushPromises()
    const status = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValue(status.promise)
    agent.providers.observe(null)
    const { id } = titled(agent, 'Model')
    agent.actions.wake(id)
    agent.runs.stop(id)
    status.resolve({
      providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
    })
    await flushPromises()
    expect(turnOf('Build it')).toBeUndefined()
    expect(titled(agent, 'Model').waits).toMatchObject({ at: null })
  })

  it('forks a part onto the same job, and a take as one more to choose from', async () => {
    const { agent } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.geo.json', '"a"'),
      'take B of 2': write('RP/ghost.geo.json', '"b"')
    })
    await agent.desk.send('Two looks')
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Look B').id)).toHaveLength(1))
    agent.actions.fork(titled(agent, 'Look B').id)
    expect(titled(agent, 'Look B (fork)')).toMatchObject({
      draftOver: job,
      parentId: job,
      take: 'C'
    })
  })

  it('wakes a thread with the result of an agent it did not wait for', async () => {
    const { agent, id } = writableSetup({})
    const painted = Promise.withResolvers<undefined>()
    script({
      'News from your threads': () => {},
      'Split this up': emit =>
        call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint the firefly' }),
      'Paint the firefly': async emit => {
        await painted.promise
        await emit({ type: 'text', text: 'All painted.' } as AgentEvent)
      }
    })
    await agent.turns.submit(id, 'Split this up')
    expect(turnOf('News from your threads')).toBeUndefined()
    painted.resolve(undefined)
    await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy(), 4_000)
    expect(turnOf('News from your threads')).toMatchObject({
      clientSessionId: id,
      prompt: expect.stringContaining('All painted.')
    })
    expect(titled(agent, 'Textures').reports).toBeUndefined()
    expect(threadOf(agent, id).messages.map(message => message.text)).toContain(
      'News from Textures'
    )
  })

  it('does not wake a thread for a result it has read', async () => {
    const { agent, id } = writableSetup({})
    script({
      'Split this up': async emit => {
        await call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint the firefly' })
        await call(emit, 'ReadAgents', { wait_seconds: 5 })
      }
    })
    await agent.turns.submit(id, 'Split this up')
    await vi.waitFor(() => expect(replies()).toHaveLength(2))
    await new Promise(resolve => setTimeout(resolve, 1_700))
    expect(turnOf('News from your threads')).toBeUndefined()
    expect(titled(agent, 'Textures').reports).toBeUndefined()
  })

  it('tells the Desk of a thread only once the agents it started are done', async () => {
    const { agent } = writableSetup({})
    const painted = Promise.withResolvers<undefined>()
    script({
      'News from your threads': () => {},
      'Add a firefly': emit => call(emit, 'StartAgent', { title: 'Firefly', prompt: 'Build it' }),
      'Build it': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
      'Paint it': () => painted.promise
    })
    await agent.desk.send('Add a firefly')
    await vi.waitFor(() => expect(turnOf('Paint it')).toBeTruthy())
    await new Promise(resolve => setTimeout(resolve, 1_700))
    expect(woken()).toEqual([])
    painted.resolve(undefined)
    await vi.waitFor(
      () => expect(woken()).toEqual([titled(agent, 'Firefly').id, agent.threads.deskNow()?.id]),
      5_000
    )
  })

  it('waits through agents of agents before others build on the result', async () => {
    const { agent } = writableSetup({})
    const grown = Promise.withResolvers<undefined>()
    script({
      // The deepest result goes up one thread at a time.
      'News from your threads': () => {},
      'Add a firefly': async emit => {
        await call(emit, 'StartAgent', { title: 'Firefly', prompt: 'Build it' })
        await call(emit, 'StartAgent', {
          title: 'Trailer',
          prompt: 'Film it',
          after: [titled(agent, 'Firefly').id]
        })
      },
      'Build it': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
      'Paint it': emit => call(emit, 'StartAgent', { title: 'Wings', prompt: 'Grow them' }),
      'Grow them': () => grown.promise
    })
    await agent.desk.send('Add a firefly')
    await vi.waitFor(() => expect(turnOf('Grow them')).toBeTruthy())
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(turnOf('Film it')).toBeUndefined()
    expect(titled(agent, 'Firefly').reports).toEqual([agent.threads.deskNow()?.id])
    grown.resolve(undefined)
    const order = () =>
      vi
        .mocked(streamAgentTurn)
        .mock.calls.map(([request]) =>
          request.prompt.includes('News from your threads')
            ? request.clientSessionId
            : request.prompt
        )
    await vi.waitFor(() => expect(turnOf('Film it')).toBeTruthy(), 5_000)
    const [textures, firefly] = ['Textures', 'Firefly'].map(title => titled(agent, title).id)
    const [first, second, film] = [textures!, firefly!, 'Film it'].map(entry =>
      order().indexOf(entry)
    )
    expect(first).toBeGreaterThan(0)
    expect(second).toBeGreaterThan(first!)
    expect(film).toBeGreaterThan(second!)
  }, 10_000)

  it('tells everyone who counts on a thread', async () => {
    const { agent, id } = writableSetup({})
    const painted = Promise.withResolvers<undefined>()
    const child = () => titled(agent, 'Textures').id
    script({
      'News from your threads': () => {},
      'Split this up': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
      'Make it glow': () => {},
      'Paint it': () => painted.promise,
      'Correct it': emit => call(emit, 'MessageAgent', { id: child(), message: 'Make it glow' })
    })
    await agent.turns.submit(id, 'Split this up')
    await agent.desk.send('Correct it')
    expect(titled(agent, 'Textures').reports).toEqual([id, agent.threads.deskNow()?.id])
    painted.resolve(undefined)
    await vi.waitFor(
      () => expect(woken().sort()).toEqual([id, agent.threads.deskNow()!.id].sort()),
      4_000
    )
  })

  it('keeps results for a thread until its provider is back', async () => {
    const { agent, id } = writableSetup({})
    const painted = Promise.withResolvers<undefined>()
    const provider = (available: boolean) => ({
      providers: [{ id: 'claude' as const, label: 'Claude Code', available, detail: null }]
    })
    script({
      'News from your threads': () => {},
      'Split this up': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
      'Paint it': () => painted.promise
    })
    await agent.turns.submit(id, 'Split this up')
    agent.providers.observe(provider(false))
    painted.resolve(undefined)
    await new Promise(resolve => setTimeout(resolve, 1_700))
    expect(turnOf('News from your threads')).toBeUndefined()
    vi.mocked(fetchAgentStatus).mockResolvedValue(provider(true))
    await agent.providers.refresh()
    await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy())
  })
})
