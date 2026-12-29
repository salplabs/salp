import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush, OBSERVE, onSettled, Show } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { SectionActions, SectionHeader, SectionMenu } from './section'
import { SidebarInlineInput } from './sidebar'
import type { SidebarAction } from './sidebar-types'

it('keeps header slots owned once and controls expansion without nesting action buttons', () => {
  const capture = OBSERVE!.diagnostics.capture()
  try {
    const mounted = vi.fn()
    const disposed = vi.fn()
    function Slot(props: { name: string }) {
      mounted(props.name)
      return <span>{props.name}</span>
    }
    function Action() {
      mounted('action')
      onSettled(() => () => disposed('action'))
      return <button>New file</button>
    }
    const view = render(() => {
      const [expanded, setExpanded] = createSignal(true)
      return (
        <SectionHeader
          title={<Slot name="Files" />}
          leading={<Slot name="Folder" />}
          extra={<Slot name="Project" />}
          count={3}
          expanded={expanded()}
          onExpandedChange={setExpanded}
          controlsId="file-body"
          headerActions={<Action />}
        />
      )
    })
    flush()
    const toggle = view.getByRole('button', { name: 'Folder Files Project' })
    const action = view.getByRole('button', { name: 'New file' })
    expect(toggle.contains(action)).toBe(false)
    expect(toggle.getAttribute('aria-controls')).toBe('file-body')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('button', { name: 'New file' })).toBeNull()
    expect(disposed).toHaveBeenCalledExactlyOnceWith('action')
    fireEvent.click(toggle)
    flush()
    expect(view.getByRole('button', { name: 'Folder Files Project' })).toBe(toggle)
    for (const name of ['Files', 'Folder', 'Project'])
      expect(mounted.mock.calls.filter(call => call[0] === name).length).toBe(1)
    expect(mounted.mock.calls.filter(call => call[0] === 'action').length).toBe(2)
    expect(
      capture.events.filter(
        event =>
          event.code === 'STRICT_READ_UNTRACKED' ||
          event.code === 'PRIMITIVE_IN_EFFECT_CALLBACK' ||
          event.code === 'REACTIVE_WRITE_IN_OWNED_SCOPE'
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})

it('renders a regular heading when expansion is not supplied', () => {
  const view = render(() => (
    <SectionHeader title="Results" icon="search" headerActions={<button>Refresh results</button>} />
  ))
  flush()
  expect(view.getByRole('heading', { name: 'Results', level: 3 })).toBeDefined()
  expect(view.getAllByRole('button').length).toBe(1)
  expect(
    view
      .getByRole('button', { name: 'Refresh results' })
      .closest('button')!
      .parentElement!.closest('button')
  ).toBeNull()
})

it('shares inline and overflow descriptors while keeping menu identity and current availability', async () => {
  const run = vi.fn()
  const inline = vi.fn()
  let replace!: (actions: SidebarAction[]) => unknown
  const initial: SidebarAction[] = [
    { id: 'inline', label: 'New file', icon: 'file-plus', run: inline },
    { id: 'hidden', label: 'Internal action', icon: 'bug', hidden: true, overflow: true, run },
    {
      id: 'busy',
      label: 'Index project',
      icon: 'refresh-cw',
      overflow: true,
      loading: true,
      group: 'project',
      kbds: ['⌘', 'R'],
      run
    },
    {
      id: 'disabled',
      label: 'Publish project',
      icon: 'upload',
      overflow: true,
      disabled: true,
      group: 'project',
      run
    },
    {
      id: 'danger',
      label: 'Delete project',
      icon: 'trash-2',
      overflow: true,
      group: 'manage',
      color: 'error',
      run
    }
  ]
  const view = render(() => {
    const [actions, setActions] = createSignal(initial)
    replace = setActions
    return <SectionActions actions={actions()} menuLabel="Project actions" />
  })
  flush()
  fireEvent.click(view.getByRole('button', { name: 'New file' }))
  expect(inline).toHaveBeenCalledTimes(1)
  const trigger = view.getByRole('button', { name: 'Project actions' })
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  flush()
  const busy = await screen.findByRole('menuitem', { name: 'Index project' })
  const disabled = screen.getByRole('menuitem', { name: 'Publish project' })
  expect(busy.getAttribute('aria-disabled')).toBe('true')
  expect(busy.getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByRole('menuitem', { name: 'Internal action' })).toBeNull()
  expect(screen.queryByRole('menuitem', { name: 'New file' })).toBeNull()
  expect(screen.getByRole('separator')).toBeDefined()
  expect(screen.getByText('⌘+R')).toBeDefined()
  fireEvent.keyDown(busy, { key: 'Enter' })
  fireEvent.keyDown(disabled, { key: 'Enter' })
  expect(run).not.toHaveBeenCalled()
  replace(
    initial.map(action => (action.id === 'busy' ? { ...action, loading: false } : { ...action }))
  )
  flush()
  expect(screen.getByRole('menuitem', { name: 'Index project' })).toBe(busy)
  expect(view.getByRole('button', { name: 'Project actions', hidden: true })).toBe(trigger)
  fireEvent.keyDown(busy, { key: 'Enter' })
  flush()
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
})

it('omits empty menus and prevents retained inline controls from running after their owner is disposed', () => {
  const run = vi.fn()
  const empty = render(() => (
    <SectionMenu actions={[{ id: 'hidden', label: 'Hidden', icon: 'file', hidden: true, run }]} />
  ))
  flush()
  expect(empty.queryByRole('button')).toBeNull()
  empty.unmount()
  const view = render(() => (
    <SectionActions actions={[{ id: 'open', label: 'Open file', icon: 'file', run }]} />
  ))
  flush()
  const button = view.getByRole('button', { name: 'Open file' })
  view.unmount()
  button.click()
  expect(run).not.toHaveBeenCalled()
})

it('hands closing section actions to inline inputs after popup focus release', async () => {
  const canceled = vi.fn()
  const run = vi.fn()
  render(() => {
    const [editing, setEditing] = createSignal(false)
    return (
      <>
        <SectionMenu
          ariaLabel="Files actions"
          actions={[
            {
              id: 'create',
              label: 'New file…',
              icon: 'file-plus',
              run: () => {
                run()
                setEditing(true)
              }
            }
          ]}
        />
        <Show when={editing()}>
          <SidebarInlineInput
            value="new.json"
            label="New file name"
            onValueChange={vi.fn()}
            onCommit={vi.fn()}
            onCancel={canceled}
          />
        </Show>
      </>
    )
  })
  flush()
  fireEvent.keyDown(screen.getByRole('button', { name: 'Files actions' }), { key: 'ArrowDown' })
  flush()
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'New file…' }), { key: 'Enter' })
  flush()
  const input = await screen.findByRole('textbox', { name: 'New file name' })
  await vi.waitFor(() => expect(document.activeElement).toBe(input))
  expect(canceled).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
})

