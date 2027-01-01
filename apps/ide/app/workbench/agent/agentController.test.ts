// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import { closeAgents, resetAgent, setup, writableSetup, writes } from '../../../test/agentSession'
import { flushPromises } from '../../../test/owner'
import { streamAgentTurn } from './client'

vi.mock('./client', () => import('../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

/** Streamed text shows with the next frame. */
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

describe('unchanged values of the agent', () => {
  it('stay the same while another thread writes, and while the user types', async () => {
    const { agent, id: firstId } = setup()
    agent.next.setMentions(firstId, ['BP/entities/fox.json'])

    agent.actions.create()
    const secondId = agent.threads.activeId.now!

    const read = () => ({
      threads: agent.threads.list.now,
      growing: agent.threads.growing.now,
      changes: agent.changes.list.now,
      mentions: agent.next.mentions.now,
      queued: agent.next.queued.now
    })
    const turn = Promise.withResolvers<undefined>()
    let emit!: (event: AgentEvent) => unknown
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, next) => {
      emit = next
      await turn.promise
    })

    const running = agent.turns.submit(secondId, 'Stream a reply')
    await flushPromises()
    await emit({ type: 'text', id: 'reply-1', text: 'Hello', mode: 'replace' })
    await nextFrame()

    const beforeChunk = read()
    expect(beforeChunk.mentions[firstId]).toEqual(['BP/entities/fox.json'])
    const firstBefore = beforeChunk.threads.find(thread => thread.id === firstId)!
    const secondBefore = beforeChunk.threads.find(thread => thread.id === secondId)!
    const userMessageBefore = secondBefore.messages[0]!
    expect(beforeChunk.growing[secondId]!.map(row => row.text)).toEqual(['Hello'])

    // Typing a draft changes nothing else.
    agent.next.setDraft(secondId, 'Follow-up draft')
    const afterDraft = read()
    expect(afterDraft.threads).toBe(beforeChunk.threads)
    expect(afterDraft.changes).toBe(beforeChunk.changes)
    expect(afterDraft.mentions).toBe(beforeChunk.mentions)
    expect(afterDraft.queued).toBe(beforeChunk.queued)

    // Streaming another chunk changes only the row that grows.
    await emit({ type: 'text', id: 'reply-1', text: ' world', mode: 'append' })
    await nextFrame()
    const growing = read()
    expect(growing.threads).toBe(beforeChunk.threads)
    expect(growing.growing[secondId]!.map(row => row.text)).toEqual(['Hello world'])

    // The next step adds it to its thread and leaves the other thread and the prompt alone.
    await emit({ type: 'status', text: 'Done' })
    const afterChunk = read()
    expect(afterChunk.growing[secondId]).toBeUndefined()
    expect(afterChunk.threads.find(thread => thread.id === firstId)).toBe(firstBefore)
    const secondAfter = afterChunk.threads.find(thread => thread.id === secondId)!
    expect(secondAfter).not.toBe(secondBefore)
    expect(secondAfter.messages[0]).toBe(userMessageBefore)
    expect(secondBefore.messages).toHaveLength(1)
    expect(secondAfter.messages[1]!.text).toBe('Hello world')
    expect(agent.threads.activeNow()).toBe(secondAfter)
    expect(afterChunk.changes).toBe(beforeChunk.changes)
    expect(afterChunk.mentions).toBe(beforeChunk.mentions)
    expect(afterChunk.queued).toBe(beforeChunk.queued)

    // Queueing a prompt on secondId leaves the earlier value alone.
    await agent.turns.submit(secondId, 'Queued follow-up')
    const afterQueue = read()
    expect(afterQueue.queued).not.toBe(afterChunk.queued)
    expect(afterQueue.queued[secondId]!.map(entry => entry.text)).toEqual(['Queued follow-up'])
    expect(afterChunk.queued[secondId]).toBeUndefined()

    turn.resolve(undefined)
    await running
  })

  it('include the changes of other threads', async () => {
    const { agent, id: firstId } = writableSetup({ 'BP/a.json': 'v0', 'BP/b.json': 'v0' })
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'v1' }))
    await agent.turns.submit(firstId, 'Edit a')
    await flushPromises()
    const first = agent.changes.list.now.find(entry => entry.threadId === firstId)!
    expect(first.entries[0]!.after).toBe('v1')
    agent.actions.create()
    const secondId = agent.threads.activeId.now!
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/b.json': 'v2' }))
    await agent.turns.submit(secondId, 'Edit b')
    await flushPromises()
    const second = agent.changes.list.now.find(entry => entry.threadId === secondId)!
    expect(agent.changes.list.now.find(entry => entry.threadId === firstId)).toBe(first)
    await agent.review.accept(secondId)
    expect(second.entries).toHaveLength(1)
    expect(agent.changes.list.now).toEqual([first])
  })
})
