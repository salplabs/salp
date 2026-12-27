import { createMemo, omit, onSettled, untrack } from 'solid-js'
import { resolveMenuAction } from './overlays/menu-action'
import { ContextMenu, type ContextMenuProps, type MenuItem } from './overlays'

export type TreeContextMenuProps = ContextMenuProps

/** One menu per tree. Callers prepare semantic targets before opening it. */
export function TreeContextMenu(props: TreeContextMenuProps) {
  const rest = omit(
    props,
    'groups',
    'triggerClass',
    'triggerTabIndex',
    'onAfterClose',
    'onSelect',
    'children'
  )
  let pendingPath: readonly string[] | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
    pendingPath = undefined
  })
  const currentItem = (path: readonly string[]) =>
    untrack(() => {
      if (disposed || props.disabled) return undefined
      const item = resolveMenuAction(props.groups, path)
      if (!item) return undefined
      return { item, onSelect: props.onSelect }
    })
  const runCurrent = (path: readonly string[]) => {
    const current = currentItem(path)
    if (!current) return
    current.item.onSelect?.()
    current.onSelect?.(current.item.id)
  }
  const deferItems = (
    groups: readonly (readonly MenuItem[])[],
    parentPath: readonly string[] = []
  ): MenuItem[][] =>
    groups.map(group =>
      group.map(item => ({
        ...item,
        children: item.children ? deferItems(item.children, [...parentPath, item.id]) : undefined,
        onSelect: () => {
          const path = [...parentPath, item.id]
          const current = currentItem(path)
          if (!current) return
          const closes = current.item.closeOnSelect ?? current.item.checked === undefined
          if (closes) pendingPath ??= path
          else runCurrent(path)
        }
      }))
    )
  const groups = createMemo(() => deferItems(props.groups))
  return (
    <ContextMenu
      {...rest}
      groups={groups()}
      triggerClass={['flex min-h-0 flex-1 flex-col', props.triggerClass]}
      triggerTabIndex={props.triggerTabIndex ?? -1}
      onAfterClose={() => {
        if (disposed) return
        const path = pendingPath
        pendingPath = undefined
        if (path) runCurrent(path)
        if (!disposed) props.onAfterClose?.()
      }}
    >
      {props.children}
    </ContextMenu>
  )
}
