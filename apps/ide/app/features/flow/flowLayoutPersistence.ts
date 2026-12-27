import type { DocumentResource } from '~/workbench/resources/editorResources'
import {
  parseFlowLayoutDocument,
  serializeFlowLayoutDocument,
  type FlowLayout
} from '@salpland/editor-flow'

const pendingCommits = new WeakMap<DocumentResource<unknown>, Promise<void>>()

function queueFlowLayoutOperation<T>(
  resource: DocumentResource<unknown>,
  run: () => Promise<T>
): Promise<T> {
  const previous = pendingCommits.get(resource) ?? Promise.resolve()
  const operation = previous.then(run)
  // A failed operation must not poison later saves or create an unobserved
  // rejection during cleanup. The caller still receives the original result.
  const tail = operation.then(
    () => undefined,
    () => undefined
  )
  pendingCommits.set(resource, tail)
  void tail.then(() => {
    if (pendingCommits.get(resource) === tail) pendingCommits.delete(resource)
  })
  return operation
}

/** One undo step for a burst of layout edits, which write the whole file. */
function layoutEdit(resource: DocumentResource<unknown>) {
  const transaction = resource.createTransaction()
  transaction.rewrites.add(resource)
  return { historyGroup: 'flow-layout', transaction }
}

export function readLayouts(source: string): Record<string, FlowLayout> {
  return source.trim() ? parseFlowLayoutDocument(source).layouts : {}
}

function structuralValue(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(
      Object.entries(entry).sort(([left], [right]) => left.localeCompare(right))
    )
  })
}

/**
 * A sidecar belongs to every open Flow pane, not just the pane being saved.
 * Serialize the entire read/merge/write boundary so another pane's completed
 * layout or detached drafts cannot be replaced by an older sidecar snapshot.
 */
export function commitFlowLayout(
  resource: DocumentResource<unknown>,
  key: string,
  layout: FlowLayout,
  options: { allowRecovery?: boolean } = {}
): Promise<boolean> {
  return queueFlowLayoutOperation(resource, async () => {
    // Merging needs settled edits only; a pending or blocked sidecar save must not stall layout.
    await resource.flushEdits()
    let layouts: Record<string, FlowLayout>
    try {
      layouts = readLayouts(resource.snapshot().source)
    } catch (error) {
      if (!options.allowRecovery) throw error
      layouts = {}
    }
    layouts[key] = layout
    return resource.commitSource(serializeFlowLayoutDocument(layouts), layoutEdit(resource))
  })
}

/** Revert one Flow document without discarding other panes' unsaved work. */
export function revertFlowLayout(
  resource: DocumentResource<unknown>,
  key: string
): Promise<boolean> {
  return queueFlowLayoutOperation(resource, async () => {
    let currentSource: string | undefined
    try {
      await resource.flush()
      currentSource = resource.snapshot().source
      const current = readLayouts(currentSource)
      if (!(await resource.revert())) throw new Error('Could not read the saved Flow layout.')
      const saved = readLayouts(resource.snapshot().source)
      const next = Object.fromEntries(Object.entries(current).filter(([path]) => path !== key))
      if (Object.prototype.hasOwnProperty.call(saved, key)) next[key] = saved[key]!

      // Revert already restored the clean checkpoint. Avoid turning it dirty
      // again when this file was the only changed entry (including key order).
      if (structuralValue(next) === structuralValue(saved)) return true
      const committed = await resource.commitSource(
        serializeFlowLayoutDocument(next),
        layoutEdit(resource)
      )
      if (!committed) throw new Error('Could not retain the other Flow layouts.')
      return true
    } catch {
      // A malformed saved sidecar may have replaced the in-memory source
      // before validation failed. Retain all panes' current work on failure.
      if (currentSource !== undefined && resource.snapshot().source !== currentSource) {
        await resource
          .commitSource(currentSource, { historyGroup: 'flow-layout' })
          .catch(() => false)
      }
      return false
    }
  })
}
