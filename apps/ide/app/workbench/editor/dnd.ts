import { createSignal } from '@solidjs/signals'
import type { DropPoint } from '@salplabs/ui'
import { hasExternalFiles, salpDrag, type SalpDragPayload } from '../drag'

/** Live editor drop hover (open / split) while dragging a tab or explorer file. */
export type SalpDropHover = {
  groupId: string
  /** `open` = center (or tab strip); `before`/`after` = split left/right of the pane. */
  mode: 'open' | 'before' | 'after'
}

export const [salpDropHover, setSalpDropHover] = createSignal<SalpDropHover | null>(null)

function setDropHover(next: SalpDropHover | null) {
  setSalpDropHover(() => next)
}

/** Last non-null hover — survives WebKit firing dragend before drop. */
let lastDropHover: SalpDropHover | null = null

/** Consumes the open/split target an OS file drop landed on, if the monitor saw one. */
export function takeDropHover(): SalpDropHover | null {
  const hover = salpDropHover() ?? lastDropHover
  setDropHover(null)
  lastDropHover = null
  return hover
}

export type TabSplitDropHandlers = {
  canSplitBeside: (tabId: string, groupId: string) => boolean
  splitBeside: (tabId: string, groupId: string, side: 'before' | 'after') => void
  /** Tab → center: move/open the tab in the target group. */
  moveTabInGroup?: (tabId: string, groupId: string) => void
  /** Explorer file → edge: open in a new group beside the target pane. */
  canOpenExplorerBeside?: (groupId: string) => boolean
  openExplorerBeside?: (path: string, groupId: string, side: 'before' | 'after') => void
  /** Explorer file → center/tabs: open in the target group. */
  openExplorerInGroup?: (path: string, groupId: string) => void
}

/** The editor group under an element: its pane body, or its tab strip. */
function editorTargetAt(el: Element): {
  groupId: string
  pane: HTMLElement | null
  region: 'body' | 'tabs'
} | null {
  if (el.closest('[data-salp-drop-zone="composer"]')) return null
  const pane = el.closest<HTMLElement>('[data-salp-editor-pane]')
  const paneId = pane?.dataset.salpEditorPane
  if (pane && paneId) return { groupId: paneId, pane, region: 'body' }
  const groupEl = el.closest<HTMLElement>('[data-salp-editor-group]')
  const groupId = groupEl?.dataset.salpEditorGroup
  if (!groupEl || !groupId) return null
  if (el.closest('[data-salp-tab-strip], [role="tablist"], [role="tab"]'))
    return { groupId, pane: null, region: 'tabs' }
  // The action bar sits between tabs and pane; it counts as the body so a split hint doesn't
  // flicker off while crossing it.
  if (el.closest('[data-salp-editor-action-bar]'))
    return {
      groupId,
      pane: groupEl.querySelector<HTMLElement>(`[data-salp-editor-pane="${groupId}"]`),
      region: 'body'
    }
  return null
}

function sideForPoint(pane: HTMLElement, clientX: number): 'before' | 'after' | null {
  const rect = pane.getBoundingClientRect()
  const ratio = (clientX - rect.left) / Math.max(rect.width, 1)
  if (ratio <= 0.4) return 'before'
  if (ratio >= 0.6) return 'after'
  return null
}

function rememberHover(next: SalpDropHover | null) {
  const previous = salpDropHover()
  if (previous?.groupId !== next?.groupId || previous?.mode !== next?.mode) setDropHover(next)
  lastDropHover = next
}

/** Where a tab or explorer file dropped on an editor pane goes: into it, or split beside it. */
function paneHover(
  payload: SalpDragPayload,
  point: DropPoint,
  handlers: TabSplitDropHandlers
): SalpDropHover | undefined {
  const target = editorTargetAt(point.el)
  if (!target || target.region !== 'body' || !target.pane) return undefined
  const side = sideForPoint(target.pane, point.x)
  if (payload.kind === 'tab') {
    if (!side)
      return handlers.moveTabInGroup ? { groupId: target.groupId, mode: 'open' } : undefined
    return handlers.canSplitBeside(payload.tabId, target.groupId)
      ? { groupId: target.groupId, mode: side }
      : undefined
  }
  if (payload.entryKind !== 'file') return undefined
  return {
    groupId: target.groupId,
    mode: side && handlers.canOpenExplorerBeside?.(target.groupId) ? side : 'open'
  }
}

/** Makes the editor panes under `root` take dragged tabs and explorer files. */
export function bindEditorDropTarget(root: Element, handlers: TabSplitDropHandlers): () => void {
  const unbind = salpDrag.bindTarget(root, {
    over: (payload, point) => {
      const hover = paneHover(payload, point, handlers)
      rememberHover(hover ?? null)
      return hover
    },
    leave: () => rememberHover(null),
    drop: (payload, hover: SalpDropHover) => {
      rememberHover(null)
      if (payload.kind === 'tab') {
        if (hover.mode === 'open') handlers.moveTabInGroup?.(payload.tabId, hover.groupId)
        else handlers.splitBeside(payload.tabId, hover.groupId, hover.mode)
      } else if (hover.mode === 'open') handlers.openExplorerInGroup?.(payload.path, hover.groupId)
      else handlers.openExplorerBeside?.(payload.path, hover.groupId, hover.mode)
    }
  })
  return () => {
    unbind()
    rememberHover(null)
  }
}

/**
 * Tracks where OS files hovering an editor would open, for the file intake to read on drop.
 * Listening on `document` in the capture phase gets past text fields, which handle drag events themselves.
 */
export function installFileDropMonitor(
  handlers: Pick<TabSplitDropHandlers, 'canOpenExplorerBeside'>
): () => void {
  function onDragOver(event: DragEvent) {
    if (!hasExternalFiles(event.dataTransfer) || !(event.target instanceof Element)) return
    const target = editorTargetAt(event.target)
    if (!target) return rememberHover(null)
    const side =
      target.region === 'body' && target.pane && handlers.canOpenExplorerBeside?.(target.groupId)
        ? sideForPoint(target.pane, event.clientX)
        : null
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    rememberHover({ groupId: target.groupId, mode: side ?? 'open' })
  }
  function onDragEnd() {
    // WebKit can fire dragend before drop, so the hover lasts until the next task.
    queueMicrotask(() => rememberHover(null))
  }
  document.addEventListener('dragover', onDragOver, true)
  document.addEventListener('dragend', onDragEnd, true)
  return () => {
    document.removeEventListener('dragover', onDragOver, true)
    document.removeEventListener('dragend', onDragEnd, true)
    rememberHover(null)
  }
}
