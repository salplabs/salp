import { expect, it, vi } from 'vite-plus/test'
import { runThreadTool, type AgentThreadHost, type StartedAgent } from './agentThreadTools'
import { threadReport } from '../desk'
import { createAgentThread, type AgentThread } from '../threads/threads'

function hostWith(answer: string): AgentThreadHost {
  const agent: StartedAgent = {
    id: 'a',
    title: 'Oasis',
    state: 'Done',
    working: false,
    waiting: false,
    own: false,
    answer,
    files: []
  }
  return {
    desk: false,
    start: () => [],
    stop: () => {},
    overview: () => 'others',
    list: ids => (ids ? [agent] : []),
    seen: vi.fn(),
    message: async () => agent,
    wait: vi.fn(async () => {})
  }
}

it('reads a long answer in parts, its end first', async () => {
  const answer = `start${'-'.repeat(9_000)}end`
  const read = async (offset?: number) =>
    (await runThreadTool(hostWith(answer), 'ReadAgents', { ids: ['a'], offset })).output
  const last = await read()
  expect(last).toMatch(/end$/)
  expect(last).toContain('Read them with offset=0.')
  const first = await read(0)
  expect(first).toContain('start-')
  expect(first).toContain('[Continue with offset=8000.]')
  expect(await read(8_000)).toMatch(/-end$/)
})

it('lists the other threads when it started none', async () => {
  expect((await runThreadTool(hostWith(''), 'ReadAgents', {})).output).toBe('others')
})

it('finds threads by what was said in them and says how they relate', () => {
  const thread = (patch: Partial<AgentThread>): AgentThread => ({
    ...createAgentThread({ provider: 'claude', model: 'sonnet', effort: 'medium' }),
    ...patch
  })
  const viewer = thread({ id: 'me', parentId: 'job' })
  const report = (query?: string) =>
    threadReport({
      threads: [
        viewer,
        thread({ id: 'job', title: 'Slice 12', job: true }),
        thread({ id: 'sibling', title: 'Model', parentId: 'job' }),
        thread({
          id: 'old',
          title: 'Slice 11',
          messages: [{ id: '1', role: 'user', text: 'Use the Style Guide', createdAt: 1 }]
        })
      ],
      stateOf: () => 'Done',
      pending: () => 0,
      viewer,
      query
    })
  expect(report()).toContain('- job "Slice 12"; your parent; a job')
  expect(report()).toContain('- sibling "Model"; beside you')
  expect(report()).not.toContain('- me ')
  expect(report('guide style').match(/^- .*/gm)).toEqual([expect.stringContaining('- old ')])
  expect(report('nothing')).toContain('No thread mentions')
})
