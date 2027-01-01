import { fireEvent, render } from '@solidjs/testing-library'
import { highlightOption } from '../test/highlight'
import { settled } from '../test/settled'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Combobox, Select } from './controls'
import { MenuGroup } from './menu-group'
import { IconButton } from './primitives'
import { ToastViewport } from './toast-viewport'
import { Collapsible } from './collapsible'
import { ContextMenu, Dialog, Menu, Popover, Tabs, Tooltip } from './overlays'

describe('overlay semantics', () => {
  it('names a controlled dialog and closes it with Escape', async () => {
    const changed = vi.fn()
    render(() => {
      const [open, setOpen] = createSignal(true)
      return (
        <Dialog
          open={open()}
          onOpenChange={open => {
            changed(open)
            setOpen(open)
          }}
          title="Save changes"
          description="Review unsaved files"
        >
          <button>Save</button>
        </Dialog>
      )
    })
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Save changes' })
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    flush()
    expect(changed).toHaveBeenCalledWith(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('releases popover focus before its after-close action creates a new input', async () => {
    const afterClose = vi.fn()
    render(() => {
      const [open, setOpen] = createSignal(false)
      const [editing, setEditing] = createSignal(false)
      return (
        <>
          <Popover
            open={open()}
            onOpenChange={setOpen}
            ariaLabel="Group picker"
            trigger="Groups"
            onAfterClose={() => {
              afterClose(document.activeElement)
              setEditing(true)
            }}
          >
            <button onClick={() => setOpen(false)}>Rename group</button>
          </Popover>
          {editing() && (
            <input
              aria-label="Group name"
              ref={element => {
                queueMicrotask(() => element.focus())
              }}
            />
          )}
        </>
      )
    })
    flush()
    const trigger = screen.getByRole('button', { name: 'Group picker' })
    fireEvent.click(trigger)
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Rename group' }))
    flush()
    const input = await screen.findByRole('textbox', { name: 'Group name' })
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(afterClose).toHaveBeenCalledExactlyOnceWith(trigger)
  })

  it('runs a menu command after trigger focus returns so the command keeps the focus it moves', async () => {
    const focusedAtRun = vi.fn()
    render(() => {
      const [editing, setEditing] = createSignal(false)
      return (
        <>
          <Menu
            label="Group actions"
            groups={[
              [
                {
                  id: 'rename',
                  label: 'Rename group',
                  onSelect: () => {
                    focusedAtRun(document.activeElement)
                    setEditing(true)
                  }
                }
              ]
            ]}
          />
          {editing() && (
            <input
              aria-label="Group name"
              ref={element => {
                queueMicrotask(() => element.focus())
              }}
            />
          )}
        </>
      )
    })
    flush()
    const trigger = screen.getByRole('button', { name: 'Group actions' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Rename group' }), {
      key: 'Enter'
    })
    flush()
    const input = await screen.findByRole('textbox', { name: 'Group name' })
    expect(focusedAtRun).toHaveBeenCalledExactlyOnceWith(trigger)
    await waitFor(() => expect(document.activeElement).toBe(input))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    expect(document.activeElement).toBe(input)
  })

  it('dispatches nested menu commands and keeps disabled commands unavailable', async () => {
    const selected = vi.fn()
    render(() => {
      const [open, setOpen] = createSignal(true)
      return (
        <Menu
          label="File"
          open={open()}
          onOpenChange={setOpen}
          onSelect={selected}
          groups={[
            [{ id: 'new', label: 'New', children: [[{ id: 'file', label: 'File' }]] }],
            [
              { id: 'save', label: 'Save', disabled: true },
              { id: 'autosave', label: 'Auto save', checked: true }
            ]
          ]}
        />
      )
    })
    flush()
    expect(
      (await screen.findByRole('menuitem', { name: 'Save' })).getAttribute('aria-disabled')
    ).toBe('true')
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'Auto save' }).getAttribute('aria-checked')
    ).toBe('true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Save' }))
    expect(selected).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Auto save' }))
    flush()
    expect(selected).toHaveBeenCalledWith('autosave')
    const submenu = screen.getByRole('menuitem', { name: 'New' })
    submenu.focus()
    fireEvent.keyDown(submenu, { key: 'ArrowRight' })
    flush()
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'File' }), { key: 'Enter' })
    flush()
    await waitFor(() => expect(selected).toHaveBeenCalledWith('file'))
  })

  it('opens by keyboard, keeps unavailable commands inert, toggles a persistent checkbox, and restores trigger focus', async () => {
    const selected = vi.fn()
    render(() => {
      const [checked, setChecked] = createSignal(false)
      return (
        <Menu
          label="View options"
          groups={[
            [],
            [
              {
                id: 'loading',
                label: 'Refreshing',
                loading: true,
                description: 'Request in progress'
              },
              { id: 'disabled', label: 'Unavailable', disabled: true }
            ],
            [
              {
                id: 'autosave',
                label: 'Auto save',
                description: 'Write edits automatically',
                checked: checked(),
                onCheckedChange: setChecked,
                shortcuts: ['⌘', 'S']
              }
            ]
          ]}
          onSelect={selected}
        />
      )
    })
    flush()
    const trigger = screen.getByRole('button', { name: 'View options' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyUp(trigger, { key: 'ArrowDown' })
    flush()
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Auto save' })
    // Unavailable commands stay focusable, as the menu pattern asks; arrows move past them.
    const refreshing = screen.getByRole('menuitem', { name: 'Refreshing' })
    await waitFor(() => expect(document.activeElement).toBe(refreshing))
    fireEvent.keyDown(refreshing, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    flush()
    await waitFor(() => expect(document.activeElement).toBe(item))
    expect(screen.getByRole('menuitem', { name: 'Refreshing' }).getAttribute('aria-disabled')).toBe(
      'true'
    )
    expect(document.getElementById(item.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Write edits automatically'
    )
    expect(screen.getAllByRole('separator').length).toBe(1)
    fireEvent.keyDown(item, { key: 'Enter' })
    fireEvent.keyUp(item, { key: 'Enter' })
    flush()
    expect(item.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('menu')).toBeDefined()
    expect(selected).toHaveBeenCalledWith('autosave')
    fireEvent.keyDown(item, { key: 'Escape' })
    fireEvent.keyUp(item, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('protects a non-dismissible dialog from Escape while keeping its explicit close action available', async () => {
    const prevented = vi.fn()
    render(() => {
      const [open, setOpen] = createSignal(true)
      return (
        <Dialog
          open={open()}
          onOpenChange={setOpen}
          title="Confirm project"
          description="Choose before continuing"
          dismissible={false}
          onClosePrevented={prevented}
        >
          <button>Confirm</button>
        </Dialog>
      )
    })
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Confirm project' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    fireEvent.keyUp(dialog, { key: 'Escape' })
    flush()
    expect(prevented).toHaveBeenCalledOnce()
    expect(screen.getByRole('dialog', { name: 'Confirm project' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    flush()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('runs a follow-up modal action after the previous dialog releases focus and accessibility isolation', async () => {
    let nameInput: HTMLInputElement | undefined
    render(() => {
      const [commandsOpen, setCommandsOpen] = createSignal(true)
      const [projectOpen, setProjectOpen] = createSignal(false)
      return (
        <>
          <Dialog
            open={commandsOpen()}
            onOpenChange={setCommandsOpen}
            title="Quick commands"
            onAfterClose={() => setProjectOpen(true)}
          >
            <button onClick={() => setCommandsOpen(false)}>Create project command</button>
          </Dialog>
          <Dialog
            open={projectOpen()}
            onOpenChange={setProjectOpen}
            title="Create project"
            initialFocus={() => nameInput}
          >
            <label>
              Project name
              <input
                ref={element => {
                  nameInput = element
                }}
              />
            </label>
          </Dialog>
        </>
      )
    })
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Create project command' }))
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Create project' })
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Project name' }))
    )
    expect(screen.queryByRole('dialog', { name: 'Quick commands' })).toBeNull()
    expect(dialog.closest('[aria-hidden="true"]')).toBeNull()
  })

  it('opens a controlled context menu from the keyboard', async () => {
    const changed = vi.fn()
    const result = render(() => {
      const [open, setOpen] = createSignal(false)
      return (
        <ContextMenu
          open={open()}
          onOpenChange={open => {
            changed(open)
            setOpen(open)
          }}
          ariaLabel="Asset actions"
          groups={[[{ id: 'copy', label: 'Copy' }]]}
        >
          <span>Asset</span>
        </ContextMenu>
      )
    })
    flush()
    const trigger = result.getByRole('group', { name: 'Asset actions' })
    trigger.focus()
    // Browsers answer Shift+F10 with a contextmenu event on the focused element; jsdom doesn't.
    fireEvent.keyDown(trigger, { key: 'F10', shiftKey: true })
    fireEvent.contextMenu(trigger)
    flush()
    expect(changed).toHaveBeenCalledWith(true)
    expect(await screen.findByRole('menuitem', { name: 'Copy' })).toBeDefined()
  })

  it('dismisses a nested combobox before dismissing its containing dialog', async () => {
    const dialogChanged = vi.fn()
    render(() => {
      const [dialogOpen, setDialogOpen] = createSignal(true)
      const [comboOpen, setComboOpen] = createSignal(false)
      const [query, setQuery] = createSignal('')
      return (
        <Dialog
          open={dialogOpen()}
          onOpenChange={value => {
            dialogChanged(value)
            setDialogOpen(value)
          }}
          title="Choose asset"
        >
          <Combobox
            label="Asset choice"
            options={[{ value: 'one', label: 'One' }]}
            value={null}
            onValueChange={() => {}}
            query={query()}
            onQueryChange={setQuery}
            open={comboOpen()}
            onOpenChange={setComboOpen}
          />
        </Dialog>
      )
    })
    flush()
    const input = await screen.findByRole('combobox', { name: 'Asset choice' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    await screen.findByRole('listbox')
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.keyUp(input, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(dialogChanged).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    flush()
    await waitFor(() => expect(dialogChanged).toHaveBeenCalledWith(false))
  })

  it('forwards tooltip trigger attributes to one existing native button', async () => {
    render(() => (
      <Tooltip
        content="Save all files"
        delay={0}
        trigger={attributes => (
          <button {...attributes} type="button">
            Save all
          </button>
        )}
      />
    ))
    flush()
    const trigger = screen.getByRole('button', { name: 'Save all' })
    fireEvent.pointerOver(trigger, { pointerType: 'mouse' })
    const tooltip = await screen.findByRole('tooltip')
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id)
    expect(document.querySelectorAll('button').length).toBe(1)
  })

  it('shares one hint between all triggers and names a trigger only on request', async () => {
    render(() => (
      <>
        <Tooltip
          content="Save all files"
          delay={0}
          trigger={attributes => <IconButton {...attributes} icon="save" label="Save all" />}
        />
        <Tooltip
          type="label"
          content="Color swatch"
          delay={0}
          trigger={attributes => <button {...attributes} />}
        />
      </>
    ))
    flush()
    const swatch = screen.getByRole('button', { name: 'Color swatch' })
    const save = screen.getByRole('button', { name: 'Save all' })
    fireEvent.pointerOver(swatch, { pointerType: 'mouse' })
    const hint = await screen.findByRole('tooltip')
    expect(hint.textContent).toBe('Color swatch')
    expect(swatch.hasAttribute('aria-describedby')).toBe(false)
    fireEvent.pointerOver(save, { pointerType: 'mouse' })
    flush()
    expect(screen.getByRole('tooltip')).toBe(hint)
    expect(hint.textContent).toBe('Save all files')
    expect(save.getAttribute('aria-describedby')).toBe(hint.id)
    fireEvent.pointerOver(document.body, { pointerType: 'mouse' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    expect(save.hasAttribute('aria-describedby')).toBe(false)
  })

  it('closes a hint on scrolling and does not open the next one at once', async () => {
    const button = (label: string, delay?: number) => (
      <Tooltip
        content={`${label} hint`}
        delay={delay}
        trigger={attributes => <button {...attributes}>{label}</button>}
      />
    )
    render(() => (
      <>
        {button('Edit', 0)}
        {button('Next')}
      </>
    ))
    flush()
    fireEvent.pointerOver(screen.getByRole('button', { name: 'Edit' }), { pointerType: 'mouse' })
    const hint = await screen.findByRole('tooltip')
    expect(hint.classList.contains('pointer-events-none')).toBe(true)
    fireEvent.wheel(document.body)
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerOver(screen.getByRole('button', { name: 'Next' }), { pointerType: 'mouse' })
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.wheel(document.body)
    await new Promise(resolve => setTimeout(resolve, 450))
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows no hint for a button that a press brought below the pointer', async () => {
    render(() => (
      <Tooltip
        content="Add a file"
        delay={0}
        trigger={attributes => <button {...attributes}>Add</button>}
      />
    ))
    const button = screen.getByRole('button', { name: 'Add' })
    const at = { pointerType: 'mouse', clientX: 40, clientY: 20 }
    fireEvent.pointerDown(document.body, at)
    fireEvent.pointerOver(button, at)
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerOver(document.body, { ...at, clientX: 90 })
    fireEvent.pointerOver(button, { ...at, clientX: 41 })
    expect((await screen.findByRole('tooltip')).textContent).toBe('Add a file')
  })

  it('retains its native icon button across hover tooltip opening and closing', async () => {
    render(() => (
      <Tooltip
        content="Save all files"
        delay={0}
        trigger={attributes => <IconButton {...attributes} icon="save" label="Save all" />}
      />
    ))
    flush()
    const trigger = screen.getByRole('button', { name: 'Save all' })
    for (let cycle = 0; cycle < 3; cycle++) {
      fireEvent.pointerOver(trigger, { pointerType: 'mouse' })
      flush()
      expect(screen.getByRole('button', { name: 'Save all' })).toBe(trigger)
      expect(trigger.getAttribute('aria-describedby')).toBe((await screen.findByRole('tooltip')).id)
      fireEvent.pointerOver(document.body, { pointerType: 'mouse' })
      flush()
      expect(screen.getByRole('button', { name: 'Save all' })).toBe(trigger)
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    }
  })

  it('keeps nested options inside the modal accessibility boundary and restores the opener focus', async () => {
    const selected = vi.fn()
    render(() => {
      const [open, setOpen] = createSignal(false)
      const [comboOpen, setComboOpen] = createSignal(true)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open asset picker</button>
          <Dialog open={open()} onOpenChange={setOpen} title="Asset picker">
            <Combobox
              label="Nested asset"
              options={[{ value: 'asset', label: 'Visible asset' }]}
              value={null}
              onValueChange={selected}
              query=""
              onQueryChange={() => {}}
              open={comboOpen()}
              onOpenChange={setComboOpen}
            />
          </Dialog>
        </>
      )
    })
    flush()
    const opener = screen.getByRole('button', { name: 'Open asset picker' })
    opener.focus()
    fireEvent.click(opener)
    flush()
    const option = await screen.findByRole('option', { name: 'Visible asset' })
    const dialog = screen.getByRole('dialog', { name: 'Asset picker' })
    expect(dialog.contains(option)).toBe(true)
    expect(option.closest('[aria-hidden="true"]')).toBeNull()
    const input = screen.getByRole('combobox', { name: 'Nested asset' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(selected).toHaveBeenCalledWith('asset')
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    flush()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it.each(['pointer', 'keyboard'] as const)(
    'updates shared selected values and displayed labels from a nested combobox using %s selection',
    async method => {
      const options = [
        { value: 'entity', label: 'Entity' },
        { value: 'block', label: 'Block' }
      ]
      const result = render(() => {
        const [choice, setChoice] = createSignal<string | null>('entity')
        const [query, setQuery] = createSignal('')
        const [dialogOpen, setDialogOpen] = createSignal(false)
        return (
          <>
            <Select
              label="Resource kind"
              options={options}
              value={choice()}
              onValueChange={setChoice}
            />
            <Combobox
              label="Search resources"
              options={options}
              value={choice()}
              onValueChange={setChoice}
              query={query()}
              onQueryChange={setQuery}
            />
            <button onClick={() => setDialogOpen(true)}>Open resource dialog</button>
            <Dialog open={dialogOpen()} onOpenChange={setDialogOpen} title="Edit resource">
              <Combobox
                label="Resource type"
                options={options}
                value={choice()}
                onValueChange={setChoice}
                query={query()}
                onQueryChange={setQuery}
              />
            </Dialog>
            <output data-selected>{choice()}</output>
          </>
        )
      })
      flush()
      fireEvent.click(result.getByRole('button', { name: 'Open resource dialog' }))
      flush()
      const input = (await screen.findByRole('combobox', {
        name: 'Resource type'
      })) as HTMLInputElement
      expect(input.value).toBe('Entity')
      input.focus()
      const pointerEvent = (element: Element, type: string) => {
        const event = new PointerEvent(type, {
          button: 0,
          detail: 1,
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse'
        })
        element.dispatchEvent(event)
      }
      if (method === 'pointer') {
        const trigger = screen.getByRole('button', { name: 'Show Resource type options' })
        if (input.getAttribute('aria-expanded') !== 'true') {
          pointerEvent(trigger, 'pointerdown')
          pointerEvent(trigger, 'pointerup')
          fireEvent.click(trigger)
          flush()
        }
        const option = await screen.findByRole('option', { name: 'Block' })
        // Outside-interaction listeners attach in a timer after popup mount.
        await new Promise(resolve => setTimeout(resolve, 0))
        pointerEvent(option, 'pointerdown')
        // jsdom does not apply the browser's mousedown focus default: a virtual
        // option has no tabindex, so its nearest focusable ancestor is the dialog.
        const applyFocusDefault = fireEvent.mouseDown(option, { button: 0 })
        if (applyFocusDefault) screen.getByRole('dialog', { name: 'Edit resource' }).focus()
        await Promise.resolve()
        pointerEvent(option, 'pointerup')
        fireEvent.click(option)
      } else {
        highlightOption(input, 'Block')
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
      }
      flush()
      await waitFor(() => expect(input.value).toBe('Block'))
      expect(result.container.querySelector('output[data-selected]')?.textContent).toBe('block')
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
      if (method === 'pointer') {
        // After selection the popup is already closed; Escape dismisses the
        // containing dialog without clearing the selected label in shared state.
        fireEvent.keyDown(input, { key: 'Escape' })
        fireEvent.keyUp(input, { key: 'Escape' })
      } else fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
      flush()
      const mainInput = (await screen.findByRole('combobox', {
        name: 'Search resources'
      })) as HTMLInputElement
      expect(mainInput.value).toBe('Block')
      expect(screen.getByRole('combobox', { name: 'Resource kind' }).textContent).toBe('Block')
    }
  )

  it('mounts popover content inside a containing dialog', async () => {
    render(() => (
      <Dialog open onOpenChange={() => {}} title="Settings">
        <Popover open onOpenChange={() => {}} trigger="More" title="Advanced">
          <button>Apply setting</button>
        </Popover>
      </Dialog>
    ))
    flush()
    const nested = await screen.findByRole('dialog', { name: 'Advanced' })
    expect(screen.getByRole('dialog', { name: 'Settings' }).contains(nested)).toBe(true)
    expect(nested.closest('[aria-hidden="true"]')).toBeNull()
  })
})

describe('controlled disclosure', () => {
  it('switches tabs from the keyboard with associated panels', async () => {
    const result = render(() => {
      const [tab, setTab] = createSignal('one')
      return (
        <Tabs
          value={tab()}
          onValueChange={setTab}
          ariaLabel="Editor panels"
          items={[
            { id: 'one', label: 'One', content: () => <p>First pane</p> },
            { id: 'two', label: 'Two', content: () => <p>Second pane</p> }
          ]}
        />
      )
    })
    flush()
    const first = result.getByRole('tab', { name: 'One' })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    flush()
    await waitFor(() =>
      expect(result.getByRole('tab', { name: 'Two' }).getAttribute('aria-selected')).toBe('true')
    )
    expect(result.getByRole('tabpanel', { name: 'Two' }).textContent).toBe('Second pane')
  })

  it('updates collapsible state and its accessible expanded attribute', () => {
    const result = render(() => {
      const [open, setOpen] = createSignal(false)
      return (
        <Collapsible label="Details" open={open()} onOpenChange={setOpen}>
          <p>Expanded information</p>
        </Collapsible>
      )
    })
    flush()
    const trigger = result.getByRole('button', { name: 'Details' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(result.getByText('Expanded information')).toBeDefined()
  })
})

it('disables context menu invocation without disabling or replacing its interactive descendants', async () => {
  const [disabled, setDisabled] = createSignal(true)
  const select = vi.fn()
  const view = render(() => (
    <ContextMenu
      ariaLabel="Editor actions"
      disabled={disabled()}
      groups={[[{ id: 'copy', label: 'Copy', onSelect: select }]]}
    >
      <input aria-label="Document value" />
    </ContextMenu>
  ))
  const field = view.getByRole('textbox', { name: 'Document value' }) as HTMLInputElement
  const owner = field.closest('[role="group"]')!
  expect(owner.hasAttribute('aria-disabled')).toBe(false)
  field.focus()
  fireEvent.input(field, { target: { value: 'Keep editing' } })
  flush()
  fireEvent.contextMenu(field)
  flush()
  expect(view.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(field)
  setDisabled(false)
  flush()
  expect(view.getByRole('textbox', { name: 'Document value' })).toBe(field)
  // Browsers answer Shift+F10 with a contextmenu event on the focused element; jsdom doesn't.
  fireEvent.keyDown(owner, { key: 'F10', shiftKey: true })
  fireEvent.contextMenu(field)
  flush()
  expect(await screen.findByRole('menuitem', { name: 'Copy' })).toBeTruthy()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  flush()
  expect(field.value).toBe('Keep editing')
  expect(select).not.toHaveBeenCalled()
  view.unmount()
})

it('leaves the page as it is, keeps Tab inside and gives focus back', async () => {
  const [open, setOpen] = createSignal(false)
  const view = render(() => (
    <>
      <button>Open</button>
      <Dialog open={open()} onOpenChange={setOpen} title="Rename">
        <input aria-label="Name" />
      </Dialog>
    </>
  ))
  const opener = view.getByRole('button', { name: 'Open' })
  opener.focus()
  setOpen(true)
  await settled()
  // `inert` on the app would restyle all of it.
  expect(document.querySelector('[inert]')).toBeNull()
  const close = view.getByRole('button', { name: 'Close dialog' })
  const field = view.getByRole('textbox', { name: 'Name' })
  expect(document.activeElement).toBe(close)
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(field)
  fireEvent.keyDown(field, { key: 'Tab' })
  expect(document.activeElement).toBe(close)

  setOpen(false)
  await settled()
  expect(document.activeElement).toBe(opener)
  // The closing dialog is still the same one, so that it can fade out.
  expect(close.isConnected).toBe(true)
  await waitFor(() => expect(close.isConnected).toBe(false))
  view.unmount()
})

it('keeps the page usable beside a non-modal dialog that its header can move', async () => {
  const closed = vi.fn()
  const dragged = vi.fn()
  render(() => (
    <>
      <button>Canvas</button>
      <Dialog
        open
        modal={false}
        onOpenChange={closed}
        title="Brightness"
        onHeaderPointerDown={dragged}
        style={{ transform: 'translate(-50%, -50%)' }}
      >
        <input aria-label="Amount" />
      </Dialog>
    </>
  ))
  await settled()
  const dialog = screen.getByRole('dialog', { name: 'Brightness' })
  expect(dialog.style.transform).toBe('translate(-50%, -50%)')
  expect(document.querySelector('[data-slot="dialog-backdrop"]')).toBeNull()
  const canvas = screen.getByRole('button', { name: 'Canvas' })
  expect(canvas.closest('[inert]')).toBeNull()
  fireEvent.pointerDown(screen.getByText('Brightness'))
  expect(dragged).toHaveBeenCalledOnce()
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Close dialog' }))
  expect(dragged).toHaveBeenCalledOnce()
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Amount' }), { key: 'Escape' })
  await settled()
  expect(closed).toHaveBeenCalledWith(false)
})

it('leaves Escape to the dialog beneath while it fades out, and takes the focus when it reopens', async () => {
  const [below, setBelow] = createSignal(true)
  const [open, setOpen] = createSignal(false)
  const view = render(() => (
    <>
      <Dialog open={below()} onOpenChange={setBelow} title="Settings">
        <button>Rename</button>
      </Dialog>
      <Dialog open={open()} onOpenChange={setOpen} title="Rename">
        <input aria-label="Name" autofocus disabled />
        <p tabindex="-1">Hint</p>
      </Dialog>
    </>
  ))
  await settled()
  const opener = screen.getByRole('button', { name: 'Rename' })
  opener.focus()
  setOpen(true)
  await settled()
  const dialog = screen.getByRole('dialog', { name: 'Rename' })
  const close = dialog.querySelector('button')!
  // A disabled field can't take the focus.
  expect(document.activeElement).toBe(close)
  // Past the last stop, but not on one.
  const hint = screen.getByText('Hint')
  hint.focus()
  fireEvent.keyDown(hint, { key: 'Tab' })
  expect(document.activeElement).toBe(close)

  setOpen(false)
  await settled()
  expect(document.activeElement).toBe(opener)
  setOpen(true)
  await settled()
  expect(screen.getByRole('dialog', { name: 'Rename' })).toBe(dialog)
  expect(document.activeElement).toBe(close)

  setOpen(false)
  await settled()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  flush()
  expect(below()).toBe(false)
  view.unmount()
})

it('chooses an item beside an open submenu with one press', async () => {
  const selected = vi.fn()
  const view = render(() => (
    <Menu
      label="Actions"
      onSelect={selected}
      groups={[
        [
          { id: 'more', label: 'More', children: [[{ id: 'inner', label: 'Inner' }]] },
          { id: 'copy', label: 'Copy' }
        ]
      ]}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Actions' }))
  flush()
  const more = await screen.findByRole('menuitem', { name: 'More' })
  more.focus()
  fireEvent.keyDown(more, { key: 'ArrowRight' })
  flush()
  await screen.findByRole('menuitem', { name: 'Inner' })
  const copy = screen.getByRole('menuitem', { name: 'Copy' })
  const press = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }
  copy.dispatchEvent(new PointerEvent('pointerdown', press))
  copy.dispatchEvent(new MouseEvent('click', { ...press, detail: 1 }))
  await settled()
  await waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith('copy'))
  view.unmount()
})

it('opens again after a press that was dragged onto an item', async () => {
  const view = render(() => (
    <>
      <Menu label="Actions" groups={[[{ id: 'copy', label: 'Copy' }]]} />
      <Select
        ariaLabel="Size"
        value={null}
        onValueChange={() => {}}
        options={[{ value: 's', label: 'Small' }]}
      />
    </>
  ))
  for (const [trigger, item] of [
    [screen.getByRole('button', { name: 'Actions' }), 'menuitem'],
    [screen.getByRole('combobox', { name: 'Size' }), 'option']
  ] as const) {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })
    )
    flush()
    fireEvent.click(await screen.findByRole(item))
    await waitFor(() => expect(screen.queryByRole(item)).toBeNull())
    // An assistive click comes without a press.
    fireEvent.click(trigger)
    flush()
    expect(await screen.findByRole(item)).toBeDefined()
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.queryByRole(item)).toBeNull())
  }
  view.unmount()
})

it('focuses the first item when the keyboard asks for a context menu at a position', async () => {
  const view = render(() => (
    <ContextMenu ariaLabel="Asset actions" groups={[[{ id: 'copy', label: 'Copy' }]]}>
      <span>Asset</span>
    </ContextMenu>
  ))
  const area = screen.getByText('Asset')
  fireEvent.contextMenu(area, { button: 0, clientX: 120, clientY: 80 })
  await settled()
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Copy' }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await settled()
  fireEvent.contextMenu(area, { button: 2, clientX: 120, clientY: 80 })
  await settled()
  expect(document.activeElement).toBe(screen.getByRole('menu'))
  view.unmount()
})

it('leaves the focus where it is while a dialog or popover stays open', async () => {
  // Each change publishes a new object, in which `open` is still true.
  const [state, setState] = createSignal({ open: true })
  const afterClose = vi.fn()
  const view = render(() => (
    <>
      <Dialog open={state().open} onOpenChange={() => {}} title="Delete" onAfterClose={afterClose}>
        <input type="checkbox" aria-label="Connected files" />
      </Dialog>
      <Popover
        open={state().open}
        onOpenChange={() => {}}
        ariaLabel="Filters"
        onAfterClose={afterClose}
      >
        <button>First filter</button>
        <button>Second filter</button>
      </Popover>
      <Popover
        variant="bare"
        open={state().open}
        onOpenChange={() => {}}
        ariaLabel="Branches"
        onAfterClose={afterClose}
      >
        <button>First branch</button>
        <button>Second branch</button>
      </Popover>
    </>
  ))
  await settled()
  for (const element of [
    screen.getByRole('checkbox', { name: 'Connected files' }),
    screen.getByRole('button', { name: 'Second filter' }),
    screen.getByRole('button', { name: 'Second branch' })
  ]) {
    element.focus()
    const moved = vi.fn()
    element.addEventListener('blur', moved)
    setState({ open: true })
    await settled()
    expect(document.activeElement).toBe(element)
    expect(moved).not.toHaveBeenCalled()
    element.removeEventListener('blur', moved)
  }
  expect(afterClose).not.toHaveBeenCalled()
  view.unmount()
})

it('fades a closed dialog out on time while its source keeps publishing', async () => {
  vi.useFakeTimers()
  const [state, setState] = createSignal({ open: true })
  const view = render(() => (
    <Dialog open={state().open} onOpenChange={() => {}} title="Delete">
      Content
    </Dialog>
  ))
  try {
    flush()
    for (let time = 0; time <= 100; time += 50) {
      setState({ open: false })
      flush()
      vi.advanceTimersByTime(50)
    }
    flush()
    expect(screen.queryByRole('dialog')).toBeNull()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

/** A left mouse button that comes up over an item, some time after it went down elsewhere. */
function release(item: HTMLElement, pressedAt: number, held: number) {
  const event = new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' })
  Object.defineProperty(event, 'timeStamp', { value: pressedAt + held })
  item.dispatchEvent(event)
  flush()
}

it('never chooses from a context menu when the press that opened it ends', async () => {
  const selected = vi.fn()
  const view = render(() => (
    <ContextMenu
      ariaLabel="Asset actions"
      onSelect={selected}
      groups={[[{ id: 'delete', label: 'Delete' }]]}
    >
      <span>Asset</span>
    </ContextMenu>
  ))
  // Control and a click on a Mac: the left button opens the menu and comes up over an item.
  const at = { button: 0, ctrlKey: true, clientX: 900, clientY: 700 }
  fireEvent.contextMenu(screen.getByText('Asset'), at)
  await settled()
  release(screen.getByRole('menuitem', { name: 'Delete' }), performance.now(), 1000)
  await settled()
  expect(selected).not.toHaveBeenCalled()
  expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeDefined()
  view.unmount()
})

it.each([
  [100, false],
  [300, true]
])(
  'chooses an item that a press on the trigger of a menu bar ends on after %s ms: %s',
  async (held, chosen) => {
    const selected = vi.fn()
    const view = render(() => (
      <MenuGroup ariaLabel="App menu">
        <Menu label="File" groups={[[{ id: 'open', label: 'Open' }]]} />
        <Menu label="Edit" onSelect={selected} groups={[[{ id: 'copy', label: 'Copy' }]]} />
      </MenuGroup>
    ))
    await settled()
    const mouse = { bubbles: true, button: 0, pointerType: 'mouse' }
    const press = new PointerEvent('pointerdown', mouse)
    screen.getByRole('menuitem', { name: 'File' }).dispatchEvent(press)
    await settled()
    // The press goes on over the next menu.
    fireEvent(
      screen.getByRole('menuitem', { name: 'Edit' }),
      new PointerEvent('pointerenter', mouse)
    )
    await settled()
    release(screen.getByRole('menuitem', { name: 'Copy' }), press.timeStamp, held)
    await settled()
    expect(selected).toHaveBeenCalledTimes(chosen ? 1 : 0)
    view.unmount()
  }
)

it('takes Tab back into a modal dialog that lost the focus', async () => {
  const [published, setPublished] = createSignal(false)
  const [asking, setAsking] = createSignal(false)
  const view = render(() => (
    <>
      <input aria-label="Search" />
      <Dialog open onOpenChange={() => {}} title="Publish branch">
        <input aria-label="Branch" />
        {published() ? 'Publishing' : <button>Publish</button>}
      </Dialog>
      <Dialog open={asking()} onOpenChange={setAsking} title="Sign in" hideClose>
        <input aria-label="Token" />
      </Dialog>
    </>
  ))
  await settled()
  const close = screen.getByRole('button', { name: 'Close dialog' })
  screen.getByRole('button', { name: 'Publish' }).focus()
  setPublished(true)
  await settled()
  expect(document.activeElement).toBe(document.body)
  expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(false)
  expect(document.activeElement).toBe(close)

  // Safari's own Tab skips buttons, so it leaves from the last text field.
  expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(true)
  screen.getByRole('textbox', { name: 'Search' }).focus()
  await waitFor(() => expect(document.activeElement).toBe(close))

  // Only the dialog on top takes it.
  setAsking(true)
  await settled()
  const token = screen.getByRole('textbox', { name: 'Token' })
  token.blur()
  fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(token)
  view.unmount()
  expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(true)
})

it('closes a popover when the focus moves on to something else', async () => {
  const [state, setState] = createSignal({ filters: true, asking: false })
  const view = render(() => (
    <>
      <input aria-label="Palette" />
      <Popover
        open={state().filters}
        onOpenChange={filters => setState(state => ({ ...state, filters }))}
        ariaLabel="Filters"
        trigger="Filters"
      >
        <button>Reset</button>
        <Dialog
          open={state().asking}
          onOpenChange={asking => setState(state => ({ ...state, asking }))}
          title="Reset filters"
        >
          Really?
        </Dialog>
      </Popover>
    </>
  ))
  await settled()
  const reset = screen.getByRole('button', { name: 'Reset' })
  expect(document.activeElement).toBe(reset)
  // Its trigger, what opens inside it and losing the focus don't count as something else.
  view.getByRole('button', { name: 'Filters' }).focus()
  reset.focus()
  setState({ filters: true, asking: true })
  await settled()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close dialog' }))
  setState({ filters: true, asking: false })
  await settled()
  expect(document.activeElement).toBe(reset)
  reset.blur()
  await settled()
  expect(state().filters).toBe(true)

  reset.focus()
  const palette = screen.getByRole('textbox', { name: 'Palette' })
  palette.focus()
  await settled()
  expect(state().filters).toBe(false)
  expect(document.activeElement).toBe(palette)
  view.unmount()
})

it('closes a popover that never had the focus when the focus moves', async () => {
  const [open, setOpen] = createSignal(true)
  const view = render(() => (
    <>
      <input aria-label="Palette" />
      <Popover
        open={open()}
        onOpenChange={setOpen}
        ariaLabel="Keyframe"
        anchor={{ x: 10, y: 10 }}
        initialFocus="none"
      >
        Content
      </Popover>
    </>
  ))
  await settled()
  expect(open()).toBe(true)
  screen.getByRole('textbox', { name: 'Palette' }).focus()
  await settled()
  expect(open()).toBe(false)
  view.unmount()
})

it('leaves a popover open for the focus of a press on its trigger or on a toast', async () => {
  const [open, setOpen] = createSignal(false)
  const dismiss = vi.fn()
  const view = render(() => (
    <>
      <div tabindex="-1" data-testid="dock">
        <Popover open={open()} onOpenChange={setOpen} ariaLabel="Model settings" trigger="Model">
          <button>Reset</button>
        </Popover>
      </div>
      <ToastViewport items={[{ id: 'saved', title: 'Saved' }]} onDismiss={dismiss} />
    </>
  ))
  const trigger = screen.getByRole('button', { name: 'Model settings' })
  const press = async (target: HTMLElement, focused: HTMLElement) => {
    fireEvent.pointerDown(target, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseDown(target)
    focused.focus()
    await settled()
    fireEvent.click(target, { detail: 1 })
    await settled()
  }
  // Safari focuses the nearest focusable parent of a button, not the button.
  const dock = screen.getByTestId('dock')
  await press(trigger, dock)
  expect(open()).toBe(true)
  const toastButton = screen.getByRole('button', { name: 'Dismiss Saved' })
  await press(toastButton, toastButton)
  expect(dismiss).toHaveBeenCalledOnce()
  expect(open()).toBe(true)
  await press(trigger, dock)
  expect(open()).toBe(false)
  view.unmount()
})

it('lets Tab leave a modal dialog only for what is above it', async () => {
  const [open, setOpen] = createSignal(false)
  const view = render(() => (
    <>
      <Dialog open onOpenChange={() => {}} title="Settings">
        <input aria-label="Below" />
      </Dialog>
      <Dialog open modal={false} onOpenChange={() => {}} title="Brightness">
        <input aria-label="Beside" />
      </Dialog>
      <Dialog open={open()} onOpenChange={setOpen} title="Rename">
        <input aria-label="Name" />
      </Dialog>
      <Popover
        open={open()}
        onOpenChange={() => {}}
        ariaLabel="Tour"
        anchor={{ x: 10, y: 10 }}
        initialFocus="none"
        preventOutsideClose
      >
        <input aria-label="Above" />
      </Popover>
    </>
  ))
  await settled()
  setOpen(true)
  await settled()
  const close = screen.getByRole('dialog', { name: 'Rename' }).querySelector<HTMLElement>('button')!
  const tabTo = async (name: string) => {
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab' })
    screen.getByRole('textbox', { name }).focus()
    await new Promise(done => setTimeout(done))
    return document.activeElement
  }
  expect(await tabTo('Below')).toBe(close)
  expect(await tabTo('Beside')).toBe(close)
  expect(await tabTo('Above')).toBe(screen.getByRole('textbox', { name: 'Above' }))
  view.unmount()
})

it('leaves a press on the element it is anchored to for that element to handle', async () => {
  render(() => {
    const [open, setOpen] = createSignal(false)
    const [button, setButton] = createSignal<HTMLElement>()
    return (
      <>
        <button ref={setButton} onClick={() => setOpen(isOpen => !isOpen)}>
          Toggle
        </button>
        <Popover
          open={open()}
          onOpenChange={setOpen}
          anchor={button()}
          returnFocus={button}
          title="Anchored"
        >
          <input aria-label="Inside" />
        </Popover>
      </>
    )
  })
  flush()
  const button = screen.getByRole('button', { name: 'Toggle' })
  const press = () => {
    fireEvent.pointerDown(button)
    fireEvent.mouseDown(button)
    button.focus()
    fireEvent.click(button)
    flush()
  }
  press()
  await screen.findByRole('dialog', { name: 'Anchored' })
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Inside')))
  press()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(document.activeElement).toBe(button)
})
