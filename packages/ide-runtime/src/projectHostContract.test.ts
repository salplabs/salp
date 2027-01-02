import type { WorkerMessage, WorkerRequest } from './buildWorkerProtocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { isBedrockDataMessage } from './bedrockDataShare'
import type { BuildStats, ProjectSession } from './contracts'
import { PROTOCOL_VERSION } from '@salplabs/protocol'
import { openWorkerProjectSession } from './projectBuildWorker'
import { openNativeProjectSession } from './tauriAdapter'
import { framedInvoke } from './test/serviceFixtures'

const transport = { invoke: vi.fn() }
const failure = {
  code: 'invalid-input',
  message: 'Invalid JSON',
  paths: ['BP/a.json'],
  causes: ['parse failed']
} as const
const stats = { inputRevision: 7 } as BuildStats
let failBuild = false
let changes: unknown
let closeCount = 0
let pauseBuild: 'compute' | 'commit' | undefined
let onBuildStarted: () => void
let finishBuild: () => void
let cancelBuild: () => void
let publishing = false
let closeAfterPublication: (() => void) | undefined

function completePublication(complete: () => void) {
  publishing = false
  complete()
  closeAfterPublication?.()
  closeAfterPublication = undefined
}

function closeTransport(complete: () => void) {
  const close = () => {
    closeCount++
    complete()
  }
  if (publishing) closeAfterPublication = close
  else close()
}

class ContractWorker {
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null
  onerror = null
  terminate() {}
  postMessage(request: WorkerRequest) {
    if (isBedrockDataMessage(request)) return
    queueMicrotask(() => {
      const reply = (message: WorkerMessage) =>
        this.onmessage?.({ data: message } as MessageEvent<WorkerMessage>)
      const requestId = request.requestId
      switch (request.type) {
        case 'open':
          reply({ type: 'opened', requestId, session: 'contract', revision: 0 })
          break
        case 'apply':
          changes = request.changes
          reply({ type: 'applied', requestId, delta: { revision: 7, changed: ['BP/a.json'] } })
          break
        case 'build':
          if (failBuild)
            reply({
              type: 'error',
              requestId,
              revision: 7,
              error: { ...failure, paths: [...failure.paths], causes: [...failure.causes] }
            })
          else if (pauseBuild === 'compute') {
            finishBuild = () =>
              reply({ type: 'prepared', requestId, session: 'contract', revision: 7 })
            onBuildStarted()
          } else reply({ type: 'prepared', requestId, session: 'contract', revision: 7 })
          break
        case 'authorize': {
          const complete = () => reply({ type: 'built', requestId, stats })
          if (pauseBuild === 'commit') {
            publishing = true
            finishBuild = () => completePublication(complete)
            onBuildStarted()
          } else complete()
          break
        }
        case 'close':
          closeTransport(() => reply({ type: 'closed', requestId, session: 'contract' }))
          break
      }
    })
  }
}

beforeEach(() => {
  failBuild = false
  changes = undefined
  closeCount = 0
  pauseBuild = undefined
  onBuildStarted = () => {}
  finishBuild = () => {}
  cancelBuild = () => {}
  publishing = false
  closeAfterPublication = undefined
  vi.stubGlobal('Worker', ContractWorker)
  // Keep the real Tauri JS bridge; simulate only its injected OS transport.
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke: framedInvoke((...args) => transport.invoke(...args)) }
  })
  transport.invoke.mockImplementation(
    async (command: string, args: { request: import('@salplabs/protocol').Request }) => {
      if (command !== 'salp_dispatch') throw new Error(`Unexpected command: ${command}`)
      const { domain, request } = args.request
      if (
        [
          'openSession',
          'applyChanges',
          'buildSession',
          'cancelSession',
          'disposeSession',
          'flushSession'
        ].includes(request.type)
      ) {
        expect(domain).toBe('build')
      }
      let response: unknown
      switch (request.type) {
        case 'protocolInfo':
          response = {
            type: 'protocolInfo',
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['build', 'search', 'binary-overlays']
          }
          break
        case 'openSession':
          response = { type: 'sessionOpened', sessionId: 'contract' }
          break
        case 'applyChanges':
          changes = request.changes
          response = { type: 'sourceDelta', revision: 7, changed: ['BP/a.json'] }
          break
        case 'buildSession': {
          if (failBuild) throw failure
          let built = stats
          if (pauseBuild)
            built = await new Promise<BuildStats>((resolve, reject) => {
              publishing = pauseBuild === 'commit'
              finishBuild = () => completePublication(() => resolve(stats))
              cancelBuild = () => {
                if (!publishing)
                  reject({
                    code: 'cancelled',
                    message: 'Salp build cancelled',
                    paths: [],
                    causes: []
                  })
              }
              onBuildStarted()
            })
          response = { type: 'stats', ...built }
          break
        }
        case 'cancelSession':
          cancelBuild()
          response = { type: 'empty' }
          break
        case 'disposeSession':
          await new Promise<void>(resolve => closeTransport(resolve))
          response = { type: 'empty' }
          break
        case 'flushSession':
          response = { type: 'empty' }
          break
        default:
          throw new Error(`Unexpected request: ${request.type}`)
      }
      return { domain, response }
    }
  )
})
afterEach(() => vi.unstubAllGlobals())

