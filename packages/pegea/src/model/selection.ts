import type { Changes } from './changes'

export interface SelectionRange {
  /** The end that stays when the selection is extended. */
  readonly anchor: number
  /** The end that moves, where the caret is. */
  readonly head: number
}

export interface Selection {
  /**
   * Sorted, without overlaps, and never empty. Pass external ranges through
   * {@link createSelection} first. Edits map these ranges in document order.
   */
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

const oriented = (range: SelectionRange, from: number, to: number) =>
  range.anchor <= range.head ? { anchor: from, head: to } : { anchor: to, head: from }

/** Sorts ranges and merges those that overlap, keeping track of the main one. */
export function createSelection(ranges: readonly SelectionRange[], main: number): Selection {
  if (ranges.length === 1) return { ranges, main: 0 }
  const mainRange = ranges[main]!
  const sorted = ranges.toSorted((a, b) => rangeFrom(a) - rangeFrom(b) || rangeTo(a) - rangeTo(b))
  const merged: SelectionRange[] = []
  let mainIndex = 0
  for (const range of sorted) {
    const last = merged.at(-1)
    if (
      last &&
      (isCaret(range) || isCaret(last)
        ? rangeFrom(range) <= rangeTo(last)
        : rangeFrom(range) < rangeTo(last))
    ) {
      merged[merged.length - 1] = oriented(
        isCaret(last) ? range : last,
        rangeFrom(last),
        Math.max(rangeTo(last), rangeTo(range))
      )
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
  return mapOrdered(selection, position => Math.min(position, length))
}

/** Map positions in ascending order, including within backwards ranges. */
export function mapOrdered(
  { ranges, main }: Selection,
  map: (position: number) => number
): Selection {
  return createSelection(
    ranges.map(range => oriented(range, map(rangeFrom(range)), map(rangeTo(range)))),
    main
  )
}

/** Sorted ranges let us advance through the changes just once per editor. */
export function mapSelection(selection: Selection, changes: Changes): Selection {
  let index = 0
  let shift = 0
  return mapOrdered(selection, position => {
    for (; index < changes.length; index++) {
      const { from, to, insert } = changes[index]!
      // Like mapPosition with side -1, even the right edge maps to the left.
      if (to >= position) return Math.min(position, from) + shift
      shift += insert.length - (to - from)
    }
    return position + shift
  })
}

/** What a caret or selection is replaced with, and where the caret goes in the new text. */
export interface Replacement {
  readonly from?: number
  readonly to?: number
  readonly insert: string
  readonly caret?: number
}
