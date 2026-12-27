import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentHostEvent, AgentTurnRequest } from '@salpland/agent-host/protocol'

const ports = vi.hoisted(() => ({
  invoke: vi.fn(),
  channel: null as null | { onmessage: (event: AgentHostEvent) => void }
}))
vi.mock('./nativeInvoke', async () => ({
  nativeInvoke: (await import('./test/serviceFixtures')).framedInvoke((...args) =>
    ports.invoke(...args)
  )
}))
vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage = (_event: AgentHostEvent) => {}
    constructor() {
      ports.channel = this
    }
  }
}))
import {
  answerNativeAgentInput,
  completeNativeAgentTool,
  decideNativeAgentPermission,
  streamNativeAgentTurn,
  steerNativeAgentTurn
} from './nativeAgent'

const request: AgentTurnRequest = {
  provider: 'codex',
  model: 'model',
  effort: 'low',
  cwd: '/project',
  prompt: 'Edit a file',
  context: null,
  resumeSessionId: null,
  clientSessionId: null,
  access: 'ask',
  webSearch: false
}
beforeEach(() => {
  vi.resetAllMocks()
  ports.channel = null
})

function inputAcknowledgement(requestId: string, accepted: boolean) {
  const calls = ports.invoke.mock.calls.filter(
    ([command, args]) => command === 'answer_native_agent' && args.message.requestId === requestId
  )
  const submissionId = calls.at(-1)![1].message.submissionId
  ports.channel!.onmessage({ type: 'inputResult', requestId, submissionId, accepted })
}

