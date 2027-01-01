import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createEffect, createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { ContextMenu } from './overlays'
import {
  treeRenameKey,
  VirtualTree,
  type VirtualTreeHandle,
  type VirtualTreeProps
} from './virtual-tree'

type Item = { id: string; name: string; level?: number; expanded?: boolean; disabled?: boolean }
const items = (count: number): Item[] =>
  Array.from({ length: count }, (_, index) => ({ id: `row-${index}`, name: `Row ${index}` }))

async function controlled(
  initial: Item[],
  extra: Pick<
    VirtualTreeProps<Item>,
    'onOpen' | 'onRename' | 'onExpand' | 'onCollapse' | 'isSelectable'
  > = {}
) {
  let api!: VirtualTreeHandle<Item>
  let replace!: (next: Item[]) => void
  let selection!: () => readonly string[]
  const result = render(() => {
    const [rows, setRows] = createSignal(initial)
    const [focused, setFocused] = createSignal<string | null>(null)
    const [selected, setSelected] = createSignal<readonly string[]>([])
    replace = setRows
    selection = selected
    return (
      <VirtualTree
        items={rows()}
        itemKey={item => item.id}
        label="Files"
        multiselect
        focused={focused()}
        onFocusedChange={setFocused}
        selection={selected()}
        onSelectionChange={setSelected}
        rowDisabled={item => !!item.disabled}
        rowLevel={item => item.level}
        rowExpanded={item => item.expanded}
        typeAheadLabel={item => item.name}
        {...extra}
        ref={value => {
          api = value
        }}
        renderRow={context => (
          <span data-selected={context.selected ? 'yes' : 'no'}>
            {context.item.name}
            <input aria-label={`Rename ${context.item.id}`} />
            <button>Action</button>
          </span>
        )}
      />
    )
  })
  await settled()
  const tree = result.getByRole('tree')
  /** Keys go to the row that has focus, which ui-sdk moves as they navigate. */
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement!, { key, ...init })
    await settled()
  }
  const focusedKey = () => (document.activeElement as HTMLElement | null)?.dataset.treeKey
  return { ...result, api, replace, selection, tree, press, focusedKey }
}

