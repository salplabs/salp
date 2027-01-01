import { fireEvent, render } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { TabList, TabsRoot, TabStrip } from './index'

const TRACK_PX = 200
const VIEW_PX = TRACK_PX + 16
let content = 4 * VIEW_PX
let width = VIEW_PX
let observers: { run: () => void; targets: Set<Element> }[] = []

beforeEach(() => {
  vi.useFakeTimers()
  content = 4 * VIEW_PX
  width = VIEW_PX
  observers = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>()
      constructor(run: () => void) {
        observers.push({ run, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.add(target)
      }
      unobserve() {}
      disconnect() {
        this.targets.clear()
      }
    }
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function open() {
  const view = render(() => (
    <TabsRoot value="" onValueChange={() => {}}>
      <TabStrip>
        <TabList ariaLabel="Files" variant="strip">
          <span>First</span>
        </TabList>
      </TabStrip>
    </TabsRoot>
  ))
  const list = view.getByRole('tablist')
  const bar = view.container.querySelector<HTMLElement>('[data-slot=tab-scrollbar]')!
  const measured = vi.fn(() => content)
  Object.defineProperties(list, {
    clientWidth: { get: () => width },
    scrollWidth: { get: measured }
  })
  bar.getBoundingClientRect = () => new DOMRect(0, 0, TRACK_PX, 6)
  /** What the browser does after the layout of a frame. */
  const frame = async () => {
    await Promise.resolve()
    for (const { run, targets } of observers) if (targets.has(list)) run()
  }
  const thumb = bar.firstElementChild as HTMLElement
  return {
    view,
    list,
    bar,
    measured,
    frame,
    isShown: () => !bar.hidden && 'shown' in bar.dataset,
    thumb: () => ({ width: thumb.style.width, at: thumb.style.transform }),
    async enter() {
      fireEvent.pointerEnter(bar.parentElement!)
      await frame()
    },
    press: (x: number) => fireEvent.pointerDown(bar, { button: 0, clientX: x, pointerId: 1 })
  }
}

it('shows while the pointer is over a strip that overflows, and hides a little later', async () => {
  const strip = open()
  await strip.frame()
  expect(strip.isShown()).toBe(false)
  expect(strip.measured).not.toHaveBeenCalled()
  await strip.enter()
  expect(strip.isShown()).toBe(true)
  expect(strip.bar.getAttribute('aria-hidden')).toBe('true')
  fireEvent.pointerLeave(strip.bar.parentElement!)
  expect(strip.isShown()).toBe(true)
  vi.runAllTimers()
  expect(strip.isShown()).toBe(false)
})

it('is not there while everything fits, and comes with the tab that no longer does', async () => {
  content = VIEW_PX
  const strip = open()
  await strip.enter()
  expect(strip.bar.hidden).toBe(true)
  content = 2 * VIEW_PX
  strip.list.append(document.createElement('span'))
  await strip.frame()
  expect(strip.isShown()).toBe(true)
  expect(strip.thumb().width).toBe('100px')
})

it('is not there where its thumb has no room to move', async () => {
  width = 40
  const strip = open()
  await strip.enter()
  expect(strip.bar.hidden).toBe(true)
})

it('follows the list, and measures nothing for it', async () => {
  const strip = open()
  fireEvent.scroll(strip.list)
  await strip.frame()
  expect(strip.isShown()).toBe(true)
  expect(strip.thumb()).toEqual({ width: '50px', at: 'translateX(0px)' })
  strip.measured.mockClear()
  strip.list.scrollLeft = 1.5 * VIEW_PX
  fireEvent.scroll(strip.list)
  expect(strip.thumb()).toEqual({ width: '50px', at: 'translateX(75px)' })
  strip.list.scrollLeft = 3 * VIEW_PX
  fireEvent.scroll(strip.list)
  expect(strip.thumb().at).toBe('translateX(150px)')
  expect(strip.measured).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(strip.isShown()).toBe(false)
})

it('keeps a thumb that can be grabbed among many tabs', async () => {
  content = 20_000
  const strip = open()
  await strip.enter()
  expect(strip.thumb().width).toBe('24px')
  strip.press(TRACK_PX - 12)
  expect(strip.list.scrollLeft).toBe(content - VIEW_PX)
})

it('scrolls the list as the thumb is dragged, and stays until it is let go', async () => {
  const strip = open()
  await strip.enter()
  strip.press(10)
  expect(strip.list.scrollLeft).toBe(0)
  fireEvent.pointerMove(strip.bar, { clientX: 85 })
  expect(strip.list.scrollLeft).toBe(1.5 * VIEW_PX)
  fireEvent.pointerLeave(strip.bar.parentElement!)
  vi.runAllTimers()
  expect(strip.isShown()).toBe(true)
  fireEvent(strip.bar, new Event('lostpointercapture'))
  fireEvent.pointerMove(strip.bar, { clientX: 10 })
  expect(strip.list.scrollLeft).toBe(1.5 * VIEW_PX)
  vi.runAllTimers()
  expect(strip.isShown()).toBe(false)
})

it('jumps to a press beside the thumb, without taking the focus', async () => {
  const strip = open()
  await strip.enter()
  strip.press(100)
  expect(strip.list.scrollLeft).toBe(1.5 * VIEW_PX)
  expect(fireEvent.mouseDown(strip.bar)).toBe(false)
})
