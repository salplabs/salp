import { createDragSession } from '@salpland/ui'

type SalpTabDragPayload = {
  tabId: string
  fromGroupId: string
  path: string
}

type SalpExplorerDragPayload = {
  path: string
  entryKind: 'file' | 'directory'
  /** Every entry moving with it, like the rest of the selection. */
  paths: readonly string[]
}

export type SalpDragPayload =
  | ({ kind: 'tab' } & SalpTabDragPayload)
  | ({ kind: 'explorer' } & SalpExplorerDragPayload)

/** The workbench's one in-page drag: tabs and explorer entries, to any surface bound as a target. */
export const salpDrag = createDragSession<SalpDragPayload>()

/** OS files hovering the window, which only browser drag events can bring in. */
export function hasExternalFiles(dataTransfer: DataTransfer | null): boolean {
  return !!dataTransfer && [...dataTransfer.types].includes('Files')
}
