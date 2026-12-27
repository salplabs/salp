import { createEffect, createMemo, createSignal } from 'solid-js'
import { Tree, TreeContextMenu, type MenuItem, type TreeHandle, type TreeProps } from '@salpland/ui'
/** Shared bottom-list selection, keyboard focus and deferred context-menu ownership. */
export function OutputTree<T>(
  props: Pick<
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
    | 'renderRow'
    | 'typeAheadLabel'
  > & {
    revision: number
    menu?: (row: T | null) => MenuItem[][]
    api?: (value: TreeHandle<T>) => void
  }
) {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  const revision = createMemo(() => props.revision)
  let tree: TreeHandle<T> | undefined
  createEffect(revision, () => {
    setFocused(null)
    setSelection([])
    setGroups([])
  })
  return (
    <TreeContextMenu
      groups={groups()}
      ariaLabel={`${props.label} actions`}
      returnFocus={() => tree?.element}
    >
      <Tree
        {...props}
        focused={focused()}
        selection={selection()}
        onFocusedChange={setFocused}
        onSelectionChange={setSelection}
        ref={api => {
          tree = api
          props.api?.(api)
        }}
        onContextMenu={(event, row) => {
          const menu = props.menu?.(row) ?? []
          setGroups(menu)
          if (!menu.length) event.stopPropagation()
        }}
      />
    </TreeContextMenu>
  )
}
