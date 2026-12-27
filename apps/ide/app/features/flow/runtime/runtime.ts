import type { Accessor } from '@solidjs/signals'
import type { EditorPanelDescriptor, EditorPanelLayoutState } from '~/workbench/panels/editorPanels'
export type FlowPanelLayout = {
  descriptors: Accessor<readonly EditorPanelDescriptor[]>
  readonly state: EditorPanelLayoutState
  snapshot(): EditorPanelLayoutState
  activate(id: string): void
  setActiveMobileTab(id: string): void
  toggle(id: string): void
  setOpen(id: string, open: boolean): void
  setCollapsed(id: string, collapsed: boolean): void
  setSize(id: string, value: number): void
  resetSize(id: string): void
  notifyResizeEnd(): void
  open(id: string): void
  hasPanel(id: string): boolean
  isVisible(id: string): boolean
}
/** Dependency records describe identity, not deep document contents. */
export function flowInputsEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const a = Object.keys(left),
    b = Object.keys(right)
  return (
    a.length === b.length &&
    a.every(
      key => Object.hasOwn(right, key) && Object.is(Reflect.get(left, key), Reflect.get(right, key))
    )
  )
}
