import { fireEvent, render } from '@solidjs/testing-library'
import { isOwnershipError } from '../test/diagnostics'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, For, OBSERVE, onSettled } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  Icon,
  Popover,
  TabAction,
  TabGroupHeader,
  TabLabel,
  TabList,
  TabStrip,
  TabTrigger,
  TabsRoot
} from './index'

describe('tab strip composition', () => {
  it('keeps group toggle and menu buttons separate, controlled and keyboard accessible', () => {
    const toggled = vi.fn()
    const action = vi.fn()
    const mounted = vi.fn(),
      disposed = vi.fn()
    let setExpanded!: (value: boolean) => unknown
    function Actions() {
      mounted()
      onSettled(() => disposed)
      return <TabAction icon="ellipsis" label="Group actions" onClick={action} />
    }
    const view = render(() => {
      const [expanded, update] = createSignal(true)
      setExpanded = update
      return (
        <TabStrip focused>
          <TabGroupHeader
            label="Animals"
            count={2}
            dirty
            color="#ff5252"
            expanded={expanded()}
            onExpandedChange={toggled}
            actions={<Actions />}
          />
        </TabStrip>
      )
    })
    flush()
    const header = view.getByRole('button', { name: 'Collapse group Animals, 2 open files' })
    const menu = view.getByRole('button', { name: 'Group actions' })
    expect(view.container.querySelector('button button')).toBeNull()
    expect(view.getByRole('img', { name: 'Unsaved changes' })).not.toBeNull()
    fireEvent.click(menu)
    expect(action).toHaveBeenCalledOnce()
    expect(toggled).not.toHaveBeenCalled()
    fireEvent.keyDown(header, { key: 'ArrowLeft' })
    expect(toggled).toHaveBeenLastCalledWith(false)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    setExpanded(false)
    flush()
    expect(view.getByRole('button', { name: 'Expand group Animals, 2 open files' })).toBe(header)
    fireEvent.keyDown(header, { key: 'ArrowRight' })
    expect(toggled).toHaveBeenLastCalledWith(true)
    expect(view.getByRole('button', { name: 'Group actions' })).toBe(menu)
    expect(mounted).toHaveBeenCalledOnce()
    expect(disposed).not.toHaveBeenCalled()
    view.unmount()
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('lets group controls retain real focus inside the list without redirecting to the active tab', async () => {
    const selected = vi.fn()
    const menuOpened = vi.fn()
    const view = render(() => {
      const [expanded, setExpanded] = createSignal(true)
      return (
        <TabsRoot value="second" onValueChange={selected} activationMode="manual">
          <TabStrip>
            <TabList ariaLabel="Grouped files" variant="strip">
              <TabGroupHeader
                label="Animals"
                expanded={expanded()}
                onExpandedChange={setExpanded}
                actions={<TabAction icon="ellipsis" label="Animal actions" onClick={menuOpened} />}
              />
              <TabTrigger value="first">First.json</TabTrigger>
              <TabTrigger value="second">Second.json</TabTrigger>
            </TabList>
          </TabStrip>
        </TabsRoot>
      )
    })
    flush()
    const header = view.getByRole('button', { name: 'Collapse group Animals' })
    header.focus()
    flush()
    expect(document.activeElement).toBe(header)
    fireEvent.mouseDown(header)
    fireEvent.mouseUp(header)
    fireEvent.click(header)
    flush()
    expect(view.getByRole('button', { name: 'Expand group Animals' })).toBe(header)
    expect(document.activeElement).toBe(header)
    expect(selected).not.toHaveBeenCalled()
    const menu = view.getByRole('button', { name: 'Animal actions' })
    menu.focus()
    flush()
    expect(document.activeElement).toBe(menu)
    fireEvent.click(menu)
    expect(menuOpened).toHaveBeenCalledOnce()
    await Promise.resolve()
    const second = view.getByRole('tab', { name: 'Second.json' })
    second.focus()
    flush()
    fireEvent.keyDown(second, { key: 'ArrowLeft' })
    flush()
    expect(document.activeElement).toBe(view.getByRole('tab', { name: 'First.json' }))
  })

  it.each(['group', 'tab'] as const)(
    'preserves an external picker input while %s menu inserts a tab without selecting it',
    async location => {
      const changed = vi.fn()
      let append!: () => void
      const view = render(() => {
        const [items, setItems] = createSignal(['first', 'second'])
        const [open, setOpen] = createSignal(false)
        append = () => setItems(items => [...items, 'added'])
        let input: HTMLInputElement | undefined
        function Picker() {
          return (
            <Popover
              open={open()}
              onOpenChange={setOpen}
              ariaLabel="Add group files"
              initialFocus={() => input}
              renderTrigger={attributes => (
                <TabAction {...attributes} icon="ellipsis" label="Add files" />
              )}
            >
              <input
                ref={element => {
                  input = element
                }}
                aria-label="Find a group file"
              />
            </Popover>
          )
        }
        return (
          <TabsRoot value="first" onValueChange={changed} activationMode="manual">
            <TabStrip>
              <TabList ariaLabel="Files" variant="strip">
                <TabGroupHeader
                  label="Project"
                  expanded
                  onExpandedChange={() => {}}
                  actions={location === 'group' ? <Picker /> : undefined}
                />
                <For each={items()} keyed={item => item}>
                  {item => (
                    <TabTrigger value={item()} as="div">
                      <TabLabel>{item()}.json</TabLabel>
                      {location === 'tab' && item() === 'first' ? <Picker /> : undefined}
                    </TabTrigger>
                  )}
                </For>
              </TabList>
            </TabStrip>
          </TabsRoot>
        )
      })
      flush()
      const selected = view.getByRole('tab', { name: /first.json/ })
      selected.focus()
      flush()
      const trigger = view.getByRole('button', { name: 'Add files' })
      trigger.focus()
      flush()
      fireEvent.click(trigger)
      flush()
      const input = await screen.findByRole('textbox', { name: 'Find a group file' })
      input.focus()
      flush()
      await waitFor(() => expect(document.activeElement).toBe(input))
      ;(input as HTMLInputElement).value = 'en_US'
      append()
      flush()
      await waitFor(() => expect(view.getByRole('tab', { name: 'added.json' })).not.toBeNull())
      expect(document.activeElement).toBe(input)
      expect(screen.getByRole('textbox', { name: 'Find a group file' })).toBe(input)
      expect((input as HTMLInputElement).value).toBe('en_US')
      expect(screen.getByRole('dialog', { name: 'Add group files' })).not.toBeNull()
      expect(selected.getAttribute('aria-selected')).toBe('true')
      expect(changed).not.toHaveBeenCalled()
    }
  )

  it('renders icon-only labels accessibly and custom layered adornments once without selecting their tab', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const selected = vi.fn(),
      opened = vi.fn(),
      mounted = vi.fn()
    let setFocused!: (value: boolean) => unknown
    function Layers() {
      mounted()
      return (
        <span data-test-layers>
          <Icon name="file" />
          <Icon name="box" />
        </span>
      )
    }
    try {
      const view = render(() => {
        const [focused, update] = createSignal(false)
        setFocused = update
        return (
          <TabsRoot value="first" onValueChange={selected}>
            <TabStrip
              focused={focused()}
              actions={<TabAction icon="columns-2" label="Split editor" />}
            >
              <TabList ariaLabel="Editor files" variant="strip">
                <TabTrigger value="first" as="div">
                  <TabAction label="Connected files" onClick={opened}>
                    <Layers />
                  </TabAction>
                  <TabLabel>entity.json</TabLabel>
                  <TabAction icon="x" label="Close entity" />
                </TabTrigger>
              </TabList>
            </TabStrip>
          </TabsRoot>
        )
      })
      flush()
      const icon = view.getByRole('button', { name: 'Connected files' })
      const close = view.getByRole('button', { name: 'Close entity' })
      const layers = icon.querySelector('[data-test-layers]')
      expect(icon.textContent).toBe('')
      expect(close.textContent).toBe('')
      expect(icon.querySelectorAll('svg')).toHaveLength(2)
      fireEvent.pointerDown(icon)
      fireEvent.click(icon)
      setFocused(true)
      flush()
      expect(opened).toHaveBeenCalledOnce()
      expect(selected).not.toHaveBeenCalled()
      expect(view.getByRole('button', { name: 'Connected files' })).toBe(icon)
      expect(icon.querySelector('[data-test-layers]')).toBe(layers)
      expect(mounted).toHaveBeenCalledOnce()
      expect(capture.events.filter(isOwnershipError)).toEqual([])
    } finally {
      capture.stop()
    }
  })

  it('honors disabled group toggles and caller keyboard cancellation', () => {
    const toggled = vi.fn()
    const view = render(() => (
      <>
        <TabGroupHeader label="Disabled" expanded count={1} disabled onExpandedChange={toggled} />
        <TabGroupHeader
          label="Unavailable"
          expanded
          aria-disabled="true"
          onExpandedChange={toggled}
        />
        <TabGroupHeader
          label="Guarded"
          expanded
          onExpandedChange={toggled}
          onKeyDown={event => event.preventDefault()}
        />
      </>
    ))
    flush()
    const disabled = view.getByRole('button', {
      name: 'Collapse group Disabled, 1 open file'
    }) as HTMLButtonElement
    disabled.click()
    expect(disabled.disabled).toBe(true)
    fireEvent.keyDown(view.getByRole('button', { name: 'Collapse group Guarded' }), {
      key: 'ArrowLeft'
    })
    const unavailable = view.getByRole('button', { name: 'Collapse group Unavailable' })
    fireEvent.click(unavailable)
    fireEvent.keyDown(unavailable, { key: 'ArrowLeft' })
    expect(toggled).not.toHaveBeenCalled()
  })
})
