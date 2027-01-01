import { expect, it, vi } from 'vite-plus/test'
import { createProjectSelection } from './projectSelection'

it('releases a superseded open result and cannot reopen after close', async () => {
  let current: string | null = null
  const release = vi.fn(async (_project: string) => {})
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release
  })
  const a = owner.begin()
  const b = owner.begin()
  expect(await b('b')).toBe(true)
  expect(await a('a')).toBe(false)
  expect(current).toBe('b')
  const c = owner.begin()
  await owner.close()
  expect(await c('c')).toBe(false)
  expect(current).toBeNull()
  expect(release.mock.calls.map(args => args[0])).toEqual(['a', 'b', 'c'])
})

it('waits for the original close when activation requests overlap', async () => {
  let finish!: () => void
  let current: string | null = 'old'
  const release = vi.fn(async (project: string) => {
    if (project === 'old')
      await new Promise<void>(resolve => {
        finish = resolve
      })
  })
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release
  })
  const a = owner.begin()('a')
  const b = owner.begin()('b')
  expect(current).toBeNull()
  await vi.waitFor(() => expect(finish).toBeDefined())
  finish()
  expect(await a).toBe(false)
  expect(await b).toBe(true)
  expect(current).toBe('b')
  expect(release.mock.calls.map(args => args[0])).toEqual(['old', 'a'])
})

it('reports close failures without poisoning later activation', async () => {
  let current: string | null = 'old'
  const release = vi.fn(async (project: string) => {
    if (project === 'old') throw new Error('close failed')
  })
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release
  })
  await expect(owner.begin()('replacement')).rejects.toThrow('Could not close project')
  expect(release).toHaveBeenCalledWith('replacement')
  expect(await owner.begin()('retry')).toBe(true)
  expect(current).toBe('retry')
})

it('keeps every replacement unpublished until old document resources drain', async () => {
  let current: string | null = 'old'
  const { promise: drain, resolve: finish } = Promise.withResolvers<void>()
  const beforeReleaseCurrent = vi.fn(async () => {
    await drain
  })
  const release = vi.fn(async (_project: string) => {})
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release,
    beforeReleaseCurrent
  })
  const first = owner.begin()('first')
  const latest = owner.begin()('latest')
  await vi.waitFor(() => expect(beforeReleaseCurrent).toHaveBeenCalledOnce())
  expect(current).toBeNull()
  expect(release).not.toHaveBeenCalled()
  finish()
  expect(await first).toBe(false)
  expect(await latest).toBe(true)
  expect(current).toBe('latest')
  expect(beforeReleaseCurrent.mock.calls).toEqual([
    ['old', 'first'],
    [null, 'latest']
  ])
  expect(release.mock.calls.map(([project]) => project)).toEqual(['old', 'first'])
})

it('releases obsolete prepared sessions without draining the live project documents', async () => {
  let current: string | null = 'live'
  const beforeReleaseCurrent = vi.fn(async (_current: string | null, _next: string | null) => {})
  const release = vi.fn(async (_project: string) => {})
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release,
    beforeReleaseCurrent
  })
  const obsolete = owner.begin()
  const latest = owner.begin()
  expect(await latest('latest')).toBe(true)
  beforeReleaseCurrent.mockClear()
  expect(await obsolete('obsolete')).toBe(false)
  expect(current).toBe('latest')
  expect(beforeReleaseCurrent).not.toHaveBeenCalled()
  expect(release).toHaveBeenLastCalledWith('obsolete')
})

it('still closes the session and candidate after a resource drain fails, then permits retry', async () => {
  let current: string | null = 'old'
  const beforeReleaseCurrent = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error('document drain failed'))
  const release = vi.fn(async (_project: string) => {})
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release,
    beforeReleaseCurrent
  })
  await expect(owner.begin()('candidate')).rejects.toThrow('Could not close project')
  expect(current).toBeNull()
  expect(release.mock.calls.map(([project]) => project)).toEqual(['old', 'candidate'])
  expect(await owner.begin()('retry')).toBe(true)
  expect(current).toBe('retry')
})

it('preserves authored-project resources for a mode reopen but drains them for a superseding foreign project', async () => {
  type Project = { id: string; fs: object; mode: string }
  const fs = {}
  const original = { id: 'same', fs, mode: 'debug' }
  const mode = { ...original, mode: 'production' }
  const foreign = { id: 'foreign', fs: {}, mode: 'debug' }
  let current: Project | null = original
  let documentOwner: Project | null = original
  const drain = vi.fn(async () => {})
  let releaseOriginal!: () => void
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    async release(project) {
      if (project === original)
        await new Promise<void>(resolve => {
          releaseOriginal = resolve
        })
    },
    async beforeReleaseCurrent(_current, next) {
      if (documentOwner && (!next || documentOwner.id !== next.id || documentOwner.fs !== next.fs))
        await drain()
      documentOwner = next
    }
  })
  const changingMode = owner.begin()(mode)
  await vi.waitFor(() => expect(releaseOriginal).toBeDefined())
  expect(drain).not.toHaveBeenCalled()
  const changingProject = owner.begin()(foreign)
  releaseOriginal()
  expect(await changingMode).toBe(false)
  expect(await changingProject).toBe(true)
  expect(drain).toHaveBeenCalledOnce()
  expect(documentOwner).toBe(foreign)
  await owner.close()
  expect(drain).toHaveBeenCalledTimes(2)
})

it.each([true, false])(
  'asks about the current project once the next one is ready (answer: %s)',
  async answer => {
    let current: string | null = 'old'
    const asked = Promise.withResolvers<boolean>()
    const confirmReplace = vi.fn((_next: string) => asked.promise)
    const release = vi.fn(async (_project: string) => {})
    const owner = createProjectSelection({
      current: () => current,
      publish: p => {
        current = p
      },
      release,
      confirmReplace
    })
    const opening = owner.begin()('next')
    expect(confirmReplace).toHaveBeenCalledExactlyOnceWith('next')
    expect(current).toBe('old')
    asked.resolve(answer)
    expect(await opening).toBe(answer)
    expect(current).toBe(answer ? 'next' : 'old')
    expect(release.mock.calls).toEqual([[answer ? 'old' : 'next']])
  }
)

it('releases a project that is superseded while it asks, or that cannot ask', async () => {
  let current: string | null = 'old'
  const asked = Promise.withResolvers<boolean>()
  const release = vi.fn(async (_project: string) => {})
  const confirmReplace = vi.fn(async (next: string) => {
    if (next === 'b') throw new Error('cannot ask')
    return next === 'a' ? asked.promise : true
  })
  const owner = createProjectSelection({
    current: () => current,
    publish: p => {
      current = p
    },
    release,
    confirmReplace
  })
  const a = owner.begin()('a')
  await expect(owner.begin()('b')).rejects.toThrow('cannot ask')
  asked.resolve(true)
  expect(await a).toBe(false)
  expect(current).toBe('old')
  expect(release.mock.calls).toEqual([['b'], ['a']])
})
