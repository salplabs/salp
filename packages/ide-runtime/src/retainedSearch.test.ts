import { expect, it, vi } from 'vite-plus/test'
import { retainSearchSession } from './retainedSearch'

it('opens once for concurrent queries and closes once', async () => {
  const open = vi.fn(async () => 'session')
  const close = vi.fn(async () => {})
  const owner = retainSearchSession(open, close)
  await expect(Promise.all([owner.get(), owner.get()])).resolves.toEqual(['session', 'session'])
  expect(open).toHaveBeenCalledOnce()
  await Promise.all([owner.dispose(), owner.dispose()])
  expect(close).toHaveBeenCalledExactlyOnceWith('session')
  await expect(owner.get()).rejects.toMatchObject({ code: 'closed' })
})

it('disposes a late open without publishing the stale handle', async () => {
  let finish!: (id: string) => void
  const close = vi.fn(async () => {})
  const owner = retainSearchSession(
    () =>
      new Promise<string>(resolve => {
        finish = resolve
      }),
    close
  )
  const getting = owner.get()
  const rejected = expect(getting).rejects.toMatchObject({ code: 'closed' })
  const disposal = owner.dispose()
  finish('late')
  await rejected
  await disposal
  expect(close).toHaveBeenCalledExactlyOnceWith('late')
})

it('permits retry after open fails and does not initialize unused owners', async () => {
  const open = vi.fn().mockRejectedValueOnce(new Error('open failed')).mockResolvedValue('retry')
  const close = vi.fn(async () => {})
  const owner = retainSearchSession(open, close)
  await expect(owner.get()).rejects.toThrow('open failed')
  await expect(owner.get()).resolves.toBe('retry')
  await owner.dispose()
  const unused = retainSearchSession(open, close)
  await unused.dispose()
  expect(open).toHaveBeenCalledTimes(2)
})
