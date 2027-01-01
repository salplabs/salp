import type { ReorderDraft } from '@ui-sdk/core'

export type ListMove = { key: string; from: number; to: number }
export type MoveListItem = (value: string[], move: ListMove) => boolean | void

/** The host owns the order. The draft identifies the item even when keys name positions. */
export function listMove(
  state: { moving: ReorderDraft | null; value: string[] },
  next: string[]
): ListMove | undefined {
  if (!state.moving) return
  const { key } = state.moving
  return { key, from: state.value.indexOf(key), to: next.indexOf(key) }
}
