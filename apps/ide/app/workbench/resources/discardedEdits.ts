import { revisionNow } from '@salplabs/ide-core/workspace'
import type { AnyEditorResource } from './editorResourceTypes'

/**
 * The edits that the user agreed to lose: these files at their current revisions, and by tab ID the
 * input that only its pane has. Create it as soon as the user answers, because edits made after
 * that must be kept.
 */
export class DiscardedEdits {
  private readonly revisions = new WeakMap<AnyEditorResource, number>()

  constructor(
    resources: Iterable<AnyEditorResource>,
    private readonly inputs: ReadonlyMap<string, string> = new Map()
  ) {
    for (const resource of resources) this.revisions.set(resource, revisionNow(resource))
  }

  /** Whether the file has no newer edits. */
  includes(resource: AnyEditorResource): boolean {
    // A queued edit still has the revision the user saw.
    return !resource.hasPendingEdits?.() && this.revisions.get(resource) === revisionNow(resource)
  }

  includesInput(tabId: string, input: string): boolean {
    return this.inputs.get(tabId) === input
  }
}
