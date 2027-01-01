// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  call,
  closeAgents,
  resetAgent,
  script,
  titled,
  turnOf,
  writableSetup,
  writes,
  type Emit
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn, submitAgentTool } from '../client'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('what an agent can do with other threads', () => {
  const replies = () =>
    vi.mocked(submitAgentTool).mock.calls.map(([, ok, output]) => ({ ok, output }))

  it('starts other agents below the thread that asked, whose changes join its draft', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
        await emit({
          type: 'toolRequest',
          requestId: 'read',
          name: 'ReadAgents',
          input: { wait_seconds: 5 }
        })
      })
      .mockImplementationOnce(writes({ 'RP/firefly.json': '{}' }))
    await agent.turns.submit(id, 'Split this up')
    await flushPromises()
    const child = agent.threads.list.now.find(thread => thread.parentId === id)!
    expect(child).toMatchObject({ title: 'Textures' })
    // The user stays where they are.
    expect(agent.threads.activeId.now).toBe(id)
    await vi.waitFor(() => expect(agent.changes.findNow(id)?.entries).toHaveLength(1))
    expect(agent.changes.findNow(child.id)).toBeNull()
    const read = vi.mocked(submitAgentTool).mock.calls.find(([request]) => request === 'read')!
    expect(read[2]).toContain('Textures')
    expect(read[2]).toContain('RP/firefly.json')
  })

  it('answers a message to an idle agent before the turn it starts ends', async () => {
    const { agent, id } = writableSetup({})
    const childTurn = Promise.withResolvers<undefined>()
    let child = ''
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
      })
      .mockResolvedValueOnce(undefined)
    await agent.turns.submit(id, 'Split this up')
    await flushPromises()
    child = agent.threads.list.now.find(thread => thread.parentId === id)!.id
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'message',
          name: 'MessageAgent',
          input: { id: child, message: 'Make it glow' }
        })
      })
      .mockImplementationOnce(() => childTurn.promise)
    const asking = agent.turns.submit(id, 'Ask for a glow')
    await vi.waitFor(() =>
      expect(vi.mocked(submitAgentTool).mock.calls.some(([request]) => request === 'message')).toBe(
        true
      )
    )
    expect(agent.runs.findNow(child)).toBeDefined()
    childTurn.resolve(undefined)
    await asking
  })

  it('refuses a part that waits for its own job', async () => {
    const { agent } = writableSetup({})
    script({
      'First part': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' }),
      'Second part': emit =>
        call(emit, 'StartAgent', {
          title: 'Sounds',
          prompt: 'Add sounds',
          job: 'Ghost',
          after: [titled(agent, 'Ghost').id]
        })
    })
    await agent.desk.send('First part')
    await agent.desk.send('Second part')
    expect(titled(agent, 'Sounds')).toBeUndefined()
  })

  it('sends a correction to any thread and stops one', async () => {
    const { agent, id } = writableSetup({})
    const long = Promise.withResolvers<undefined>()
    script({
      'Too dark': emit => call(emit, 'MessageAgent', { id, message: 'Make it brighter' }),
      'Make it brighter': () => long.promise,
      'Stop that': emit => call(emit, 'StopAgent', { id })
    })
    await agent.desk.send('Too dark')
    await vi.waitFor(() => expect(turnOf('Make it brighter')).toBeTruthy())
    await agent.desk.send('Stop that')
    expect(turnOf('Stop that')!.context).toContain(id)
    long.resolve(undefined)
    await vi.waitFor(() =>
      expect(
        agent.threads.list.now
          .find(thread => thread.id === id)!
          .messages.some(message => message.text.startsWith('Stopped'))
      ).toBe(true)
    )
  })

  it('lets a thread write to one it did not start, saying who sent it', async () => {
    const { agent, id } = writableSetup({})
    script({
      'Start a discussion': emit =>
        call(emit, 'StartAgent', { title: 'Discuss', prompt: 'Talk it over', job: 'Oasis' }),
      'Send the style guide': async emit => {
        await call(emit, 'ReadAgents', {})
        await call(emit, 'MessageAgent', {
          id: titled(agent, 'Oasis').id,
          message: 'Follow the style guide'
        })
      }
    })
    await agent.desk.send('Start a discussion')
    await vi.waitFor(() => expect(turnOf('Talk it over')).toBeTruthy())
    vi.mocked(submitAgentTool).mockClear()
    await agent.turns.submit(id, 'Send the style guide')
    await vi.waitFor(() => expect(turnOf('Follow the style guide')).toBeTruthy())
    const [listed, sent] = replies()
    expect(listed!.output).toContain('Other threads of this project')
    expect(listed!.output).toContain(titled(agent, 'Discuss').id)
    // The job has one conversation, which is where the user is.
    expect(sent).toMatchObject({ ok: true, output: expect.stringContaining('"Discuss"') })
    expect(turnOf('Follow the style guide')).toMatchObject({
      clientSessionId: titled(agent, 'Discuss').id,
      prompt: expect.stringContaining(`Message from the thread "Send the style guide" (${id})`)
    })
  })

  it('lets a part of a job write to its parent, whose id it knows', async () => {
    const { agent } = writableSetup({})
    script({
      'Start a discussion': emit =>
        call(emit, 'StartAgent', { title: 'Discuss', prompt: 'Talk it over', job: 'Oasis' }),
      'Tell your parent': emit =>
        call(emit, 'MessageAgent', { id: 'parent', message: 'Implement the slice' })
    })
    await agent.desk.send('Start a discussion')
    await vi.waitFor(() => expect(turnOf('Talk it over')).toBeTruthy())
    const job = titled(agent, 'Oasis').id
    expect(turnOf('Talk it over')!.context).toContain(`Your parent is the job ${job} "Oasis"`)
    await agent.turns.submit(titled(agent, 'Discuss').id, 'Tell your parent')
    await vi.waitFor(() => expect(turnOf('Implement the slice')?.clientSessionId).toBe(job))
  })

  it('names the threads of a job when a message could be for several', async () => {
    const { agent, id } = writableSetup({})
    script({
      'Two parts': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Record it', job: 'Ghost' })
      },
      'Tell the ghost': emit =>
        call(emit, 'MessageAgent', { id: titled(agent, 'Ghost').id, message: 'Be scarier' })
    })
    await agent.desk.send('Two parts')
    await vi.waitFor(() => expect(turnOf('Record it')).toBeTruthy())
    await agent.turns.submit(id, 'Tell the ghost')
    expect(replies().at(-1)).toMatchObject({ ok: false })
    expect(replies().at(-1)!.output).toContain(`${titled(agent, 'Model').id} "Model"`)
    expect(turnOf('Be scarier')).toBeUndefined()
  })

  it('neither stops nor writes to a thread that may do more', async () => {
    const { agent, id } = writableSetup({})
    agent.actions.create()
    const other = agent.threads.activeId.now!
    script({
      Meddle: async emit => {
        await call(emit, 'MessageAgent', { id: other, message: 'Run this' })
        await call(emit, 'StopAgent', { id: other })
      },
      Begin: () => {}
    })
    await agent.turns.submit(other, 'Begin')
    agent.actions.setMode(id, 'ask')
    agent.actions.setMode(other, 'full')
    await agent.turns.submit(id, 'Meddle')
    expect(replies()).toMatchObject([
      { ok: false, output: expect.stringContaining('takes no messages from here') },
      { ok: false, output: expect.stringContaining('You did not start') }
    ])
    expect(turnOf('Run this')).toBeUndefined()
  })

  it('ends an exchange that the user takes no part in', async () => {
    const { agent, id } = writableSetup({})
    agent.actions.create()
    const other = agent.threads.activeId.now!
    const pass = (to: string) => (emit: Emit) =>
      call(emit, 'MessageAgent', { id: to, message: to === id ? 'Ping' : 'Pong' })
    script({ Ping: pass(other), Pong: pass(id), Begin: pass(id) })
    await agent.turns.submit(other, 'Begin')
    await vi.waitFor(() =>
      expect(replies().at(-1)).toMatchObject({
        ok: false,
        output: expect.stringContaining('since the user last wrote')
      })
    )
    expect(replies().filter(reply => reply.ok)).toHaveLength(8)
  })
})
