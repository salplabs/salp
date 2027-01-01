import { revisionNow } from '@salplabs/ide-core/workspace'
import type { AnyEditorResource } from './editorResourceTypes'

/**
 * The edits that the user agreed to lose: these files at their current revisions. Create it as soon
 * as the user answers, because edits made after that must be kept.
 */
export class DiscardedEdits {
  private readonly revisions = new WeakMap<AnyEditorResource, number>()

  constructor(resources: Iterable<AnyEditorResource>) {
    for (const resource of resources) this.revisions.set(resource, revisionNow(resource))
  }

  /** Whether the file has no newer edits. */
  includes(resource: AnyEditorResource): boolean {
    return this.revisions.get(resource) === revisionNow(resource)
  }
}
