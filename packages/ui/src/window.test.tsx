import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Window, type WindowHandle } from './window'
import { SidebarWindow } from './sidebar-window'
import { Select } from './controls'

describe('application windows', () => {
  it('prevents closing a busy window until its operation settles', async () => {
    let busy!: (value: boolean) => unknown
    const change = vi.fn()
    render(() => {
      const [pending, setPending] = createSignal(true)
      busy = setPending
      return (
        <Window open title="Create world" busy={pending()} onOpenChange={change}>
          <button>Create</button>
        </Window>
      )
    })
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Create world' })
    expect(
      (screen.getByRole('button', { name: 'Close window' }) as HTMLButtonElement).disabled
    ).toBe(true)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    flush()
    expect(change).not.toHaveBeenCalled()
    busy(false)
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Close window' }))
    flush()
    expect(change).toHaveBeenCalledExactlyOnceWith(false)
  })
  it('filters navigation, requests selection and dismisses a nested picker inside the dialog', async () => {
    const selected = vi.fn()
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [value, setValue] = createSignal<string | null>('light')
      return (
        <SidebarWindow
          open
          title="Settings"
          value="appearance"
          onValueChange={selected}
          onOpenChange={() => {}}
          elements={[
            {
              type: 'category',
              id: 'general',
              label: 'General',
              open: true,
              items: [
                { type: 'item', id: 'appearance', label: 'Appearance' },
                { type: 'item', id: 'editor', label: 'Editor' },
                { type: 'item', id: 'blocked', label: 'Unavailable', disabled: true }
              ]
            }
          ]}
        >
          <Select
            label="Theme"
            value={value()}
            onValueChange={setValue}
            options={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' }
            ]}
          />
        </SidebarWindow>
      )
    })
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    const filter = screen.getByRole('textbox', { name: 'Filter navigation' })
    fireEvent.input(filter, { target: { value: 'edit' } })
    flush()
    expect(screen.queryByRole('button', { name: 'Appearance' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }))
    flush()
    expect(selected).toHaveBeenCalledWith('editor')
    const theme = screen.getByRole('combobox', { name: 'Theme' })
    expect(theme.textContent).toBe('Light')
    fireEvent.keyDown(theme, { key: 'ArrowDown' })
    flush()
    const list = await screen.findByRole('listbox')
    expect(dialog.contains(list)).toBe(true)
    fireEvent.keyDown(list, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(dialog.isConnected).toBe(true)
    view.unmount()
    flush()
    expect(
      capture.events.filter(event =>
        [
          'NO_OWNER_CLEANUP',
          'NO_OWNER_EFFECT',
          'STRICT_READ_UNTRACKED',
          'PRIMITIVE_IN_EFFECT_CALLBACK'
        ].includes(event.code)
      )
    ).toEqual([])
    capture.stop()
  })
})

it('keeps the filter and the collapsed navigation while its owner changes', async () => {
  const [owner, setOwner] = createSignal({ isOpen: true })
  render(() => (
    <SidebarWindow
      open={owner().isOpen}
      title="Settings"
      value={null}
      onValueChange={() => {}}
      onOpenChange={() => {}}
      elements={[{ type: 'item', id: 'editor', label: 'Editor' }]}
    >
      <p>Page</p>
    </SidebarWindow>
  ))
  flush()
  const filter = () => screen.findByRole('textbox', { name: 'Filter navigation' })
  fireEvent.input(await filter(), { target: { value: 'edit' } })
  setOwner({ isOpen: true })
  flush()
  expect(((await filter()) as HTMLInputElement).value).toBe('edit')
  fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
  setOwner({ isOpen: true })
  flush()
  expect(screen.queryByRole('button', { name: 'Expand sidebar' })).not.toBeNull()
})

