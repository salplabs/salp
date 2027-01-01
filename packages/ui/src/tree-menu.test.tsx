import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import type { MenuItem } from './overlays'
import { SidebarInlineInput } from './sidebar'
import { Tree, TreeRow, type TreeHandle } from './tree'
import { TreeContextMenu } from './overlays/context-menu'

const rows = [{ id: 'one', label: 'One.json' }]

describe('shared tree context menus', () => {
  it.each(['command', 'closing checkbox'] as const)(
    'hands focus back to the tree before a %s creates its inline input',
    async kind => {
      let tree!: TreeHandle<(typeof rows)[number]>
      const resolved = vi.fn()
      const globallyResolved = vi.fn()
      const view = render(() => {
        const [editing, setEditing] = createSignal(false)
        return (
          <TreeContextMenu
            ariaLabel="File actions"
            returnFocus={() => tree?.element}
            onSelect={id => globallyResolved(document.activeElement, id)}
            groups={[
              [
                {
                  id: 'rename',
                  label: 'Rename',
                  checked: kind === 'closing checkbox' ? false : undefined,
                  closeOnSelect: true,
                  onSelect: () => {
                    resolved(document.activeElement)
                    setEditing(true)
                  }
                }
              ]
            ]}
          >
            <Tree
              items={rows}
              itemKey={item => item.id}
              label="Files"
              ref={value => {
                tree = value
              }}
              renderRow={context => (
                <TreeRow label={context.item.label}>
                  {editing() ? (
                    <SidebarInlineInput
                      label="Rename"
                      value="One.json"
                      selectStem
                      onValueChange={() => {}}
                      onCommit={() => {}}
                      onCancel={() => {}}
                    />
                  ) : undefined}
                </TreeRow>
              )}
            />
          </TreeContextMenu>
        )
      })
      flush()
      fireEvent.contextMenu(view.getByRole('tree'), { clientX: 20, clientY: 30 })
      flush()
      const rename = screen.getByRole(
        kind === 'closing checkbox' ? 'menuitemcheckbox' : 'menuitem',
        { name: 'Rename' }
      )
      // A pointer-opened menu highlights nothing; keys act on the highlighted item.
      fireEvent.keyDown(rename, { key: 'ArrowDown' })
      flush()
      fireEvent.keyDown(rename, { key: 'Enter' })
      flush()
      await waitFor(() => {
        flush()
        expect(document.activeElement).toBe(view.getByRole('textbox', { name: 'Rename' }))
      })
      // Focus handed to the tree goes on to its row.
      expect(resolved).toHaveBeenCalledOnce()
      expect(tree.element!.contains(resolved.mock.calls[0]![0] as Node)).toBe(true)
      expect(globallyResolved).toHaveBeenCalledExactlyOnceWith(resolved.mock.calls[0]![0], 'rename')
      expect(screen.queryByRole('menu')).toBeNull()
      expect((view.getByRole('textbox') as HTMLInputElement).selectionEnd).toBe(3)
    }
  )

  it('updates a retained checkbox immediately without closing or replaying its command', async () => {
    const selected = vi.fn()
    const globallySelected = vi.fn()
    const view = render(() => {
      const [checked, setChecked] = createSignal(false)
      return (
        <TreeContextMenu
          ariaLabel="View actions"
          onSelect={globallySelected}
          groups={[
            [
              {
                id: 'hidden',
                label: 'Show hidden files',
                checked: checked(),
                onCheckedChange: setChecked,
                closeOnSelect: false,
                onSelect: selected
              }
            ]
          ]}
        >
          <div role="tree" aria-label="Files" tabindex={0}>
            One.json
          </div>
        </TreeContextMenu>
      )
    })
    flush()
    fireEvent.contextMenu(view.getByRole('tree'))
    flush()
    const checkbox = screen.getByRole('menuitemcheckbox', { name: 'Show hidden files' })
    // Outside-interaction listeners attach after the opening event completes.
    await new Promise(resolve => setTimeout(resolve, 0))
    checkbox.focus()
    fireEvent.keyDown(checkbox, { key: 'Enter' })
    fireEvent.keyUp(checkbox, { key: 'Enter' })
    flush()
    expect(screen.getByRole('menuitemcheckbox')).toBe(checkbox)
    expect(screen.getByRole('menuitemcheckbox').getAttribute('aria-checked')).toBe('true')
    expect(selected).toHaveBeenCalledTimes(1)
    expect(globallySelected).toHaveBeenCalledExactlyOnceWith('hidden')
    fireEvent.keyDown(checkbox, { key: 'Escape' })
    fireEvent.keyUp(checkbox, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(selected).toHaveBeenCalledTimes(1)
    expect(globallySelected).toHaveBeenCalledTimes(1)
  })

  it('dispatches a nested leaf once through its latest per-item and global callbacks after restoring focus', async () => {
    const previous = vi.fn()
    const selected = vi.fn()
    const parentSelected = vi.fn()
    const globallySelected = vi.fn()
    let replace!: () => void
    const view = render(() => {
      const [callback, setCallback] = createSignal<() => void>(() => previous)
      replace = () => setCallback(() => selected)
      return (
        <TreeContextMenu
          ariaLabel="File actions"
          returnFocus={() => view.getByRole('tree')}
          onSelect={id => globallySelected(id, document.activeElement)}
          groups={[
            [
              {
                id: 'new',
                label: 'New',
                onSelect: parentSelected,
                children: [[{ id: 'file', label: 'New file', onSelect: callback() }]]
              }
            ]
          ]}
        >
          <div role="tree" aria-label="Files" tabindex={0}>
            One.json
          </div>
        </TreeContextMenu>
      )
    })
    flush()
    const tree = view.getByRole('tree')
    fireEvent.contextMenu(tree)
    flush()
    const parent = screen.getByRole('menuitem', { name: 'New' })
    parent.focus()
    fireEvent.keyDown(parent, { key: 'ArrowRight' })
    fireEvent.keyUp(parent, { key: 'ArrowRight' })
    flush()
    const leaf = await screen.findByRole('menuitem', { name: 'New file' })
    leaf.focus()
    fireEvent.keyDown(leaf, { key: 'Enter' })
    fireEvent.keyUp(leaf, { key: 'Enter' })
    replace()
    flush()
    expect(selected).not.toHaveBeenCalled()
    await waitFor(() => expect(selected).toHaveBeenCalledTimes(1))
    expect(previous).not.toHaveBeenCalled()
    expect(parentSelected).not.toHaveBeenCalled()
    expect(globallySelected).toHaveBeenCalledExactlyOnceWith('file', tree)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it.each([
    'removed',
    'disabled',
    'loading',
    'submenu',
    'ancestor disabled',
    'ancestor loading',
    'tree disabled'
  ] as const)('drops a deferred command that becomes %s before focus release', async change => {
    const selected = vi.fn()
    const globallySelected = vi.fn()
    const afterClose = vi.fn()
    let invalidate!: () => void
    const view = render(() => {
      const [groups, setGroups] = createSignal<MenuItem[][]>([
        [
          {
            id: 'new',
            label: 'New',
            children: [[{ id: 'file', label: 'New file', onSelect: selected }]]
          }
        ]
      ])
      const [disabled, setDisabled] = createSignal(false)
      invalidate = () => {
        const leaf: MenuItem = {
          id: 'file',
          label: 'New file',
          onSelect: selected,
          disabled: change === 'disabled',
          loading: change === 'loading'
        }
        if (change === 'submenu') leaf.children = [[{ id: 'template', label: 'From template' }]]
        setGroups([
          [
            {
              id: 'new',
              label: 'New',
              disabled: change === 'ancestor disabled',
              loading: change === 'ancestor loading',
              children: change === 'removed' ? [] : [[leaf]]
            }
          ]
        ])
        setDisabled(change === 'tree disabled')
      }
      return (
        <TreeContextMenu
          ariaLabel="File actions"
          groups={groups()}
          disabled={disabled()}
          onSelect={globallySelected}
          onAfterClose={afterClose}
        >
          <div role="tree" aria-label="Files" tabindex={0}>
            One.json
          </div>
        </TreeContextMenu>
      )
    })
    flush()
    fireEvent.contextMenu(view.getByRole('tree'))
    flush()
    const parent = screen.getByRole('menuitem', { name: 'New' })
    parent.focus()
    fireEvent.keyDown(parent, { key: 'ArrowRight' })
    fireEvent.keyUp(parent, { key: 'ArrowRight' })
    flush()
    const leaf = await screen.findByRole('menuitem', { name: 'New file' })
    fireEvent.keyDown(leaf, { key: 'Enter' })
    fireEvent.keyUp(leaf, { key: 'Enter' })
    invalidate()
    flush()
    await waitFor(() => expect(afterClose).toHaveBeenCalledTimes(1))
    expect(selected).not.toHaveBeenCalled()
    expect(globallySelected).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('drops a pending follow-up when its tree owner is removed', async () => {
    const action = vi.fn()
    const view = render(() => (
      <TreeContextMenu
        ariaLabel="File actions"
        groups={[[{ id: 'rename', label: 'Rename', onSelect: action }]]}
      >
        <div role="tree" aria-label="Files" tabindex={0}>
          One.json
        </div>
      </TreeContextMenu>
    ))
    flush()
    fireEvent.contextMenu(view.getByRole('tree'))
    flush()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    view.unmount()
    flush()
    await Promise.resolve()
    expect(action).not.toHaveBeenCalled()
  })
})

it('reads tree actions only when the menu opens or a command runs', () => {
  const groups = vi.fn(() => [[{ id: 'rename', label: 'Rename' }]])
  const view = render(() => (
    <TreeContextMenu ariaLabel="File actions" groups={groups()}>
      <div role="tree" aria-label="Files" />
    </TreeContextMenu>
  ))
  flush()
  expect(groups).not.toHaveBeenCalled()
  fireEvent.contextMenu(view.getByRole('tree'))
  flush()
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeDefined()
})
