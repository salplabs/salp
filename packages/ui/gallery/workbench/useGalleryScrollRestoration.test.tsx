import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { useGalleryScrollRestoration } from './useGalleryScrollRestoration'

const KEY = 'salp-component-workbench-scroll:v1:/'
let y = 0
let height = 9000
let fonts: Promise<unknown>
let sequence = 0
const frames = new Map<number, FrameRequestCallback>()
const restoreProperties: (() => void)[] = []
function property(object: object, name: string, value: PropertyDescriptor) {
  const before = Object.getOwnPropertyDescriptor(object, name)
  Object.defineProperty(object, name, { configurable: true, ...value })
  restoreProperties.push(() => {
    if (before) Object.defineProperty(object, name, before)
    else Reflect.deleteProperty(object, name)
  })
}
function frame() {
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback(0)
}
async function mount() {
  function Owner() {
    useGalleryScrollRestoration()
    return <input aria-label="Gallery control" />
  }
  const view = render(() => <Owner />)
  flush()
  await Promise.resolve()
  return view
}
const saved = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null')
beforeEach(() => {
  window.sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  y = 0
  height = 9000
  sequence = 0
  frames.clear()
  fonts = Promise.resolve()
  property(window, 'scrollX', { get: () => 0 })
  property(window, 'scrollY', { get: () => y })
  property(document.documentElement, 'scrollHeight', { get: () => height })
  property(document.documentElement, 'clientHeight', { get: () => 1000 })
  property(document.documentElement, 'scrollWidth', { get: () => 1000 })
  property(document.documentElement, 'clientWidth', { get: () => 1000 })
  property(document, 'fonts', { get: () => ({ ready: fonts }) })
  property(window, 'requestAnimationFrame', {
    value: (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback)
      return sequence
    }
  })
  property(window, 'cancelAnimationFrame', { value: (id: number) => frames.delete(id) })
  vi.spyOn(window, 'scrollTo').mockImplementation((options: ScrollToOptions | number) => {
    if (typeof options === 'object') y = options.top ?? 0
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const restore of restoreProperties.splice(0).reverse()) restore()
  frames.clear()
})

it('preserves the checkpoint through startup zero and restores once after fonts and layout settle', async () => {
  window.sessionStorage.setItem(KEY, JSON.stringify({ x: 0, y: 5260 }))
  let ready!: () => void
  fonts = new Promise<void>(resolve => {
    ready = resolve
  })
  const view = await mount()
  window.dispatchEvent(new Event('scroll'))
  frame()
  expect(saved().y).toBe(5260)
  expect(window.scrollTo).not.toHaveBeenCalled()
  ready()
  await Promise.resolve()
  frame()
  expect(window.scrollTo).not.toHaveBeenCalled()
  frame()
  expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith({
    left: 0,
    top: 5260,
    behavior: 'instant'
  })
  y = 4300
  window.dispatchEvent(new Event('scroll'))
  frame()
  expect(saved().y).toBe(4300)
  y = 4400
  window.dispatchEvent(new Event('pagehide'))
  expect(saved().y).toBe(4400)
  view.unmount()
  expect(frames.size).toBe(0)
})

it('cancels pending restoration on user intent and checkpoints the newly chosen position', async () => {
  window.sessionStorage.setItem(KEY, JSON.stringify({ x: 0, y: 5260 }))
  let ready!: () => void
  fonts = new Promise<void>(resolve => {
    ready = resolve
  })
  const view = await mount()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  y = 300
  window.dispatchEvent(new Event('scroll'))
  frame()
  ready()
  await Promise.resolve()
  frame()
  expect(window.scrollTo).not.toHaveBeenCalled()
  expect(saved().y).toBe(300)
  view.unmount()
})

it('waits for enough document height instead of clamping an asynchronously mounted gallery to zero', async () => {
  height = 1500
  window.sessionStorage.setItem(KEY, JSON.stringify({ x: 0, y: 5260 }))
  const view = await mount()
  for (let index = 0; index < 4; index++) frame()
  expect(window.scrollTo).not.toHaveBeenCalled()
  expect(saved().y).toBe(5260)
  height = 9000
  frame()
  expect(y).toBe(5260)
  expect(frames.size).toBe(0)
  view.unmount()
})

it.each(['corrupt', 'denied'])('remains usable with %s optional session storage', async state => {
  window.sessionStorage.setItem(KEY, '{"x":null,"y":"invalid"}')
  if (state === 'denied') {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError')
    })
  }
  const view = await mount()
  frame()
  expect(window.scrollTo).not.toHaveBeenCalled()
  y = 120
  window.dispatchEvent(new Event('scroll'))
  frame()
  expect(y).toBe(120)
  view.unmount()
})

it('restores its checkpoint after a remount and keeps other gallery URL scopes independent', async () => {
  window.sessionStorage.setItem(KEY, JSON.stringify({ x: 0, y: 5260 }))
  let view = await mount()
  frame()
  frame()
  y = 3210
  window.dispatchEvent(new Event('scroll'))
  frame()
  view.unmount()
  y = 0
  window.history.replaceState(null, '', '/&scope=other')
  vi.mocked(window.scrollTo).mockClear()
  view = await mount()
  frame()
  expect(window.scrollTo).not.toHaveBeenCalled()
  expect(saved().y).toBe(3210)
  view.unmount()
  window.history.replaceState(null, '', '/')
  view = await mount()
  frame()
  frame()
  expect(y).toBe(3210)
  view.unmount()
})

it('releases pending frames and listeners without replacing the stored position during disposal', async () => {
  window.sessionStorage.setItem(KEY, JSON.stringify({ x: 0, y: 5260 }))
  let ready!: () => void
  fonts = new Promise<void>(resolve => {
    ready = resolve
  })
  const view = await mount()
  view.unmount()
  ready()
  await Promise.resolve()
  window.dispatchEvent(new Event('scroll'))
  window.dispatchEvent(new Event('pagehide'))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))
  frame()
  expect(frames.size).toBe(0)
  expect(window.scrollTo).not.toHaveBeenCalled()
  expect(saved().y).toBe(5260)
})