function holdNativeAgent(onStart: (finish: () => void) => void) {
  ports.invoke.mockImplementation(command =>
    command === 'run_native_agent' ? new Promise<void>(onStart) : Promise.resolve()
  )
}
describe('native agent IPC lifetime', () => {
  it('routes tool, approval, and input responses to their owning operation and expires them on completion', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const received: string[] = []
    const running = streamNativeAgentTurn(
      request,
      event => received.push(event.type),
      new AbortController().signal
    )
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const { sessionId } = ports.invoke.mock.calls[0]![1]
    ports.channel!.onmessage({ type: 'toolRequest', requestId: 'tool', name: 'Read', input: {} })
    ports.channel!.onmessage({
      type: 'permission',
      requestId: 'approval',
      tool: 'command',
      summary: 'run'
    })
    ports.channel!.onmessage({ type: 'input', requestId: 'question', questions: [] })
    await completeNativeAgentTool('tool', true, 'contents')
    await decideNativeAgentPermission('approval', false)
    const input = answerNativeAgentInput('question', { answer: { answers: ['yes'] } })
    inputAcknowledgement('question', true)
    await input
    for (const [, args] of ports.invoke.mock.calls.slice(1)) expect(args.sessionId).toBe(sessionId)
    ports.channel!.onmessage({
      type: 'permission',
      requestId: 'unanswered',
      tool: 'command',
      summary: 'late'
    })
    ports.channel!.onmessage({ type: 'done' })
    finish()
    await running
    expect(received).toEqual(['toolRequest', 'permission', 'input', 'permission', 'done'])
    await expect(decideNativeAgentPermission('unanswered', true)).rejects.toThrow('expired')
  })

  it('expires resolved input ownership immediately while the same operation continues', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const running = streamNativeAgentTurn(request, () => {}, new AbortController().signal)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    ports.channel!.onmessage({ type: 'input', requestId: 'expired-question', questions: [] })
    ports.channel!.onmessage({
      type: 'inputResolved',
      requestId: 'expired-question',
      status: 'expired'
    })
    await expect(
      answerNativeAgentInput('expired-question', { answer: { answers: ['late'] } })
    ).rejects.toThrow('expired')
    ports.channel!.onmessage({ type: 'input', requestId: 'current-question', questions: [] })
    const skipped = answerNativeAgentInput('current-question', { status: 'skipped' })
    inputAcknowledgement('current-question', true)
    await skipped
    expect(ports.invoke).toHaveBeenLastCalledWith(
      'answer_native_agent',
      expect.objectContaining({
        message: expect.objectContaining({
          requestId: 'current-question',
          type: 'input',
          submissionId: expect.any(String),
          answers: { status: 'skipped' }
        })
      })
    )
    ports.channel!.onmessage({ type: 'done' })
    finish()
    await running
  })

  it('retains a rejected native answer for retry and releases a pending acknowledgement on close', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const running = streamNativeAgentTurn(request, () => {}, new AbortController().signal)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    ports.channel!.onmessage({ type: 'input', requestId: 'retry-question', questions: [] })
    const rejected = answerNativeAgentInput('retry-question', {
      answer: { answers: ['x'.repeat(20_001)] }
    })
    const rejection = expect(rejected).rejects.toThrow('did not accept')
    inputAcknowledgement('retry-question', false)
    await rejection
    const oldSubmissionId = ports.invoke.mock.calls.at(-1)![1].message.submissionId
    let accepted = false
    const retried = answerNativeAgentInput('retry-question', {
      answer: { answers: ['forest'] }
    }).then(() => {
      accepted = true
    })
    ports.channel!.onmessage({
      type: 'inputResult',
      requestId: 'retry-question',
      submissionId: oldSubmissionId,
      accepted: true
    })
    await Promise.resolve()
    expect(accepted).toBe(false)
    inputAcknowledgement('retry-question', true)
    await retried
    ports.channel!.onmessage({ type: 'input', requestId: 'pending-question', questions: [] })
    const pending = answerNativeAgentInput('pending-question', { status: 'skipped' })
    const expired = expect(pending).rejects.toThrow('expired')
    ports.channel!.onmessage({ type: 'done' })
    finish()
    await running
    await expired
  })

  it('acknowledges steering only from its owning native operation and releases pending requests on close', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const control = new AbortController()
    const emit = vi.fn()
    const running = streamNativeAgentTurn(
      { ...request, clientTurnId: 'turn-1' },
      emit,
      control.signal
    )
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const message = {
      clientTurnId: 'turn-1',
      messageId: 'queue-1',
      prompt: 'Do this now',
      context: null
    }
    let settled = false
    const response = steerNativeAgentTurn(message, control.signal).then(result => {
      settled = true
      return result
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    const args = ports.invoke.mock.calls.find(([command]) => command === 'answer_native_agent')![1]
    expect(args.message).toMatchObject({ type: 'steer', request: message })
    ports.channel!.onmessage({
      type: 'steerResult',
      requestId: args.message.requestId,
      accepted: true
    })
    expect(await response).toBe(true)
    expect(emit).not.toHaveBeenCalled()
    const pending = steerNativeAgentTurn({ ...message, messageId: 'queue-2' }, control.signal)
    ports.channel!.onmessage({ type: 'done' })
    finish()
    await running
    expect(await pending).toBe(false)
    expect(await steerNativeAgentTurn(message, control.signal)).toBe(false)
  })

  it('cancels again after native admission if the first cancel arrived too early', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const controller = new AbortController()
    const emit = vi.fn()
    const running = streamNativeAgentTurn(request, emit, controller.signal)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    controller.abort()
    ports.channel!.onmessage({ type: 'admitted' })
    finish()
    await running
    expect(
      ports.invoke.mock.calls.filter(([command]) => command === 'cancel_native_agent')
    ).toHaveLength(2)
    expect(emit).not.toHaveBeenCalled()
  })

  it('cancels when the IDE rejects a tool callback and preserves the actionable error', async () => {
    let finish!: () => void
    holdNativeAgent(resolve => {
      finish = resolve
    })
    const running = streamNativeAgentTurn(
      request,
      () => {
        throw new Error('The project changed')
      },
      new AbortController().signal
    )
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    ports.channel!.onmessage({ type: 'status', text: 'Started' })
    finish()
    await expect(running).rejects.toThrow('The project changed')
    expect(ports.invoke).toHaveBeenCalledWith('cancel_native_agent', expect.anything())
  })
})

it('preserves sanitized structured result metadata through the native answer frame', async () => {
  let finish!: () => void
  holdNativeAgent(resolve => {
    finish = resolve
  })
  const running = streamNativeAgentTurn(request, () => {}, new AbortController().signal)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  ports.channel!.onmessage({
    type: 'toolRequest',
    requestId: 'structured',
    name: 'ReadLints',
    input: {}
  })
  const data = {
    version: 1 as const,
    checks: [{ kind: 'text' as const, state: 'passed' as const }]
  }
  await completeNativeAgentTool('structured', true, 'No diagnostics.', [], data)
  expect(ports.invoke).toHaveBeenCalledWith(
    'answer_native_agent',
    expect.objectContaining({
      message: { type: 'tool', requestId: 'structured', ok: true, output: 'No diagnostics.', data }
    })
  )
  ports.channel!.onmessage({ type: 'done' })
  finish()
  await running
})
