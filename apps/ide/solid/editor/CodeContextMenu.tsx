import { useEditorServices } from './useEditorServices'
import { createSignal, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ContextMenu, type MenuHeader, type MenuItem } from '@salpland/ui'
import type { EditorState } from '@codemirror/state'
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
/** Where the cursor is, or how much is selected, so the header says what Cut and Copy take. */
export function cursorDetail(state: EditorState): string {
  const ranges = state.selection.ranges
  if (ranges.length > 1) return `${ranges.length} selections`
  const { from, to, head } = state.selection.main
  if (from === to) {
    const line = state.doc.lineAt(head)
    // Worded like the status bar's cursor position.
    return `Ln ${line.number}, Col ${head - line.from + 1}`
  }
  const lines = state.doc.lineAt(to).number - state.doc.lineAt(from).number + 1
  return lines > 1 ? `${lines} lines selected` : `${to - from} characters selected`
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
