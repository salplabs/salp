/** Calculate a bounded row window shared by scrollable panel lists. */
export function panelWindow(
  count: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
  fillEnd = false
) {
  const visible = Math.ceil(viewportHeight / rowHeight) + overscan * 2
  const limit = Math.max(0, count - (fillEnd ? visible : 1))
  const start = Math.min(limit, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan))
  return { start, end: Math.min(count, start + visible) }
}
