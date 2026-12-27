import { describe, expect, it } from 'vite-plus/test'
import { hubCapabilities } from './hostCapabilities'

describe('hubCapabilities', () => {
  it('exposes web-oriented capabilities outside Tauri', () => {
    const caps = hubCapabilities()
    expect(caps.runtime).toBe('web')
    expect(caps.canUseNative).toBe(false)
    expect(typeof caps.canOpenFolder).toBe('boolean')
    expect(typeof caps.canCreateOpfs).toBe('boolean')
    expect(typeof caps.canLinkLibrary).toBe('boolean')
  })
})

describe('catalog permission mapping', () => {
  it('normalizes PermissionState values', async () => {
    const { permissionFromState } = await import('./permissions')
    expect(permissionFromState('granted')).toBe('granted')
    expect(permissionFromState('denied')).toBe('denied')
    expect(permissionFromState('prompt')).toBe('prompt')
    expect(permissionFromState('' as PermissionState)).toBe('unknown')
  })
})

describe('loadScaffoldCatalog', () => {
  it('asks the native service on desktop instead of the web build WASM', async () => {
    const { vi } = await import('vite-plus/test')
    const catalog = { targetVersions: ['1.21.0'] }
    const tauri = vi.fn(async () => catalog)
    const web = vi.fn(async () => {
      throw new Error('desktop bundles strip the build WASM')
    })
    vi.doMock('./tauriAdapter', () => ({ loadScaffoldCatalog: tauri }))
    vi.doMock('./webAdapter', () => ({ loadScaffoldCatalog: web }))
    const { installRuntimeKind, resetRuntimeKindForTests } = await import('./runtimeKind')
    installRuntimeKind('tauri')
    try {
      const { loadScaffoldCatalog } = await import('./browserHub')
      await expect(loadScaffoldCatalog()).resolves.toBe(catalog)
      expect(tauri).toHaveBeenCalledOnce()
      expect(web).not.toHaveBeenCalled()
    } finally {
      resetRuntimeKindForTests()
      vi.doUnmock('./tauriAdapter')
      vi.doUnmock('./webAdapter')
    }
  })
})
