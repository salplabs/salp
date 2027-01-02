import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DebuggerRequest } from '@salplabs/ide-runtime/protocol'
import { persistDebuggerSettings } from './debuggerStorage'
import { createScriptDebugger, type SetupContext } from './scriptDebugger'
import { debuggerPath } from './scriptModules'

afterEach(() => vi.useRealTimers())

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

/** A fake Minecraft session; `poll` behaves like the service's long-poll. */
function fakeMinecraft(
  overrides: Partial<Record<DebuggerRequest['type'], Handler>> = {},
  commands: Partial<Record<string, Handler>> = {}
) {
  const requests: DebuggerRequest[] = []
  const events: Record<string, unknown>[][] = []
  const send = vi.fn(async (request: DebuggerRequest): Promise<unknown> => {
    requests.push(request)
    const override = overrides[request.type]
    if (override) return override(request)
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
      case 'attach':
        return {
          sessionId: 'session',
          plugins: [{ name: 'Test', moduleUuid: 'script' }],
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
        if (handler) return { value: handler(request) }
        if (request.type === 'command' && request.command === 'setBreakpoints') {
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
  return { send, requests, push: (...batch: Record<string, unknown>[]) => events.push(batch) }
}
const kinds = (requests: DebuggerRequest[]) =>
  requests.map(r => (r.type === 'command' ? `command:${r.command}` : r.type))

describe('guided debugger session', () => {
  it('cancels a restart while the previous debugger is detaching', async () => {
    vi.useFakeTimers()
    const detach = Promise.withResolvers<void>()
    const mc = fakeMinecraft({ detach: () => detach.promise })
    const build = vi.fn(async () => {})
    const debug = createScriptDebugger(mc.send, vi.fn(), context({ build }))
    await debug.start()
    const restart = debug.start()
    await debug.dispose()
    detach.reject(new Error('old detach failed'))
    await restart
    expect(build).toHaveBeenCalledOnce()
    expect(debug.snapshot()).toMatchObject({ status: 'idle', error: '' })
  })

  it('does not resume a replacement session when old breakpoint setup completes', async () => {
    vi.useFakeTimers()
    const pause = Promise.withResolvers<void>()
    const mc = fakeMinecraft({ setPauseOnExceptions: () => pause.promise })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    debug.configureSettings({ pauseOnExceptions: true })
    const start = debug.start()
    await vi.waitFor(() => expect(kinds(mc.requests)).toContain('setPauseOnExceptions'))
    await debug.dispose()
    debug.configureSettings({ pauseOnExceptions: false })
    await debug.start()
    pause.resolve()
    await start
    expect(kinds(mc.requests).filter(kind => kind === 'command:resume')).toHaveLength(1)
    await debug.dispose()
  })

  it('builds, waits for Minecraft, configures, sets saved breakpoints, then resumes', async () => {
    vi.useFakeTimers()
    let built = false
    const mc = fakeMinecraft({
      project: () => {
        expect(built).toBe(true)
        return { modules: MODULES }
      }
    })
    const debug = createScriptDebugger(
      mc.send,
      vi.fn(),
      context({
        build: async () => {
          built = true
        }
      })
    )
    debug.setBreakpoints('BP/scripts/main.ts', [4])
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(kinds(mc.requests)).toEqual([
      'project',
      'join',
      'configure',
      'loadSources',
      'command:setBreakpoints',
      'command:resume',
      'poll'
    ])
    // Minecraft advertised `SCRIPT`; the manifest's spelling still matches (the service echoes Minecraft's).
    expect(mc.requests[2]).toMatchObject({
      type: 'configure',
      targetModuleUuid: 'script',
      passcode: null
    })
    expect(debug.snapshot().status).toBe('running')
    expect(debug.snapshot().verified['BP/scripts/main.ts']).toEqual([4])
    expect(debug.snapshot().output.at(-1)?.text).toContain('Connected to Test')
    await debug.dispose()
  })

  it('pauses, opens the first authored frame, loads scopes and watches, and keeps the stack while stepping', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          {
            id: 1,
            name: 'chunk',
            filename: 'scripts/__salp_chunks/x.js',
            line: 3,
            column: 1,
            unmapped: true
          },
          { id: 2, name: 'tick', filename: 'BP/scripts/main.ts', line: 5, column: 3 }
        ],
        scopes: () => [
          { name: 'Local', reference: 8 },
          { name: 'Global', reference: 9, expensive: true }
        ],
        variables: () => [{ name: 'answer', value: '42', type: 'number' }],
        evaluate: request => {
          if (request.type !== 'command') throw new Error('Expected debugger command')
          const { expression } = request.args as { expression: string }
          return { result: expression === 'answer' ? '42' : 'undefined', type: 'number' }
        }
      }
    )
    const open = vi.fn().mockResolvedValue('BP/scripts/main.ts')
    const debug = createScriptDebugger(mc.send, open, context())
    debug.addWatch('answer')
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 4 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    expect(debug.statusLabel()).toBe('Paused on breakpoint')
    expect(open).toHaveBeenCalledWith('BP/scripts/main.ts', 5, 3)
    expect(debug.snapshot().sourcePath).toBe('BP/scripts/main.ts')
    expect(debug.snapshot().children[8]?.[0]?.value).toBe('42')
    expect(debug.snapshot().children[9]).toBeUndefined()
    expect(debug.snapshot().watchResults.answer?.value).toBe('42')
    await debug.control('next')
    expect(debug.snapshot().status).toBe('running')
    expect(debug.snapshot().frames).toHaveLength(2)
    expect(debug.snapshot().sourcePath).toBeNull()
    await debug.control('continue')
    expect(mc.requests.filter(r => r.type === 'command' && r.command === 'continue')).toHaveLength(
      0
    )
    await debug.dispose()
  })

  it('moves breakpoints on lines without code to the line Minecraft binds', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft(
      {},
      {
        setBreakpoints: request => {
          if (request.type !== 'command') throw new Error('Expected debugger command')
          const lines = (request.args as { breakpoints: number[] }).breakpoints
          return {
            breakpoints: lines.map(line =>
              line === 2
                ? { line, boundLine: 4, verified: true }
                : { line, boundLine: line, verified: true }
            )
          }
        }
      }
    )
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    debug.setBreakpoints('BP/scripts/main.ts', [2])
    await vi.advanceTimersByTimeAsync(1)
    expect(debug.snapshot().breakpoints['BP/scripts/main.ts']).toEqual([4])
    expect(debug.snapshot().verified['BP/scripts/main.ts']).toEqual([4])
    debug.configureSettings({ breakpointsActive: false })
    await vi.advanceTimersByTimeAsync(1)
    const last = mc.requests
      .filter(r => r.type === 'command' && r.command === 'setBreakpoints')
      .at(-1)!
    if (last.type !== 'command') throw new Error('Expected debugger command')
    expect((last.args as { breakpoints: number[] }).breakpoints).toEqual([])
    await debug.dispose()
  })

  it('shows console output by level, collapses repeats, and runs Minecraft commands', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft()
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    const link = { text: 'scripts/main.js:3', path: 'BP/scripts/main.ts', line: 7, column: 1 }
    mc.push(
      { type: 'PrintEvent', message: 'tick', logLevel: 1 },
      { type: 'PrintEvent', message: 'tick', logLevel: 1 },
      {
        type: 'PrintEvent',
        message: 'boom at (scripts/main.js:3)\n',
        logLevel: 3,
        sourceLinks: [link]
      }
    )
    await vi.advanceTimersByTimeAsync(1600)
    const output = debug.snapshot().output.slice(-2)
    expect(output[0]).toMatchObject({ level: 'log', text: 'tick', count: 2 })
    expect(output[1]).toMatchObject({
      level: 'error',
      text: 'boom at (scripts/main.js:3)',
      links: [link]
    })
    await debug.submitConsole('/say hi')
    expect(mc.send).toHaveBeenCalledWith({
      type: 'runCommand',
      sessionId: 'session',
      command: '/say hi'
    })
    await debug.submitConsole('player.name')
    expect(debug.snapshot().output.at(-1)?.text).toContain('Expressions are evaluated while paused')
    expect(debug.snapshot().history).toEqual(['/say hi', 'player.name'])
    await debug.dispose()
  })

  it('refreshes source maps and breakpoints only when Minecraft reloaded', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft()
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    debug.setBreakpoints('BP/scripts/main.ts', [3])
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.requests.length = 0
    debug.onBuildSucceeded()
    mc.push(
      { type: 'ReloadEvent', reload: 'scripts', state: 'held' },
      { type: 'ReloadEvent', reload: 'scripts', state: 'needed' }
    )
    await vi.advanceTimersByTimeAsync(1600)
    expect(kinds(mc.requests).filter(kind => kind !== 'poll')).toEqual([])
    mc.push({ type: 'ReloadEvent', reload: 'scripts', state: 'ran' })
    await vi.advanceTimersByTimeAsync(1600)
    expect(kinds(mc.requests).filter(kind => kind !== 'poll')).toEqual([
      'loadSources',
      'command:setBreakpoints'
    ])
    // Its own button only asks; the service tells when it ran.
    mc.requests.length = 0
    await debug.reloadScripts()
    expect(mc.requests.filter(r => r.type !== 'poll')).toEqual([
      { type: 'runCommand', sessionId: 'session', command: 'reload' }
    ])
    await debug.reloadWorld()
    expect(mc.requests).toContainEqual({
      type: 'runCommand',
      sessionId: 'session',
      command: 'reload all'
    })
    await debug.dispose()
  })
})

