import { createMemo, createSignal, onSettled } from 'solid-js'
import type { FormRow } from '@salpland/editor-json-form'
/** Variable row heights keep diagnostics and multiline fields visible without mounting the whole form. */
export function useFormViewport(
  rows: () => readonly FormRow[],
  enabled: () => boolean,
  viewport: () => HTMLElement | undefined,
  inset: () => number = () => 0
) {
  const [scroll, setScroll] = createSignal(0)
  const [height, setHeight] = createSignal(600, { ownedWrite: true })
  const [revision, setRevision] = createSignal(0, { ownedWrite: true })
  const measured = new Map<string, number>()
  const geometry = createMemo(() => {
    revision()
    let offset = 0
    const values = rows().map((row, index) => {
      const size =
        measured.get(row.id) ??
        (row.kind === 'field' ? 42 + row.issues.length * 32 : row.kind === 'section' ? 36 : 30)
      const entry = { row, index, offset, size }
      offset += size
      return entry
    })
    return { values, total: offset }
  })
  const visible = createMemo(() => {
    if (!enabled()) return geometry().values
    const values = geometry().values
    // Rows start below any leading content, so its height shifts the visible window.
    const top = scroll() - inset()
    const start = Math.max(0, values.findIndex(entry => entry.offset + entry.size >= top) - 10)
    let end = start
    while (end < values.length && values[end]!.offset < top + height()) end++
    return values.slice(start, Math.min(values.length, end + 10))
  })
  onSettled(() => {
    const element = viewport()
    if (!element) return
    const sync = () => {
      if (element.clientHeight > 0) setHeight(element.clientHeight)
    }
    sync()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
    observer?.observe(element)
    return () => observer?.disconnect()
  })
  // Rows mount together; one geometry pass covers all of their measurements.
  let pending = false
  const measure = (id: string, size: number) => {
    if (size > 0 && Math.abs((measured.get(id) ?? 0) - size) > 0.5) {
      measured.set(id, size)
      if (pending) return
      pending = true
      queueMicrotask(() => {
        pending = false
        setRevision(value => value + 1)
      })
    }
  }
  const reveal = (pointer: string) => {
    const entry = geometry().values.find(
      entry => entry.row.kind === 'field' && entry.row.pointer === pointer
    )
    const element = viewport()
    if (!entry || !element) return
    if (enabled()) {
      element.scrollTop = Math.max(
        0,
        inset() + entry.offset - (element.clientHeight || height()) / 2 + entry.size / 2
      )
      setScroll(element.scrollTop)
    } else
      element
        .querySelector<HTMLElement>(`[data-pointer="${CSS.escape(pointer)}"]`)
        ?.scrollIntoView?.({ block: 'nearest' })
  }
  return {
    geometry,
    visible,
    measure,
    reveal,
    onScroll: (element: HTMLElement) => setScroll(element.scrollTop)
  }
}