describe('VirtualTree', () => {
  it('reveals a row by the real height before the observer reports one', async () => {
    const result = await controlled(items(1000))
    Object.defineProperty(result.tree, 'clientHeight', { value: 150 })
    result.api.reveal('row-500', { align: 'center' })
    await settled()
    const top = 500 * 24 + 4 - result.tree.scrollTop
    expect(top).toBe((150 - 24) / 2)
  })
  it('keeps its rows and position while it is hidden', async () => {
    let resize!: (height: number) => void
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(report: (entries: object[]) => void) {
          resize = height => report([{ contentRect: { height } }])
        }
        observe() {}
        disconnect() {}
      }
    )
    const result = await controlled(items(1000))
    let shown = 0
    Object.defineProperty(result.tree, 'clientHeight', { get: () => shown })
    const count = async (height: number) => {
      shown = height
      // Hiding an element makes the browser forget its position.
      if (!height) result.tree.scrollTop = 0
      resize(height)
      await settled()
      return result.getAllByRole('treeitem').length
    }
    const tall = await count(960)
    expect(tall).toBeGreaterThan(40)
    result.tree.scrollTop = 4800
    fireEvent.scroll(result.tree)
    expect(await count(0)).toBe(tall)
    expect(await count(960)).toBe(tall)
    expect(result.tree.scrollTop).toBe(4800)
    await count(0)
    result.api.reveal('row-900', { align: 'start' })
    await settled()
    result.tree.scrollTop = 0
    await count(960)
    expect(result.tree.scrollTop).toBe(900 * 24)
    vi.unstubAllGlobals()
  })
  it('windows thousands of rows and keeps the focused offscreen row mounted with its position', async () => {
    const result = await controlled(items(1000))
    expect(result.getAllByRole('treeitem').length).toBeLessThan(40)
    expect(result.api.reveal('row-900', { focus: true })).toBe(true)
    await settled()
    const active = document.activeElement as HTMLElement
    expect(active.dataset.treeKey).toBe('row-900')
    expect(active.getAttribute('aria-setsize')).toBe('1000')
    expect(active.getAttribute('aria-posinset')).toBe('901')
    result.tree.scrollTop = 0
    fireEvent.scroll(result.tree)
    await settled()
    expect(result.api.rowElement('row-900')).toBe(active)
    expect(document.activeElement).toBe(active)
    expect(result.getAllByRole('treeitem').length).toBeLessThan(40)
    expect(result.api.reveal('missing')).toBe(false)
  })

  it('leaves a plain primary mousedown uncancelled so draggable rows can start native drags', async () => {
    const result = await controlled(items(6))
    const row = result.api.rowElement('row-2')!
    expect(fireEvent.mouseDown(row)).toBe(true)
    expect(fireEvent.mouseDown(row, { shiftKey: true })).toBe(false)
  })

  it('preserves keyed row and inline input identity while replacement rows reorder', async () => {
    const result = await controlled(items(6))
    const row = result.api.rowElement('row-2')!
    const input = row.querySelector('input')!
    input.value = 'unsaved rename'
    fireEvent.mouseDown(row)
    await settled()
    expect(row.querySelector('span')!.dataset.selected).toBe('yes')
    expect(row.querySelector('input')).toBe(input)
    result.replace([
      items(6)[2]!,
      { id: 'new', name: 'New file' },
      ...items(6).filter(item => item.id !== 'row-2')
    ])
    await settled()
    expect(result.api.rowElement('row-2')).toBe(row)
    expect(row.querySelector('input')).toBe(input)
    expect(input.value).toBe('unsaved rename')
    expect(row.getAttribute('aria-posinset')).toBe('1')
    expect(row.getAttribute('aria-setsize')).toBe('7')
    result.replace([{ id: 'row-2', name: 'Changed label' }])
    await settled()
    expect(result.api.rowElement('row-2')).toBe(row)
    expect(row.textContent).toContain('Changed label')
    expect(row.querySelector('input')).toBe(input)
  })

  it('clears selection on Escape when a group header has focus', async () => {
    const result = await controlled(items(4), {
      isSelectable: item => ['row-1', 'row-3'].includes(item.id)
    })
    result.api.focus()
    await settled()
    expect(result.focusedKey()).toBe('row-0')
    await result.press('a', { ctrlKey: true })
    expect(result.selection()).toEqual(['row-1', 'row-3'])
    await result.press('Escape')
    expect(result.selection()).toEqual([])
    expect(result.focusedKey()).toBe('row-0')
  })

  it('pages to selectable rows inside leading and trailing group headers', async () => {
    const result = await controlled(items(5), {
      isSelectable: item => ['row-1', 'row-3'].includes(item.id)
    })
    result.api.focus()
    await settled()
    await result.press('ArrowDown')
    expect(result.focusedKey()).toBe('row-1')
    await result.press('PageDown')
    expect(result.focusedKey()).toBe('row-3')
    await result.press('PageUp')
    expect(result.focusedKey()).toBe('row-1')
  })

  it('handles keyboard ranges, independent modifier focus, disabled rows and tree actions', async () => {
    const opened = vi.fn(),
      expanded = vi.fn(),
      collapsed = vi.fn()
    const result = await controlled(
      [
        { id: 'root', name: 'Root', expanded: false },
        { id: 'skip', name: 'Unavailable', disabled: true },
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' }
      ],
      { onOpen: opened, onExpand: expanded, onCollapse: collapsed }
    )
    result.api.focus()
    await settled()
    expect(result.focusedKey()).toBe('root')
    await result.press('ArrowDown')
    expect(result.focusedKey()).toBe('a')
    await result.press('ArrowUp')
    expect(result.selection()).toEqual(['root'])
    await result.press('ArrowDown', { shiftKey: true })
    expect(result.selection()).toEqual(['root', 'a'])
    await result.press('ArrowDown', { ctrlKey: true })
    expect(result.selection()).toEqual(['root', 'a'])
    expect(result.focusedKey()).toBe('b')
    await result.press(' ', { ctrlKey: true })
    expect(result.selection()).toEqual(['root', 'a', 'b'])
    await result.press('ArrowRight')
    await result.press('ArrowLeft')
    await result.press('Enter', { altKey: true })
    expect(expanded).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
    expect(collapsed).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), {
      pinned: true,
      side: true,
      repeat: false
    })
    await result.press('a', { ctrlKey: true })
    expect(result.selection()).toEqual(['root', 'a', 'b'])
    await result.press('Escape')
    expect(result.selection()).toEqual(['b'])
  })

  it('renames with F2 everywhere and opens with Enter outside Apple platforms', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    try {
      expect(treeRenameKey()).toBe('F2')
      const opened = vi.fn(),
        renamed = vi.fn()
      const result = await controlled(items(3), { onOpen: opened, onRename: renamed })
      result.api.focus()
      await settled()
      await result.press('F2')
      expect(renamed).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-0' }))
      await result.press('Enter')
      expect(renamed).toHaveBeenCalledTimes(1)
      expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-0' }), {
        pinned: true,
        side: false,
        repeat: false
      })
    } finally {
      platform.mockRestore()
    }
  })

  it('renames with Enter on Apple platforms, where ⌘↓ opens', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    try {
      expect(treeRenameKey()).toBe('Enter')
      const opened = vi.fn(),
        renamed = vi.fn()
      const result = await controlled(items(3), { onOpen: opened, onRename: renamed })
      result.api.focus()
      await settled()
      await result.press('ArrowDown')
      await result.press('Enter')
      expect(renamed).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-1' }))
      expect(opened).not.toHaveBeenCalled()
      await result.press('ArrowDown', { metaKey: true })
      expect(result.focusedKey()).toBe('row-1')
      expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-1' }), {
        pinned: true,
        side: false,
        repeat: false
      })
      await result.press('Enter', { altKey: true })
      expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-1' }), {
        pinned: true,
        side: true,
        repeat: false
      })
      expect(renamed).toHaveBeenCalledTimes(1)
      await result.press('Enter', { repeat: true })
      await result.press('F2', { repeat: true })
      expect(renamed).toHaveBeenCalledTimes(1)
      await result.press('ArrowDown', { shiftKey: true })
      expect(result.selection()).toEqual(['row-1', 'row-2'])
      await result.press('Enter')
      expect(renamed).toHaveBeenCalledTimes(1)
      expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-2' }), {
        pinned: true,
        side: false,
        repeat: false
      })
      // Without a rename handler, Enter still opens.
      result.unmount()
      const plain = await controlled(items(2), { onOpen: opened })
      plain.api.focus()
      await settled()
      await plain.press('Enter')
      expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'row-0' }), {
        pinned: true,
        side: false,
        repeat: false
      })
    } finally {
      platform.mockRestore()
    }
  })

  it('provides sibling positions, typeahead and native actions without stealing inline controls', async () => {
    const opened = vi.fn()
    const result = await controlled(
      [
        { id: 'root', name: 'Root', expanded: true },
        { id: 'a', name: 'Alpha', level: 2 },
        { id: 'b', name: 'Beta', level: 2 },
        { id: 'z', name: 'Zebra' }
      ],
      { onOpen: opened }
    )
    expect(result.api.rowElement('a')!.getAttribute('aria-level')).toBe('2')
    expect(result.api.rowElement('a')!.getAttribute('aria-setsize')).toBe('2')
    expect(result.api.rowElement('z')!.getAttribute('aria-posinset')).toBe('2')
    result.api.focus()
    await settled()
    await result.press('b')
    expect(result.focusedKey()).toBe('b')
    expect(result.selection()).toEqual(['b'])
    const input = result.api.rowElement('a')!.querySelector('input')!
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'z' })
    fireEvent.mouseDown(input)
    fireEvent.click(input)
    await settled()
    expect(document.activeElement).toBe(input)
    expect(result.selection()).toEqual(['b'])
    expect(opened).not.toHaveBeenCalled()
    const row = result.api.rowElement('a')!
    fireEvent.mouseDown(row)
    fireEvent.click(row, { detail: 2, altKey: true })
    await settled()
    expect(result.selection()).toEqual(['a'])
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), {
      pinned: true,
      side: true,
      repeat: true
    })
  })

  it('prepares context targets before parent menus and restores the tree focus owner', async () => {
    let api!: VirtualTreeHandle<Item>
    const captured = vi.fn()
    const resolved = vi.fn()
    render(() => {
      const [context, setContext] = createSignal<Item | null>(null)
      return (
        <ContextMenu
          ariaLabel="Files menu"
          triggerTabIndex={-1}
          returnFocus={() => api?.element}
          groups={[
            [
              {
                id: 'open',
                label: context()?.name ?? 'Empty',
                onSelect: () => resolved(context()?.id)
              }
            ]
          ]}
        >
          <VirtualTree
            items={items(3)}
            itemKey={item => item.id}
            label="Context files"
            ref={value => {
              api = value
            }}
            onContextMenu={(event, item, selection) => {
              captured(
                item?.id,
                selection.map(item => item.id)
              )
              setContext(item)
            }}
            renderRow={context => <span>{context.item.name}</span>}
          />
        </ContextMenu>
      )
    })
    await settled()
    fireEvent.contextMenu(api.rowElement('row-2')!, { button: 2, clientX: 10, clientY: 10 })
    flush()
    expect(captured).toHaveBeenCalledWith('row-2', ['row-2'])
    const command = await screen.findByRole('menuitem', { name: 'Row 2' })
    fireEvent.keyDown(command, { key: 'Escape' })
    flush()
    // Focus handed to the tree goes on to its focused row.
    await vi.waitFor(() => expect(document.activeElement).toBe(api.rowElement('row-2')))
    fireEvent.keyDown(document.activeElement!, { key: 'ContextMenu' })
    flush()
    const opened = await screen.findByRole('menuitem', { name: 'Row 2' })
    // Keys act on the highlighted item.
    fireEvent.keyDown(opened, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(opened, { key: 'Enter' })
    flush()
    expect(resolved).toHaveBeenCalledWith('row-2')
  })

  it('reads only nearby rows to extend a small selection in a large tree', async () => {
    const read = vi.fn((row: number) => row)
    const selection = vi.fn()
    const result = render(() => (
      <VirtualTree
        label="Lazy files"
        items={{
          length: 10_000,
          at: read,
          rowOf: Number,
          placeOf: row => ({ level: 1, parent: -1, position: row + 1, siblings: 10_000 })
        }}
        itemKey={String}
        multiselect
        onSelectionChange={selection}
        renderRow={row => String(row.item)}
      />
    ))
    await settled()
    const rows = result.getAllByRole('treeitem')
    fireEvent.mouseDown(rows[3]!)
    flush()
    read.mockClear()
    fireEvent.mouseDown(rows[1]!, { shiftKey: true })
    flush()
    expect(selection).toHaveBeenLastCalledWith(['1', '2', '3'], '1')
    expect(read.mock.calls.length).toBeLessThan(100)
  })

  it('combines pointer ranges and modifier selection while keeping right-click selection intact', async () => {
    const result = await controlled(items(8))
    fireEvent.mouseDown(result.api.rowElement('row-1')!)
    flush()
    fireEvent.mouseDown(result.api.rowElement('row-3')!, { shiftKey: true })
    flush()
    expect(result.selection()).toEqual(['row-1', 'row-2', 'row-3'])
    fireEvent.mouseDown(result.api.rowElement('row-6')!, { ctrlKey: true })
    flush()
    expect(result.selection()).toEqual(['row-1', 'row-2', 'row-3', 'row-6'])
    fireEvent.mouseDown(result.api.rowElement('row-2')!, { button: 2 })
    flush()
    expect(result.selection()).toEqual(['row-1', 'row-2', 'row-3', 'row-6'])
    fireEvent.mouseDown(result.api.rowElement('row-7')!, { button: 2 })
    flush()
    expect(result.selection()).toEqual(['row-7'])
  })

  it('supports imperative reveal from an owned effect without accidental reactive reads', async () => {
    const warned = vi.spyOn(console, 'warn')
    let request!: (key: string) => void
    render(() => {
      const [rows] = createSignal(items(40))
      const [key, setKey] = createSignal('row-8')
      const [api, setApi] = createSignal<VirtualTreeHandle<Item> | undefined>(undefined)
      request = setKey
      createEffect(
        () => ({ key: key(), api: api() }),
        ({ key, api }) => {
          api?.reveal(key, { focus: true })
        }
      )
      return (
        <VirtualTree
          items={rows()}
          itemKey={item => item.id}
          label="Revealed files"
          ref={setApi}
          renderRow={context => context.item.name}
        />
      )
    })
    await settled()
    const focusedKey = () => (document.activeElement as HTMLElement | null)?.dataset.treeKey
    expect(focusedKey()).toBe('row-8')
    request('row-35')
    await settled()
    expect(focusedKey()).toBe('row-35')
    expect(warned.mock.calls.flat().join('\n')).not.toContain('STRICT_READ_UNTRACKED')
    warned.mockRestore()
  })
})

