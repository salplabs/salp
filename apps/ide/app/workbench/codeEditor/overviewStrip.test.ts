// @vitest-environment jsdom
import type { EditorView } from '@salplabs/pegea'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetPreference, updatePreference } from '~/utils/idePreferences'
import { OverviewStrip } from './overviewStrip'

const remove = vi.fn()
const overview = vi.fn((_map?: unknown) => () => remove)
vi.mock('@salplabs/pegea/extensions/overview', () => ({
  overview: (map?: unknown) => overview(map)
}))
vi.mock('@salplabs/pegea/extensions/minimap', () => ({ minimap: () => {} }))

let resizeTo: (width: number) => void
const readWidth = vi.fn(() => 1000)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(report: (entries: unknown[]) => void) {
        resizeTo = width => report([{ contentRect: { width } }])
      }
      observe() {}
      disconnect() {}
    }
  )
})
afterEach(() => {
  resetPreference('editorMinimap')
  vi.unstubAllGlobals()
})

function open() {
  const host = document.createElement('div')
  Object.defineProperty(host, 'clientWidth', { get: readWidth })
  const strip = new OverviewStrip(host)
  strip.show({} as EditorView)
  return { strip, reserved: () => host.style.getPropertyValue('--salp-code-width') }
}
const settled = () => vi.dynamicImportSettled()

it('reads the width of the page once, and follows what the observer reports', async () => {
  const { strip, reserved } = open()
  await settled()
  expect(overview.mock.calls).toEqual([[expect.objectContaining({ minimap: expect.anything() })]])
  expect(reserved()).toBe('calc(100% - 89px)')
  resizeTo(900)
  // A tab that is hidden has no width.
  resizeTo(0)
  await settled()
  expect(overview).toHaveBeenCalledOnce()
  expect(remove).not.toHaveBeenCalled()

  resizeTo(600)
  await settled()
  expect(remove).toHaveBeenCalledOnce()
  expect(overview.mock.lastCall).toEqual([undefined])
  expect(reserved()).toBe('calc(100% - 9px)')
  resizeTo(400)
  expect(remove).toHaveBeenCalledTimes(2)
  expect(reserved()).toBe('')
  expect(readWidth).toHaveBeenCalledOnce()
  strip.dispose()
})

it('follows the settings, and leaves nothing behind', async () => {
  const { strip, reserved } = open()
  updatePreference('editorMinimap', false)
  await settled()
  expect(overview.mock.calls).toEqual([[undefined]])
  strip.dispose()
  expect(remove).toHaveBeenCalledOnce()
  expect(reserved()).toBe('')
  updatePreference('editorMinimap', true)
  await settled()
  expect(overview).toHaveBeenCalledOnce()
})