it('propagates failure releasing a native session opened during disposal', async () => {
  const started = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  const invoke = transport.invoke.getMockImplementation()!
  transport.invoke.mockImplementation(async (command, args) => {
    const { type } = args.request.request
    if (type === 'openSession') {
      started.resolve()
      await opened.promise
    }
    if (type === 'disposeSession') throw new Error('Release failed')
    return invoke(command, args)
  })
  const session = await openNativeProjectSession('/fixture', { lazy: true, savedOnly: true })
  const build = expect(session.build()).rejects.toThrow('closed')
  await started.promise
  const closing = session.dispose()
  opened.resolve()
  await build
  await expect(closing).rejects.toThrow('Release failed')
  expect(session.sessionId).toBe('')
})

// Run identical public-session assertions through both actual adapters. Only
// the OS/worker transport is simulated; real-host smoke is recorded separately.
for (const [name, open] of Object.entries<() => Promise<ProjectSession>>({
  browser: () => openWorkerProjectSession({} as FileSystemDirectoryHandle),
  desktop: () => openNativeProjectSession('/fixture')
})) {
  describe(`${name} project host contract`, () => {
    it('preserves mutations/revisions and rejects operations after one close', async () => {
      const session = await open()
      const input = [
        { path: 'BP/a.json', kind: 'binary-overlay' as const, bytes: new Uint8Array([1, 2, 255]) }
      ]
      expect(await session.applyChanges(input)).toEqual({ revision: 7, changed: ['BP/a.json'] })
      expect(changes).toEqual(input)
      expect(await session.build()).toEqual(stats)
      await Promise.all([session.dispose(), session.dispose()])
      expect(closeCount).toBe(1)
      await expect(session.applyChanges(input)).rejects.toThrow(/closed/)
      await expect(session.build()).rejects.toThrow(/closed/)
    })
    it('transports only the visible binary view in a frame blob', async () => {
      const session = await open()
      const bytes = new Uint8Array([9, 1, 2, 8])
      const pending = session.applyChanges([
        { path: 'RP/a.bin', kind: 'binary-overlay', bytes: bytes.subarray(1, 3) }
      ])
      expect(Array.from(bytes)).toEqual([9, 1, 2, 8])
      bytes[1] = 7
      await pending
      expect(changes).toEqual([
        { path: 'RP/a.bin', kind: 'binary-overlay', bytes: new Uint8Array([1, 2]) }
      ])
      expect(Array.from(bytes)).toEqual([9, 7, 2, 8])
      await session.dispose()
    })

    it('cancels computation and recovers with acknowledged overlays', async () => {
      const session = await open()
      const overlay = [{ path: 'BP/a.json', kind: 'overlay' as const, source: '{"unsaved":true}' }]
      await session.applyChanges(overlay)
      pauseBuild = 'compute'
      const started = new Promise<void>(resolve => {
        onBuildStarted = resolve
      })
      const outcome = session.build().catch(error => error)
      await started
      session.cancel()
      expect(await outcome).toMatchObject({ code: 'cancelled' })
      pauseBuild = undefined
      expect(await session.build()).toEqual(stats)
      expect(changes).toEqual(overlay)
      await session.dispose()
    })
    it('drains publication on close and rejects queued mutations', async () => {
      const session = await open()
      pauseBuild = 'commit'
      const started = new Promise<void>(resolve => {
        onBuildStarted = resolve
      })
      const build = session.build()
      await started
      session.cancel() // Granted publication must survive a late cancel.
      const mutation = session.applyChanges(['BP/queued.json']).catch(error => error)
      let closed = false
      const closing = session.dispose().then(() => {
        closed = true
      })
      expect(await mutation).toMatchObject({ code: 'closed' })
      expect(closed).toBe(false)
      expect(closeCount).toBe(0)
      finishBuild()
      expect(await build).toEqual(stats)
      await closing
      expect(closeCount).toBe(1)
      expect(changes).toBeUndefined()
    })
    it('preserves structured errors and permits recovery', async () => {
      const session = await open()
      await session.applyChanges(['BP/a.json'])
      failBuild = true
      await expect(session.build()).rejects.toMatchObject(failure)
      failBuild = false
      expect(await session.build()).toEqual(stats)
      await session.dispose()
    })
  })
}
