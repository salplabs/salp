import { mockLocalStorage } from '../test/localStorage'
import { render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { createSidebarSections, type SidebarSectionsContext } from './sidebar-sections'

function pointer(target: EventTarget, type: string, clientY = 0, pointerId = 1, button = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY, button })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  target.dispatchEvent(event)
  flush()
}
function fixture() {
  let model!: SidebarSectionsContext
  let setKey!: (value: string) => unknown
  let first!: HTMLDivElement
  let second!: HTMLDivElement
  let third!: HTMLDivElement
  let handle!: HTMLDivElement
  const view = render(() => {
    const [key, changeKey] = createSignal('explorer-test')
    setKey = changeKey
    model = createSidebarSections(key)
    return (
      <div>
        <div
          ref={element => {
            first = element
          }}
        />
        <div
          ref={element => {
            second = element
          }}
        >
          <div
            ref={element => {
              handle = element
            }}
            onPointerDown={event => model.startResize('second', event)}
          />
        </div>
        <div
          ref={element => {
            third = element
          }}
        />
      </div>
    )
  })
  flush()
  vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
  vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 100, 200))
  vi.spyOn(third, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 300, 100, 80))
  Object.assign(handle, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture: vi.fn()
  })
  const unregister = [
    model.register({ id: 'first', element: () => first, fit: () => false }),
    model.register({ id: 'second', element: () => second, fit: () => false }),
    model.register({ id: 'third', element: () => third, fit: () => false })
  ]
  flush()
  return { ...view, model, setKey, first, second, third, handle, unregister }
}

beforeEach(mockLocalStorage)
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.style.cursor = ''
})

