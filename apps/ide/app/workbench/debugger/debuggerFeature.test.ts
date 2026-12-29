// @vitest-environment jsdom
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Text } from '@salpland/pegea'
import type { DebuggerRequest } from '@salpland/ide-runtime/protocol'

import { createScriptDebugger } from './scriptDebugger'
import { createCodeEditor } from '../codeEditor/codeEditor'
import type { CodeEditorHost } from '../codeEditor/types'
import { debuggerFeature, expressionAt } from './debuggerFeature'

const hosts: CodeEditorHost[] = []
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

/** Opens a script with the debugger, and tells what is in its gutter. */
function openScript(debug: ReturnType<typeof createScriptDebugger>, path: string, text: string) {
  const parent = document.body.appendChild(document.createElement('div'))
  const input = { modelValue: text, features: [debuggerFeature(debug, path)] }
  const host = createCodeEditor({ input: () => input })
  hosts.push(host)
  host.mount(parent)
  const { view, document: edited } = host.editor!
  const boxes = () => {
    view.flush()
    return [...parent.querySelectorAll<HTMLElement>('.salp-code-box')].map(box => ({
      text: box.textContent,
      color: box.style.getPropertyValue('--salp-code-paint')
    }))
  }
  return {
    view,
    edited,
    has: (text: string, color: string) =>
      boxes().some(box => box.text === text && box.color.includes(`-${color})`))
  }
}

const MODULES = [
  {
    name: 'Test',
    moduleUuid: 'script',
    moduleUuids: ['script'],
    packPath: 'BP',
    outputPath: 'target/dev/BP'
  }
]
const context = {
  project: () => ({ rootPath: '/project', mode: 'debug' as const }),
  build: async () => {}
}

function fakeMinecraft() {
  const events: Record<string, unknown>[][] = []
  const send = vi.fn(async (request: DebuggerRequest): Promise<unknown> => {
    switch (request.type) {
      case 'project':
        return { modules: MODULES }
      case 'join':
        return {
          type: 'attached',
          sessionId: 'session',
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
        if (request.command === 'setBreakpoints') {
          const lines = (request.args as { breakpoints: number[] }).breakpoints
          return {
            value: { breakpoints: lines.map(line => ({ line, boundLine: line, verified: true })) }
          }
        }
        if (request.command === 'stackTrace') {
          return {
            value: [{ id: 1, name: 'main', filename: 'scripts/main.js', line: 2, column: 1 }]
          }
        }
        if (request.command === 'scopes') return { value: [] }
        return { value: null }
      }
      default:
        return {}
    }
  })
  return { send, push: (...batch: Record<string, unknown>[]) => events.push(batch) }
}

async function startRunning(debug: ReturnType<typeof createScriptDebugger>) {
  vi.useFakeTimers()
  await debug.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(debug.snapshot().status).toBe('running')
}

describe('debugger gutter', () => {
  it('renders pending, verified and inactive breakpoints, highlights execution and tracks edits', async () => {
    const mc = fakeMinecraft()
    const debug = createScriptDebugger(
      mc.send,
      vi.fn().mockResolvedValue('BP/scripts/main.js'),
      context
    )
    const script = openScript(debug, 'BP/scripts/main.js', 'one\ntwo\nthree')
    debug.toggleBreakpoint('BP/scripts/main.js', 2)
    await whenSettled()
    expect(script.has('○', 'breakpoint')).toBe(true)
    await startRunning(debug)
    debug.applyState({ verified: { 'BP/scripts/main.js': [2] } })
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    debug.applyState({ sourcePath: 'BP/scripts/main.js' })
    debug.applyState({
      selectedFrame: { id: 1, name: 'main', filename: 'scripts/main.js', line: 2, column: 1 }
    })
    await whenSettled()
    expect(script.has('●', 'paused')).toBe(true)
    expect(script.has('', 'paused-line')).toBe(true)
    debug.configureSettings({ breakpointsActive: false })
    await whenSettled()
    expect(script.has('●', 'paused')).toBe(true)
    for (const line of ['new\n', 'again\n'])
      script.edited.edit({ changes: [{ from: 0, to: 0, insert: Text.of(line) }] })
    await Promise.resolve()
    await whenSettled()
    expect(debug.breakpoints()['BP/scripts/main.js']).toEqual([4])
    await debug.control('continue')
    await whenSettled()
    expect(debug.snapshot().status).toBe('running')
    expect(script.has('', 'paused-line')).toBe(false)
    expect(script.has('○', 'breakpoint-inactive')).toBe(true)
    await debug.dispose()
  })

  it('shows an execution arrow on paused lines without a breakpoint', async () => {
    const mc = fakeMinecraft()
    const debug = createScriptDebugger(
      mc.send,
      vi.fn().mockResolvedValue('BP/scripts/a.ts'),
      context
    )
    const script = openScript(debug, 'BP/scripts/a.ts', 'a\nb')
    await startRunning(debug)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    debug.applyState({ sourcePath: 'BP/scripts/a.ts' })
    debug.applyState({
      selectedFrame: { id: 1, name: 'main', filename: 'BP/scripts/a.ts', line: 1, column: 1 }
    })
    await whenSettled()
    expect(script.has('▶', 'paused')).toBe(true)
    await debug.dispose()
  })
})

