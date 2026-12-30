import type { ResourceTransaction } from '@salpland/ide-core/workspace'
import type { DocumentResource } from '~/workbench/resources/editorResources'
/** Undo must not take back what was moved in another file, whose cards share the layout file. */
export const layoutOwners = new WeakMap<ResourceTransaction, string>()
export function latestFlowEdit(
  { source, layout }: { source: DocumentResource<unknown>; layout: DocumentResource<unknown> },
  key: string,
  direction: 'undo' | 'redo'
): DocumentResource<unknown> | null {
  const at = direction === 'undo' ? -1 : 0
  const mine = source.transactionEntries(direction).at(at)
  const other = layout.transactionEntries(direction).at(at)
  if (!other || layoutOwners.get(other) !== key) return mine ? source : null
  if (!mine) return layout
  const isLayout = direction === 'undo' ? other.order > mine.order : other.order < mine.order
  return isLayout ? layout : source
}
