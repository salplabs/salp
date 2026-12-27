// @vitest-environment jsdom
import { encodeFrame } from '@salpland/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const revision = 'a'.repeat(32)
const header = [1, ...new TextEncoder().encode(revision)]

function launchJournal(projectKey: string, record: number[] | null): Uint8Array {
  return encodeFrame({
    catalog: { recent: [], libraries: [], favorites: [] },
    selected: {
      id: 'saved',
      path: projectKey.slice(7),
      recovery: new Uint8Array(record ? [...header, ...record] : [0])
    }
  })
}

const invoke = vi.fn()
beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
})
afterEach(() => vi.unstubAllGlobals())

it('serves the launch journal to the first read of its project, then reads the shell', async () => {
  const { prebootNativeWorkspace, takeStartupCatalog } = await import('./nativeStartup')
  const { readNativeWorkspaceRecovery } = await import('./nativeRecovery')
  invoke.mockImplementation(async (command: string) =>
    command === 'take_startup_snapshot'
      ? launchJournal('native:/projects/jürgen', [7, 8])
      : new Uint8Array([...header, 9])
  )
  prebootNativeWorkspace('saved')
  expect(await takeStartupCatalog()).toEqual({
    recent: [],
    libraries: [],
    favorites: [],
    selected: { id: 'saved', path: '/projects/jürgen' }
  })
  expect(takeStartupCatalog()).toBeUndefined()
  expect([...(await readNativeWorkspaceRecovery('native:/projects/jürgen'))!.frame]).toEqual([7, 8])
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual(['take_startup_snapshot', { savedId: 'saved' }])
  // The launch copy is used once; later reads ask the shell.
  expect([...(await readNativeWorkspaceRecovery('native:/projects/jürgen'))!.frame]).toEqual([9])
})

it('reads the shell for another project, an absent journal or a write since launch', async () => {
  const { prebootNativeWorkspace } = await import('./nativeStartup')
  const { readNativeWorkspaceRecovery, writeNativeWorkspaceRecovery } =
    await import('./nativeRecovery')
  invoke.mockImplementation(async (command: string) =>
    command === 'take_startup_snapshot'
      ? launchJournal('native:/a', null)
      : command === 'read_workspace_recovery'
        ? new Uint8Array([0])
        : null
  )
  prebootNativeWorkspace('saved')
  // The launch journal of `/a` says it has none.
  expect(await readNativeWorkspaceRecovery('native:/a')).toBeUndefined()

  prebootNativeWorkspace('saved')
  expect(await readNativeWorkspaceRecovery('native:/b')).toBeUndefined()
  expect(invoke).toHaveBeenCalledWith(
    'read_workspace_recovery',
    { projectKey: 'native:/b' },
    undefined
  )

  prebootNativeWorkspace('saved')
  await writeNativeWorkspaceRecovery('native:/a', new Uint8Array([1]), revision)
  expect(invoke).toHaveBeenCalledWith('write_workspace_recovery', new Uint8Array([1]), {
    headers: { 'salp-project-key': 'native%3A%2Fa', 'salp-revision': revision }
  })
  invoke.mockClear()
  await readNativeWorkspaceRecovery('native:/a')
  expect(invoke).toHaveBeenCalledWith(
    'read_workspace_recovery',
    { projectKey: 'native:/a' },
    undefined
  )
})

it('does not interpret a malformed response as a missing journal', async () => {
  const { readNativeWorkspaceRecovery } = await import('./nativeRecovery')
  invoke.mockResolvedValue(new Uint8Array([1, 2]))
  await expect(readNativeWorkspaceRecovery('native:/a')).rejects.toThrow('Invalid recovery journal')
})

it('binds a writer claim to the read revision and releases by token', async () => {
  const { lockRecoveryWriter } = await import('./nativeRecovery')
  invoke.mockResolvedValueOnce('lease')
  const release = await lockRecoveryWriter('writer', ['native:/test', revision])
  expect(invoke).toHaveBeenCalledWith(
    'lock_recovery_writer',
    { writerId: 'writer', journal: ['native:/test', revision] },
    undefined
  )
  await release!()
  expect(invoke).toHaveBeenCalledWith('unlock_recovery_writer', { token: 'lease' }, undefined)
})

it('falls back to fresh reads after a failed or malformed snapshot', async () => {
  const { prebootNativeWorkspace, takeStartupCatalog } = await import('./nativeStartup')
  const { readNativeWorkspaceRecovery } = await import('./nativeRecovery')
  invoke
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([0])
    .mockResolvedValueOnce([1, 2])
    .mockResolvedValueOnce([0])
  for (let attempt = 0; attempt < 2; attempt++) {
    prebootNativeWorkspace('saved')
    expect(await takeStartupCatalog()).toBeNull()
    expect(await readNativeWorkspaceRecovery('native:/demo')).toBeUndefined()
    expect(invoke).toHaveBeenLastCalledWith(
      'read_workspace_recovery',
      { projectKey: 'native:/demo' },
      undefined
    )
  }
})
