import { describe, expect, it } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import { afterEvent, answered, takesMessages, runView, type AgentRun, type RunState } from './run'

const command: AgentEvent = { type: 'permission', requestId: 'run', tool: 'Bash', summary: 'ls' }
const question: AgentEvent = { type: 'input', requestId: 'ask', questions: [] }
const text: AgentEvent = { type: 'text', id: 'reply', text: 'Hi', mode: 'append' }
const error: AgentEvent = { type: 'error', message: 'Overloaded' }
const after = (...events: AgentEvent[]) => events.reduce<RunState>(afterEvent, { is: 'working' })
const run = (state: RunState): AgentRun => ({
  threadId: 'thread',
  turnId: 'turn',
  startedAt: 1,
  prompt: '',
  context: { activePath: null, files: [], selection: null },
  abort: new AbortController(),
  state,
  steerable: true,
  sending: null
})

describe('what a turn is doing', () => {
  it('asks until every request has its answer', () => {
    const asking = after(command, question, text)
    expect(runView(run(asking))).toMatchObject({ approval: command, approvals: 1, question })
    const left = answered(asking, 'run')
    expect(runView(run(left))).toMatchObject({ approval: null, approvals: 0, question })
    expect(
      afterEvent(left, { type: 'inputResolved', requestId: 'ask', status: 'answered' })
    ).toEqual({ is: 'working' })
  })

  it('has failed only while an error is its last word', () => {
    expect(after(error, { type: 'done' })).toEqual({ is: 'failed' })
    expect(after(error, text)).toEqual({ is: 'working' })
  })

  it('asks for nothing and takes no messages once it was stopped', () => {
    const stopping = afterEvent({ is: 'stopping' }, command)
    expect(stopping).toEqual({ is: 'stopping' })
    expect(takesMessages(run(stopping))).toBe(false)
    expect(takesMessages(run(after(command)))).toBe(true)
  })
})
