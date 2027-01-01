import { hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'
import { hasPaneWorkNow } from '~/workbench/resources/resourcePendingWork'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { IdeTab } from '~/workbench/tabs/ideTabs'

/** Where to look for unsaved changes. */
export type UnsavedScope =
  /** All files, whether or not a tab shows them. */
  | 'everything'
  /** What closing these tabs loses. Files that another tab can save as well are safe. */
  | { readonly tabs: readonly string[] }
  /** These files, and all files in these folders. */
  | { readonly paths: readonly string[] }
  /** Everything that this tab edits, also if other tabs show it. */
  | { readonly editedBy: string }

/** The open tabs, as the tab host knows them. */
type OpenTabs = {
  list(): readonly IdeTab[]
  find(tabId: string): IdeTab | undefined
  isEditable(tab: IdeTab): boolean
  /** The resources of its session, or undefined while it has none. */
  sessionResources(tab: IdeTab): readonly AnyEditorResource[] | undefined
  sourcePaths(tab: IdeTab): readonly string[]
}

/** Collections consist of other resources. Everything else stands for its own files. */
const isCollection = (resource: AnyEditorResource) => resource.kind === 'collection'

/** Whether a resource has changes that aren't saved, or a pane is still handing some over. */
export const isUnsavedNow = (resource: AnyEditorResource) =>
  hasPaneWorkNow(resource) || hasUnsavedResourceChangesNow(resource)

/** A collection counts only for changes that none of its files has. */
const isUnsavedFile = (resource: AnyEditorResource) =>
  isUnsavedNow(resource) && !(isCollection(resource) && resource.members?.().some(isUnsavedNow))

const collectionsFirst = (left: AnyEditorResource, right: AnyEditorResource) =>
  Number(isCollection(right)) - Number(isCollection(left))

/** Knows what would be lost if something closed now. Commands ask it before they close anything. */
export class UnsavedWork {
  constructor(
    private readonly resources: EditorResourceRegistry,
    private readonly tabs: OpenTabs
  ) {}

  /** The files in `scope` with unsaved changes. */
  filesNow(scope: UnsavedScope): AnyEditorResource[] {
    return [...new Set(this.resourcesIn(scope))].filter(isUnsavedFile)
  }

  /** The paths of the files that closing these tabs would lose. */
  lostPathsNow(tabIds: readonly string[]): string[] {
    const paths = this.filesNow({ tabs: tabIds }).flatMap(file => {
      if (file.sourcePaths?.length) return file.sourcePaths
      const tabs = this.find(tabIds).filter(tab => this.heldBy([tab]).has(file))
      return tabs.map(tab => tab.path)
    })
    return [...new Set(paths.map(normalizeDocumentPath))]
  }

  /** Saves what closing the tabs would lose. Returns whether nothing is left. */
  async saveTabs(tabIds: readonly string[]): Promise<boolean> {
    await this.resources.save(this.lostWith(tabIds))
    return this.lostWith(tabIds).length === 0
  }

  /** Drops what closing the tabs would lose. Returns false if a file still has its changes. */
  async discardTabs(tabIds: readonly string[]): Promise<boolean> {
    let discarded = true
    const lost = this.lostWith(tabIds)
    const kept = this.keptWithout(new Set(tabIds))
    const approved = new DiscardedEdits(lost)
    for (const resource of lost) {
      if (!isUnsavedNow(resource)) continue
      // Someone can edit a file while the ones before it are read again.
      if (!approved.includes(resource) || !(await this.resources.discard([resource], kept)))
        discarded = false
    }
    return discarded
  }

  private resourcesIn(scope: UnsavedScope): readonly AnyEditorResource[] {
    if (scope === 'everything') return this.resources.list()
    if ('paths' in scope) return scope.paths.flatMap(path => this.resources.within(path))
    if ('tabs' in scope) return this.lostWith(scope.tabs)
    return [...this.heldBy(this.find([scope.editedBy]))]
  }

  private find(tabIds: Iterable<string>): IdeTab[] {
    return [...tabIds].flatMap(id => this.tabs.find(id) ?? [])
  }

  /**
   * Unsaved resources that only these tabs can save. A preview may still show one of them.
   * Collections come before their files.
   */
  private lostWith(tabIds: readonly string[]): AnyEditorResource[] {
    const closing = new Set(tabIds)
    const kept = this.keptWithout(closing)
    return [...this.heldBy(this.find(closing))]
      .filter(
        resource =>
          !kept.has(resource) &&
          isUnsavedNow(resource) &&
          // Saving or discarding a collection includes all of its files. If another tab keeps one,
          // only the others count, each on its own.
          !(
            isCollection(resource) &&
            resource.members?.().some(file => kept.has(file) && isUnsavedNow(file))
          )
      )
      .sort(collectionsFirst)
  }

  /** What the other tabs still have when `closing` are gone. */
  private keptWithout(closing: ReadonlySet<string>): Set<AnyEditorResource> {
    return this.heldBy(this.tabs.list().filter(tab => !closing.has(tab.id)))
  }

  /** What these tabs can save. A tab without a session gets all of its files with the session. */
  private heldBy(tabs: readonly IdeTab[]): Set<AnyEditorResource> {
    return new Set(
      tabs
        .filter(tab => this.tabs.isEditable(tab))
        .flatMap(
          tab =>
            this.tabs.sessionResources(tab)?.flatMap(resource => this.withFiles(resource)) ??
            this.filesAt(this.tabs.sourcePaths(tab))
        )
    )
  }

  /** A resource and the files that it keeps open, which are not always all of its `sourcePaths`. */
  private withFiles(resource: AnyEditorResource): AnyEditorResource[] {
    return [
      resource,
      ...(resource.members?.().flatMap(member => this.withFiles(member)) ?? []),
      ...this.filesAt(resource.heldPaths ?? [])
    ]
  }

  /** The files at a path, without collections that have it among others. */
  private filesAt(paths: readonly string[]): AnyEditorResource[] {
    return paths.flatMap(path => this.resources.forPath(path)).filter(file => !isCollection(file))
  }
}
