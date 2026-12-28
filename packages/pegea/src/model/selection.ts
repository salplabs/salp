export interface SelectionRange {
  /** The end that stays when the selection is extended. */
  readonly anchor: number
  /** The end that moves, where the caret is. */
  readonly head: number
}

export interface Selection {
  /** Sorted, without overlaps, and never empty. */
  readonly ranges: readonly SelectionRange[]
  /** Index of the range that the view follows. */
  readonly main: number
}

export const rangeFrom = (range: SelectionRange) => Math.min(range.anchor, range.head)
export const rangeTo = (range: SelectionRange) => Math.max(range.anchor, range.head)
export const isCaret = (range: SelectionRange) => range.anchor === range.head

export const singleSelection = (anchor: number, head = anchor): Selection => ({
  ranges: [{ anchor, head }],
  main: 0
})

/** Sorts ranges and merges those that overlap, keeping track of the main one. */
export function createSelection(ranges: readonly SelectionRange[], main: number): Selection {
  if (ranges.length === 1) return { ranges, main: 0 }
  const mainRange = ranges[main]!
  const sorted = ranges.toSorted((a, b) => rangeFrom(a) - rangeFrom(b) || rangeTo(a) - rangeTo(b))
  const merged: SelectionRange[] = []
  let mainIndex = 0
  for (const range of sorted) {
    const last = merged.at(-1)
    const touches =
      last &&
      (rangeFrom(range) < rangeTo(last) ||
        (rangeFrom(range) === rangeTo(last) && (isCaret(range) || isCaret(last))))
    if (touches) {
      const from = rangeFrom(last)
      const to = Math.max(rangeTo(last), rangeTo(range))
      const forward = isCaret(last) ? range.head >= range.anchor : last.head >= last.anchor
      merged[merged.length - 1] = forward ? { anchor: from, head: to } : { anchor: to, head: from }
    } else merged.push(range)
    if (range === mainRange) mainIndex = merged.length - 1
  }
  return { ranges: merged, main: mainIndex }
}

export const mainRange = (selection: Selection) => selection.ranges[selection.main]!

export function sameSelection(a: Selection, b: Selection): boolean {
  return (
    a.main === b.main &&
    a.ranges.length === b.ranges.length &&
    a.ranges.every(
      (range, index) =>
        range.anchor === b.ranges[index]!.anchor && range.head === b.ranges[index]!.head
    )
  )
}

/** Keeps positions from another version of a text inside of it. */
export function clampSelection(selection: Selection, length: number): Selection {
  const last = selection.ranges.at(-1)!
  if (rangeTo(last) <= length) return selection
  return createSelection(
    selection.ranges.map(({ anchor, head }) => ({
      anchor: Math.min(anchor, length),
      head: Math.min(head, length)
    })),
    selection.main
  )
}

/** What a caret or selection is replaced with, and where the caret goes in the new text. */
export interface Replacement {
  readonly from?: number
  readonly to?: number
  readonly insert: string
  readonly caret?: number
}