describe('the shared connection', () => {
  const attached = {
    type: 'attached',
    sessionId: 'session',
    plugins: [{ name: 'Test', moduleUuid: 'SCRIPT' }],
    configured: true,
    targetModuleUuid: 'SCRIPT',
    requiresPasscode: false,
    peerAddress: '127.0.0.1:50000',
    loopback: true
  }

  it('joins an open connection at once and leaves it open', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft({ join: () => attached })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    expect(debug.snapshot().status).toBe('running')
    expect(mc.requests[1]).toEqual({
      type: 'join',
      sessionId: null,
      targetModuleUuids: ['script'],
      remote: false,
      rejoin: null
    })
    expect(kinds(mc.requests)).not.toContain('configure')
    await debug.dispose()
    expect(mc.requests.at(-1)).toEqual({ type: 'detach', sessionId: 'session' })
  })

  it('keeps waiting for Minecraft if the connection changes before the service answers', async () => {
    vi.useFakeTimers()
    const joined = Promise.withResolvers<unknown>()
    const mc = fakeMinecraft({ join: () => joined.promise })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    const starting = debug.start()
    await vi.advanceTimersByTimeAsync(1)
    debug.configureSettings({ mode: 'attach' })
    joined.resolve({
      type: 'waiting',
      sessionId: 'session',
      link: null,
      loadedPacks: null,
      rejoinOffer: null
    })
    await starting
    expect(debug.snapshot()).toMatchObject({ status: 'listening', error: '' })
    await debug.dispose()
  })

  it('waits and restores itself after the world was opened again', async () => {
    vi.useFakeTimers()
    let away = 0
    let connected = true
    const mc = fakeMinecraft({
      join: () =>
        away-- > 0
          ? {
              type: 'waiting',
              sessionId: 'session',
              link: 'connected',
              loadedPacks: null,
              rejoinOffer: null
            }
          : { ...attached, configured: false, targetModuleUuid: null },
      poll: async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        const response = { connected, events: [] }
        connected = true
        return response
      }
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    debug.setBreakpoints('BP/scripts/main.ts', [4])
    await debug.start()
    expect(debug.snapshot().verified['BP/scripts/main.ts']).toEqual([4])
    mc.requests.length = 0
    away = 2
    connected = false
    await vi.advanceTimersByTimeAsync(110)
    expect(debug.snapshot().status).toBe('listening')
    expect(debug.snapshot().verified).toEqual({})
    await vi.advanceTimersByTimeAsync(150)
    expect(debug.snapshot().status).toBe('running')
    expect(debug.snapshot().verified['BP/scripts/main.ts']).toEqual([4])
    const joins = mc.requests.filter(r => r.type === 'join')
    expect(joins).toHaveLength(3)
    expect(joins.every(r => r.type === 'join' && r.sessionId === 'session')).toBe(true)
    expect(kinds(mc.requests)).not.toContain('detach')
    await debug.dispose()
  })

  it('lets the world be joined again only once the user agrees', async () => {
    vi.useFakeTimers()
    let agreed = false
    const mc = fakeMinecraft({
      join: () => ({
        type: 'waiting',
        sessionId: 'session',
        link: 'connected',
        loadedPacks: null,
        rejoinOffer: agreed ? null : 'world'
      })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(200)
    const rejoins = () => mc.requests.filter(r => r.type === 'join' && r.rejoin).length
    expect(debug.snapshot().needsRejoin).toBe(true)
    expect(rejoins()).toBe(0)
    debug.rejoinWorld()
    agreed = true
    await vi.advanceTimersByTimeAsync(200)
    expect(debug.snapshot().needsRejoin).toBe(false)
    expect(rejoins()).toBe(1)
    expect(mc.requests).toContainEqual(expect.objectContaining({ type: 'join', rejoin: 'world' }))
    await debug.dispose()
  })

  it('drops consent given during a join once the world attaches', async () => {
    vi.useFakeTimers()
    const joining = Promise.withResolvers<unknown>()
    const waiting = {
      type: 'waiting',
      sessionId: 'session',
      link: 'connected',
      loadedPacks: null,
      rejoinOffer: 'world'
    }
    let joins = 0
    const mc = fakeMinecraft({
      join: () => (++joins === 2 ? joining.promise : waiting),
      poll: () => ({ connected: false, events: [] })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(50)
    debug.rejoinWorld()
    joining.resolve(attached)
    await vi.advanceTimersByTimeAsync(1)
    expect(joins).toBe(3)
    expect(mc.requests.at(-1)).toMatchObject({ type: 'join', rejoin: null })
    expect(debug.snapshot().needsRejoin).toBe(true)
    await debug.dispose()
  })

  it('forgets that the user agreed to rejoin when debugging stops', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft({
      join: () => ({
        type: 'waiting',
        sessionId: 'session',
        link: 'connected',
        loadedPacks: null,
        rejoinOffer: 'world'
      })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    debug.rejoinWorld()
    await debug.dispose()
    await debug.start()
    await vi.advanceTimersByTimeAsync(200)
    expect(mc.requests.some(r => r.type === 'join' && r.rejoin)).toBe(false)
    expect(debug.snapshot().needsRejoin).toBe(true)
    await debug.dispose()
  })

  it('debugs the project’s pack from an export, which has its own UUIDs', async () => {
    vi.useFakeTimers()
    const plugins = [
      { name: 'Test [dev]', moduleUuid: 'EXPORTED' },
      { name: 'Other', moduleUuid: 'other' }
    ]
    const mc = fakeMinecraft({
      project: () => ({ modules: [{ ...MODULES[0]!, moduleUuids: ['script', 'exported'] }] }),
      join: () => ({ ...attached, plugins, configured: false, targetModuleUuid: null })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    expect(mc.requests[1]).toMatchObject({ targetModuleUuids: ['script', 'exported'] })
    expect(mc.requests).toContainEqual(
      expect.objectContaining({ type: 'configure', targetModuleUuid: 'EXPORTED' })
    )
    expect(debug.snapshot()).toMatchObject({ status: 'running', target: 'EXPORTED' })
    await debug.dispose()
    expect(debug.snapshot().target).toBe('script')
  })

  it('debugs a pack it does not recognize only when asked to', async () => {
    vi.useFakeTimers()
    const plugins = [
      { name: 'Library', moduleUuid: 'library' },
      { name: 'Elsewhere [dev]', moduleUuid: 'elsewhere' }
    ]
    const mc = fakeMinecraft({
      join: request =>
        request.type === 'join' && request.targetModuleUuids[0] === 'elsewhere'
          ? { ...attached, plugins, configured: false, targetModuleUuid: null }
          : {
              type: 'waiting',
              sessionId: 'session',
              link: 'connected',
              loadedPacks: plugins,
              rejoinOffer: null
            }
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(200)
    expect(debug.snapshot().status).toBe('listening')
    debug.debugLoadedPack('elsewhere')
    await vi.advanceTimersByTimeAsync(200)
    expect(debug.snapshot()).toMatchObject({ status: 'running', target: 'elsewhere' })
    await debug.dispose()
    expect(debug.snapshot().target).toBe('script')
  })

  it('says why Minecraft is not attached while it waits', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft({
      join: () => ({
        type: 'waiting',
        sessionId: 'session',
        link: 'portInUse',
        loadedPacks: [{ name: 'Other', moduleUuid: 'other' }],
        rejoinOffer: null
      })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    expect(debug.snapshot()).toMatchObject({
      status: 'listening',
      link: 'portInUse',
      loadedPacks: [{ name: 'Other' }]
    })
    await debug.dispose()
    expect(debug.snapshot()).toMatchObject({ status: 'idle', link: null, loadedPacks: null })
  })
})

describe('debugger setup', () => {
  it('asks to confirm a remote peer before sending a passcode, but trusts this computer', async () => {
    for (const loopback of [false, true]) {
      vi.useFakeTimers()
      const mc = fakeMinecraft({
        attach: () => ({
          sessionId: 'session',
          plugins: [
            { name: 'One', moduleUuid: 'one' },
            { name: 'Two', moduleUuid: 'script' }
          ],
          configured: false,
          requiresPasscode: true,
          peerAddress: '192.0.2.4:50000',
          loopback
        })
      })
      const debug = createScriptDebugger(mc.send, vi.fn(), context())
      debug.configureSettings({ mode: 'attach' })
      await debug.start()
      expect(debug.snapshot().status).toBe('configuring')
      expect(debug.snapshot().target).toBe('script')
      debug.applyConfiguration({ passcode: 'secret' })
      await debug.configure()
      if (!loopback) {
        expect(mc.requests.some(r => r.type === 'configure')).toBe(false)
        expect(debug.snapshot().error).toContain('Confirm')
        debug.applyConfiguration({ peerConfirmed: true })
        await debug.configure()
      }
      expect(mc.send).toHaveBeenCalledWith({
        type: 'configure',
        sessionId: 'session',
        targetModuleUuid: 'script',
        passcode: 'secret',
        confirmedPeerAddress: loopback ? null : '192.0.2.4:50000'
      })
      expect(debug.snapshot().passcode).toBe('')
      expect(debug.snapshot().status).toBe('running')
      await debug.dispose()
      vi.useRealTimers()
    }
  })

  it('explains which packs Minecraft has loaded when the project pack is missing', async () => {
    const mc = fakeMinecraft({
      attach: () => ({
        sessionId: 'session',
        plugins: [{ name: 'Other Pack', moduleUuid: 'other' }],
        configured: false,
        requiresPasscode: false,
        peerAddress: '127.0.0.1:1',
        loopback: true
      })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    debug.configureSettings({ mode: 'attach' })
    await debug.start()
    expect(debug.snapshot().status).toBe('idle')
    expect(debug.snapshot().error).toContain('Other Pack')
    expect(mc.send).toHaveBeenCalledWith({ type: 'detach', sessionId: 'session' })
  })

  it('does not listen when the development build fails', async () => {
    const send = vi.fn()
    const debug = createScriptDebugger(
      send,
      vi.fn(),
      context({
        build: async () => {
          throw new Error('Development build failed')
        }
      })
    )
    await debug.start()
    expect(send).not.toHaveBeenCalled()
    expect(debug.snapshot().status).toBe('idle')
    expect(debug.snapshot().lastBuildFailed).toBe(true)
    expect(debug.snapshot().error).toContain('Development build failed')
  })

  it('validates remote settings before building', async () => {
    const build = vi.fn()
    const mc = fakeMinecraft({ project: () => ({ modules: MODULES, lanAddress: '192.0.2.1' }) })
    const debug = createScriptDebugger(mc.send, vi.fn(), context({ build }))
    debug.configureSettings({ bindHost: '0.0.0.0' })
    await whenSettled()
    expect(debug.remoteCommand()).toContain('<this computer’s address>')
    await debug.start()
    expect(build).not.toHaveBeenCalled()
    expect(debug.snapshot().error).toContain('network address')
    await debug.refreshProject()
    await whenSettled()
    expect(debug.remoteCommand()).toBe('/script debugger connect 192.0.2.1 19155')
    debug.configureSettings({ connectHost: 'localhost' })
    await debug.start()
    expect(build).not.toHaveBeenCalled()
  })

  it('persists connection settings and watches but never passcodes', async () => {
    const owner = createLifetime()
    try {
      const store = new Map<string, string>()
      const storage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k)
      }
      const mc = fakeMinecraft({
        join: () => ({
          type: 'attached',
          sessionId: 'session',
          plugins: [{ name: 'Test', moduleUuid: 'script' }],
          requiresPasscode: true,
          peerAddress: '127.0.0.1:50000',
          loopback: true
        })
      })
      const debug = createScriptDebugger(mc.send, vi.fn(), context())
      await debug.start()
      owner.run(() => persistDebuggerSettings(debug, storage))
      debug.configureSettings({ port: 19150, bindHost: '0.0.0.0' })
      debug.addWatch('player.location')
      debug.applyConfiguration({ passcode: 'secret' })
      expect(debug.snapshot().passcode).toBe('secret')
      await whenSettled()
      {
        const saved = [...store.values()].join()
        expect(saved).toContain('19150')
        expect(saved).toContain('player.location')
        expect(saved).not.toContain('secret')
        const restored = createScriptDebugger(vi.fn(), vi.fn(), context())
        owner.run(() => persistDebuggerSettings(restored, storage))
        await whenSettled()
        expect(restored.port()).toBe(19150)
        // Performance would open the port to the network without a click.
        expect(restored.bindHost()).toBe('127.0.0.1')
        expect(restored.watches()).toEqual(['player.location'])
      }
    } finally {
      owner.dispose()
    }
  })
})

describe('debugger session lifecycle', () => {
  it('walks listen → configure → run → pause → dispose through host commands', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: 1, name: 'tick', filename: 'BP/scripts/main.ts', line: 5, column: 1 }
        ],
        scopes: () => []
      }
    )
    const debug = createScriptDebugger(
      mc.send,
      vi.fn().mockResolvedValue('BP/scripts/main.ts'),
      context()
    )
    expect(debug.snapshot().status).toBe('idle')
    expect(debug.snapshot().sessionId).toBeNull()
    expect(debug.snapshot().configured).toBe(false)

    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(debug.snapshot().status).toBe('running')
    expect(debug.snapshot().sessionId).toBe('session')
    expect(debug.snapshot().configured).toBe(true)

    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')

    await debug.dispose()
    expect(debug.snapshot().status).toBe('idle')
    expect(debug.snapshot().sessionId).toBeNull()
    expect(debug.snapshot().configured).toBe(false)
  })

  it('no-ops configure outside the configuring phase', async () => {
    const debug = createScriptDebugger(vi.fn(), vi.fn(), context())
    await debug.configure()
    expect(debug.snapshot().status).toBe('idle')
    expect(debug.snapshot().configurationBusy).toBe(false)
  })
})

describe('debugger races', () => {
  it('closes a connection that completes after disposal', async () => {
    let resolve!: (v: unknown) => void
    const mc = fakeMinecraft({
      attach: () =>
        new Promise(r => {
          resolve = r
        })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    debug.configureSettings({ mode: 'attach' })
    const started = debug.start()
    await vi.waitFor(() => expect(resolve).toBeDefined())
    debug.destroy()
    resolve({ sessionId: 'late', plugins: [] })
    await started
    expect(mc.send).toHaveBeenCalledWith({ type: 'detach', sessionId: 'late' })
    expect(debug.snapshot().status).toBe('idle')
  })

  it('detaches when the window closes during a session', async () => {
    vi.useFakeTimers()
    const mc = fakeMinecraft()
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(debug.snapshot().status).toBe('running')
    debug.destroy()
    await vi.advanceTimersByTimeAsync(1)
    // Without it, Minecraft stays paused with nobody to resume it.
    expect(mc.requests.at(-1)).toEqual({ type: 'detach', sessionId: 'session' })
  })

  it('tells when the variables of a pause are read, also without its file or after a rejected step', async () => {
    vi.useFakeTimers()
    let value = 1
    let rejects = false
    let release: (() => void) | undefined
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: value, name: 'tick', filename: 'BP/scripts/main.ts', line: value, column: 1 }
        ],
        scopes: () => [{ name: 'Local', reference: 8 }],
        variables: async () => {
          if (value > 1) await new Promise<void>(resolve => (release = resolve))
          return [{ name: 'count', value: String(value) }]
        },
        evaluate: () => ({ result: String(value), variablesReference: 8 }),
        next: () => {
          if (rejects) throw new Error('rejected')
        }
      }
    )
    const send = async (request: DebuggerRequest) => {
      const response = (await mc.send(request)) as { value?: unknown }
      return response && 'value' in response ? { value: await response.value } : response
    }
    const open = vi.fn().mockRejectedValue(new Error('not part of this project'))
    const debug = createScriptDebugger(send, open, context())
    debug.addWatch('count')
    await debug.start()
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot()).toMatchObject({
      inspecting: false,
      error: 'not part of this project',
      children: { 8: [{ value: '1' }] },
      watchResults: { count: { value: '1', reference: 8 } }
    })
    value = 2
    await debug.control('next')
    mc.push({ type: 'StoppedEvent', reason: 'step', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(release).toBeDefined()
    expect(debug.snapshot()).toMatchObject({
      status: 'paused',
      inspecting: true
    })
    release!()
    await vi.advanceTimersByTimeAsync(10)
    expect(debug.snapshot()).toMatchObject({
      inspecting: false,
      children: { 8: [{ value: '2' }] },
      watchResults: { count: { value: '2', reference: 8 } }
    })
    // Another step while they are read, which Minecraft refuses.
    void debug.selectFrame(debug.snapshot().frames[0]!)
    await vi.advanceTimersByTimeAsync(10)
    rejects = true
    const dropped = release!
    await debug.control('next')
    await vi.advanceTimersByTimeAsync(10)
    expect(debug.snapshot()).toMatchObject({ status: 'paused', inspecting: true })
    dropped()
    release!()
    await vi.advanceTimersByTimeAsync(10)
    expect(debug.snapshot()).toMatchObject({
      inspecting: false,
      children: { 8: [{ value: '2' }] }
    })
    await debug.dispose()
  })

  it('shows the pause it is in after a step is refused or its stack fails', async () => {
    vi.useFakeTimers()
    let line = 1
    let answer: ((value: unknown) => void) | undefined
    let slow = false
    let rejects = false
    let broken = false
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => {
          if (broken) throw new Error('no stack')
          const stack = [
            { id: line, name: 'tick', filename: 'BP/scripts/main.ts', line, column: 1 }
          ]
          return slow ? new Promise(resolve => (answer = () => resolve(stack))) : stack
        },
        scopes: () => [],
        next: () => {
          if (rejects) throw new Error('refused')
        }
      }
    )
    const send = async (request: DebuggerRequest) => {
      const response = (await mc.send(request)) as { value?: unknown }
      return response && 'value' in response ? { value: await response.value } : response
    }
    const open = vi.fn().mockResolvedValue('BP/scripts/main.ts')
    const debug = createScriptDebugger(send, open, context())
    await debug.start()
    const stop = async () => {
      mc.push({ type: 'StoppedEvent', reason: 'step', thread: 1 })
      await vi.advanceTimersByTimeAsync(1600)
    }
    await stop()
    expect(debug.snapshot().selectedFrame?.line).toBe(1)
    await debug.control('next')
    line = 2
    slow = true
    await stop()
    expect(answer).toBeDefined()
    // Refused before the stack of this pause is here.
    slow = false
    rejects = true
    await debug.control('next')
    await vi.advanceTimersByTimeAsync(10)
    expect(debug.snapshot()).toMatchObject({
      status: 'paused',
      error: 'refused',
      selectedFrame: { line: 2 },
      frames: [{ line: 2 }],
      inspecting: false
    })
    // Refused later, it leaves the editor where it is.
    open.mockClear()
    await debug.control('next')
    await vi.advanceTimersByTimeAsync(10)
    expect(open).not.toHaveBeenCalled()
    answer!(null)
    rejects = false
    broken = true
    await debug.control('next')
    await stop()
    expect(debug.snapshot()).toMatchObject({
      status: 'paused',
      error: 'no stack',
      frames: [],
      inspecting: false
    })
    await debug.dispose()
  })

  it('says why children could not be read, until they are asked for again', async () => {
    vi.useFakeTimers()
    let failing = true
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: 2, name: 'tick', filename: 'BP/scripts/main.ts', line: 5, column: 3 }
        ],
        scopes: () => [{ name: 'Global', reference: 9, expensive: true }],
        variables: () => {
          if (failing) throw new Error('Minecraft did not answer')
          return [{ name: 'answer', value: '42', type: 'number' }]
        }
      }
    )
    const debug = createScriptDebugger(mc.send, vi.fn().mockResolvedValue(null), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 4 })
    await vi.advanceTimersByTimeAsync(1600)
    await expect(debug.loadChildren(9)).rejects.toThrow('did not answer')
    expect(debug.snapshot().childErrors).toEqual({ 9: 'Minecraft did not answer' })
    failing = false
    await debug.loadChildren(9)
    expect(debug.snapshot().childErrors).toEqual({})
    expect(debug.snapshot().children[9]?.[0]?.value).toBe('42')
    await debug.dispose()
  })

  it('ignores duplicate finish calls', async () => {
    vi.useFakeTimers()
    let resolve!: (value: unknown) => void
    const mc = fakeMinecraft({
      join: () => ({
        type: 'attached',
        sessionId: 'session',
        plugins: [{ name: 'Test', moduleUuid: 'SCRIPT' }],
        configured: false,
        requiresPasscode: true,
        peerAddress: '127.0.0.1:50000',
        loopback: true
      }),
      configure: () =>
        new Promise(r => {
          resolve = r
        })
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(debug.snapshot().status).toBe('configuring')
    const first = debug.configure({ target: 'script' })
    expect(debug.snapshot().configurationBusy).toBe(true)
    await debug.configure()
    expect(mc.requests.filter(r => r.type === 'configure')).toHaveLength(1)
    resolve({})
    await first
    await debug.configure()
    await vi.advanceTimersByTimeAsync(10)
    expect(mc.requests.filter(r => r.type === 'poll')).toHaveLength(1)
    expect(debug.snapshot().configurationBusy).toBe(false)
    await debug.dispose()
  })

  it('does not publish a stale breakpoint failure after detach', async () => {
    vi.useFakeTimers()
    let reject!: (error: Error) => void
    let failBreakpoints = false
    const mc = fakeMinecraft({
      command: async request => {
        if (request.type === 'command' && failBreakpoints && request.command === 'setBreakpoints') {
          return new Promise((_, r) => {
            reject = r
          })
        }
        if (request.type === 'command' && request.command === 'setBreakpoints') {
          const lines = (request.args as { breakpoints: number[] }).breakpoints
          return {
            value: { breakpoints: lines.map(line => ({ line, boundLine: line, verified: true })) }
          }
        }
        return { value: null }
      }
    })
    const debug = createScriptDebugger(mc.send, vi.fn(), context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(debug.snapshot().status).toBe('running')
    failBreakpoints = true
    debug.setBreakpoints('scripts/main.js', [1])
    await vi.waitFor(() => expect(reject).toBeDefined())
    await debug.dispose()
    reject(new Error('late failure'))
    await Promise.resolve()
    expect(debug.snapshot().error).toBe('')
  })

  it('inspects unmapped generated frames without opening an authored file', async () => {
    vi.useFakeTimers()
    const open = vi.fn()
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          {
            id: 1,
            name: 'bundled',
            filename: 'scripts/main.js',
            line: 99,
            column: 1,
            unmapped: true
          }
        ],
        scopes: () => []
      }
    )
    const debug = createScriptDebugger(mc.send, open, context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    // Auto-select prefers mapped frames; force the unmapped frame through the host API.
    open.mockClear()
    await debug.selectFrame({
      id: 1,
      name: 'bundled',
      filename: 'scripts/main.js',
      line: 99,
      column: 1,
      unmapped: true
    })
    expect(open).not.toHaveBeenCalled()
    expect(debug.snapshot().sourcePath).toBeNull()
    await debug.dispose()
  })

  it('opens authored source even when scopes fail', async () => {
    vi.useFakeTimers()
    const open = vi.fn().mockResolvedValue('BP/scripts/main.ts')
    let failScopes = false
    const mc = fakeMinecraft(
      {},
      {
        stackTrace: () => [
          { id: 1, name: 'main', filename: 'BP/scripts/main.ts', line: 8, column: 3 }
        ],
        scopes: () => {
          if (failScopes) throw new Error('scopes failed')
          return []
        }
      }
    )
    const debug = createScriptDebugger(mc.send, open, context())
    await debug.start()
    await vi.advanceTimersByTimeAsync(1)
    mc.push({ type: 'StoppedEvent', reason: 'breakpoint', thread: 1 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(debug.snapshot().status).toBe('paused')
    failScopes = true
    open.mockClear()
    await expect(
      debug.selectFrame({ id: 1, name: 'main', filename: 'BP/scripts/main.ts', line: 8, column: 3 })
    ).rejects.toThrow('scopes failed')
    expect(open).toHaveBeenCalledWith('BP/scripts/main.ts', 8, 3)
    expect(debug.snapshot().sourcePath).toBe('BP/scripts/main.ts')
    await debug.dispose()
  })

  it('normalizes pack-local remote paths', () => {
    expect(debuggerPath('BP\\scripts\\main.js')).toBe('scripts/main.js')
    expect(debuggerPath('./scripts/main.js')).toBe('scripts/main.js')
  })
})
