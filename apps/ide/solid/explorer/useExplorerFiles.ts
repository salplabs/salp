import { createEffect, createMemo, createSignal, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { useSidebarSections, type MenuItem, type TreeHandle } from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { isUiInputTarget } from '../../app/utils/keyboard'
import { findRow } from '../../app/utils/fileTree'
import { salpDrag } from '../../app/workbench/drag'
import type { ExplorerEntryRow, ExplorerRow } from './contracts'
import { EMPTY_KEYS, type SolidExplorerProps } from './types'
import { parentPath } from './explorerMenus'

/** Per-view selection, reveal and drag lifecycle; domain mutations stay in commands. */
export function useExplorerFiles(props: SolidExplorerProps) {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>(EMPTY_KEYS)
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  const [dropTarget, setDropTarget] = createSignal<string | null>(null)
  const [dismissedError, setDismissedError] = createSignal<string | null>(null)
  const rows = createMemo(() => props.state.rows)
  const sections = useSidebarSections()
  // The inline create/rename row lives inside this section; a collapsed section would hide it.
  const editing = createMemo(() => props.state.inlineEdit !== null)
  createEffect(editing, active => {
    if (active) sections?.setOpen('files', true)
  })
  let tree: TreeHandle<unknown> | undefined
  const [treeApi, setTreeApi] = createSignal<TreeHandle<unknown> | undefined>(undefined, {
    ownedWrite: true
  })
  useSidebarPanelFocus('explorer', () => {
    queueMicrotask(() => tree?.focus())
  })
  let draggingPaths: readonly string[] = EMPTY_KEYS
  let expandTimer: ReturnType<typeof setTimeout> | undefined
  let expandPath: string | null = null
  const clearExpandTimer = () => {
    if (expandTimer !== undefined) clearTimeout(expandTimer)
    expandTimer = undefined
    expandPath = null
  }
  const clearDrag = () => {
    clearExpandTimer()
    draggingPaths = EMPTY_KEYS
    setDropTarget(null)
    props.commands.endExplorerDrag()
  }
  onSettled(() => () => {
    clearExpandTimer()
    props.commands.endExplorerDrag()
  })
  const revision = createMemo(() => props.state.revision)
  createEffect(revision, () => {
    setFocused(null)
    setSelection(EMPTY_KEYS)
    setDismissedError(null)
    clearDrag()
  })
  // Icon and decoration publications must not scroll the view or reset selection.
  const reveal = createMemo(
    () => {
      const request = props.state.revealRequest
      return request
        ? { serial: request.serial, key: request.key, focus: request.focus, align: request.align }
        : null
    },
    { equals: (first, second) => first?.serial === second?.serial }
  )
  createEffect(
    () => ({ request: reveal(), api: treeApi() }),
    ({ request, api }) => {
      if (!request || !api) return
      if (request.key) api.reveal(request.key, { focus: request.focus, align: request.align })
      else if (request.focus) api.focus()
    }
  )
  const targetDirectory = () => {
    const row = findRow(rows(), focused())
    return row?.type === 'entry' ? (row.kind === 'directory' ? row.path : parentPath(row.path)) : ''
  }
  createEffect(targetDirectory, directory => props.commands.setExplorerCreateTarget(directory))
  onSettled(() => () => props.commands.setExplorerCreateTarget(''))
  const [ownsEdit, setOwnsEdit] = createSignal(false)
  // Opening an application menu moves focus, but its Edit commands still mean the tree's rows.
  // Other menus' triggers take over: focus returns to them once their menu closes.
  const keepsEditOwner =
    '[role="menu"], [role="menubar"], [aria-haspopup="menu"][aria-label="Application menu"]'
  const trackEditOwner = (event: Event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (tree?.element?.contains(target)) setOwnsEdit(!isUiInputTarget(target))
    else if (!target.closest(keepsEditOwner)) setOwnsEdit(false)
  }
  onSettled(() => {
    document.addEventListener('focusin', trackEditOwner)
    document.addEventListener('pointerdown', trackEditOwner, true)
    return () => {
      document.removeEventListener('focusin', trackEditOwner)
      document.removeEventListener('pointerdown', trackEditOwner, true)
      props.commands.setExplorerClipboardRows(null)
    }
  })
  createEffect(
    () => (ownsEdit() ? { focused: focused(), selected: selection() } : null),
    rows => props.commands.setExplorerClipboardRows(rows)
  )
  const rowFromEvent = (event: Event) => {
    const row = tree?.itemFromEvent(event) as ExplorerRow | null | undefined
    return row?.type === 'entry' ? row : null
  }
  const rowAt = (el: Element) => {
    const key = el.closest<HTMLElement>('[data-tree-key]')?.dataset.treeKey
    const row = key === undefined ? undefined : rows().find(item => item.key === key)
    return row?.type === 'entry' ? row : null
  }
  const directoryOf = (row: ExplorerEntryRow | null) =>
    row ? (row.kind === 'directory' ? row.path : parentPath(row.path)) : ''
  // Hovering a collapsed folder for a moment opens it, so a drag can reach inside.
  const hoverFolder = (row: ExplorerEntryRow | null) => {
    if (row?.kind !== 'directory' || row.expanded || props.state.filter.active)
      return clearExpandTimer()
    if (expandPath === row.path) return
    clearExpandTimer()
    expandPath = row.path
    expandTimer = setTimeout(() => {
      props.commands.expandExplorerEntry(row.key)
      expandTimer = undefined
    }, 650)
  }
  /** Moves dragged entries into the folder under the pointer, or the folder of the file under it. */
  const bindDropTarget = (el: HTMLElement) =>
    salpDrag.bindTarget(el, {
      over: (payload, point) => {
        if (payload.kind !== 'explorer' || !draggingPaths.length) return undefined
        const row = rowAt(point.el)
        const directory = directoryOf(row)
        setDropTarget(directory)
        hoverFolder(row)
        return directory
      },
      leave: () => {
        setDropTarget(null)
        clearExpandTimer()
      },
      drop: (_payload, directory: string) => {
        const paths = draggingPaths
        props.commands.moveExplorerEntries(paths, directory)
      }
    })
  const startDrag = (event: PointerEvent, row: ExplorerEntryRow) => {
    if (event.button !== 0 || props.state.inlineEdit?.key === row.key) return
    const payload = props.commands.beginExplorerDrag(row.key, selection())
    if (!payload) return
    draggingPaths = payload.paths
    salpDrag.start(
      event,
      { kind: 'explorer', ...payload },
      { source: event.currentTarget as HTMLElement, onEnd: clearDrag }
    )
  }
  const externalDrag = (event: DragEvent) =>
    [...(event.dataTransfer?.types ?? [])].includes('Files')
  const onDragOver: JSX.EventHandler<HTMLDivElement, DragEvent> = event => {
    if (!externalDrag(event)) return
    event.preventDefault()
    const row = rowFromEvent(event)
    setDropTarget(directoryOf(row))
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    hoverFolder(row)
  }
  const onDrop: JSX.EventHandler<HTMLDivElement, DragEvent> = event => {
    // Admit the actual drop location without waiting for hover state to publish.
    const directory = directoryOf(rowFromEvent(event))
    setDropTarget(null)
    clearExpandTimer()
    if (!externalDrag(event)) return
    event.preventDefault()
    event.stopPropagation()
    props.commands.importExplorerFiles([...(event.dataTransfer?.files ?? [])], directory)
  }
  const onDragLeave: JSX.EventHandler<HTMLDivElement, DragEvent> = event => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
      return
    setDropTarget(null)
    clearExpandTimer()
  }
  return {
    rows,
    focused,
    setFocused,
    selection,
    setSelection,
    groups,
    setGroups,
    dropTarget,
    dismissedError,
    setDismissedError,
    targetDirectory,
    bindDropTarget,
    startDrag,
    onDragOver,
    onDrop,
    onDragLeave,
    tree: () => tree,
    setTree: (api: TreeHandle<unknown>) => {
      tree = api
      setTreeApi(api)
    }
  }
}
