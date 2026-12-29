import { createEffect, createSignal, onSettled } from 'solid-js'
import { directoryOf, findRow } from '../../app/utils/fileTree'
import { hasExternalFiles, salpDrag } from '../../app/workbench/drag'
import type { Explorer, ExplorerEntryRow } from '../runtime/explorer'

/** Drags of entries to another folder, and of files from the system into the project. */
export function useExplorerDrag(props: { explorer: Explorer }) {
  /** The folder under the pointer, '' for the project itself. */
  const [dropTarget, setDropTarget] = createSignal<string | null>(null)
  const [dropZone, setDropZone] = createSignal<HTMLElement>()
  let hovered: ExplorerEntryRow | null = null
  let expandTimer: ReturnType<typeof setTimeout> | undefined
  /** Hovering a collapsed folder for a moment opens it, so a drag can reach inside. */
  const hover = (row: ExplorerEntryRow | null) => {
    if (row === hovered) return
    clearTimeout(expandTimer)
    hovered = row
    if (row?.kind === 'directory' && !row.expanded && !props.explorer.filter.active())
      expandTimer = setTimeout(() => props.explorer.expand(row), 650)
  }
  const rowAt = (key: string | undefined) => {
    const row = findRow(props.explorer.rows(), key ?? null)
    return row?.type === 'entry' ? row : null
  }
  const rowOf = (target: EventTarget | null) =>
    target instanceof Element
      ? rowAt(target.closest<HTMLElement>('[data-tree-key]')?.dataset.treeKey)
      : null
  const leave = () => {
    setDropTarget(null)
    hover(null)
  }
  const end = () => {
    leave()
    props.explorer.endDrag()
  }
  onSettled(() => end)
  createEffect(dropZone, element => {
    if (!element) return
    return salpDrag.bindTarget(element, {
      over(payload, point) {
        if (payload.kind !== 'explorer') return undefined
        const row = rowOf(point.el)
        const directory = directoryOf(row)
        setDropTarget(directory)
        hover(row)
        return directory
      },
      leave,
      drop: (_payload, directory: string) => props.explorer.dropInto(directory)
    })
  })
  return {
    dropTarget,
    setDropZone,
    start(event: PointerEvent, row: ExplorerEntryRow) {
      const entry = event.button === 0 && props.explorer.startDrag(row)
      if (!entry) return
      const source = event.currentTarget as HTMLElement
      salpDrag.start(event, { kind: 'explorer', ...entry }, { source, onEnd: end })
    },
    onDragOver(event: DragEvent) {
      if (!hasExternalFiles(event.dataTransfer)) return
      event.preventDefault()
      const row = rowOf(event.target)
      setDropTarget(directoryOf(row))
      event.dataTransfer!.dropEffect = 'copy'
      hover(row)
    },
    onDrop(event: DragEvent) {
      leave()
      if (!hasExternalFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      // The row under the pointer now, not the one that the last hover showed.
      props.explorer.importFiles([...event.dataTransfer!.files], directoryOf(rowOf(event.target)))
    },
    onDragLeave(event: DragEvent) {
      const zone = event.currentTarget as HTMLElement
      if (!(event.relatedTarget instanceof Node && zone.contains(event.relatedTarget))) leave()
    }
  }
}
