import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { openDocumentationUrl } from './externalLinks'
const native = vi.hoisted(() => ({ enabled: false, open: vi.fn(async () => {}) }))
vi.mock('./runtimeKind', () => ({
  detectRuntimeKind: () => (native.enabled ? 'tauri' : 'browser')
}))
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: native.open }))
afterEach(() => {
  native.enabled = false
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
describe('documentation link dispatch', () => {
  it('opens an isolated browser tab', async () => {
    const open = vi.fn()
    vi.stubGlobal('window', { open })
    await openDocumentationUrl('https://bedrock.dev/')
    expect(open).toHaveBeenCalledExactlyOnceWith(
      'https://bedrock.dev/',
      '_blank',
      'noopener,noreferrer'
    )
  })
  it('uses the native external opener', async () => {
    native.enabled = true
    await openDocumentationUrl('https://wiki.bedrock.dev/')
    expect(native.open).toHaveBeenCalledExactlyOnceWith('https://wiki.bedrock.dev/')
  })
  it('rejects executable and non-HTTPS destinations', async () => {
    await expect(openDocumentationUrl('javascript:alert(1)')).rejects.toThrow('HTTPS')
    expect(native.open).not.toHaveBeenCalled()
  })
})
