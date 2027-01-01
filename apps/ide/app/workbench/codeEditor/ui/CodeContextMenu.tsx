import { createSignal } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { TreeContextMenu, type MenuHeader, type MenuItem } from '@salplabs/ui'
import type { EditorGroup } from '~/workbench/editor/group'

/** The menu is made for the editor as it is when it opens. Its commands run once focus is back. */
export function CodeContextMenu(props: {
  group: EditorGroup
  returnFocus: () => HTMLElement | undefined
  children: JSX.Element
}) {
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  const [header, setHeader] = createSignal<MenuHeader>()
  const enabled = () => props.group.kind() === 'file'
  const prepare = () => {
    const code = enabled() && props.group.code()
    if (!code) return
    setGroups(code.menu())
    const tab = props.group
      .sections()
      .flatMap(section => section.tabs())
      .find(item => item.selected())
    setHeader(
      tab && {
        icon: tab.icon(),
        iconColor: tab.color(),
        title: tab.label(),
        detail: code.detail()
      }
    )
  }
  return (
    <TreeContextMenu
      ariaLabel="Code editor actions"
      groups={groups()}
      header={header()}
      density="compact"
      disabled={!enabled()}
      returnFocus={props.returnFocus}
      // An item that keeps the menu open, such as a toggle, shows its new state.
      onSelect={prepare}
    >
      <div
        class="flex min-h-0 flex-1 flex-col"
        onContextMenu={prepare}
        onKeyDown={event => {
          if (
            !event.defaultPrevented &&
            (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
          )
            prepare()
        }}
      >
        {props.children}
      </div>
    </TreeContextMenu>
  )
}
