import { render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE, Show } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { SolidSidebarProvider, useSidebarPanelFocus } from './SidebarContext'

it('gives a panel each focus request once, also when the panel comes later', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const focus = vi.fn()
  function Panel() {
    useSidebarPanelFocus('explorer', focus)
    return null
  }
  const first = { pane: 'explorer', serial: 1 } as const
  const [request, setRequest] = createSignal<{ pane: 'explorer' | 'search'; serial: number }>(first)
  const [visible, setVisible] = createSignal(false)
  const view = render(() => (
    <SolidSidebarProvider request={request()}>
      <Show when={visible()}>
        <Panel />
      </Show>
    </SolidSidebarProvider>
  ))
  const show = (value: boolean) => {
    setVisible(value)
    flush()
  }
  const ask = (next: ReturnType<typeof request>) => {
    setRequest(next)
    flush()
  }
  expect(focus).not.toHaveBeenCalled()
  show(true)
  expect(focus.mock.calls).toEqual([[first]])
  ask({ ...first })
  ask({ pane: 'search', serial: 2 })
  expect(focus).toHaveBeenCalledOnce()
  show(false)
  ask({ pane: 'explorer', serial: 3 })
  expect(focus).toHaveBeenCalledOnce()
  show(true)
  expect(focus).toHaveBeenLastCalledWith({ pane: 'explorer', serial: 3 })
  view.unmount()
  expect(capture.events).toEqual([])
  capture.stop()
})
