import { flush } from 'solid-js'
import { afterEach, beforeEach, vi } from 'vite-plus/test'

export function mockMorphLayout(animate: { mockClear(): void }) {
  const layout = {
    panelHeight: 180,
    observerCallback: undefined as ResizeObserverCallback | undefined,
    observe: vi.fn(),
    disconnect: vi.fn()
  }
  beforeEach(() => {
    vi.useFakeTimers()
    animate.mockClear()
    layout.panelHeight = 180
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          layout.observerCallback = callback
        }
        observe = layout.observe
        unobserve = vi.fn()
        disconnect = layout.disconnect
      }
    )
    Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const width = this.hasAttribute('data-morph-panel')
        ? 318
        : this.hasAttribute('data-morph-companion')
          ? 192
          : 208
      const height = this.hasAttribute('data-morph-panel') ? layout.panelHeight : 40
      return {
        x: 40,
        y: 50,
        top: 50,
        left: 40,
        right: 40 + width,
        bottom: 50 + height,
        width,
        height,
        toJSON() {}
      }
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.hasAttribute('data-morph-panel')
        ? layout.panelHeight
        : this.hasAttribute('data-morph-header')
          ? 40
          : 32
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(160)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (Element.prototype as Partial<Element>).animate
  })

  return layout
}

export const settle = async () => {
  flush()
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}
export const advance = async (duration: number) => {
  await vi.advanceTimersByTimeAsync(duration)
  await settle()
}
