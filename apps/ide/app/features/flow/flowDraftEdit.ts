import { applyFormEditToValue, type FormEdit } from '@salpland/editor-json-form'
import type { FlowDraftNode } from '@salpland/editor-flow'
import { isPointerWithin } from '@salpland/json-source'

/**
 * Apply a visual-editor gesture to an unplaced draft. Draft pointers are
 * `draft:<id>/...`; the edit applies to the draft's value. Returns null when
 * the edit targets another draft or cannot apply.
 */
export function applyFlowDraftEdit(draft: FlowDraftNode, edit: FormEdit): FlowDraftNode | null {
  const root = `draft:${draft.id}`
  if (!isPointerWithin(edit.pointer, root)) return null
  if (edit.kind === 'reorder' && !isPointerWithin(edit.target, root)) return null
  const relativeEdit = { ...edit, pointer: edit.pointer.slice(root.length) }
  if (relativeEdit.kind === 'reorder') relativeEdit.target = relativeEdit.target.slice(root.length)
  const value = applyFormEditToValue(draft.value, relativeEdit)
  return value === null ? null : { ...draft, value }
}

export function replaceFlowDraftValue(
  draft: FlowDraftNode,
  pointer: string,
  value: unknown
): FlowDraftNode | null {
  return applyFlowDraftEdit(draft, { kind: 'set', pointer, value })
}

export function removeFlowDraftPropertyItem(
  draft: FlowDraftNode,
  pointer: string
): FlowDraftNode | null {
  return applyFlowDraftEdit(draft, { kind: 'remove', pointer })
}
