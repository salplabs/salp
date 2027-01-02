import { describe, expect, it, vi } from 'vite-plus/test'
import { ownProjectSession } from './sessionLifecycle'
import type { BuildStats, ProjectSession } from './contracts'

it('close does not wait on unbounded compute and lets the host dispose cancel', async () => {
  const host: ProjectSession = {
    lint: vi.fn(),
    build: vi.fn(
      () =>
        new Promise<BuildStats>(() => {
          /* never settles */
        })
    ),
    applyChanges: vi.fn(async () => ({ revision: 1, changed: [] })),
    flushCache: vi.fn(() => new Promise<void>(() => {})),
    setMode: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {
      host.cancel()
    })
  }
  const session = ownProjectSession(host)
  const build = session.build()
  await Promise.resolve()
  const mutation = session.applyChanges(['a.json'])
  const rejected = expect(mutation).rejects.toThrow('closed')
  const close = session.dispose()
  expect(session.dispose()).toBe(close)
  // Lifecycle no longer cancels itself; host.dispose decides (computing only).
  await close
  expect(host.flushCache).not.toHaveBeenCalled()
  expect(host.dispose).toHaveBeenCalledOnce()
  expect(host.cancel).toHaveBeenCalledTimes(1)
  await rejected
  expect(host.applyChanges).not.toHaveBeenCalled()
  await expect(session.build()).rejects.toThrow('closed')
  void build.catch(() => undefined)
})

describe('session operation failure', () => {
  it('allows a subsequent operation and still releases the host if cache flush fails', async () => {
    const host: ProjectSession = {
      lint: vi.fn(),
      build: vi.fn().mockRejectedValueOnce(new Error('bad source')).mockResolvedValue({}),
      applyChanges: vi.fn(async () => ({ revision: 1, changed: [] })),
      flushCache: vi.fn().mockRejectedValue(new Error('cache failure')),
      setMode: vi.fn(async () => {}),
      configure: vi.fn(async () => {}),
      cancel: vi.fn(),
      dispose: vi.fn(async () => {
        await host.flushCache()
      })
    }
    const session = ownProjectSession(host)
    await expect(session.build()).rejects.toThrow('bad source')
    await expect(session.build()).resolves.toEqual({})
    await expect(session.dispose()).rejects.toThrow('cache failure')
    expect(host.dispose).toHaveBeenCalledOnce()
  })
})

it('releases the host and preserves every cleanup failure', async () => {
  const errors = [new Error('flush'), new Error('dispose')]
  const host: ProjectSession = {
    lint: vi.fn(),
    build: vi.fn(),
    applyChanges: vi.fn(),
    cancel: vi.fn(),
    flushCache: vi.fn().mockRejectedValue(errors[0]),
    setMode: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    dispose: vi.fn().mockRejectedValue(new AggregateError(errors, 'Host cleanup failed'))
  }
  const session = ownProjectSession(host)
  const close = session.dispose()
  expect(session.dispose()).toBe(close)
  await expect(close).rejects.toMatchObject({ errors })
  expect(host.dispose).toHaveBeenCalledOnce()
})

it('preserves the host source revision and changed paths', async () => {
  const delta = { revision: 42, changed: ['RP/a.png'] }
  const host: ProjectSession = {
    lint: vi.fn(),
    build: vi.fn(),
    applyChanges: vi.fn(async () => delta),
    flushCache: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {})
  }
  const session = ownProjectSession(host)
  expect(
    await session.applyChanges([
      { path: 'RP/a.png', kind: 'binary-overlay', bytes: new Uint8Array([1]) }
    ])
  ).toBe(delta)
  await session.dispose()
})

it('lets host.dispose drain commit while close does not cancel publication', async () => {
  let finish!: (stats: BuildStats) => void
  const host: ProjectSession = {
    lint: vi.fn(),
    build: vi.fn(() => {
      return new Promise<BuildStats>(resolve => {
        finish = resolve
      })
    }),
    applyChanges: vi.fn(async () => ({ revision: 1, changed: [] })),
    flushCache: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {
      // Real worker dispose drains commit without cancelling publication.
      finish({ inputRevision: 1 } as BuildStats)
    })
  }
  const session = ownProjectSession(host)
  const first = session.build()
  await Promise.resolve()
  session.cancel()
  expect(host.cancel).toHaveBeenCalledOnce()
  const closing = session.dispose()
  await closing
  expect(host.dispose).toHaveBeenCalledOnce()
  // dispose path must not add a second cancel on top of explicit cancel.
  expect(host.cancel).toHaveBeenCalledTimes(1)
  await first
})

it('rejects an in-flight graph snapshot completed after its session is disposed', async () => {
  let finish!: (graph: import('@salplabs/protocol').BuildDependencyGraph) => void
  const host: ProjectSession = {
    build: vi.fn(),
    lint: vi.fn(),
    applyChanges: vi.fn(),
    flushCache: vi.fn(),
    setMode: vi.fn(async () => {}),
    configure: vi.fn(async () => {}),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {}),
    dependencyGraph: () =>
      new Promise(resolve => {
        finish = resolve
      })
  }
  const session = ownProjectSession(host)
  const reading = session.dependencyGraph!()
  await Promise.resolve()
  await session.dispose()
  finish({ built: true, current: true, nodes: [] })
  await expect(reading).rejects.toMatchObject({ code: 'closed' })
})
