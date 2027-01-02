import type { PathMove, WorkspaceMove } from '@salplabs/ide-core/workspace'
import { createMemo, createSignal, onCleanup, runWithOwner, type Accessor } from '@solidjs/signals'
import { createKeySet, type KeySet } from '@salplabs/ui/key-set'
import { createLifetime, type Lifetime } from '~/shared/owner'
import {
  hasUnsavedResourceChangesNow,
  WorkspaceResourceRegistry,
  type HistoryDirection,
  type EditorResourceHandle as ResourceHandle,
  type WorkspaceResource
} from '@salplabs/ide-core/workspace'
import { createProjectDocumentResource } from './documentResource'
import type { AnyEditorResource, DocumentResource, DocumentStart } from './editorResourceTypes'
import { noServices, type EditorServices } from './editorServices'
import { plural } from '~/project/featurePlanning'
import { showMessage } from '~/shell/notifications/showMessage'
import { isUnsavedFile } from '~/workbench/recovery/unsavedWork'
import { OpenFiles, type OpenFile } from './openFiles'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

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

/** Undo and redo work in the file that the user looks at, so they have to hear what stays as it is. */
function reportLeftOut(files: readonly WorkspaceResource[], direction: HistoryDirection): void {
  const [only, ...others] = files.map(file => file.sourcePaths?.[0]?.split('/').at(-1) ?? 'A file')
  const verb = direction === 'undo' ? 'Undo' : 'Redo'
  showMessage(
    'code',
    `${verb} left out ${others.length ? plural(files.length, 'file') : only}`,
    'info',
    `${others.length ? 'They have' : 'It has'} newer edits. ${verb} this change there as well.`
  )
}

/** Solid collection observation over the framework-independent resource owner. */
export class EditorResourceRegistry extends WorkspaceResourceRegistry<AnyEditorResource> {
  protected override hasDraft = isUnsavedFile
  private readonly lifetime: Lifetime
  readonly read: Accessor<readonly AnyEditorResource[]>
  /**
   * What the UI marks as unsaved. A command asks `hasUnsavedResourceChangesNow` instead, which knows
   * of an edit before it is published, and `hasPaneWorkNow` for one that is on its way.
   */
  readonly unsaved: Accessor<ReadonlySet<AnyEditorResource>>
  /** The files of the unsaved resources, for a row or a mark that knows only its path. */
  readonly unsavedPaths: KeySet
  readonly unsavedCount: Accessor<number>
  /** The text files that are being saved, for the mark of their tab. */
  readonly savingPaths: KeySet
  /** Runs when a document accepts an edit, before anything shows it. */
  onEdit: (document: DocumentResource) => void = () => {}
  onFileClosed?: (path: string) => void
  private readonly files = new OpenFiles(path => this.onFileClosed?.(path))
  private readonly waiting = new WeakMap<OpenFile, Set<(document: DocumentResource) => void>>()
  private readonly background = new Map<DocumentResource, EditorResourceHandle<DocumentResource>>()
  private readonly changed: () => void
  private openedDocuments = 0
  private openedAgain = 0
  /** Where files are being moved to right now. */
  private readonly destinations = new Set<readonly PathMove[]>()
  private project: { services: EditorServices }

  constructor(services = noServices) {
    const lifetime = createLifetime()
    const [read, publish] = createSignal<readonly AnyEditorResource[]>([])
    let inventory: () => AnyEditorResource[] = () => []
    const changed = () => {
      const next = inventory()
      runWithOwner(null, () => publish(next))
    }
    super({
      normalizePath: normalizeDocumentPath,
      inventoryChanged: changed,
      leftOut: reportLeftOut
    })
    inventory = () => super.list()
    this.project = { services }
    this.lifetime = lifetime
    this.read = read
    this.changed = changed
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
    this.project = { services: noServices }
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
    return this.acquire(identity, () => {
      const { isReadonly, ...initial } = start ?? {}
      return createProjectDocumentResource({
        identity,
        file: this.file(path, isReadonly),
        get services() {
          return project.services
        },
        ...initial
      })
    })
  }

