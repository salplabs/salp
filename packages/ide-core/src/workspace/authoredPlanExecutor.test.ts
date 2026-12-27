import { expect, it, vi } from 'vite-plus/test'
import { WorkspaceController } from './workspaceController'
import { isOperationRetired } from './capturedOperation'
import { executeAuthoredPlan, AuthoredPlanFailure } from './authoredPlanExecutor'

const bytes = (text: string) => new TextEncoder().encode(text)
function fixture() {
  const files = new Map<string, Uint8Array>([
    ['a', bytes('before a')],
    ['b', bytes('before b')]
  ])
  const initial = new Map([...files].map(([path, content]) => [path, content.slice()]))
  const controller = new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('unused')
    },
    readText: async () => ''
  })
  const sources = controller.sources
  let live = true
  let owner = true
  const publish = vi.fn(async () => {})
  const write = vi.fn(async (path: string, content: Uint8Array) => {
    files.set(path, content.slice())
  })
  const restore = vi.fn(async (path: string, content: Uint8Array | null) => {
    if (content === null) files.delete(path)
    else files.set(path, content.slice())
  })
  const run = () =>
    executeAuthoredPlan({
      writes: ['a', 'b', 'new'].map(path => ({ path, bytes: bytes(`after ${path}`) })),
      paths: [],
      reserve: (paths, work) => controller.writeMany(paths, work),
      validate: async () => {},
      assertCurrent: () => {
        if (!sources.active || !owner) throw new Error('stale')
      },
      assertLive: () => {
        if (!live) throw new Error('newer buffer')
      },
      read: async path => files.get(path) ?? null,
      write,
      restore,
      publish,
      recoverPublication: async () => {}
    })
  return {
    files,
    initial,
    controller,
    write,
    restore,
    publish,
    run,
    revokeLive: () => {
      live = false
    },
    revokeOwner: () => {
      owner = false
    }
  }
}

it.each([0, 1, 2])(
  'compensates every earlier/accepted output when physical write %s fails',
  async failure => {
    const f = fixture()
    let count = 0
    f.write.mockImplementation(async (path, content) => {
      f.files.set(path, content.slice())
      if (count++ === failure) throw new Error('disk failed after accepting bytes')
    })
    await expect(f.run()).rejects.toMatchObject({ outcome: { committed: false, recovery: [] } })
    expect(f.files).toEqual(f.initial)
    expect(f.publish).not.toHaveBeenCalled()
  }
)
it('preserves newer saved contents during compensation and reports their exact path', async () => {
  const f = fixture()
  f.write.mockImplementation(async (path, content) => {
    f.files.set(path, content)
    if (path === 'b') {
      f.files.set('a', bytes('user saved'))
      throw new Error('disk failed')
    }
  })
  const error = (await f.run().catch(error => error)) as AuthoredPlanFailure
  expect(error.outcome.recovery).toEqual([
    { path: 'a', message: expect.stringContaining('newer contents were preserved') }
  ])
  expect(f.files.get('a')).toEqual(bytes('user saved'))
  expect(f.files.get('b')).toEqual(bytes('before b'))
  expect(f.publish).not.toHaveBeenCalled()
})
it('compensates bytes without publishing or acknowledging a newer in-flight buffer', async () => {
  const f = fixture()
  f.write.mockImplementation(async (path, content) => {
    f.files.set(path, content)
    f.revokeLive()
  })
  await expect(f.run()).rejects.toThrow('newer buffer')
  expect(f.files).toEqual(f.initial)
  expect(f.publish).not.toHaveBeenCalled()
})
it('reports committed refresh failures distinctly', async () => {
  const f = fixture()
  f.publish.mockImplementation(async () => {
    throw new Error('LSP refresh failed')
  })
  await expect(f.run()).rejects.toMatchObject({ outcome: { committed: true } })
  expect(f.restore).not.toHaveBeenCalled()
  expect([...f.files.keys()]).toEqual(['a', 'b', 'new'])
})
it('rejects stale queued batches before their first filesystem effect', async () => {
  const f = fixture()
  let release!: () => void
  const prior = f.controller.write(
    'a',
    () =>
      new Promise<void>(resolve => {
        release = resolve
      })
  )
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const pending = f.run()
  const results = Promise.allSettled([prior, pending])
  f.controller.reset()
  release()
  const [completed, retired] = await results
  expect(completed.status).toBe('fulfilled')
  expect(retired.status === 'rejected' && isOperationRetired(retired.reason)).toBe(true)
  expect(f.write).not.toHaveBeenCalled()
})

