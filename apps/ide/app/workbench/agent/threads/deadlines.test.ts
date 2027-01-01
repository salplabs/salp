// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import type { DraftStore } from '../../../../test/agentDrafts'
import {
  call,
  closeAgents,
  resetAgent,
  script,
  setup,
  titled,
  turnOf,
  writableSetup
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn } from '../client'
import { createAgentThread } from './threads'
import { createMemoryThreadStore } from './threadStore'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('work for later', () => {
  it('leaves work for later until its time or until the user starts it', async () => {
    const { agent } = writableSetup({})
    script({
      Tonight: async emit => {
        await call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' })
        await call(emit, 'StartAgent', { title: 'Lang', prompt: 'Translate', start: 'reset' })
      }
    })
    await agent.desk.send('Tonight')
    const sounds = titled(agent, 'Sounds')
    expect(new Date(sounds.waits!.at!).getHours()).toBe(2)
    expect(sounds.waits!.at! - Date.now()).toBeLessThanOrEqual(25 * 3_600_000)
    expect(sounds.unattended).toBe(true)
    // No plan limit is known, so the Desk is told to name a time.
    expect(titled(agent, 'Lang')).toBeUndefined()
    expect(turnOf('Add sounds')).toBeUndefined()
    agent.actions.wake(sounds.id)
    await vi.waitFor(() => expect(turnOf('Add sounds')).toBeTruthy())
  })

  it('carries work for later over a plan limit by itself', async () => {
    const { agent } = writableSetup({})
    const resetsAt = Date.now() + 3_600_000
    script({
      Tonight: emit =>
        call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' }),
      'Add sounds': emit =>
        emit({ type: 'error', message: 'Limit reached', limit: { resetsAt } } as AgentEvent)
    })
    await agent.desk.send('Tonight')
    agent.actions.wake(titled(agent, 'Sounds').id)
    await vi.waitFor(() =>
      expect(titled(agent, 'Sounds').resumeAt).toBeGreaterThanOrEqual(resetsAt)
    )
    // It goes on, so there is nothing to tell yet.
    expect(titled(agent, 'Sounds').reports).toEqual([agent.threads.deskNow()?.id])
  })

  it('leaves scheduled work and limit resets for the user after a long sleep', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      const at = Date.now() + 60_000
      const waiting = createAgentThread({
        id: 'later',
        provider: 'claude',
        model: '',
        effort: 'medium'
      })
      await threads.write(
        'first',
        [
          { ...waiting, waits: { prompt: 'Do it later', after: [], at } },
          { ...waiting, id: 'reset', resumeAt: at }
        ],
        []
      )
      const { agent } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.setSystemTime(at + 25 * 3_600_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(streamAgentTurn).not.toHaveBeenCalled()
      const saved = threads.projects.get('first')!
      expect(saved.get('later')!.waits?.at).toBeNull()
      expect(saved.get('reset')!.resumeAt).toBeUndefined()
      expect(saved.get('reset')!.wokenAt).toBe(Date.now())
      agent.actions.wake('later')
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts work that came due while the project was closed, unless it is archived', async () => {
    const threads = createMemoryThreadStore()
    const waiting = (title: string, patch = {}) => ({
      ...createAgentThread({ provider: 'claude' as const, model: 'sonnet', effort: 'medium' }),
      title,
      waits: { prompt: `Do ${title}`, after: [], at: Date.now() - 60_000 },
      ...patch
    })
    const due = [waiting('Late'), waiting('Gone', { archivedAt: 1 })]
    threads.projects.set('first', new Map(due.map(thread => [thread.id, thread])))
    writableSetup({}, { threads, drafts: new Map() as DraftStore })
    await vi.waitFor(() => expect(turnOf('Do Late')).toBeTruthy())
    await flushPromises()
    expect(turnOf('Do Gone')).toBeUndefined()
  })

  it('does not go on by itself when the limit has already reset', async () => {
    const { agent } = writableSetup({})
    script({
      Tonight: emit =>
        call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' }),
      'Add sounds': emit =>
        emit({
          type: 'error',
          message: 'Limit reached',
          limit: { resetsAt: Date.now() - 3_600_000 }
        } as AgentEvent)
    })
    await agent.desk.send('Tonight')
    agent.actions.wake(titled(agent, 'Sounds').id)
    await vi.waitFor(() => expect(titled(agent, 'Sounds').finishedAt).toBeTruthy())
    await flushPromises()
    expect(titled(agent, 'Sounds').resumeAt).toBeUndefined()
    expect(turnOf('Continue where')).toBeUndefined()
  })
})