  /** A tab can arrive before another editor opens its document. Never start a read for it. */
  leaseFile(path: string, editable: boolean) {
    const { file, release } = this.files.use(path)
    let handle: EditorResourceHandle<DocumentResource> | undefined
    const attach = (document: DocumentResource) => {
      handle = super.acquire(document.identity, () => document)
    }
    const document = this.documentAt(path)
    if (document) attach(document)
    const waiting = this.waiting.get(file) ?? new Set()
    this.waiting.set(file, waiting)
    waiting.add(attach)
    return {
      release: () => {
        if (!waiting.delete(attach)) return
        if (editable && handle) this.releaseBackground(handle.resource)
        release()
        handle?.release()
      }
    }
  }

  /** Keep one background handle until an editor takes over or the file is deleted. */
  openInBackground(handle: EditorResourceHandle<DocumentResource>): DocumentResource {
    const { resource } = handle
    if (this.background.has(resource)) handle.release()
    else this.background.set(resource, handle)
    return resource
  }

  releaseBackground(resource: AnyEditorResource): void {
    if (!this.background.size) return
    if (!isDocument(resource)) {
      for (const member of resource.members?.() ?? []) this.releaseBackground(member)
      return
    }
    const handle = this.background.get(resource)
    if (!handle) return
    this.background.delete(resource)
    handle.release()
  }

  override clear(): void {
    this.background.clear()
    super.clear()
  }

  readonly captureLocation = this.files.captureLocation
  readonly removed = this.files.removed
  readonly isReadonly = (path: string) => this.files.isReadonly(path)

  /** The file at `path`, for the resource that is being created. It is released with the resource. */
  file(path: string, readonly = false): OpenFile {
    const { file, release } = this.files.use(path, readonly)
    onCleanup(release)
    return file
  }

  /**
   * The resource of an editor for the file at `path`. If one is open already, it is shared, also if
   * the file was renamed since. `isWanted` chooses between several for the same file.
   */
  acquireAt<T extends AnyEditorResource>(
    family: string,
    path: string,
    create: (identity: string, file: OpenFile) => T,
    isWanted: (resource: AnyEditorResource) => boolean = () => true
  ): EditorResourceHandle<T> {
    const open = this.forPath(path).find(
      resource => resource.identity.startsWith(`${family}:`) && isWanted(resource)
    )
    let identity = open?.identity ?? `${family}:${normalizeDocumentPath(path)}`
    // A file that was at this path before keeps its identity.
    if (!open && this.list().some(resource => resource.identity === identity))
      identity += `:${++this.openedAgain}`
    return this.acquire(identity, () => create(identity, this.file(path)))
  }

  /** A file or folder was renamed. Fails if that would give a file two documents. */
  moveFiles(move: WorkspaceMove): void {
    for (const [source, target] of move.pairs) this.assertCanMove(source, target)
    this.files.move(move)
    for (const resource of this.list()) resource.filesMoved?.(move)
    this.changed()
  }

  /** A file has one document, so none can move to where another one is. */
  private assertCanMove(from: string, to: string): void {
    for (const document of this.documents()) {
      const suffix = documentPathSuffix(document.path, from)
      const there = suffix === null ? undefined : this.documentAt(to + suffix)
      if (there && there !== document) throw stillOpen(there.path)
    }
  }

  /** Reserve all destinations before checking the first closed file on disk. */
  async reserveMove(
    pairs: readonly PathMove[],
    exists: (path: string) => Promise<boolean>
  ): Promise<() => void> {
    this.destinations.add(pairs)
    const release = () => void this.destinations.delete(pairs)
    try {
      for (const [from, to] of pairs) {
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
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  private assertNotReserved(resource: AnyEditorResource): void {
    for (const pairs of this.destinations)
      for (const [, to] of pairs)
        for (const path of resource.sourcePaths ?? [])
          if (documentPathSuffix(path, to) !== null)
            throw new Error(`${path} is being moved. Open it again in a moment.`)
  }

  override acquire<T extends AnyEditorResource>(
    identity: string,
    factory: EditorResourceFactory<T>
  ): EditorResourceHandle<T> {
    const handle = super.acquire(identity, () => {
      const owner = this.lifetime.run(() => createLifetime())
      let created: T | undefined
      try {
        const resource = owner.run(factory)
        if (!resource) throw new Error('Editor resource factory did not create a resource.')
        created = resource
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
        try {
          created?.dispose()
        } finally {
          owner.dispose()
        }
        throw error
      }
    })
    const { resource } = handle
    if (isDocument(resource) && handle.references() === 1) {
      const file = this.files.at(resource.path)
      if (file) for (const attach of this.waiting.get(file) ?? []) attach(resource)
    }
    return handle
  }
}
