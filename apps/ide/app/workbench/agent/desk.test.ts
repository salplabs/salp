import { describe, expect, it } from 'vite-plus/test'
import { deskReport, newsOf, startTime } from './desk'
import { createAgentThread, type AgentThread } from './threads/threads'

const thread = (patch: Partial<AgentThread>): AgentThread => ({
  ...createAgentThread({ provider: 'claude', model: 'sonnet', effort: 'medium' }),
  ...patch
})
const said = (role: 'assistant' | 'error', text: string) => ({
  id: text,
  role,
  text,
  createdAt: 1
})

describe('startTime', () => {
  const now = new Date(2026, 11, 24, 22, 0).getTime()
  it('takes the next time the clock shows it', () => {
    expect(startTime('02:30', undefined, now)).toBe(new Date(2026, 11, 25, 2, 30).getTime())
    expect(startTime('23:00', undefined, now)).toBe(new Date(2026, 11, 24, 23, 0).getTime())
    expect(() => startTime('25:00', undefined, now)).toThrow('local time')
  })
  it('waits for the fullest window, as that is the one that stops work', () => {
    const window = (usedPercent: number, resetsAt: number | null) => ({
      label: '',
      usedPercent,
      resetsAt
    })
    const limits = {
      windows: [window(20, now + 1), window(95, now + 2), window(99, now - 1), window(99, null)]
    } as unknown as Parameters<typeof startTime>[1]
    expect(startTime('reset', limits, now)).toBe(now + 2)
    expect(() => startTime('reset', undefined, now)).toThrow('Use a local time')
  })
})

it('reports each thread with what it made and what the user tests', () => {
  const job = thread({ id: 'job', title: 'Firefly', job: true, updatedAt: 3 })
  const part = thread({
    id: 'part',
    title: 'Model',
    draftOver: 'job',
    updatedAt: 2,
    messages: [
      {
        ...said('assistant', 'Built it.'),
        changes: [{ path: 'RP/firefly.geo.json', action: 'created', added: 1, removed: 0 }]
      }
    ]
  })
  const report = deskReport({
    threads: [part, job, thread({ id: 'desk', desk: true }), thread({ id: 'old', archivedAt: 1 })],
    stateOf: entry => (entry.job ? '1 parts' : 'Done'),
    pending: id => (id === 'job' ? 1 : 0),
    tested: job,
    testing: true
  })
  expect(report).toContain('The user is testing job "Firefly" in Minecraft')
  expect(report).toContain('- job "Firefly"; a job; 1 parts; 1 changed file for the user to keep')
  expect(report).toContain(
    '- part "Model"; part of job job "Firefly"; Done; made RP/firefly.geo.json; last said: Built it.'
  )
  expect(report).not.toMatch(/- (desk|old) /)
})

it('tells why a thread failed', () => {
  const failed = thread({
    id: 'a',
    title: 'Sounds',
    outcome: 'failed',
    messages: [said('assistant', 'Starting'), said('error', 'Limit reached')]
  })
  expect(newsOf(failed, 0)).toBe('- a "Sounds" failed.\n  Limit reached')
})
