// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const preboot = vi.hoisted(() => vi.fn())
vi.mock('@salpland/ide-runtime/browser/hub', () => ({
  sniffRuntimeKind: () => ('__TAURI_INTERNALS__' in window ? 'tauri' : 'web'),
  prebootLastWebProject: preboot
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
