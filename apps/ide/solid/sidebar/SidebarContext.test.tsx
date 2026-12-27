import { render } from '@solidjs/testing-library'
import { createSignal, createStore, flush, OBSERVE, Show } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import {
  SolidSidebarProvider,
  useSidebarPanelFocus,
  useSolidSidebarHost,
  type SolidSidebarHost
} from './SidebarContext'
import type { SidebarHostSnapshot } from './contracts'

function state(request: SidebarHostSnapshot['focusRequest'] = null): SidebarHostSnapshot {
  return {
    projectName: 'Project',
    projectKey: 'project',
    focusRequest: request,
    hasProject: true
  }
}

describe('shared Solid sidebar context', () => {
  it('applies late focus once, tracks current state and releases panel registrations on disposal', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const focus = vi.fn()
    let host!: SolidSidebarHost
    let setState!: (value: SidebarHostSnapshot) => unknown
    let setVisible!: (value: boolean) => unknown
    function Panel() {
      useSidebarPanelFocus('explorer', focus)
      return <span>Explorer panel</span>
    }
    function Content() {
      host = useSolidSidebarHost()
      return <span>{host.state?.projectName}</span>
    }
    const view = render(() => {
      const [snapshot, changeState] = createSignal(state({ pane: 'explorer', serial: 1 }))
      const [visible, changeVisible] = createSignal(false)
      setState = changeState
      setVisible = changeVisible
      return (
        <SolidSidebarProvider state={snapshot()}>
          <Content />
          <Show when={visible()}>
            <Panel />
          </Show>
        </SolidSidebarProvider>
      )
    })
    flush()
    expect(focus).not.toHaveBeenCalled()
    setVisible(true)
    flush()
    expect(focus).toHaveBeenCalledTimes(1)
    setState({ ...state({ pane: 'explorer', serial: 1 }), projectName: 'Current project' })
    flush()
    expect(view.getByText('Current project')).toBeDefined()
    expect(focus).toHaveBeenCalledTimes(1)
    setVisible(false)
    flush()
    setState(state({ pane: 'explorer', serial: 2 }))
    flush()
    expect(focus).toHaveBeenCalledTimes(1)
    setVisible(true)
    flush()
    expect(focus).toHaveBeenCalledTimes(2)
    view.unmount()
    host.registerPanel('explorer', { focus })
    expect(focus).toHaveBeenCalledTimes(2)
    expect(
      capture.events.filter(
        event =>
          event.code === 'STRICT_READ_UNTRACKED' || event.code === 'REACTIVE_WRITE_IN_OWNED_SCOPE'
      )
    ).toEqual([])
    capture.stop()
  })

  it('keeps a replacement registration when an older panel releases the same id', () => {
    let host!: SolidSidebarHost
    let update!: (value: SidebarHostSnapshot) => unknown
    function Content() {
      host = useSolidSidebarHost()
      return null
    }
    render(() => {
      const [snapshot, setSnapshot] = createSignal(state())
      update = setSnapshot
      return (
        <SolidSidebarProvider state={snapshot()}>
          <Content />
        </SolidSidebarProvider>
      )
    })
    flush()
    const oldFocus = vi.fn()
    const currentFocus = vi.fn()
    const releaseOld = host.registerPanel('explorer', { focus: oldFocus })
    const releaseCurrent = host.registerPanel('explorer', { focus: currentFocus })
    releaseOld()
    update(state({ pane: 'explorer', serial: 7 }))
    flush()
    expect(oldFocus).not.toHaveBeenCalled()
    expect(currentFocus).toHaveBeenCalledTimes(1)
    releaseCurrent()
    update(state({ pane: 'explorer', serial: 8 }))
    flush()
    expect(currentFocus).toHaveBeenCalledTimes(1)
  })
})

it('observes reconciled focus-request leaves without requiring object replacement', () => {
  const focus = vi.fn()
  let change!: (serial: number) => void
  function Panel() {
    useSidebarPanelFocus('explorer', focus)
    return null
  }
  render(() => {
    const [snapshot, setSnapshot] = createStore(state({ pane: 'explorer', serial: 1 }))
    change = serial =>
      setSnapshot(draft => {
        draft.focusRequest!.serial = serial
      })
    return (
      <SolidSidebarProvider state={snapshot}>
        <Panel />
      </SolidSidebarProvider>
    )
  })
  flush()
  expect(focus).toHaveBeenCalledTimes(1)
  change(2)
  flush()
  expect(focus).toHaveBeenCalledTimes(2)
  change(2)
  flush()
  expect(focus).toHaveBeenCalledTimes(2)
})