describe('hover expressions', () => {
  it('shows a paused value without a server and drops values from a previous frame', async () => {
    const mc = fakeMinecraft()
    const path = 'BP/scripts/main.js'
    const debug = createScriptDebugger(mc.send, vi.fn().mockResolvedValue(path), context)
    const { view } = openScript(debug, path, 'world.name')
    await startRunning(debug)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    const select = async (id: number) => {
      debug.applyState({
        sourcePath: path,
        selectedFrame: { id, name: 'main', filename: path, line: 1, column: 1 }
      })
      await whenSettled()
    }
    await select(1)
    const evaluate = vi
      .spyOn(debug, 'evaluate')
      .mockResolvedValue({ value: '<img>\nplain', type: 'string', reference: undefined })
    vi.spyOn(view, 'positionAt').mockReturnValue(8)
    vi.spyOn(view, 'gutterPartAt').mockReturnValue(undefined)
    const hover = async () => {
      const move = new MouseEvent('pointermove')
      Object.defineProperty(move, 'timeStamp', { value: performance.now() })
      view.canvas.dispatchEvent(move)
      await vi.advanceTimersByTimeAsync(350)
    }
    await hover()
    expect(evaluate).toHaveBeenCalledWith('world.name', 1, 'hover')
    const popup = document.querySelector<HTMLElement>('.salp-hover')!
    expect(popup.textContent).toContain('world.name')
    expect(popup.textContent).toContain('<img>\nplain')
    expect(popup.querySelector('img')).toBeNull()
    expect(popup.querySelector('.salp-badge')!.textContent).toBe('string')
    await select(2)
    expect(popup.hidden).toBe(true)
    expect(popup.childElementCount).toBe(0)
    let finish!: () => void
    evaluate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ value: 'late', type: undefined, reference: undefined })
        })
    )
    await hover()
    await select(3)
    finish()
    await vi.advanceTimersByTimeAsync(1)
    expect(popup.childElementCount).toBe(0)
    await debug.dispose()
  })

  it('finds identifiers and member chains but not keywords or numbers', () => {
    const text = 'const total = world.players.length + 12'
    expect(expressionAt(text, text.indexOf('players') + 2)?.expression).toBe('world.players')
    expect(expressionAt(text, text.indexOf('length'))?.expression).toBe('world.players.length')
    expect(expressionAt(text, text.indexOf('total'))?.expression).toBe('total')
    expect(expressionAt(text, 1)).toBeNull()
    expect(expressionAt(text, text.indexOf('12'))).toBeNull()
    expect(expressionAt(text, text.indexOf('+'))).toBeNull()
  })

  it.each([
    // After a call or an index, `name` alone would be another variable.
    ['getPlayer().name', null],
    ['players[0].name', null],
    ['"text".name', null],
    ['  .name', null],
    ['player?.name', 'player?.name'],
    ['player!.name', 'player.name'],
    ['this.#name', 'this.#name'],
    ['[...name]', 'name']
  ])('reads the name in %s as %s', (text, expression) => {
    expect(expressionAt(text, text.indexOf('name') + 1)?.expression ?? null).toBe(expression)
  })

  it('takes keywords as property names and contextual ones as variables', () => {
    const at = (text: string) => expressionAt(text, text.length)?.expression
    for (const text of ['event.type', 'module.default', 'map.delete', 'type', 'from'])
      expect(at(text)).toBe(text)
    expect(at('return')).toBeUndefined()
    expect(at('import.meta')).toBeUndefined()
  })
})