it('runs Mod+Enter only for this window and respects blocked, busy and handled keys', async () => {
  const primary = vi.fn()
  let setBusy!: (value: boolean) => unknown
  let setBlocked!: (value: boolean) => unknown
  const view = render(() => {
    const [busy, busyChange] = createSignal(false)
    const [blocked, blockedChange] = createSignal(false)
    setBusy = busyChange
    setBlocked = blockedChange
    return (
      <Window
        open
        title="Keyboard window"
        busy={busy()}
        primaryDisabled={blocked()}
        onPrimary={primary}
        onOpenChange={() => {}}
      >
        <input aria-label="Name" />
        <input aria-label="Owned shortcut" onKeyDown={event => event.preventDefault()} />
      </Window>
    )
  })
  flush()
  const input = await screen.findByRole('textbox', { name: 'Name' })
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
  expect(primary).toHaveBeenCalledTimes(2)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true, isComposing: true })
  fireEvent.keyDown(screen.getByLabelText('Owned shortcut'), { key: 'Enter', metaKey: true })
  expect(primary).toHaveBeenCalledTimes(2)
  setBlocked(true)
  flush()
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
  setBlocked(false)
  setBusy(true)
  flush()
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
  expect(primary).toHaveBeenCalledTimes(2)
  view.unmount()
})

it('shares one discard guard for close and draft replacement, without submitting behind confirmation', async () => {
  const close = vi.fn()
  const replace = vi.fn()
  const primary = vi.fn()
  let handle: WindowHandle | undefined
  const view = render(() => (
    <Window
      open
      dirty
      title="Draft window"
      onPrimary={primary}
      windowRef={value => {
        handle = value
      }}
      onOpenChange={close}
    >
      <input aria-label="Draft" />
    </Window>
  ))
  flush()
  const draft = screen.getByLabelText('Draft')
  draft.focus()
  handle!.requestClose()
  flush()
  const confirm = await screen.findByRole('alertdialog', { name: 'Discard your changes?' })
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Discard changes$/ }))
  )
  fireEvent.keyDown(confirm, { key: 'Enter', metaKey: true })
  expect(primary).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
  flush()
  await waitFor(() =>
    expect(screen.queryByRole('alertdialog', { name: 'Discard your changes?' })).toBeNull()
  )
  await waitFor(() => expect(document.activeElement).toBe(draft))
  flush()
  expect(close).not.toHaveBeenCalled()
  await Promise.resolve()
  flush()
  handle!.requestDiscard(replace)
  flush()
  fireEvent.click(await screen.findByRole('button', { name: /^Discard changes$/ }))
  expect(replace).not.toHaveBeenCalled()
  flush()
  await waitFor(() => expect(replace).toHaveBeenCalledOnce())
  expect(close).not.toHaveBeenCalled()
  const retired = handle!
  view.unmount()
  expect(handle).toBeUndefined()
  retired.requestClose()
  retired.requestDiscard(replace)
  expect(close).not.toHaveBeenCalled()
  expect(replace).toHaveBeenCalledOnce()
})

it('keeps navigation targets stable and shows label tooltips only when collapsed', async () => {
  const selected = vi.fn()
  const view = render(() => (
    <SidebarWindow
      open
      title="Navigation hints"
      value="editor"
      onValueChange={selected}
      onOpenChange={() => {}}
      elements={[
        { type: 'item', id: 'editor', label: 'Editor', icon: 'file-code' },
        {
          type: 'item',
          id: 'desktop',
          label: 'Desktop',
          icon: 'monitor',
          disabled: true,
          disabledText: 'Available in the desktop app'
        }
      ]}
    >
      <span>Page content</span>
    </SidebarWindow>
  ))
  const editor = await screen.findByRole('button', { name: 'Editor' })
  vi.useFakeTimers()
  try {
    fireEvent.pointerOver(editor, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 500 })
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    flush()
    expect(screen.getByRole('button', { name: 'Editor' })).toBe(editor)
    expect(editor.getAttribute('title')).toBeNull()
    fireEvent.pointerOver(editor, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    expect(screen.getByRole('tooltip').textContent).toBe('Editor')
    fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 500 })
    vi.advanceTimersByTime(101)
    flush()
    const desktop = screen.getByRole('button', { name: 'Desktop' })
    fireEvent.pointerOver(desktop, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    expect(screen.getByRole('tooltip').textContent).toBe('Desktop')
    expect(desktop.getAttribute('title')).toBeNull()
    fireEvent.click(desktop)
    expect(selected).not.toHaveBeenCalled()
    expect(view.container.querySelector('[title]')).toBeNull()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})