it('keeps the closing drain pending until reservation-owned compensation finishes after revocation', async () => {
  const f = fixture()
  const releaseWrites: Array<() => void> = []
  const releaseRestores: Array<() => void> = []
  f.write.mockImplementation(async (path, content) => {
    f.files.set(path, content)
    await new Promise<void>(resolve => {
      releaseWrites.push(resolve)
    })
  })
  const originalRestore = f.restore.getMockImplementation()!
  f.restore.mockImplementation(async (path, before) => {
    await new Promise<void>(resolve => {
      releaseRestores.push(resolve)
    })
    await originalRestore(path, before)
  })
  const result = f.run().catch(error => error)
  await vi.waitFor(() => expect(releaseWrites).toHaveLength(3))
  let drained = false
  const draining = f.controller
    .flush()
    .catch(error => error)
    .finally(() => {
      drained = true
    })
  f.revokeOwner()
  // Compensation waits for every admitted write, not only the first to fail.
  releaseWrites[0]!()
  await new Promise(resolve => setTimeout(resolve))
  expect(releaseRestores).toHaveLength(0)
  for (const release of releaseWrites.slice(1)) release()
  await vi.waitFor(() => expect(releaseRestores).toHaveLength(1))
  expect(drained).toBe(false)
  expect(f.publish).not.toHaveBeenCalled()
  for (let index = 0; index < 3; index++) {
    await vi.waitFor(() => expect(releaseRestores).toHaveLength(index + 1))
    releaseRestores[index]!()
  }
  expect(await result).toMatchObject({ outcome: { committed: false, recovery: [] } })
  await draining
  expect(f.files).toEqual(f.initial)
  expect(f.write).toHaveBeenCalledTimes(3)
})

it('validates bulk targets linearly while detecting external edits before overwriting them', async () => {
  const count = 500
  const writes = Array.from({ length: count }, (_, index) => ({
    path: `${index}`,
    bytes: bytes('new')
  }))
  const files = new Map<string, Uint8Array>()
  let validated = 0
  const run = (edit = false) =>
    executeAuthoredPlan({
      writes,
      paths: writes.map(write => write.path),
      reserve: (_paths, work) => work(),
      validate: async (paths = writes.map(write => write.path)) => {
        validated += paths.length
        for (const path of paths) if (files.has(path)) throw new Error(`Changed ${path}`)
      },
      assertCurrent() {},
      assertLive() {},
      read: async path => files.get(path) ?? null,
      write: async (path, content) => {
        files.set(path, content)
        // Past the first eight files, so it changes before its own validation.
        if (edit && path === '0') files.set('8', bytes('external'))
      },
      restore: async (path, before) => {
        if (before) files.set(path, before)
        else files.delete(path)
      },
      publish: async () => {},
      recoverPublication: async () => {}
    })
  await run()
  expect(validated).toBe(count * 3)
  files.clear()
  await expect(run(true)).rejects.toThrow('Changed 8')
  expect(files).toEqual(new Map([['8', bytes('external')]]))
})

it('reads, writes and verifies files concurrently, and stops admitting writes after a failure', async () => {
  const names = Array.from({ length: 20 }, (_, index) => `${index}`)
  const files = new Map<string, Uint8Array>(names.map(name => [name, bytes(`before ${name}`)]))
  const initial = new Map(files)
  let active = 0
  const peaks = { read: 0, write: 0 }
  const io = async (kind: keyof typeof peaks) => {
    peaks[kind] = Math.max(peaks[kind], ++active)
    await new Promise(resolve => setTimeout(resolve))
    active--
  }
  const progress: number[] = []
  const written: string[] = []
  const published: string[] = []
  const run = (failing?: string) =>
    executeAuthoredPlan({
      writes: names.map(path => ({ path, bytes: bytes(`after ${path}`) })),
      paths: [],
      reserve: (_paths, work) => work(),
      validate: async () => {},
      assertCurrent() {},
      assertLive() {},
      read: async path => {
        await io('read')
        return files.get(path) ?? null
      },
      write: async (path, content) => {
        written.push(path)
        await io('write')
        if (path === failing) throw new Error('disk full')
        files.set(path, content)
      },
      restore: async (path, before) => void files.set(path, before!),
      publish: async changes => void published.push(...changes.map(change => change.path)),
      recoverPublication: async () => {},
      onProgress: completed => progress.push(completed)
    })
  const failure = (await run('2').catch(error => error)) as AuthoredPlanFailure
  expect(failure.outcome).toMatchObject({ committed: false, recovery: [] })
  expect(failure.outcome.restored).toEqual([...written].sort((a, b) => +b - +a))
  expect(written.length).toBeLessThan(names.length)
  expect(files).toEqual(initial)
  progress.length = 0
  await run()
  expect(peaks).toEqual({ read: 8, write: 8 })
  expect(progress).toEqual(names.map((_, index) => index + 1))
  expect(published).toEqual(names)
})
