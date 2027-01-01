// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mountOwner } from '../../test/owner'
import { useWindowChrome } from './useWindowChrome'

afterEach(() => vi.unstubAllGlobals())

it('follows the title bar of an installed app when the window becomes narrow and wide again', async () => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  const overlay = Object.assign(new EventTarget(), {
    visible: true,
    getTitlebarAreaRect: () => new DOMRect(80, 0, 900, 36)
  })
  vi.stubGlobal('navigator', { platform: 'MacIntel', windowControlsOverlay: overlay })
  let chrome!: ReturnType<typeof useWindowChrome>
  const app = mountOwner(() => {
    chrome = useWindowChrome()
  })
  const resize = async (isNarrow: boolean) => {
    query.matches = isNarrow
    query.dispatchEvent(new Event('change'))
    await flushPromises()
  }
  try {
    await flushPromises()
    expect(chrome.style()).toHaveProperty('--titlebar-area-width', '900px')
    await resize(true)
    expect(chrome.style()).not.toHaveProperty('--titlebar-area-width')
    await resize(false)
    expect(chrome.style()).toHaveProperty('--titlebar-area-width', '900px')
  } finally {
    app.unmount()
  }
})
