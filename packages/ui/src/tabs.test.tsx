import { fireEvent, render, screen } from '@solidjs/testing-library'
import { isOwnershipError } from '../test/diagnostics'
import { waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { Portal } from '@solidjs/web'
import { describe, expect, it, vi } from 'vite-plus/test'
import { TabAction, TabLabel, TabList, TabPanel, TabStatus, TabTrigger, TabsRoot } from './tabs'

describe('composable tab surfaces', () => {
  it('navigates external panels through the shared keyboard owner and skips disabled triggers', () => {
    const view = render(() => {
      const [value, setValue] = createSignal('build')
      return (
        <TabsRoot value={value()} onValueChange={setValue}>
          <TabList ariaLabel="Output panels" variant="strip" size="sm">
            <TabTrigger value="build" id="build-tab" controlsId="external-output">
              Build
            </TabTrigger>
            <TabTrigger value="disabled" disabled>
              Unavailable
            </TabTrigger>
            <TabTrigger value="problems" id="problems-tab" controlsId="external-output">
              Problems
            </TabTrigger>
          </TabList>
          <div id="external-output" role="tabpanel" aria-labelledby={`${value()}-tab`}>
            {value()}
          </div>
        </TabsRoot>
      )
    })
    flush()
    const build = view.getByRole('tab', { name: 'Build' })
    const problems = view.getByRole('tab', { name: 'Problems' })
    build.focus()
    // A disabled tab stays reachable, as the tabs pattern asks, but isn't selected.
    fireEvent.keyDown(build, { key: 'ArrowRight' })
    flush()
    const unavailable = view.getByRole('tab', { name: 'Unavailable' })
    expect(document.activeElement).toBe(unavailable)
    expect(unavailable.getAttribute('aria-selected')).toBe('false')
    fireEvent.keyDown(unavailable, { key: 'ArrowRight' })
    flush()
    expect(document.activeElement).toBe(problems)
    expect(problems.getAttribute('aria-selected')).toBe('true')
    expect(problems.getAttribute('aria-controls')).toBe('external-output')
    expect(view.getByRole('tabpanel').textContent).toBe('problems')
  })

  it('keeps close actions native without selecting the parent or reconstructing its label owners', () => {
    const capture = OBSERVE!.diagnostics.capture()
    try {
      const mounted = vi.fn(),
        closed = vi.fn()
      let disable!: (value: boolean) => unknown
      function Label() {
        mounted()
        return <TabLabel preview>Draft.json</TabLabel>
      }
      const view = render(() => {
        const [value, setValue] = createSignal('other')
        const [disabled, setDisabled] = createSignal(false)
        disable = setDisabled
        return (
          <TabsRoot value={value()} onValueChange={setValue}>
            <TabList ariaLabel="Documents" variant="strip">
              <TabTrigger value="other">Other.json</TabTrigger>
              <TabTrigger value="draft" disabled={disabled()}>
                <Label />
                <TabStatus dirty />
                <TabAction icon="x" label="Close draft" reveal="hover" onClick={closed} />
              </TabTrigger>
            </TabList>
          </TabsRoot>
        )
      })
      flush()
      const label = view.getByText('Draft.json'),
        tab = view.getByRole('tab', { name: /Draft.json/ })
      const close = view.getByRole('button', { name: 'Close draft' }) as HTMLButtonElement
      close.focus()
      fireEvent.pointerDown(close)
      fireEvent.click(close)
      flush()
      expect(closed).toHaveBeenCalledOnce()
      expect(tab.getAttribute('aria-selected')).toBe('false')
      expect(document.activeElement).toBe(close)
      disable(true)
      flush()
      expect(close.getAttribute('aria-disabled')).toBe('true')
      expect(view.getByText('Draft.json')).toBe(label)
      expect(mounted).toHaveBeenCalledOnce()
      expect(capture.events.filter(isOwnershipError)).toEqual([])
    } finally {
      capture.stop()
    }
  })

  it('ignores events that bubble from a portaled popover back through its tab', () => {
    const clicked = vi.fn(),
      pinned = vi.fn(),
      menu = vi.fn(),
      keyed = vi.fn()
    const view = render(() => {
      const [value, setValue] = createSignal('group')
      return (
        <TabsRoot value={value()} onValueChange={setValue}>
          <TabList ariaLabel="Documents" variant="strip">
            <TabTrigger
              value="group"

              onClick={clicked}
              onDblClick={pinned}
              onContextMenu={menu}
              onKeyDown={keyed}
            >
              Group
              <Portal>
                <button type="button">Switch to Other.json</button>
              </Portal>
            </TabTrigger>
            <TabTrigger value="other">Other.json</TabTrigger>
          </TabList>
        </TabsRoot>
      )
    })
    flush()
    const row = screen.getByRole('button', { name: 'Switch to Other.json' })
    fireEvent.click(row)
    fireEvent.dblClick(row)
    fireEvent.contextMenu(row)
    fireEvent.keyDown(row, { key: 'ArrowRight' })
    flush()
    expect([clicked, pinned, menu, keyed].map(handler => handler.mock.calls.length)).toEqual([
      0, 0, 0, 0
    ])
    expect(view.getByRole('tab', { name: /Group/ }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(view.getByRole('tab', { name: /Group/ }))
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it('honors caller keyboard ownership and preventDefault before built-in selection', () => {
    const changed = vi.fn()
    const view = render(() => (
      <TabsRoot value="first" onValueChange={changed}>
        <TabList ariaLabel="Controller tabs" keyboardNavigation={false}>
          <TabTrigger value="first">First</TabTrigger>
          <TabTrigger value="second" onClick={event => event.preventDefault()}>
            Second
          </TabTrigger>
        </TabList>
      </TabsRoot>
    ))
    flush()
    const first = view.getByRole('tab', { name: 'First' })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    flush()
    expect(document.activeElement).toBe(first)
    fireEvent.click(view.getByRole('tab', { name: 'Second' }))
    flush()
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['', 'custom'])(
    'keeps controlled selection %j during collection repair and emits only interaction changes',
    initial => {
      const changed = vi.fn()
      let setDisabled!: (value: boolean) => unknown
      const view = render(() => {
        const [disabled, updateDisabled] = createSignal(false)
        setDisabled = updateDisabled
        return (
          <TabsRoot value={initial} onValueChange={changed}>
            <TabList ariaLabel="Physics modes">
              <TabTrigger value="none" disabled={disabled()}>
                None
              </TabTrigger>
              <TabTrigger value="gravity" disabled={disabled()}>
                Gravity
              </TabTrigger>
            </TabList>
          </TabsRoot>
        )
      })
      flush()
      expect(changed).not.toHaveBeenCalled()
      setDisabled(true)
      flush()
      setDisabled(false)
      flush()
      expect(changed).not.toHaveBeenCalled()
      const gravity = view.getByRole('tab', { name: 'Gravity' })
      fireEvent.click(gravity)
      flush()
      expect(changed).toHaveBeenCalledExactlyOnceWith('gravity')
      expect(gravity.getAttribute('aria-selected')).toBe('false')
      view.unmount()
    }
  )

  it('names only panels that exist as controlled by a tab', () => {
    const view = render(() => {
      const [value, setValue] = createSignal('first')
      return (
        <TabsRoot value={value()} onValueChange={setValue}>
          <TabList ariaLabel="Editors">
            <TabTrigger value="first">First</TabTrigger>
            <TabTrigger value="second">Second</TabTrigger>
            <TabTrigger value="kept">Kept</TabTrigger>
          </TabList>
          <TabPanel value="first">Source</TabPanel>
          <TabPanel value="second">Preview</TabPanel>
          <TabPanel value="kept" keepMounted>
            Output
          </TabPanel>
        </TabsRoot>
      )
    })
    const controlled = () =>
      view.getAllByRole('tab').map(tab => {
        const id = tab.getAttribute('aria-controls')
        return id && document.getElementById(id)!.textContent
      })
    flush()
    expect(controlled()).toEqual(['Source', null, 'Output'])
    fireEvent.click(view.getByRole('tab', { name: 'Second' }))
    flush()
    expect(controlled()).toEqual([null, 'Preview', 'Output'])
  })

  it('retains mounted panel inputs and their associations across selection changes', async () => {
    const view = render(() => {
      const [value, setValue] = createSignal('first')
      return (
        <TabsRoot value={value()} onValueChange={setValue}>
          <TabList ariaLabel="Editors">
            <TabTrigger value="first">First</TabTrigger>
            <TabTrigger value="second">Second</TabTrigger>
          </TabList>
          <TabPanel value="first" keepMounted>
            <input aria-label="Draft" />
          </TabPanel>
          <TabPanel value="second" keepMounted>
            Preview
          </TabPanel>
        </TabsRoot>
      )
    })
    flush()
    const draft = view.getByRole('textbox', { name: 'Draft' }) as HTMLInputElement
    draft.value = 'unsaved draft'
    fireEvent.click(view.getByRole('tab', { name: 'Second' }))
    flush()
    await waitFor(() =>
      expect(draft.closest('[role="tabpanel"]')?.hasAttribute('hidden')).toBe(true)
    )
    fireEvent.click(view.getByRole('tab', { name: 'First' }))
    flush()
    expect(view.getByRole('textbox', { name: 'Draft' })).toBe(draft)
    expect(draft.value).toBe('unsaved draft')
    expect(view.getByRole('tab', { name: 'First' }).getAttribute('aria-controls')).toBe(
      draft.closest('[role="tabpanel"]')!.id
    )
  })
})
