import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import {
  Tree,
  TreeActionButton,
  TreeDescription,
  TreeIcon,
  TreeIndent,
  TreeLabel,
  TreeRow,
  type TreeHandle
} from './tree'

it('resolves custom composition under its row context once and updates inherited selection without remounting slots', () => {
  const capture = OBSERVE!.diagnostics.capture()
  try {
    const mounted = vi.fn()
    let select!: (value: boolean) => unknown
    let focus!: (value: boolean) => unknown
    function CustomIcon() {
      mounted('icon')
      return <TreeIcon name="file" color="#123456" />
    }
    function CustomLabel() {
      mounted('label')
      return (
        <>
          <TreeLabel label="Custom file" />
          <TreeDescription>Project file</TreeDescription>
        </>
      )
    }
    function CustomAction() {
      mounted('action')
      return <button>More file actions</button>
    }
    const view = render(() => {
      const [selected, setSelected] = createSignal(false)
      const [focused, setFocused] = createSignal(false)
      select = setSelected
      focus = setFocused
      return (
        <TreeRow
          label="Custom file"
          selected={selected()}
          focused={focused()}
          leading={
            <>
              <TreeIndent depth={1} />
              <CustomIcon />
              <TreeIcon name="file-code" class="custom-class-icon" />
            </>
          }
          actions={<CustomAction />}
        >
          <CustomLabel />
        </TreeRow>
      )
    })
    flush()
    const icon = view.container.querySelector<HTMLElement>('.salp-tree-icon')!
    const label = view.getByText('Custom file')
    const action = view.getByRole('button', { name: 'More file actions' })
    expect(icon.style.color).toBe('rgb(18, 52, 86)')
    const row = view.container.querySelector('[data-slot="row"]')!
    expect(row.hasAttribute('data-selected')).toBe(false)
    select(true)
    focus(true)
    flush()
    expect(view.container.querySelector('.salp-tree-icon')).toBe(icon)
    expect(icon.style.color).toBe('rgb(18, 52, 86)')
    expect(view.container.querySelector<HTMLElement>('.custom-class-icon')!.style.color).toBe('')
    // The parts take their colors from the row's own attributes.
    expect(row.hasAttribute('data-selected')).toBe(true)
    expect(row.hasAttribute('data-focused')).toBe(true)
    expect(view.getByText('Custom file')).toBe(label)
    expect(view.getByRole('button', { name: 'More file actions' })).toBe(action)
    select(false)
    flush()
    expect(icon.style.color).toBe('rgb(18, 52, 86)')
    expect(mounted.mock.calls.map(call => call[0])).toEqual(['icon', 'label', 'action'])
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

describe('Tree behavior composition', () => {
  it('preserves semantic navigation and inline owners while disabled row actions stay inert', async () => {
    type Row = { id: string; name: string; disabled?: boolean; input?: boolean }
    const initial: Row[] = [
      { id: 'open', name: 'Open file' },
      { id: 'blocked', name: 'Generated file', disabled: true },
      { id: 'create', name: 'New file', input: true }
    ]
    const opened = vi.fn()
    const action = vi.fn()
    let replace!: (rows: Row[]) => unknown
    let api!: TreeHandle<Row>
    const view = render(() => {
      const [rows, setRows] = createSignal(initial)
      const [selected, setSelected] = createSignal<readonly string[]>([])
      const [focused, setFocused] = createSignal<string | null>(null)
      replace = setRows
      return (
        <Tree
          items={rows()}
          itemKey={row => row.id}
          label="Files"
          rowDisabled={row => !!row.disabled}
          isSelectable={row => !row.input}
          selection={selected()}
          onSelectionChange={setSelected}
          focused={focused()}
          onFocusedChange={setFocused}
          onOpen={opened}
          ref={value => {
            api = value
          }}
          renderRow={context => (
            <TreeRow
              label={context.item.name}
              selected={context.selected}
              focused={context.focused}
              disabled={context.item.disabled}
              actions={<button onClick={action}>Action for {context.item.name}</button>}
            >
              {context.item.input ? <input aria-label="New file name" /> : undefined}
            </TreeRow>
          )}
        />
      )
    })
    await settled()
    view.getByRole('tree', { name: 'Files' })
    const row = api.rowElement('open')!
    fireEvent.mouseDown(row)
    await settled()
    expect(row.getAttribute('aria-selected')).toBe('true')
    api.focus()
    await settled()
    expect(document.activeElement).toBe(row)
    const unavailable = api.rowElement('blocked')!
    expect(unavailable.getAttribute('aria-disabled')).toBe('true')
    const blockedAction = view.getByRole('button', {
      name: 'Action for Generated file',
      hidden: true
    })
    expect(blockedAction.closest('[inert]')).not.toBeNull()
    fireEvent.click(blockedAction)
    expect(action).not.toHaveBeenCalled()
    const input = view.getByRole('textbox', { name: 'New file name' }) as HTMLInputElement
    expect(input.closest('[aria-disabled="true"]')).toBeNull()
    input.value = 'unsaved.json'
    input.focus()
    replace(initial.map(item => ({ ...item })))
    flush()
    expect(view.getByRole('textbox', { name: 'New file name' })).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('unsaved.json')
    fireEvent.click(view.getByRole('button', { name: 'Action for Open file' }))
    expect(action).toHaveBeenCalledTimes(1)
    expect(opened).not.toHaveBeenCalled()
  })

  it('updates highlighted labels without losing their accessible text or identity', () => {
    let update!: (label: string) => unknown
    const view = render(() => {
      const [label, setLabel] = createSignal('Player.json')
      update = setLabel
      return <TreeLabel label={label()} highlights={[[0, 6]]} />
    })
    flush()
    const label = view.container.querySelector('[data-slot="label"]')!
    expect(label.textContent).toBe('Player.json')
    expect(label.querySelector('mark')?.textContent).toBe('Player')
    update('Entity.json')
    flush()
    expect(view.container.querySelector('[data-slot="label"]')).toBe(label)
    expect(label.textContent).toBe('Entity.json')
  })
})

it('keeps shared tree-action placeholders owned once and inherits disabled row guards', () => {
  const mounted = vi.fn(),
    selected = vi.fn()
  let disable!: (value: boolean) => unknown
  function Status() {
    mounted()
    return <span>Unsaved</span>
  }
  const view = render(() => {
    const [disabled, setDisabled] = createSignal(false)
    disable = setDisabled
    return (
      <TreeRow
        label="Draft.json"
        disabled={disabled()}
        actions={
          <TreeActionButton
            icon="x"
            label="Close draft"
            placeholder={<Status />}
            onClick={selected}
          />
        }
      />
    )
  })
  flush()
  const button = view.getByRole('button', { name: 'Close draft' }) as HTMLButtonElement
  fireEvent.click(button)
  expect(selected).toHaveBeenCalledOnce()
  disable(true)
  flush()
  expect(button.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(button)
  expect(selected).toHaveBeenCalledOnce()
  disable(false)
  flush()
  expect(view.getByRole('button', { name: 'Close draft' })).toBe(button)
  expect(mounted).toHaveBeenCalledOnce()
})

it('keeps an explicitly sized tree action stable while size and availability change', () => {
  const run = vi.fn()
  let resize!: (size: 'xs' | 'sm') => unknown
  let disable!: (value: boolean) => unknown
  const view = render(() => {
    const [size, setSize] = createSignal<'xs' | 'sm'>('xs')
    const [disabled, setDisabled] = createSignal(false)
    resize = setSize
    disable = setDisabled
    return (
      <TreeRow
        label="File"
        actions={
          <TreeActionButton
            icon="plus"
            label="Add file"
            size={size()}
            disabled={disabled()}
            reveal="always"
            onClick={run}
          />
        }
      />
    )
  })
  flush()
  const button = view.getByRole('button', { name: 'Add file' }) as HTMLButtonElement
  const slot = button.closest('[data-tree-action]')!
  resize('sm')
  flush()
  expect(view.getByRole('button', { name: 'Add file' })).toBe(button)
  expect(button.closest('[data-tree-action]')).toBe(slot)
  expect(button.getAttribute('data-size')).toBe('sm')
  fireEvent.click(button)
  expect(run).toHaveBeenCalledOnce()
  disable(true)
  flush()
  fireEvent.click(button)
  expect(run).toHaveBeenCalledOnce()
  expect(button.getAttribute('aria-disabled')).toBe('true')
})

it('scrolls without creating rows, and moving the cursor only touches the row it leaves and the one it enters', async () => {
  const items = Array.from({ length: 5000 }, (_, index) => `file ${index}`)
  const mounted = vi.fn()
  let handle!: TreeHandle<string>
  const view = render(() => {
    const [selection, setSelection] = createSignal<readonly string[]>([items[0]!])
    return (
      <Tree
        ref={value => (handle = value)}
        items={items}
        itemKey={item => item}
        label="Files"
        selection={selection()}
        onSelectionChange={setSelection}
        renderRow={context => {
          mounted()
          return (
            <TreeRow
              label={context.item}
              icon="file"
              selected={context.selected}
              focused={context.focused}
            />
          )
        }}
      />
    )
  })
  await settled()
  const tree = view.getByRole('tree', { name: 'Files' })
  const rows = new Set(tree.querySelectorAll('[role=treeitem]'))
  expect(mounted).toHaveBeenCalledTimes(rows.size)
  for (const top of [500, 60_000, 0]) {
    tree.scrollTop = top
    fireEvent.scroll(tree)
    await settled()
    expect(view.getByText(`file ${Math.floor(top / 24) + 2}`)).toBeDefined()
  }
  expect(mounted).toHaveBeenCalledTimes(rows.size)
  expect(new Set(tree.querySelectorAll('[role=treeitem]'))).toEqual(rows)

  const rowOf = (index: number) => view.getByRole('treeitem', { name: `file ${index}` })
  rowOf(0).focus()
  await settled()
  const touched = new Set<Element | null>()
  const observer = new MutationObserver(records => {
    for (const { target } of records) touched.add((target as Element).closest('[role=treeitem]'))
  })
  observer.observe(tree, { attributes: true, childList: true, characterData: true, subtree: true })
  fireEvent.keyDown(rowOf(0), { key: 'ArrowDown' })
  await settled()
  expect(document.activeElement).toBe(rowOf(1))
  expect(touched).toEqual(new Set([rowOf(0), rowOf(1)]))
  // The Explorer does this for the file of another tab.
  touched.clear()
  handle.reveal('file 5', { align: 'auto' })
  await settled()
  observer.disconnect()
  expect(touched).toEqual(new Set([rowOf(1), rowOf(5)]))
  view.unmount()
})
