import { afterEach } from 'vite-plus/test'
import { cleanup } from '@solidjs/testing-library'

declare global {
  var __UI_SDK_STRICT__: boolean | undefined
}
// ui-sdk development warnings fail the test.
globalThis.__UI_SDK_STRICT__ = true

afterEach(cleanup)
if (!window.matchMedia)
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false
  })
if (!globalThis.ResizeObserver)
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
// ui-sdk popups use the top layer, animations and visibility checks jsdom lacks or only partly has.
HTMLElement.prototype.showPopover = function () {}
HTMLElement.prototype.hidePopover = function () {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = function () {}
Element.prototype.checkVisibility = () => true
Element.prototype.getClientRects = () => [] as unknown as DOMRectList
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(
  Object.assign(document.createElement('style'), {
    textContent: '[popover] { display: block !important }'
  })
)

window.scrollTo = () => {}
window.scrollBy = () => {}
// jsdom has no canvas. It returns null as well, but writes an error each time.
HTMLCanvasElement.prototype.getContext = () => null
