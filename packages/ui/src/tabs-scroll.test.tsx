import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { TabList, TabTrigger, TabsRoot } from './tabs'

const settle = async () => {
  for (let index = 0; index < 4; index++) {
    flush()
    await Promise.resolve()
  }
}
afterEach(() => vi.restoreAllMocks())

it('registers and updates selected tabs without scrolling or taking focus from another control', async () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
  const [selected, setSelected] = createSignal('second')
  const [ready, setReady] = createSignal(false)
  const view = render(() => (
    <>
      <input aria-label="Current draft" />
      <TabsRoot value={selected()} onValueChange={setSelected}>
        <TabList ariaLabel="Async editor tabs" variant="strip">
          {ready() && (
            <>
              <TabTrigger value="first">First</TabTrigger>
              <TabTrigger value="second">Second</TabTrigger>
            </>
          )}
        </TabList>
      </TabsRoot>
    </>
  ))
  const draft = view.getByRole('textbox')
  draft.focus()
  await settle()
  scroll.mockClear()
  setReady(true)
  await settle()
  expect(document.activeElement).toBe(draft)
  expect(scroll).not.toHaveBeenCalled()
  setSelected('first')
  await settle()
  expect(document.activeElement).toBe(draft)
  expect(scroll).not.toHaveBeenCalled()
  view.unmount()
})

// Browsers scroll a newly focused tab into view; jsdom doesn't, so this covers focus and selection.
it('keeps focused editor keyboard navigation without scrolling ancestors', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  const ancestorReveal = vi.spyOn(Element.prototype, 'scrollIntoView')
  const view = render(() => {
    const [selected, setSelected] = createSignal('first')
    return (
      <TabsRoot value={selected()} onValueChange={setSelected}>
        <TabList ariaLabel="Editor strip" variant="strip">
          <TabTrigger value="first">First</TabTrigger>
          <TabTrigger value="second">Second</TabTrigger>
          <TabTrigger value="third">Third</TabTrigger>
        </TabList>
      </TabsRoot>
    )
  })
  await settle()
  const list = view.getByRole('tablist')
  Object.defineProperties(list, { clientWidth: { value: 100 }, clientHeight: { value: 32 } })
  const bounds = (left: number, width: number) => ({
    x: left,
    y: 600,
    left,
    right: left + width,
    top: 600,
    bottom: 632,
    width,
    height: 32,
    toJSON() {}
  })
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => bounds(0, 100))
  const tabs = view.getAllByRole('tab')
  tabs.forEach((tab, index) =>
    vi
      .spyOn(tab, 'getBoundingClientRect')
      .mockImplementation(() => bounds(index * 80 - list.scrollLeft, 80))
  )
  tabs[0]!.focus()
  await settle()
  expect(list.scrollLeft).toBe(0)
  fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
  await settle()
  expect(document.activeElement).toBe(tabs[1])
  expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
  fireEvent.keyDown(tabs[1]!, { key: 'End' })
  await settle()
  expect(document.activeElement).toBe(tabs[2])
  fireEvent.keyDown(tabs[2]!, { key: 'Home' })
  await settle()
  expect(document.activeElement).toBe(tabs[0])
  expect(ancestorReveal).not.toHaveBeenCalled()
  expect(
    capture.events.filter(event =>
      /STRICT_READ_UNTRACKED|NO_OWNER_EFFECT|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
    )
  ).toEqual([])
  view.unmount()
  capture.stop()
})
