import { createEffect, createMemo, createSignal } from 'solid-js'
import { Tree, TreeContextMenu, type MenuItem, type TreeHandle, type TreeProps } from '@salpland/ui'
import type { PanelMenu } from './contracts'

export type PanelTreeProps<T> = Pick<
  TreeProps<T>,
  | 'items'
  | 'itemKey'
  | 'label'
  | 'rowHeight'
  | 'rowLevel'
  | 'rowExpanded'
  | 'onOpen'
  | 'onExpand'
  | 'onCollapse'
  | 'onKeyDown'
  | 'renderRow'
  | 'typeAheadLabel'
  | 'rowTooltip'
> & {
  revision: number
  prepareMenu?: (key: string | null, selection: readonly string[]) => PanelMenu
  runMenu?: (id: string) => void
  api?: (tree: TreeHandle<T>) => void
}
export function panelMenuItems(groups: PanelMenu, run: (id: string) => void): MenuItem[][] {
  return groups.map(group =>
    group.map(item => ({
      id: item.id,
      label: item.label,
      iconName: item.icon,
      disabled: item.disabled,
      danger: item.danger,
      children: item.children ? panelMenuItems(item.children, run) : undefined,
      onSelect: () => run(item.id)
    }))
  )
}
/** Selection/focus/menu lifecycle shared by each pane's windowed result list. */
export function PanelTree<T>(props: PanelTreeProps<T>) {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  const [menu, setMenu] = createSignal<PanelMenu>([])
  const revision = createMemo(() => props.revision)
  let tree: TreeHandle<T> | undefined
  createEffect(revision, () => {
    setFocused(null)

    setSelection([])

    setMenu([])
  })
  return (
    <TreeContextMenu
      groups={panelMenuItems(menu(), id => props.runMenu?.(id))}
      ariaLabel={`${props.label} actions`}
      returnFocus={() => tree?.element}
    >
      <Tree
        {...props}
        multiselect
        focused={focused()}
        selection={selection()}
        onFocusedChange={setFocused}
        onSelectionChange={setSelection}
        ref={api => {
          tree = api

          props.api?.(api)
        }}
        onContextMenu={(event, row, selected) => {
          const groups =
            props.prepareMenu?.(row ? props.itemKey(row) : null, selected.map(props.itemKey)) ?? []
          setMenu(groups)
          if (!groups.length) event.stopPropagation()
        }}
      />
    </TreeContextMenu>
  )
}
