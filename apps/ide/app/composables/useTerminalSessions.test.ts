import { trackLifetimes } from '../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  NativeTerminalEvent,
  NativeTerminalSession,
  OpenedProject
} from '@salplabs/ide-runtime/protocol'
import { openNativeTerminalSession } from '@salplabs/ide-runtime/desktop'
import { useTerminalSessions as createService } from './useTerminalSessions'

vi.mock('@salplabs/ide-runtime/desktop', () => ({
  openNativeTerminalSession: vi.fn()
}))

const openTerminal = vi.mocked(openNativeTerminalSession)

const newLifetime = trackLifetimes()
const useTerminalSessions: typeof createService = options => {
  return newLifetime().run(() => createService(options))
}
function project() {
  return createTestProjectWorkspace<OpenedProject>({
    id: 'project',
    name: 'Project',
    origin: 'native',
    locationKey: '/tmp/project',
    fs: {} as OpenedProject['fs'],
    session: {} as OpenedProject['session'],
    buildMode: 'debug'
  })
}

function nativeSession(sessionId: string, cwdProbe: string) {
  return {
    sessionId,
    shell: 'sh',
    cwd: '/tmp/project',
    cwdProbe,
    write: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined)
  }
}

function pendingSession(opened: ReturnType<typeof project>) {
  const { promise, resolve } = Promise.withResolvers<NativeTerminalSession>()
  openTerminal.mockReturnValue(promise)
  const state = useTerminalSessions(opened)
  return { state, finish: resolve, pending: state.createSession() }
}
describe('useTerminalSessions', () => {
  beforeEach(() => {
    openTerminal.mockReset()
  })

  it.each(['dispose', 'switch'] as const)(
    'does not open a terminal after %s during native host loading',
    async action => {
      const opened = project()
      const state = useTerminalSessions({
        project: opened.project,
        currentProject: opened.currentProject,
        subscribeProjectChange: opened.subscribeProjectChange
      })
      const pending = state.createSession()
      if (action === 'dispose') await state.disposeSessions(true)
      else opened.select(previous => ({ ...previous!, id: 'replacement' }))
      expect(await pending).toBeNull()
      expect(openTerminal).not.toHaveBeenCalled()
      expect(state.sessions[0]()).toEqual([])
    }
  )

  it.each(['subscription', 'reactive'] as const)(
    'preserves running terminal output and selection on project rename with %s ownership',
    async ownership => {
      const opened = project()
      const native = nativeSession('running', 'printf CWD')
      let onEvent!: (event: NativeTerminalEvent) => void
      openTerminal.mockImplementation(async (_root, listener) => {
        onEvent = listener
        return native
      })
      const state = useTerminalSessions({
        project: opened.project,
        currentProject: opened.currentProject,
        ...(ownership === 'subscription'
          ? { subscribeProjectChange: opened.subscribeProjectChange }
          : {})
      })
      await state.createSession()
      onEvent({
        sessionId: native.sessionId,
        kind: 'output',
        stream: 'stdout',
        data: 'before rename\n',
        exitCode: null
      })
      await whenSettled()

      opened.select(previous => ({ ...previous, name: 'Renamed project' }))
      await whenSettled()
      onEvent({
        sessionId: native.sessionId,
        kind: 'output',
        stream: 'stdout',
        data: 'after rename\n',
        exitCode: null
      })
      await state.sendCommand('pwd')

      expect(native.close).not.toHaveBeenCalled()
      expect(state.sessions[0]()).toHaveLength(1)
      expect(state.activeSessionId[0]()).toBe(native.sessionId)
      expect(state.sessions[0]()[0]?.output).toContain('before rename\nafter rename\n')
      expect(native.write).toHaveBeenCalledWith('pwd\nprintf CWD\n')

      // A new authored owner still retires terminals even if its catalog ID matches.
      opened.select(previous => ({
        ...previous,
        fs: {} as OpenedProject['fs'],
        session: {} as OpenedProject['session']
      }))
      await whenSettled()
      expect(native.close).toHaveBeenCalledOnce()
      expect(state.sessions[0]()).toEqual([])
    }
  )

  it.each(['module', 'native'] as const)(
    'keeps a pending terminal open across a rename during %s loading',
    async stage => {
      const opened = project()
      const native = nativeSession('pending', '')
      const { state, finish, pending } = pendingSession(opened)
      if (stage === 'native') await vi.waitFor(() => expect(openTerminal).toHaveBeenCalledOnce())
      opened.select(previous => ({ ...previous, name: 'Renamed project' }))
      finish(native)

      expect(await pending).toMatchObject({ id: native.sessionId })
      expect(native.close).not.toHaveBeenCalled()
      expect(state.activeSessionId[0]()).toBe(native.sessionId)
      expect(state.creating[0]()).toBe(false)
    }
  )

  it.each(['dispose', 'switch'] as const)(
    'closes a late native terminal after %s',
    async action => {
      const opened = project()
      const native = nativeSession('late', '')
      const { state, finish, pending } = pendingSession(opened)
      await vi.waitFor(() => expect(openTerminal).toHaveBeenCalledOnce())
      if (action === 'dispose') await state.disposeSessions(true)
      else opened.select(previous => ({ ...previous, id: 'replacement' }))
      finish(native)

      expect(await pending).toBeNull()
      expect(native.close).toHaveBeenCalledOnce()
      expect(state.sessions[0]()).toEqual([])
      expect(state.creating[0]()).toBe(false)
    }
  )

  it('creates independent tabs and streams output to the matching tab', async () => {
    const callbacks = new Map<string, (event: NativeTerminalEvent) => void>()
    let nextId = 0
    openTerminal.mockImplementation(async (_root, onEvent) => {
      const sessionId = `session-${++nextId}`
      callbacks.set(sessionId, onEvent)
      return nativeSession(sessionId, 'printf CWD')
    })

    const state = useTerminalSessions(project())
    await state.createSession()
    await state.createSession()

    expect(state.sessions[0]().map(session => session.label)).toEqual(['Terminal 1', 'Terminal 2'])
    expect(state.activeSessionId[0]()).toBe('session-2')

    callbacks.get('session-1')?.({
      sessionId: 'session-1',
      kind: 'output',
      stream: 'stdout',
      data: 'first\n',
      exitCode: null
    })
    callbacks.get('session-2')?.({
      sessionId: 'session-2',
      kind: 'output',
      stream: 'stdout',
      data: 'second\n__SALP_CWD__/tmp/other__SALP_CWD_END__\n',
      exitCode: null
    })

    await whenSettled()
    expect(state.sessions[0]()[0]?.output).toBe('first\n')
    expect(state.sessions[0]()[1]?.output).toBe('second\n')
    expect(state.sessions[0]()[1]?.cwd).toBe('/tmp/other')
  })

  it('never exposes a cwd marker split across chunks and replays events that beat registration', async () => {
    let onEvent!: (event: NativeTerminalEvent) => void
    openTerminal.mockImplementation(async (_root, listener) => {
      onEvent = listener
      // The shell speaks before the open call resolves.
      listener({
        sessionId: 'early',
        kind: 'output',
        stream: 'stdout',
        data: 'hello\n',
        exitCode: null
      })
      return nativeSession('early', 'printf CWD')
    })
    const owner = project()
    const state = useTerminalSessions({
      project: owner.project,
      currentProject: owner.currentProject,
      subscribeProjectChange: owner.subscribeProjectChange
    })
    await state.createSession()
    const send = (data: string) =>
      onEvent({ sessionId: 'early', kind: 'output', stream: 'stdout', data, exitCode: null })
    send('out\n__SALP_')
    send('CWD__/tmp/el')
    await whenSettled()
    expect(state.sessions[0]()[0]?.output).toBe('hello\nout\n')
    send('se__SALP_CWD_END__\nnext\n')
    await whenSettled()
    expect(state.sessions[0]()[0]?.output).toBe('hello\nout\nnext\n')
    expect(state.sessions[0]()[0]?.cwd).toBe('/tmp/else')
  })

  it('sends commands, renames sessions, and selects a replacement after close', async () => {
    const writes: Array<(input: string) => Promise<void>> = []
    const interrupts: Array<() => Promise<void>> = []
    const closes: Array<() => Promise<void>> = []
    const listeners = new Map<string, (event: NativeTerminalEvent) => void>()
    openTerminal.mockImplementation(async (_root, onEvent) => {
      const write = vi.fn(async (_input: string) => undefined)
      const close = vi.fn(async () => undefined)
      const interrupt = vi.fn(async () => undefined)
      writes.push(write)
      interrupts.push(interrupt)
      closes.push(close)
      const sessionId = `session-${writes.length}`
      listeners.set(sessionId, onEvent)
      return {
        sessionId,
        shell: 'sh',
        cwd: '/tmp/project',
        cwdProbe: 'printf CWD',
        write,
        interrupt,
        close
      }
    })

    const state = useTerminalSessions(project())
    await state.createSession()
    await state.createSession()
    state.renameSession('session-2', 'Build shell')
    await state.sendCommand('pwd')

    expect(state.sessions[0]()[1]?.label).toBe('Build shell')
    expect(writes[1]).toHaveBeenCalledWith('pwd\nprintf CWD\n')
    expect(state.sessions[0]()[1]?.output).toContain('$ pwd\n')

    state.selectSession('session-1')
    await state.writeRaw('printf hi\n')
    expect(writes[0]).toHaveBeenCalledWith('printf hi\n')
    expect(state.sessions[0]()[0]?.output).not.toContain('$ printf hi')

    await state.interruptSession()
    expect(interrupts[0]).toHaveBeenCalledOnce()
    expect(interrupts[1]).not.toHaveBeenCalled()
    expect(writes[0]).toHaveBeenCalledTimes(1)

    listeners.get('session-1')!({
      sessionId: 'session-1',
      kind: 'output',
      stream: 'stdout',
      data: 'native-chunk\n',
      exitCode: null
    })
    await whenSettled()
    const [row] = state.sessions[0]()
    expect(row?.output).toBe('native-chunk\n')
    expect(row?.outputStart).toBe(0)
    state.clearSession('session-1')
    await whenSettled()
    expect(state.sessions[0]()[0]).toMatchObject({ output: '', outputStart: 13 })

    await state.closeSession('session-2')
    expect(closes[1]).toHaveBeenCalledOnce()
    expect(state.activeSessionId[0]()).toBe('session-1')
  })
})
