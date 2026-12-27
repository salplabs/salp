import { expect, it, vi } from 'vite-plus/test'
import { acquireBrowserProjectRoot } from './browserProjectRoots'

it('shares cloned handles under one page-assigned path until the final release', async () => {
  const mod = { dispatch: vi.fn(), registerProjectRoot: vi.fn(), unregisterProjectRoot: vi.fn() }
  // Each postMessage structured-clones the handle; the path identifies it.
  const a = await acquireBrowserProjectRoot(mod, {} as FileSystemDirectoryHandle, 'browser-root-1')
  const b = await acquireBrowserProjectRoot(mod, {} as FileSystemDirectoryHandle, 'browser-root-1')
  expect(a.rootPath).toBe('browser-root-1')
  expect(mod.registerProjectRoot).toHaveBeenCalledOnce()
  a.release()
  expect(mod.unregisterProjectRoot).not.toHaveBeenCalled()
  b.release()
  b.release()
  expect(mod.unregisterProjectRoot).toHaveBeenCalledExactlyOnceWith('browser-root-1')
})

it('does not retain transient registrations after repeated operations', async () => {
  const mod = { dispatch: vi.fn(), registerProjectRoot: vi.fn(), unregisterProjectRoot: vi.fn() }
  for (let index = 0; index < 100; index++) {
    const lease = await acquireBrowserProjectRoot(
      mod,
      {} as FileSystemDirectoryHandle,
      'browser-root-1'
    )
    lease.release()
  }
  expect(mod.registerProjectRoot).toHaveBeenCalledTimes(100)
  expect(mod.unregisterProjectRoot).toHaveBeenCalledTimes(100)
})

it('keeps distinct roots registered independently', async () => {
  const mod = { dispatch: vi.fn(), registerProjectRoot: vi.fn(), unregisterProjectRoot: vi.fn() }
  const first = await acquireBrowserProjectRoot(
    mod,
    {} as FileSystemDirectoryHandle,
    'browser-root-1'
  )
  const second = await acquireBrowserProjectRoot(
    mod,
    {} as FileSystemDirectoryHandle,
    'browser-root-2'
  )
  first.release()
  expect(mod.unregisterProjectRoot).toHaveBeenCalledExactlyOnceWith('browser-root-1')
  second.release()
  expect(mod.unregisterProjectRoot).toHaveBeenLastCalledWith('browser-root-2')
})
