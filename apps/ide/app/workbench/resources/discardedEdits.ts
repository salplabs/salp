import type { AnyEditorResource } from './editorResourceTypes'

/** The current revision. The signal of a resource can still have the one before it. */
function revisionOf(resource: AnyEditorResource): number {
  const { snapshot } = resource as { snapshot?(): { revision?: number } }
  return snapshot?.().revision ?? resource.revision.value
}

/**
 * The edits that the user agreed to lose: these files at their current revisions. Create it as soon
 * as the user answers, because edits made after that must be kept.
 */
export class DiscardedEdits {
  private readonly revisions = new WeakMap<AnyEditorResource, number>()

  constructor(resources: Iterable<AnyEditorResource>) {
    for (const resource of resources) this.revisions.set(resource, revisionOf(resource))
  }

  /** Whether the file has no newer edits. */
  includes(resource: AnyEditorResource): boolean {
    return this.revisions.get(resource) === revisionOf(resource)
  }
}
