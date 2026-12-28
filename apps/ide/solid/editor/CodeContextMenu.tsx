import { useEditorServices } from './useEditorServices'
import { createSignal, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ContextMenu, type MenuHeader, type MenuItem } from '@salpland/ui'
import type { EditorGroupServices } from './contracts'
import { editorMenuItems } from './menuItems'

type Services = Pick<EditorGroupServices, 'codeMenu' | 'runCodeMenu'>
function find(groups: readonly (readonly MenuItem[])[], id: string): MenuItem | undefined {
  for (const item of groups.flat()) {
    if (item.id === id) return item
    const nested = item.children && find(item.children, id)
    if (nested) return nested
  }
}
/** Preparing the menu snapshots the current editor; commands follow focus release. */
export function CodeContextMenu(props: {
  enabled: boolean
  services: Services | undefined
  returnFocus: () => HTMLElement | undefined
  /** Read when the menu opens: the file and the cursor it acts on. */
  header?: () => MenuHeader | undefined
  children: JSX.Element
}) {
  const { value: services, current: commands } = useEditorServices(() => props.services)
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  const [header, setHeader] = createSignal<MenuHeader>()
  let pending: string | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  const prepare = () => {
    if (!props.enabled) return
    setGroups(editorMenuItems(commands()?.codeMenu() ?? []))
    setHeader(props.header?.())
  }
  return (
    <ContextMenu
      ariaLabel="Code editor actions"
      groups={groups()}
      header={header()}
      density="compact"
      disabled={!props.enabled || !services()}
      triggerTabIndex={-1}
      triggerClass="flex min-h-0 flex-1 flex-col"
      returnFocus={props.returnFocus}
      onSelect={id => {
        const item = find(groups(), id)
        if (!item || item.disabled) return
        if (item.closeOnSelect ?? item.checked === undefined) pending = id
        else {
          commands()?.runCodeMenu(id)
          prepare()
        }
      }}
      onAfterClose={() => {
        const id = pending
        pending = undefined
        if (!disposed && props.enabled && id) commands()?.runCodeMenu(id)
      }}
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
    </ContextMenu>
  )
}