it('keeps checkbox actions immediate and open while guarding current availability', async () => {
  const run = vi.fn()
  let disable!: () => void
  render(() => {
    const [disabled, setDisabled] = createSignal(false)
    disable = () => setDisabled(true)
    return (
      <SectionMenu
        ariaLabel="View actions"
        actions={[
          {
            id: 'autosave',
            label: 'Auto save',
            icon: 'save',
            active: true,
            disabled: disabled(),
            run
          }
        ]}
      />
    )
  })
  flush()
  fireEvent.keyDown(screen.getByRole('button', { name: 'View actions' }), { key: 'ArrowDown' })
  flush()
  const item = await screen.findByRole('menuitemcheckbox', { name: 'Auto save' })
  fireEvent.keyDown(item, { key: 'Enter' })
  flush()
  expect(run).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('menuitemcheckbox', { name: 'Auto save' })).toBe(item)
  disable()
  flush()
  fireEvent.keyDown(item, { key: 'Enter' })
  expect(run).toHaveBeenCalledTimes(1)
})

it('uses controlled pressed semantics for inline toggle actions without changing ordinary commands', () => {
  const run = vi.fn()
  const command = vi.fn()
  let publish!: (actions: SidebarAction[]) => unknown
  const initial: SidebarAction[] = [
    { id: 'view', label: 'Show details', icon: 'list', active: false, run },
    { id: 'refresh', label: 'Refresh results', icon: 'refresh-cw', run: command }
  ]
  const view = render(() => {
    const [actions, setActions] = createSignal(initial)
    publish = setActions
    return <SectionActions actions={actions()} />
  })
  flush()
  const toggle = view.getByRole('button', { name: 'Show details' }) as HTMLButtonElement
  const refresh = view.getByRole('button', { name: 'Refresh results' })
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  expect(refresh.hasAttribute('aria-pressed')).toBe(false)
  fireEvent.click(toggle)
  expect(run).toHaveBeenCalledOnce()
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  publish(
    initial.map(action => (action.id === 'view' ? { ...action, active: true } : { ...action }))
  )
  flush()
  expect(view.getByRole('button', { name: 'Show details' })).toBe(toggle)
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  publish(
    initial.map(action =>
      action.id === 'view' ? { ...action, active: true, loading: true } : { ...action }
    )
  )
  flush()
  toggle.click()
  expect(run).toHaveBeenCalledOnce()
  expect(toggle.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(refresh)
  expect(command).toHaveBeenCalledOnce()
  view.unmount()
  refresh.click()
  expect(command).toHaveBeenCalledOnce()
})

it('reads the items of its menu only when it opens, and follows them while open', async () => {
  const [disabled, setDisabled] = createSignal(false)
  const read = vi.fn(disabled)
  const actions: SidebarAction[] = [
    {
      id: 'pull',
      label: 'Pull',
      icon: 'arrow-down',
      overflow: true,
      get disabled() {
        return read()
      },
      run: () => {}
    }
  ]
  const view = render(() => <SectionActions actions={actions} />)
  flush()
  setDisabled(true)
  flush()
  expect(read).not.toHaveBeenCalled()
  fireEvent.keyDown(view.getByRole('button', { name: 'More Actions' }), { key: 'ArrowDown' })
  flush()
  const pull = await screen.findByRole('menuitem', { name: 'Pull' })
  expect(pull.getAttribute('aria-disabled')).toBe('true')
  setDisabled(false)
  flush()
  expect(screen.getByRole('menuitem', { name: 'Pull' }).getAttribute('aria-disabled')).not.toBe(
    'true'
  )
  view.unmount()
})
