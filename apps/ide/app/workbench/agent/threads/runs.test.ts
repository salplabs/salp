// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import { closeAgents, resetAgent, setup, shownRun } from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import {
  answerAgentInput,
  decideAgentPermission,
  steerAgentTurn,
  streamAgentTurn,
  submitAgentTool
} from '../client'
import { createMemoryThreadStore } from './threadStore'
import type { AgentController } from '../agentController'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('a running turn', () => {
  function steeringTurn(agent: AgentController, id: string) {
    agent.actions.setProvider(id, 'codex')
    agent.providers.observe({
      providers: [{ id: 'codex', label: 'Codex', available: true, detail: null }]
    })
    const turn = Promise.withResolvers<undefined>()

    let send!: (event: AgentEvent) => unknown
    const stream: typeof streamAgentTurn = async (_request, next) => {
      send = next
      await turn.promise
    }
    return { turn, stream, emit: (event: AgentEvent) => send(event) }
  }

  it('sends only the selected queued prompt into a capable active turn, after its acknowledgement', async () => {
    const { agent, id } = setup()
    const { turn, stream, emit } = steeringTurn(agent, id)
    const acknowledgement = Promise.withResolvers<boolean>()
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    vi.mocked(steerAgentTurn).mockReturnValue(acknowledgement.promise)
    const running = agent.turns.submit(id, 'Initial task')
    await flushPromises()
    await agent.turns.submit(id, 'Queued first')
    await agent.turns.submit(id, 'Queued second')
    expect(agent.runs.canSteerNow(id)).toBe(false)
    await emit({ type: 'capabilities', steering: true })
    const entry = agent.next.queuedNow(id)[1]!
    const sending = agent.runs.steer(id, entry.id)
    expect(agent.runs.findNow(id)?.sending?.id).toBe(entry.id)
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual([
      'Queued first',
      'Queued second'
    ])
    expect(await agent.runs.steer(id, entry.id)).toBe(false)
    agent.next.unqueue(id, 1)
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual([
      'Queued first',
      'Queued second'
    ])
    acknowledgement.resolve(true)
    expect(await sending).toBe(true)
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['Queued first'])
    expect(
      agent.threads.list.now[0]!.messages.filter(message => message.role === 'user').map(
        message => message.text
      )
    ).toEqual(['Initial task', 'Queued second'])
    expect(vi.mocked(steerAgentTurn).mock.calls[0]![0]).toMatchObject({
      clientTurnId: vi.mocked(streamAgentTurn).mock.calls[0]![0].clientTurnId,
      messageId: entry.id,
      prompt: 'Queued second'
    })
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    agent.runs.stop(id)
    turn.resolve(undefined)
    await running
  })

  it('preserves the queue on rejected steering and aborts stale project acknowledgement', async () => {
    const stored = createMemoryThreadStore()
    const { agent, host, id } = setup(undefined, undefined, stored)
    const { turn, stream, emit } = steeringTurn(agent, id)
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    const running = agent.turns.submit(id, 'Initial task')
    await flushPromises()
    await emit({ type: 'capabilities', steering: true })
    await agent.turns.submit(id, 'Keep queued')
    const entry = agent.next.queuedNow(id)[0]!
    vi.mocked(steerAgentTurn).mockResolvedValueOnce(false)
    expect(await agent.runs.steer(id, entry.id)).toBe(false)
    expect(agent.next.queuedNow(id)[0]).toBe(entry)
    const acknowledgement = Promise.withResolvers<boolean>()
    vi.mocked(steerAgentTurn).mockReturnValueOnce(acknowledgement.promise)
    const sending = agent.runs.steer(id, entry.id)
    const signal = vi.mocked(steerAgentTurn).mock.calls.at(-1)![1]
    host.projectKey = 'replacement'
    expect(signal.aborted).toBe(true)
    acknowledgement.resolve(true)
    expect(await sending).toBe(false)
    expect(agent.threads.list.now).toEqual([])
    turn.resolve(undefined)
    await running
    await flushPromises()
    expect(stored.projects.get('first')?.has(id)).toBe(true)
    expect(stored.projects.get('replacement')?.size ?? 0).toBe(0)
  })

  it('rejects steering when the canonical project changed before its owner event', async () => {
    const { agent, host, id } = setup()
    const { turn, stream, emit } = steeringTurn(agent, id)
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    const running = agent.turns.submit(id, 'Initial task')
    await flushPromises()
    await emit({ type: 'capabilities', steering: true })
    await agent.turns.submit(id, 'Next task')
    const entry = agent.next.queuedNow(id)[0]!
    Object.defineProperty(host, 'projectKey', {
      configurable: true,
      get: () => 'replacement-without-event'
    })
    expect(agent.runs.canSteerNow(id)).toBe(false)
    expect(await agent.runs.steer(id, entry.id)).toBe(false)
    expect(steerAgentTurn).not.toHaveBeenCalled()
    agent.runs.stop(id)
    turn.resolve(undefined)
    await running
  })

  it.each([true, false])(
    'waits for steering acknowledgement before draining a completed turn, accepted=%s',
    async accepted => {
      const { agent, id } = setup()
      const { turn, stream, emit } = steeringTurn(agent, id)
      const acknowledgement = Promise.withResolvers<boolean>()
      vi.mocked(streamAgentTurn).mockImplementationOnce(stream).mockResolvedValue(undefined)
      vi.mocked(steerAgentTurn).mockReturnValue(acknowledgement.promise)
      const running = agent.turns.submit(id, 'Initial task')
      await flushPromises()
      await emit({ type: 'capabilities', steering: true })
      await agent.turns.submit(id, 'Next task')
      const sending = agent.runs.steer(id, agent.next.queuedNow(id)[0]!.id)
      turn.resolve(undefined)
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledOnce()
      acknowledgement.resolve(accepted)
      expect(await sending).toBe(accepted)
      await running
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledTimes(accepted ? 1 : 2)
      expect(agent.next.queuedNow(id)).toEqual([])
      expect(
        agent.threads.list.now[0]!.messages.filter(message => message.role === 'user').map(
          message => message.text
        )
      ).toEqual(['Initial task', 'Next task'])
    }
  )

  it('retains normal queue behavior for a provider without active-turn steering', async () => {
    const { agent, id } = setup()
    const turn = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockReturnValue(turn.promise)
    const running = agent.turns.submit(id, 'Initial task')
    await flushPromises()
    await agent.turns.submit(id, 'Next task')
    expect(agent.runs.canSteerNow(id)).toBe(false)
    expect(await agent.runs.steer(id, agent.next.queuedNow(id)[0]!.id)).toBe(false)
    expect(steerAgentTurn).not.toHaveBeenCalled()
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['Next task'])
    agent.runs.stop(id)
    turn.resolve(undefined)
    await running
  })

  it('answers an agent question through its pending request and clears it on stop', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'input',
        requestId: 'question',
        questions: [{ id: 'namespace', question: 'Which namespace?', secret: false, options: [] }]
      })
      expect(shownRun(agent, id)?.question?.requestId).toBe('question')
      agent.runs.setAnswers('question', { namespace: 'for' })
      agent.runs.setAnswers('another', { namespace: 'ignored' })
      expect(agent.runs.answers.now.question).toEqual({ namespace: 'for' })
      await agent.runs.answerQuestion(id, { namespace: { answers: ['forest'] } })
      expect(agent.runs.answers.now.question).toBeUndefined()
      expect(answerAgentInput).toHaveBeenCalledWith('question', {
        namespace: { answers: ['forest'] }
      })
      expect(shownRun(agent, id)?.question).toBeNull()
    })
    await agent.turns.submit(id, 'Plan a firefly')
  })

  it('retires only the resolved question and never submits a skipped answer as a choice', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'input',
        requestId: 'old',
        questions: [{ id: 'namespace', question: 'Namespace?', secret: false, options: [] }]
      })
      await emit({
        type: 'input',
        requestId: 'current',
        questions: [{ id: 'namespace', question: 'Namespace?', secret: false, options: [] }]
      })
      await emit({ type: 'inputResolved', requestId: 'old', status: 'expired' })
      expect(shownRun(agent, id)?.question?.requestId).toBe('current')
      await emit({ type: 'inputResolved', requestId: 'unrelated', status: 'cancelled' })
      expect(shownRun(agent, id)?.question?.requestId).toBe('current')
      await agent.runs.answerQuestion(id, { status: 'skipped' })
      expect(answerAgentInput).toHaveBeenCalledWith('current', { status: 'skipped' })
      expect(shownRun(agent, id)?.question).toBeNull()
    })
    await agent.turns.submit(id, 'Ask for a preference')
  })

  it('answers every waiting approval when the thread gets full access', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      for (const requestId of ['one', 'two', 'three'])
        await emit({ type: 'permission', requestId, tool: 'Bash', summary: requestId })
      agent.actions.setMode(id, 'full')
      await flushPromises()
      expect(shownRun(agent, id)?.approvals).toBe(0)
    })
    await agent.turns.submit(id, 'Run these')
    expect(vi.mocked(decideAgentPermission).mock.calls).toEqual([
      ['one', true],
      ['two', true],
      ['three', true]
    ])
  })

  it('queues simultaneous approvals and preserves project-path guards on IDE calls', async () => {
    const { agent, workspace, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({ type: 'permission', requestId: 'one', tool: 'Bash', summary: 'one' })
      await emit({ type: 'permission', requestId: 'two', tool: 'Bash', summary: 'two' })
      expect(shownRun(agent, id)?.approvals).toBe(2)
      await agent.runs.decidePermission(id, false)
      expect(shownRun(agent, id)?.approval?.requestId).toBe('two')
      await agent.runs.decidePermission(id, true)
      await emit({
        type: 'toolRequest',
        requestId: 'write',
        name: 'Write',
        input: { path: '../entity.json', contents: 'bad' }
      })
    })
    await agent.turns.submit(id, 'Read this')
    expect(decideAgentPermission).toHaveBeenNthCalledWith(1, 'one', false)
    expect(decideAgentPermission).toHaveBeenNthCalledWith(2, 'two', true)
    expect(workspace.writeText).not.toHaveBeenCalled()
    expect(submitAgentTool).toHaveBeenCalledWith(
      'write',
      false,
      expect.any(String),
      undefined,
      expect.objectContaining({
        version: 1,
        error: expect.objectContaining({ code: 'PATH_OUTSIDE_PROJECT' })
      })
    )
  })
})
