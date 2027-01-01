import { createMemo, createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { createKeySet, type KeySet } from '@salplabs/ui/key-set'
import { createLifetime, type Lifetime } from '~/runtime/owner'
import {
  hasUnsavedResourceChangesNow,
  WorkspaceResourceRegistry,
  type EditorResourceHandle as ResourceHandle
} from '@salplabs/ide-core/workspace'
import { createProjectDocumentResource } from './documentResource'
import type { AnyEditorResource, DocumentResource, DocumentStart } from './editorResourceTypes'
import type { EditorServices } from '../editor/editorDefinitions'
import { documentPathSuffix, normalizeDocumentPath } from '../editor/documentIdentity'

export type EditorResourceFactory<T extends AnyEditorResource> = () => T
export type EditorResourceHandle<T extends AnyEditorResource> = ResourceHandle<T>

const stillOpen = (path: string) => new Error(`${path} is still open or has unsaved changes.`)

const isDocument = (resource: AnyEditorResource): resource is DocumentResource =>
  resource.kind === 'document'

function hasConflict(resource: AnyEditorResource): boolean {
  const { conflict, sourceConflict } = resource as {
    conflict?: { value: boolean }
    sourceConflict?: { value: boolean }
  }
  return !!(conflict?.value || sourceConflict?.value)
}

/** Solid collection observation over the framework-independent resource owner. */
export class EditorResourceRegistry extends WorkspaceResourceRegistry<AnyEditorResource> {
  private readonly lifetime: Lifetime
  readonly read: Accessor<readonly AnyEditorResource[]>
  /**
   * What the UI marks as unsaved. A command asks `hasUnsavedResourceChangesNow` instead, which knows
   * of an edit before it is published, and `hasTrackedResourceWork` for one that is on its way.
   */
  readonly unsaved: Accessor<ReadonlySet<AnyEditorResource>>
  /** The files of the unsaved resources, for a row or a mark that knows only its path. */
  readonly unsavedPaths: KeySet
  readonly unsavedCount: Accessor<number>
  /** The text files that are being saved, for the mark of their tab. */
  readonly savingPaths: KeySet
  /** Call it after resources moved to other paths, which they don't say themselves. */
  readonly pathsChanged: () => void
  /** Runs when a document accepts an edit, before anything shows it. */
  onEdit: (document: DocumentResource) => void = () => {}
  /** The files of tabs without a session. The tab host knows them. */
  openPaths: () => Iterable<string> = () => []
  private openedDocuments = 0
  /** Where files are being moved to right now. */
  private readonly destinations = new Set<{ readonly path: string }>()
  private project: { services: EditorServices }

  constructor(services: EditorServices = {}) {
    const lifetime = createLifetime()
    const [read, publish] = lifetime.run(() => createSignal<readonly AnyEditorResource[]>([]))!
    let inventory: () => AnyEditorResource[] = () => []
    const changed = () => {
      const next = inventory()
      runWithOwner(null, () => publish(next))
    }
    super({
      normalizePath: normalizeDocumentPath,
      inventoryChanged: changed,
      openPaths: () => this.openPaths()
    })
    inventory = () => super.list()
    this.project = { services }
    this.lifetime = lifetime
    this.read = read
    this.pathsChanged = changed
    this.unsaved = lifetime.run(() =>
      createMemo(() => new Set(read().filter(resource => resource.dirty.value)), {
        equals: (before, next) =>
          before.size === next.size && [...next].every(resource => before.has(resource))
      })
    )!
    this.unsavedPaths = lifetime.run(() =>
      createKeySet(() => {
        // Moved files are the same resources.
        read()
        return [...this.unsaved()]
          .flatMap(resource => resource.sourcePaths ?? [])
          .map(normalizeDocumentPath)
      })
    )!
    this.unsavedCount = lifetime.run(() => createMemo(() => Object.keys(this.unsavedPaths).length))!
    this.savingPaths = lifetime.run(() =>
      createKeySet(() => {
        read()
        // A file is unsaved until its save is done.
        return [...this.unsaved()]
          .filter(isDocument)
          .filter(document => document.saving.value)
          .map(document => normalizeDocumentPath(document.path))
      })
    )!
  }

  /** A resource says no to a save while its file changed on disk. The user has to choose first. */
  override async save(resources: readonly AnyEditorResource[] = this.list()): Promise<boolean> {
    const saved = await super.save(resources)
    if (resources.some(hasConflict))
      throw new Error('Resolve the external file conflict before saving.')
    return saved
  }

  /**
   * What the files of the open project are read, saved and published with. An editor takes them
   * when it opens, because the next project gets its own.
   */
  get services(): EditorServices {
    return this.project.services
  }

  /** Also reaches documents that were opened before there were any. */
  bindServices(services: EditorServices): void {
    this.project.services = services
  }

  /** The next project starts without any. Documents that are still closing keep theirs. */
  retireServices(): void {
    this.project = { services: {} }
  }

  documents(): DocumentResource[] {
    return this.list().filter(isDocument)
  }

  /** The open text file at `path`, or all of them in that folder. */
  documentsWithin(path: string): DocumentResource[] {
    return this.within(path).filter(isDocument)
  }

  documentAt(path: string | null | undefined): DocumentResource | undefined {
    return this.forPath(path).find(isDocument)
  }

  /**
   * The one document of a file: its text, undo history and disk state. Whoever asks first opens
   * it, and `start` is for a caller that has the text already. Everyone else shares it, whatever
   * they read in it. It keeps its identity when the file moves.
   */
  acquireDocument(path: string, start?: DocumentStart): EditorResourceHandle<DocumentResource> {
    const identity = this.documentAt(path)?.identity ?? `document:${++this.openedDocuments}`
    const { project } = this
    return this.acquire(identity, () =>
      createProjectDocumentResource({
        identity,
        path,
        get services() {
          return project.services
        },
        ...start
      })
    )
  }

  /** A file has one document, so none can move to where another one is. */
  assertCanMove(from: string, to: string): void {
    for (const document of this.documents()) {
      const suffix = documentPathSuffix(document.path, from)
      const there = suffix === null ? undefined : this.documentAt(to + suffix)
      if (there && there !== document) throw stillOpen(there.path)
    }
  }

  /**
   * Keeps files from being opened at `to` until the returned function runs, which has to be right
   * before the documents move. Like `assertCanMove`, but also checks the moved files that aren't
   * open.
   */
  async reserveMove(
    from: string,
    to: string,
    exists: (path: string) => Promise<boolean>
  ): Promise<() => void> {
    const destination = { path: to }
    this.destinations.add(destination)
    const release = () => void this.destinations.delete(destination)
    try {
      this.assertCanMove(from, to)
      for (const resource of this.within(to)) {
        if (
          !isDocument(resource) &&
          !(resource.kind === 'binary' && hasUnsavedResourceChangesNow(resource))
        )
          continue
        for (const path of resource.sourcePaths ?? []) {
          const suffix = documentPathSuffix(path, to)
          const isMoved = documentPathSuffix(path, from) !== null
          if (suffix !== null && !isMoved && (await exists(from + suffix))) throw stillOpen(path)
        }
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  private assertNotReserved(resource: AnyEditorResource): void {
    for (const { path: to } of this.destinations)
      for (const path of resource.sourcePaths ?? [])
        if (documentPathSuffix(path, to) !== null)
          throw new Error(`${path} is being moved. Open it again in a moment.`)
  }

  override acquire<T extends AnyEditorResource>(
    identity: string,
    factory: EditorResourceFactory<T>
  ): EditorResourceHandle<T> {
    return super.acquire(identity, () => {
      const owner = this.lifetime.run(() => createLifetime())
      if (!owner) throw new Error('Editor resource registry has been disposed.')
      try {
        const resource = owner.run(factory)
        if (!resource) throw new Error('Editor resource factory did not create a resource.')
        this.assertNotReserved(resource)
        if (isDocument(resource)) resource.subscribeEdits?.(() => this.onEdit(resource))
        const dispose = resource.dispose
        let disposed = false
        resource.dispose = () => {
          if (disposed) return
          disposed = true
          try {
            dispose.call(resource)
          } finally {
            owner.dispose()
          }
        }
        return resource
      } catch (error) {
        owner.dispose()
        throw error
      }
    })
  }
}
