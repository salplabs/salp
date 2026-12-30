import { decodeFrame, encodeFrame, PROTOCOL_VERSION } from '@salpland/protocol'
import type { SessionChange } from '@salpland/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { isBedrockDataMessage } from './bedrockDataShare'
import type { WorkerRequest } from './buildWorkerProtocol'
import type { DraftSource, TextSplice, TextVersion } from './contracts'
import { openWorkerProjectSession } from './projectBuildWorker'

vi.mock('./wasmModuleShare', () => ({ shareWorkspaceWasmWithWorker: () => {} }))

/** The page and the real worker around an engine that only keeps the drafts it gets. */
async function connect() {
  const engine = new Map<string, string | undefined>()
  const applied: Extract<WorkerRequest, { type: 'apply' }>[] = []
  const state = { fails: false, workers: 0 }
  const requests = {
    openSession: () => ({ type: 'sessionOpened', sessionId: 's1' }),
    applyChanges({ changes }: { changes: SessionChange[] }) {
      if (state.fails) throw new Error('refused')
      for (const change of changes)
        if (typeof change === 'string') engine.delete(change)
        else if (change.kind === 'overlay') engine.set(change.path, change.source)
        else engine.delete(change.path)
      return { type: 'sourceDelta', revision: 1, changed: [] }
    },
    run: () => ({ type: 'report' }),
    prepareSession: () => new Promise<never>(() => {})
  } as unknown as Record<string, (request: object) => object>
  vi.doMock('./wasmArtifacts', () => ({
    loadWorkspaceWasm: async () => ({
      protocolInfo: () => ({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['build', 'binary-overlays']
      }),
      registerProjectRoot: () => {},
      async dispatch(bytes: Uint8Array) {
        const { domain, request } = decodeFrame(bytes) as {
          domain: string
          request: { type: string }
        }
        return encodeFrame({
          domain,
          response: (await requests[request.type]?.(request)) ?? { type: 'empty' }
        })
      }
    })
  }))
  class LinkedWorker {
    onmessage: ((event: MessageEvent) => void) | null = null
    private isStopped = false
    private readonly scope: { onmessage?: (event: MessageEvent) => void; postMessage: unknown }
    private readonly ready: Promise<unknown>
    constructor() {
      state.workers++
      engine.clear()
      this.scope = {
        postMessage: (data: unknown) => {
          if (!this.isStopped) this.onmessage?.({ data: structuredClone(data) } as MessageEvent)
        }
      }
      vi.resetModules()
      vi.stubGlobal('self', this.scope)
      this.ready = import('./projectSession.worker')
    }
    postMessage(message: WorkerRequest) {
      if (isBedrockDataMessage(message)) return
      if (message.type === 'apply') applied.push(message)
      const data = structuredClone(message)
      void this.ready.then(() => {
        vi.stubGlobal('self', this.scope)
        this.scope.onmessage!({ data } as MessageEvent)
      })
    }
    terminate() {
      this.isStopped = true
    }
  }
  vi.stubGlobal('Worker', LinkedWorker)
  const session = await openWorkerProjectSession({} as FileSystemDirectoryHandle)
  return { session, engine, applied, state }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('./wasmArtifacts')
})

let joined = 0
/** A version that knows each edit since it was new, and notices who reads all of it. */
class Version implements TextVersion {
  constructor(private readonly text: string) {}
  toString() {
    joined++
    return this.text
  }
  since(earlier: DraftSource): TextSplice | undefined {
    if (!(earlier instanceof Version)) return undefined
    const a = earlier.text
    const b = this.text
    let from = 0
    while (from < a.length && from < b.length && a[from] === b[from]) from++
    let same = 0
    while (same < Math.min(a.length, b.length) - from && a.at(-1 - same) === b.at(-1 - same)) same++
    return { from, to: a.length - same, insert: b.slice(from, b.length - same) }
  }
}
const overlay = (path: string, source: DraftSource) => ({ path, kind: 'overlay' as const, source })

it('sends one letter of a large draft instead of all of it', async () => {
  const { session, engine, applied } = await connect()
  const text = 'x'.repeat(1 << 20)
  await session.applyChanges([overlay('a', new Version(text))])
  joined = 0
  await session.applyChanges([
    overlay('a', new Version(`${text.slice(0, 500)}é${text.slice(500)}`))
  ])
  expect(joined).toBe(0)
  expect(applied.at(-1)!.changes).toEqual([
    { path: 'a', kind: 'overlay', edit: { from: 500, to: 500, insert: 'é' } }
  ])
  expect(engine.get('a')).toBe(`${text.slice(0, 500)}é${text.slice(500)}`)
  await session.dispose()
})

it('keeps the drafts of the engine equal to the editor through saves, failures and restarts', async () => {
  const { session, engine, state } = await connect()
  let seed = 7
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
  const pieces = ['', 'a', '\r\n', '\n', '😀', '\uFEFF', '\ud83d', 'é'.repeat(20)]
  const texts = new Map<string, string>()
  for (let step = 0; step < 400; step++) {
    const path = `BP/${random(3)}.json`
    const old = texts.get(path) ?? 'start\r\nend'
    const from = random(old.length + 1)
    const next = old.slice(0, from) + pieces[random(pieces.length)] + old.slice(from + random(4))
    switch (random(12)) {
      case 0:
        await session.applyChanges([path])
        texts.delete(path)
        break
      case 1:
        // The next edit starts from what both sides had before this one.
        await session.lint({})
        state.fails = true
        await expect(session.applyChanges([overlay(path, new Version(next))])).rejects.toThrow()
        state.fails = false
        break
      case 2:
        await session.applyChanges([overlay(path, next)])
        texts.set(path, next)
        break
      case 3: {
        await session.lint({})
        const build = expect(session.build()).rejects.toThrow('cancelled')
        await new Promise(resolve => setTimeout(resolve))
        session.cancel()
        await build
        // The next change waits for a worker that a later build starts.
        break
      }
      default:
        await session.applyChanges([overlay(path, new Version(next))])
        texts.set(path, next)
    }
    if (step % 5 === 0) {
      await session.lint({})
      expect(new Map(engine)).toEqual(texts)
    }
  }
  expect(state.workers).toBeGreaterThan(5)
  await session.dispose()
})
