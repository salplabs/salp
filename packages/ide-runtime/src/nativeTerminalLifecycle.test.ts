import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { NativeTerminalEvent } from '@salpland/protocol'

const ports = vi.hoisted(() => ({
  invoke: vi.fn(),
  channels: [] as Array<{ onmessage: (event: unknown) => void }>
}))
vi.mock('./nativeInvoke', async () => ({
  nativeInvoke: (await import('./test/serviceFixtures')).framedInvoke((...args) =>
    ports.invoke(...args)
  )
}))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: async () => undefined }))
vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage: (event: unknown) => void = () => {}
    constructor() {
      ports.channels.push(this)
    }
  }
}))
import { openNativeTerminalSession } from './tauriAdapter'

afterEach(() => {
  vi.resetAllMocks()
  ports.channels.length = 0
})
const output = (data: string): NativeTerminalEvent => ({
  sessionId: 'terminal',
  kind: 'output',
  stream: 'stdout',
  data,
  exitCode: null
})

async function open(onEvent: (event: NativeTerminalEvent) => void = () => undefined) {
  ports.invoke.mockImplementation(async (command: string) =>
    command === 'open_native_terminal_session'
      ? { sessionId: 'terminal', shell: 'sh', cwd: '/project', cwdProbe: null }
      : undefined
  )
  return openNativeTerminalSession('/project', onEvent)
}

it('streams output over the session channel, including output printed before open resolves', async () => {
  const events: NativeTerminalEvent[] = []
  ports.invoke.mockImplementation(async (command: string) => {
    if (command !== 'open_native_terminal_session') return undefined
    ports.channels[0]!.onmessage(output('startup'))
    return { sessionId: 'terminal', shell: 'sh', cwd: '/project', cwdProbe: null }
  })
  await openNativeTerminalSession('/project', event => events.push(event))
  expect(ports.invoke).toHaveBeenCalledWith('open_native_terminal_session', {
    request: { rootPath: '/project' },
    onOutput: ports.channels[0]
  })
  ports.channels[0]!.onmessage(output('later'))
  expect(events.map(event => event.data)).toEqual(['startup', 'later'])
})

it('returns one close promise and stops delivering output once close starts', async () => {
  const events: NativeTerminalEvent[] = []
  const session = await open(event => events.push(event))
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  ports.invoke.mockImplementation(async command =>
    command === 'close_native_terminal_session' ? gate : undefined
  )
  const close = session.close()
  expect(session.close()).toBe(close)
  ports.channels[0]!.onmessage(output('after close'))
  finish()
  await close
  expect(session.close()).toBe(close)
  expect(events).toEqual([])
  expect(
    ports.invoke.mock.calls.filter(([command]) => command === 'close_native_terminal_session')
  ).toHaveLength(1)
})

it('rejects writes admitted after close starts before invoking the host', async () => {
  const session = await open()
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  ports.invoke.mockImplementation(async command =>
    command === 'close_native_terminal_session' ? gate : undefined
  )
  const close = session.close()
  try {
    await expect(session.write('late input')).rejects.toMatchObject({ code: 'closed' })
    expect(
      ports.invoke.mock.calls.some(([command]) => command === 'write_native_terminal_session')
    ).toBe(false)
  } finally {
    finish()
    await close
  }
})

it('interrupts through the host until close starts', async () => {
  const session = await open()
  await session.interrupt()
  expect(ports.invoke).toHaveBeenLastCalledWith('interrupt_native_terminal_session', {
    request: { sessionId: 'terminal' }
  })
  const close = session.close()
  await expect(session.interrupt()).rejects.toMatchObject({ code: 'closed' })
  await close
  expect(
    ports.invoke.mock.calls.filter(([command]) => command === 'interrupt_native_terminal_session')
  ).toHaveLength(1)
})

it('keeps close failure on subsequent calls', async () => {
  const session = await open()
  const failure = {
    code: 'permission-denied',
    message: 'cannot close',
    paths: ['/project'],
    causes: []
  }
  ports.invoke.mockRejectedValue(failure)
  const close = session.close()
  await expect(close).rejects.toMatchObject(failure)
  expect(session.close()).toBe(close)
  await expect(session.close()).rejects.toMatchObject(failure)
})

it('preserves open failure', async () => {
  const failure = {
    code: 'permission-denied',
    message: 'cannot open',
    paths: ['/project'],
    causes: []
  }
  ports.invoke.mockRejectedValue(failure)
  await expect(openNativeTerminalSession('/project', () => undefined)).rejects.toMatchObject(
    failure
  )
})
