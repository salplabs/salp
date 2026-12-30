import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush, For } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Menu, type MenuItem } from './overlays'
import { MenuGroup } from './menu-group'

function trigger(label: string) {
  return within(screen.getByRole('menubar')).getByRole('menuitem', { name: label })
}
function open(element: HTMLElement) {
  element.focus()
  fireEvent.keyDown(element, { key: 'ArrowDown' })
  fireEvent.keyUp(element, { key: 'ArrowDown' })
  flush()
}
function hover(element: HTMLElement) {
  const event = new PointerEvent('pointerenter', {
    bubbles: false,
    buttons: 0,
    pointerType: 'mouse'
  })
  element.dispatchEvent(event)
  flush()
}
function click(element: HTMLElement) {
  const event = new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })
  element.dispatchEvent(event)
  fireEvent.pointerUp(element, { pointerType: 'mouse' })
  fireEvent.click(element)
  flush()
}
function key(element: HTMLElement, value: string) {
  fireEvent.keyDown(element, { key: value })
  fireEvent.keyUp(element, { key: value })
  flush()
}

describe('connected menu buttons', () => {
  it('switches only while open and retains triggers and the new popup focus through hover', async () => {
    const changed = vi.fn(),
      closed = vi.fn(),
      warnings = vi.spyOn(console, 'warn')
    try {
      render(() => (
        <MenuGroup ariaLabel="Project menus">
          <Menu
            label="File"
            groups={[[{ id: 'open', label: 'Open project' }]]}
            onOpenChange={open => changed('File', open)}
            onAfterClose={closed}
          />
          <Menu
            label="Edit"
            groups={[[{ id: 'undo', label: 'Undo edit' }]]}
            onOpenChange={open => changed('Edit', open)}
          />
          <Menu label="Disabled" disabled groups={[[{ id: 'none', label: 'Unavailable' }]]} />
        </MenuGroup>
      ))
      flush()
      const file = trigger('File'),
        edit = trigger('Edit'),
        disabled = trigger('Disabled')
      hover(edit)
      expect(screen.queryByRole('menu')).toBeNull()
      click(file)
      await screen.findByRole('menuitem', { name: 'Open project' })
      hover(disabled)
      expect(screen.queryByRole('menuitem', { name: 'Unavailable' })).toBeNull()
      hover(edit)
      const undo = await screen.findByRole('menuitem', { name: 'Undo edit' })
      await waitFor(() =>
        expect(screen.queryByRole('menuitem', { name: 'Open project' })).toBeNull()
      )
      await waitFor(() =>
        expect(
          document.activeElement === undo ||
            document.activeElement === undo.closest('[role="menu"]')
        ).toBe(true)
      )
      expect(trigger('File')).toBe(file)
      expect(trigger('Edit')).toBe(edit)
      expect(changed.mock.calls).toEqual([
        ['File', true],
        ['File', false],
        ['Edit', true]
      ])
      await waitFor(() => expect(closed).toHaveBeenCalledOnce())
      key(undo, 'Escape')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      await waitFor(() => expect(document.activeElement).toBe(edit))
      hover(file)
      expect(screen.queryByRole('menu')).toBeNull()
      expect(warnings.mock.calls.flat().join(' ')).not.toMatch(
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/
      )
    } finally {
      warnings.mockRestore()
    }
  })

  it('has one open menu when another trigger is tapped without a hover', async () => {
    render(() => (
      <MenuGroup ariaLabel="Main">
        <Menu label="File" groups={[[{ id: 'open', label: 'Open' }]]} />
        <Menu label="Edit" groups={[[{ id: 'undo', label: 'Undo' }]]} />
      </MenuGroup>
    ))
    flush()
    fireEvent.click(trigger('File'))
    flush()
    fireEvent.click(trigger('Edit'))
    flush()
    expect(await screen.findByRole('menuitem', { name: 'Undo' })).toBeDefined()
    expect(screen.getAllByRole('menu')).toHaveLength(1)
  })

  it('anchors each popup to its own nonzero trigger rectangle after switching', async () => {
    const rect = (x: number, width: number) => ({
      x,
      y: 7,
      width,
      height: 26,
      top: 7,
      right: x + width,
      bottom: 33,
      left: x,
      toJSON() {}
    })
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.tagName === 'BUTTON' && this.textContent === 'File') return rect(220, 40)
        if (this.tagName === 'BUTTON' && this.textContent === 'Edit') return rect(280, 34)
        return rect(0, 0)
      })
    try {
      render(() => (
        <MenuGroup ariaLabel="Anchored menus">
          <Menu label="File" groups={[[{ id: 'new', label: 'New file' }]]} />
          <Menu
            label="Edit"
            groups={[[{ id: 'undo', label: 'Undo edit' }]]}
            renderTrigger={attributes => (
              <button {...attributes} type="button">
                Edit
              </button>
            )}
          />
        </MenuGroup>
      ))
      flush()
      open(trigger('File'))
      const fileMenu = await screen.findByRole('menu', { name: 'File' })
      await waitFor(() => expect(fileMenu.style.getPropertyValue('--anchor-width')).toBe('40px'))
      hover(trigger('Edit'))
      const editMenu = await screen.findByRole('menu', { name: 'Edit' })
      await waitFor(() => expect(editMenu.style.getPropertyValue('--anchor-width')).toBe('34px'))
      await waitFor(() => expect(fileMenu.isConnected).toBe(false))
    } finally {
      bounds.mockRestore()
    }
  })

  it('inherits group density on actual custom triggers and keeps their DOM/focus through density changes', async () => {
    let compact!: (value: boolean) => unknown
    render(() => {
      const [dense, setDense] = createSignal(true)
      compact = setDense
      return (
        <MenuGroup ariaLabel="Dense menus" density={dense() ? 'compact' : 'default'}>
          <Menu
            label="File"
            triggerClass="consumer-trigger"
            groups={[[{ id: 'new', label: 'New file' }]]}
            renderTrigger={attributes => (
              <button {...attributes} type="button">
                File
              </button>
            )}
          />
        </MenuGroup>
      )
    })
    flush()
    const file = trigger('File')
    expect(file.getAttribute('data-density')).toBe('compact')
    expect(file.classList.contains('consumer-trigger')).toBe(true)
    open(file)
    const command = await screen.findByRole('menuitem', { name: 'New file' })
    command.focus()
    expect(command.getAttribute('data-density')).toBe('compact')
    compact(false)
    flush()
    expect(trigger('File')).toBe(file)
    expect(screen.getByRole('menuitem', { name: 'New file' })).toBe(command)
    expect(command.getAttribute('data-density')).toBe('default')
    expect(document.activeElement).toBe(command)
  })

  it('moves by keyboard, skips disabled triggers and closes the complete old submenu', async () => {
    render(() => (
      <MenuGroup ariaLabel="Editor menus">
        <Menu
          label="File"
          groups={[
            [
              {
                id: 'recent',
                label: 'Recent projects',
                children: [[{ id: 'demo', label: 'Demo project' }]]
              }
            ]
          ]}
        />
        <Menu label="Unavailable" disabled groups={[]} />
        <Menu label="Edit" groups={[[{ id: 'undo', label: 'Undo edit' }]]} />
      </MenuGroup>
    ))
    flush()
    const file = trigger('File'),
      unavailable = trigger('Unavailable'),
      edit = trigger('Edit')
    expect(file.tabIndex).toBe(0)
    expect(edit.tabIndex).toBe(-1)
    file.focus()
    // A disabled menu stays reachable by arrow keys, as the menubar pattern allows.
    key(file, 'ArrowRight')
    expect(document.activeElement).toBe(unavailable)
    expect(unavailable.getAttribute('aria-disabled')).toBe('true')
    key(unavailable, 'ArrowRight')
    expect(document.activeElement).toBe(edit)
    expect(screen.queryByRole('menu')).toBeNull()
    key(edit, 'ArrowLeft')
    open(file)
    const recent = await screen.findByRole('menuitem', { name: 'Recent projects' })
    recent.focus()
    key(recent, 'ArrowRight')
    await screen.findByRole('menuitem', { name: 'Demo project' })
    hover(edit)
    const undo = await screen.findByRole('menuitem', { name: 'Undo edit' })
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Demo project' })).toBeNull())
    undo.focus()
    key(undo, 'ArrowRight')
    await screen.findByRole('menuitem', { name: 'Recent projects' })
    expect(edit.getAttribute('aria-expanded')).toBe('false')
    expect(file.getAttribute('aria-expanded')).toBe('true')
  })

  it('releases popup focus before running closing commands and preserves immediate checkbox actions', async () => {
    const action = vi.fn()
    render(() => {
      const [editing, setEditing] = createSignal(false)
      const [checked, setChecked] = createSignal(false)
      return (
        <>
          <MenuGroup ariaLabel="Commands">
            <Menu
              label="File"
              groups={[
                [
                  {
                    id: 'check',
                    label: 'Auto save',
                    checked: checked(),
                    onCheckedChange: setChecked,
                    onSelect: action
                  },
                  {
                    id: 'create',
                    label: 'New file',
                    onSelect: () => {
                      action(document.activeElement)
                      setEditing(true)
                    }
                  }
                ]
              ]}
            />
          </MenuGroup>
          {editing() && (
            <input
              aria-label="New file name"
              ref={element => {
                queueMicrotask(() => element.focus())
              }}
            />
          )}
        </>
      )
    })
    flush()
    const file = trigger('File')
    open(file)
    key(await screen.findByRole('menuitemcheckbox', { name: 'Auto save' }), 'Enter')
    expect(action).toHaveBeenCalledOnce()
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'Auto save' }).getAttribute('aria-checked')
    ).toBe('true')
    // Keys act on the highlighted item, so move to it first as a keyboard user does.
    key(screen.getByRole('menuitemcheckbox', { name: 'Auto save' }), 'ArrowDown')
    key(screen.getByRole('menuitem', { name: 'New file' }), 'Enter')
    const input = await screen.findByRole('textbox', { name: 'New file name' })
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(action).toHaveBeenLastCalledWith(file)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })

  it.each([
    'removed',
    'disabled ancestor',
    'disabled leaf',
    'disabled menu',
    'submenu replacement'
  ] as const)('rejects a queued command after %s changes during close', async change => {
    const selected = vi.fn()
    render(() => {
      const [closing, setClosing] = createSignal(false)
      const groups = (): MenuItem[][] => [
        [
          {
            id: 'recent',
            label: 'Recent projects',
            disabled: closing() && change === 'disabled ancestor',
            children: [
              [
                ...(closing() && change === 'removed'
                  ? []
                  : [
                      {
                        id: 'demo',
                        label: 'Demo project',
                        onSelect: selected,
                        disabled: closing() && change === 'disabled leaf',
                        children:
                          closing() && change === 'submenu replacement'
                            ? [[{ id: 'other', label: 'Another project' }]]
                            : undefined
                      }
                    ])
              ]
            ]
          }
        ]
      ]
      return (
        <MenuGroup ariaLabel="Guarded commands">
          <Menu
            label="File"
            disabled={closing() && change === 'disabled menu'}
            groups={groups()}
            onOpenChange={open => {
              if (!open) setClosing(true)
            }}
          />
        </MenuGroup>
      )
    })
    flush()
    const file = trigger('File')
    open(file)
    const recent = await screen.findByRole('menuitem', { name: 'Recent projects' })
    recent.focus()
    key(recent, 'ArrowRight')
    key(await screen.findByRole('menuitem', { name: 'Demo project' }), 'Enter')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(selected).not.toHaveBeenCalled()
  })

  it('dispatches the current descriptor after close and stops follow-ups if that command disposes its owner', async () => {
    const previous = vi.fn(),
      current = vi.fn(),
      followUp = vi.fn(),
      globalSelect = vi.fn()
    let dispose!: () => void
    const result = render(() => {
      const [closing, setClosing] = createSignal(false)
      return (
        <MenuGroup ariaLabel="Current commands">
          <Menu
            label="File"
            groups={[
              [
                {
                  id: 'new',
                  label: 'New file',
                  onSelect: closing()
                    ? () => {
                        current()
                        dispose()
                      }
                    : previous
                }
              ]
            ]}
            onOpenChange={open => {
              if (!open) setClosing(true)
            }}
            onSelect={globalSelect}
            onAfterClose={followUp}
          />
        </MenuGroup>
      )
    })
    dispose = result.unmount
    flush()
    open(trigger('File'))
    key(await screen.findByRole('menuitem', { name: 'New file' }), 'Enter')
    await waitFor(() => expect(current).toHaveBeenCalledOnce())
    expect(previous).not.toHaveBeenCalled()
    expect(globalSelect).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it('resets after outside dismissal and disables or removes the active menu safely', async () => {
    let setMenus!: (menus: { id: string; disabled?: boolean }[]) => void
    const result = render(() => {
      const [menus, updateMenus] = createSignal<{ id: string; disabled?: boolean }[]>([
        { id: 'File' },
        { id: 'Edit' }
      ])
      setMenus = updateMenus
      return (
        <>
          <MenuGroup ariaLabel="Dynamic menus">
            <For each={menus()} keyed={menu => menu.id}>
              {menu => (
                <Menu
                  label={menu().id}
                  disabled={menu().disabled}
                  groups={[[{ id: menu().id, label: `${menu().id} command` }]]}
                />
              )}
            </For>
          </MenuGroup>
          <button>Outside</button>
        </>
      )
    })
    flush()
    const file = trigger('File')
    open(file)
    const fileCommand = await screen.findByRole('menuitem', { name: 'File command' })
    await waitFor(() =>
      expect(
        document.activeElement === fileCommand ||
          document.activeElement === fileCommand.closest('[role="menu"]')
      ).toBe(true)
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    const outside = screen.getByRole('button', { name: 'Outside' })
    fireEvent.pointerDown(outside)
    outside.focus()
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    hover(trigger('Edit'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(outside)
    open(file)
    await screen.findByRole('menuitem', { name: 'File command' })
    setMenus([{ id: 'File', disabled: true }, { id: 'Edit' }])
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    open(trigger('Edit'))
    await screen.findByRole('menuitem', { name: 'Edit command' })
    setMenus([{ id: 'File', disabled: true }])
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    result.unmount()
    hover(file)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
