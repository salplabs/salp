// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const preboot = vi.hoisted(() => vi.fn())
const followDataServer = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/ide-runtime/browser/hub', () => ({
  sniffRuntimeKind: () => ('__TAURI_INTERNALS__' in window ? 'tauri' : 'web'),
  prebootLastWebProject: preboot,
  dataServerFromQuery: (search: string) => new URLSearchParams(search).get('data') ?? undefined,
  followDataServer
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
  localStorage.clear()
})

it('warms the saved project in a browser dev session', async () => {
  localStorage.setItem('salp-last-workspace-id', 'remembered')
  const host = await import('#host/startup')
  expect(host.kind).toBe('web')
  host.startHost()
  expect(preboot).toHaveBeenCalledWith('remembered')
})

it('follows salp data dev before a worker starts, only when the address names it', async () => {
  localStorage.setItem('salp-last-workspace-id', 'remembered')
  const host = await import('#host/startup')
  host.startHost()
  expect(followDataServer).not.toHaveBeenCalled()
  history.replaceState(null, '', '/?data=http://127.0.0.1:19152')
  host.startHost()
  history.replaceState(null, '', '/')
  expect(followDataServer).toHaveBeenCalledWith('http://127.0.0.1:19152', expect.any(Function))
  expect(followDataServer.mock.invocationCallOrder[0]).toBeLessThan(
    preboot.mock.invocationCallOrder[1]!
  )
})

it('avoids browser preboot in a desktop dev session', async () => {
  localStorage.setItem('salp-last-workspace-id', 'remembered')
  const invoke = vi.fn().mockResolvedValue(null)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  const host = await import('#host/startup')
  expect(host.kind).toBe('tauri')
  host.startHost()
  expect(preboot).not.toHaveBeenCalled()
  expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual([
    'take_startup_snapshot',
    { savedId: 'remembered' }
  ])
})

it('marks only a snapshot the desktop delivered and the app decoded', async () => {
  const { encodeFrame } = await import('@salplabs/protocol')
  const marks = await import('~/shared/startupMarks')
  const mark = vi.spyOn(marks, 'markStartup').mockImplementation(() => {})
  const invoke = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([1, 2])
    .mockResolvedValueOnce(encodeFrame({ catalog: {}, selected: null }))
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  vi.stubGlobal('__SALP_STARTUP_PROBE__', true)
  vi.stubGlobal('__salpReportStartupMark', undefined)
  const host = await import('./desktop/startup')
  for (const count of [0, 0, 1]) {
    host.startHost()
    await vi.dynamicImportSettled()
    expect(mark).toHaveBeenCalledTimes(count)
  }
  expect(mark).toHaveBeenCalledWith(marks.STARTUP_MARKS.snapshotReceived)
  mark.mockRestore()
})