it('keeps a nonselectable inline editor enabled in the accessibility tree', async () => {
  const opened = vi.fn()
  const result = render(() => (
    <VirtualTree
      items={[
        { id: 'create', input: true },
        { id: 'blocked', input: false }
      ]}
      itemKey={item => item.id}
      label="Editable files"
      isSelectable={item => !item.input}
      rowDisabled={item => item.id === 'blocked'}
      onOpen={opened}
      renderRow={context =>
        context.item.input ? <input aria-label="New file name" /> : 'Unavailable'
      }
    />
  ))
  await settled()
  const input = result.getByRole('textbox', { name: 'New file name' }) as HTMLInputElement
  expect(input.closest('[aria-disabled="true"]')).toBeNull()
  expect(input.disabled).toBe(false)
  expect(input.closest('[role="treeitem"]')!.hasAttribute('aria-selected')).toBe(false)
  input.focus()
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input.closest('[role="treeitem"]')!, { key: 'Enter' })
  expect(opened).not.toHaveBeenCalled()
  expect(result.getByRole('treeitem', { name: 'Unavailable' }).getAttribute('aria-disabled')).toBe(
    'true'
  )
})

it('preserves tree focus and DOM nodes when items are replaced with unchanged hierarchy', async () => {
  const [items, setItems] = createSignal([
    { id: 'folder', label: 'folder', level: 1, expanded: true, badge: 0 },
    { id: 'file', label: 'file.json', level: 2, expanded: undefined, badge: 0 }
  ])
  const result = render(() => (
    <VirtualTree
      items={items()}
      itemKey={item => item.id}
      label="Files"
      typeAheadLabel={item => item.label}
      rowLevel={item => item.level}
      rowExpanded={item => item.expanded}
      renderRow={context => `${context.item.label}:${context.item.badge}`}
    />
  ))
  await settled()
  const row = result.getByRole('treeitem', { name: 'file.json:0' })
  row.focus()
  expect(document.activeElement).toBe(row)
  setItems([
    { id: 'folder', label: 'folder', level: 1, expanded: true, badge: 3 },
    { id: 'file', label: 'file.json', level: 2, expanded: undefined, badge: 3 }
  ])
  await settled()
  expect(document.activeElement).toBe(row)
  expect(row.textContent).toBe('file.json:3')
})
