import { expect, it, vi } from 'vite-plus/test'
import { withBrowserExportLedger } from './browserExportLedger'
import type { ExportAllocation } from '@salplabs/protocol'
function environment() {
  let state: string | null = null,
    pending = Promise.resolve()
  const storage = {
    getItem: vi.fn(() => state),
    setItem: vi.fn((_key: string, value: string) => {
      state = value
    })
  }
  const locks = {
    request: vi.fn((_name, _options, work) => {
      const next = pending.then(() => work())
      pending = next.catch(() => {})
      return next
    })
  } as unknown as LockManager
  return { storage, locks }
}
const allocation = (sequence: number) =>
  ({
    sequence,
    identity: { channel: 'local-authority', version: [1, 0, sequence] }
  }) as ExportAllocation
it('serializes simultaneous origin exports, persists before publication and retains a reopened high-water record', async () => {
  const env = environment(),
    seen: Array<string | undefined> = []
  const work = async (state: string | undefined) => {
    seen.push(state)
    const sequence = Number(state ?? 0) + 1
    await Promise.resolve()
    return { value: sequence, ledger: String(sequence), allocation: allocation(sequence) }
  }
  const [a, b] = await Promise.all([
    withBrowserExportLedger(work, env),
    withBrowserExportLedger(work, env)
  ])
  expect([a.value, b.value]).toEqual([1, 2])
  expect(seen).toEqual([undefined, '1'])
  expect(env.storage.getItem()).toBe('2')
  expect((await withBrowserExportLedger(work, env)).value).toBe(3)
})
it('does not release bytes on quota failure or incomplete host metadata', async () => {
  const env = environment()
  env.storage.setItem.mockImplementationOnce(() => {
    throw new Error('quota')
  })
  await expect(
    withBrowserExportLedger(
      async () => ({ value: 'bytes', ledger: '1', allocation: allocation(1) }),
      env
    )
  ).rejects.toThrow('quota')
  expect(env.storage.getItem()).toBeNull()
  await expect(withBrowserExportLedger(async () => ({ value: 'bytes' }), env)).rejects.toThrow(
    'complete allocation evidence'
  )
  expect(env.storage.getItem()).toBeNull()
})
it('persists what a release adds to the history, if anything', async () => {
  const env = environment()
  const result = await withBrowserExportLedger(
    async () => ({ value: 'bytes', released: true }),
    env
  )
  expect(result.value).toBe('bytes')
  expect(env.storage.setItem).not.toHaveBeenCalled()
  await withBrowserExportLedger(async () => ({ value: 'bytes', released: true, ledger: '1' }), env)
  expect(env.storage.getItem()).toBe('1')
})
it('keeps durable state when a build fails and refuses unavailable serialization', async () => {
  const env = environment()
  env.storage.setItem('key', '8')
  await expect(
    withBrowserExportLedger(async () => {
      throw new Error('build failed')
    }, env)
  ).rejects.toThrow('build failed')
  expect(env.storage.getItem()).toBe('8')
  await expect(
    withBrowserExportLedger(async () => ({ value: '' }), {
      storage: env.storage,
      locks: undefined as never
    })
  ).rejects.toThrow('Web Locks')
})
