import { describe, it, expect, vi } from 'vitest'
import type { DebuggerRequest } from '@salpland/ide-runtime/protocol'
import { createScriptDebugger, type SetupContext } from './scriptDebugger'

const MODULES = [
  {
    name: 'Test',
    moduleUuid: 'script',
    moduleUuids: ['script'],
    packPath: 'BP',
    outputPath: 'target/dev/BP'
  }
]
const context = (overrides: Partial<SetupContext> = {}): SetupContext => ({
  project: () => ({ rootPath: '/project', mode: 'debug' }),
  build: async () => {},
  ...overrides
})

type Handler = (request: DebuggerRequest) => unknown

function fakeMinecraft(
  overrides: Partial<Record<DebuggerRequest['type'], Handler>> = {},
  commands: Partial<Record<string, Handler>> = {}
) {
  const events: Record<string, unknown>[][] = []
  const send = vi.fn(async (request: DebuggerRequest): Promise<unknown> => {
    const override = overrides[request.type]
    if (override) return override(request)
    switch (request.type) {
      case 'project':
        return { modules: MODULES }
      case 'join':
        return {
          type: 'attached',
          sessionId: 'session',
          version: 11,
          plugins: [{ name: 'Test', moduleUuid: 'SCRIPT' }],
          configured: false,
          requiresPasscode: false,
          peerAddress: '127.0.0.1:50000',
          loopback: true
        }
      case 'loadSources':
        return { maps: 1, warnings: [] }
      case 'poll': {
        const batch = events.shift()
        if (batch)
          return { connected: true, events: batch.map(event => ({ type: 'event', event })) }
        return new Promise(resolve =>
          setTimeout(() => resolve({ connected: true, events: [] }), 1500)
        )
      }
      case 'command': {
        const handler = commands[request.command]
        if (handler) return { value: await handler(request) }
        if (request.command === 'setBreakpoints') {
          const lines = (request.args as { breakpoints: number[] }).breakpoints
          return {
            value: { breakpoints: lines.map(line => ({ line, boundLine: line, verified: true })) }
          }
        }
        return { value: null }
      }
      default:
        return {}
    }
  })
  return { send, push: (...batch: Record<string, unknown>[]) => events.push(batch) }
}

describe('debugger state regressions', () => {
  it.each(['next', 'continue'] as const)(
    'retains paused controls when Minecraft rejects %s',
    async action => {
      vi.useFakeTimers()
      const frame = { id: 1, name: 'main', filename: 'BP/scripts/main.ts', line: 4, column: 1 }
      const mc = fakeMinecraft(
        {},
        {
          stackTrace: () => [frame],
          scopes: () => [],
          [action]: () => {
            throw new Error('step rejected')
          }
        }
      )
      const debug = createScriptDebugger(
        mc.send,
        vi.fn().mockResolvedValue(frame.filename),
        context()
      )
      await debug.start()
      await vi.advanceTimersByTimeAsync(1)
      mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
      await vi.advanceTimersByTimeAsync(1600)
      expect(debug.snapshot().status).toBe('paused')
      debug.applyState({ frames: [frame] })
      debug.applyState({ selectedFrame: frame })
      debug.applyState({ sourcePath: frame.filename })
      debug.applyState({ stopReason: 'breakpoint' })
      await debug.control(action)
      expect(debug.snapshot().error).toBe('step rejected')
      expect(debug.snapshot().status).toBe('paused')
      expect(debug.snapshot().selectedFrame).toEqual(frame)
      expect(debug.snapshot().frames).toEqual([frame])
      expect(debug.snapshot().sourcePath).toBe(frame.filename)
      expect(debug.snapshot().stopReason).toBe('breakpoint')
      await debug.dispose()
    }
  )

  it('continues a paused script before it reloads, and keeps the maps until then', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: 1, name: 'main', filename: 'BP/scripts/main.ts', line: 4, column: 1 }
        ],
        scopes: () => []
      }
    )
    const send = vi.fn(async (request: DebuggerRequest) => {
      const result = await mc.send(request)
      calls.push(request.type)
      return result
    })
    const debug = createScriptDebugger(
      send,
      vi.fn().mockResolvedValue('BP/scripts/main.ts'),
      context()
    )
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    calls.length = 0
    debug.onBuildSucceeded()
    expect(calls).toEqual([])
    await debug.reloadScripts()
    expect(calls).toEqual(['command', 'runCommand'])
    await debug.dispose()
  })

  it('does not overwrite watches after selecting a different frame', async () => {
    vi.useFakeTimers()
    let finishOld!: (value: unknown) => void
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: 1, name: 'a', filename: 'BP/scripts/main.ts', line: 1, column: 1 },
          { id: 2, name: 'b', filename: 'BP/scripts/main.ts', line: 2, column: 1 }
        ],
        scopes: () => [],
        evaluate: request => {
          if (request.type !== 'command') throw new Error('Expected debugger command')
          const frameId = (request.args as { frameId: number }).frameId
          if (frameId === 1) {
            return new Promise(resolve => {
              finishOld = resolve
            })
          }
          return { result: 'new frame value' }
        }
      }
    )
    const debug = createScriptDebugger(
      mc.send,
      vi.fn().mockResolvedValue('BP/scripts/main.ts'),
      context()
    )
    debug.setWatches(['answer'])
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    const first = debug.selectFrame({
      id: 1,
      name: 'a',
      filename: 'BP/scripts/main.ts',
      line: 1,
      column: 1
    })
    await vi.waitFor(() => expect(finishOld).toBeDefined())
    await debug.selectFrame({
      id: 2,
      name: 'b',
      filename: 'BP/scripts/main.ts',
      line: 2,
      column: 1
    })
    expect(debug.snapshot().watchResults.answer?.value).toBe('new frame value')
    finishOld({ result: 'old frame value' })
    await first
    expect(debug.snapshot().watchResults.answer?.value).toBe('new frame value')
    await debug.dispose()
  })
})
