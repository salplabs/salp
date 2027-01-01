import {
  createSelection,
  rangeTo,
  type Selection,
  type SelectionRange
} from '@salplabs/pegea/document'
import type { EditorSession, EditorViewState } from '~/workbench/editor/editorDefinitions'
import type { TextViewState, ViewStatePort } from './types'

/** Reads a selection from storage. Returns null if it does not fit the text any more. */
export function savedSelection(saved: unknown, length: number): Selection | null {
  const { ranges, main } = (saved ?? {}) as { ranges?: unknown; main?: unknown }
  if (!Array.isArray(ranges) || !ranges.length || !ranges.every(isRange)) return null
  const index = typeof main === 'number' && ranges[main] ? main : 0
  const selection = createSelection(
    ranges.map(({ anchor, head }) => ({ anchor, head })),
    index
  )
  return selection.ranges.every(range => rangeTo(range) <= length) ? selection : null
}

function isRange(range: unknown): range is SelectionRange {
  const { anchor, head } = (range ?? {}) as Partial<SelectionRange>
  return isOffset(anchor) && isOffset(head)
}
const isOffset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

export function savedScroll(saved: unknown): Required<TextViewState>['textScroll'] | null {
  const { line, offset, left } = (saved ?? {}) as Record<string, unknown>
  return Number.isFinite(line) && Number.isFinite(offset) && Number.isFinite(left)
    ? { line: line as number, offset: offset as number, left: left as number }
    : null
}

const ports = new WeakMap<object, ViewStatePort>()

/** Where the text editors of a tab leave their selection and scroll position. */
export function viewStateOf(
  session: Pick<EditorSession, 'viewState' | 'snapshotViewState' | 'connectViewState'>
): ViewStatePort {
  let port = ports.get(session)
  if (!port) {
    port = {
      saved: () => session.snapshotViewState?.() ?? session.viewState,
      connect: read => session.connectViewState?.(read as () => EditorViewState) ?? (() => {})
    }
    ports.set(session, port)
  }
  return port
}