describe('shared sidebar section sizing', () => {
  it('clamps adjacent panes to their minimum while preserving the other sibling weights', () => {
    const view = fixture()
    expect(view.model.canResize('first', true)).toBe(false)
    expect(view.model.canResize('second', true)).toBe(true)
    view.model.resizeBy('second', -500)
    flush()
    expect(view.model.weight('first')).toBe(88)
    expect(view.model.weight('second')).toBe(212)
    expect(view.model.weight('third')).toBe(80)
    expect(view.model.isOpen('first', true)).toBe(true)
    view.model.resizeBy('second', 500)
    flush()
    expect(view.model.weight('first')).toBe(212)
    expect(view.model.weight('second')).toBe(88)
    expect(view.model.isOpen('second', true)).toBe(true)
    view.model.resizeBy('second', Number.NaN)
    flush()
    expect(view.model.weight('first')).toBe(212)
    view.model.setOpen('first', false)
    flush()
    expect(view.model.canResize('second', true)).toBe(false)
  })

  it('snaps a dragged pane closed past half its minimum and reopens it while the drag lasts', () => {
    const view = fixture()
    pointer(view.handle, 'pointerdown', 100, 3)
    pointer(view.handle, 'pointermove', 50, 3)
    expect(view.model.isOpen('first', true)).toBe(true)
    expect(view.model.weight('first')).toBe(88)
    pointer(view.handle, 'pointermove', 40, 3)
    expect(view.model.isOpen('first', true)).toBe(false)
    expect(view.model.weight('second')).toBe(264)
    expect(view.model.weight('first')).toBe(88)
    expect(view.model.canResize('second', true)).toBe(true)
    pointer(view.handle, 'pointermove', 100, 3)
    expect(view.model.isOpen('first', true)).toBe(true)
    expect(view.model.weight('first')).toBe(100)
    pointer(view.handle, 'pointermove', 270, 3)
    expect(view.model.isOpen('first', true)).toBe(true)
    expect(view.model.isOpen('second', true)).toBe(false)
    expect(view.model.weight('first')).toBe(264)
    expect(view.model.canResize('second', true)).toBe(true)
    pointer(view.handle, 'pointerup', 270, 3)
    expect(view.model.canResize('second', true)).toBe(false)
  })

  it('reopens a pane at no less than its minimum by shrinking its open siblings', () => {
    localStorage.setItem('salp.sidebar.explorer-test.open', JSON.stringify({ first: false }))
    localStorage.setItem('salp.sidebar.explorer-test.weights', JSON.stringify({ first: 20 }))
    const view = fixture()
    view.model.setOpen('first', true)
    flush()
    expect(view.model.isOpen('first', true)).toBe(true)
    expect(view.model.weight('first')).toBe(88)
    expect(view.model.weight('second') + view.model.weight('third')).toBeCloseTo(228)
    // Only space above a sibling's minimum is taken; the 80px pane keeps its height.
    expect(view.model.weight('second')).toBeCloseTo(148)
    expect(view.model.weight('third')).toBeCloseTo(80)
  })

  it('reopens a pane without a stored weight at its minimum next to pixel-weighted siblings', () => {
    localStorage.setItem('salp.sidebar.explorer-test.open', JSON.stringify({ first: false }))
    localStorage.setItem(
      'salp.sidebar.explorer-test.weights',
      JSON.stringify({ second: 200, third: 80 })
    )
    const view = fixture()
    view.model.setOpen('first', true)
    flush()
    expect(view.model.weight('first')).toBe(88)
  })

  it('tracks the admitted pointer and releases capture, styles and handlers when capture is lost', () => {
    const view = fixture()
    document.body.style.cursor = 'text'
    pointer(view.handle, 'pointerdown', 100, 7)
    expect(view.handle.dataset.resizing).toBe('')
    expect(document.body.style.cursor).toBe('row-resize')
    pointer(view.handle, 'pointermove', 200, 8)
    expect(view.model.weight('first')).toBe(1)
    pointer(view.handle, 'pointermove', 140, 7)
    expect(view.model.weight('first')).toBe(140)
    expect(view.model.weight('second')).toBe(160)
    pointer(view.handle, 'lostpointercapture', 0, 8)
    expect(view.handle.hasAttribute('data-resizing')).toBe(true)
    pointer(view.handle, 'lostpointercapture', 0, 7)
    expect(view.handle.hasAttribute('data-resizing')).toBe(false)
    expect(document.body.style.cursor).toBe('text')
    expect(view.handle.releasePointerCapture).toHaveBeenCalledWith(7)
    pointer(view.handle, 'pointermove', 160, 7)
    expect(view.model.weight('first')).toBe(140)
  })

  it('removes an active drag on owner disposal without later writes to storage', () => {
    const view = fixture()
    const removed = vi.spyOn(view.handle, 'removeEventListener')
    pointer(view.handle, 'pointerdown', 100, 4)
    pointer(view.handle, 'pointermove', 130, 4)
    view.unmount()
    expect(document.body.style.cursor).toBe('')
    expect(view.handle.hasAttribute('data-resizing')).toBe(false)
    expect(removed.mock.calls.map(call => call[0])).toContain('pointermove')
    const writes = vi.mocked(localStorage.setItem).mock.calls.length
    pointer(view.handle, 'pointermove', 170, 4)
    pointer(view.handle, 'pointerup', 170, 4)
    expect(vi.mocked(localStorage.setItem).mock.calls.length).toBe(writes)
  })

  it('switches preference scopes without leaking a previous drag into the next view', () => {
    localStorage.setItem(
      'salp.sidebar.search-test.open',
      JSON.stringify({ first: false, second: true })
    )
    localStorage.setItem(
      'salp.sidebar.search-test.weights',
      JSON.stringify({ first: 60, second: 240, invalid: -1 })
    )
    const view = fixture()
    view.model.setOpen('third', false)
    flush()
    pointer(view.handle, 'pointerdown', 100, 2)
    pointer(view.handle, 'pointermove', 120, 2)
    view.setKey('search-test')
    flush()
    expect(view.model.isOpen('first', true)).toBe(false)
    expect(view.model.isOpen('third', true)).toBe(true)
    expect(view.model.weight('first')).toBe(60)
    expect(view.model.weight('invalid', 3)).toBe(3)
    expect(view.handle.hasAttribute('data-resizing')).toBe(false)
    pointer(view.handle, 'pointermove', 160, 2)
    expect(view.model.weight('first')).toBe(60)
    expect(JSON.parse(localStorage.getItem('salp.sidebar.explorer-test.open')!)).toEqual({
      third: false
    })
  })

  it('stops when an active section unregisters and ignores fit sections as resize neighbours', () => {
    const view = fixture()
    pointer(view.handle, 'pointerdown', 100, 2)
    view.unregister[1]!()
    flush()
    expect(view.handle.hasAttribute('data-resizing')).toBe(false)
    view.model.register({ id: 'second', element: () => view.second, fit: () => true })
    flush()
    expect(view.model.canResize('third', true)).toBe(false)
  })

  it('keeps model reads inside tracking computations when registration and resize are imperative', () => {
    const capture = OBSERVE!.diagnostics.capture()
    try {
      const view = fixture()
      view.model.resizeBy('second', 10)
      flush()
      expect(
        capture.events.filter(
          event =>
            event.code === 'STRICT_READ_UNTRACKED' || event.code === 'REACTIVE_WRITE_IN_OWNED_SCOPE'
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
})
