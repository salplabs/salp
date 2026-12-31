import { createMemo, createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { createKeySet, type KeySet } from '@salplabs/ui/key-set'
import { createLifetime, type Lifetime } from '~/runtime/owner'
import {
  WorkspaceResourceRegistry,
  type EditorResourceHandle as ResourceHandle
} from '@salplabs/ide-core/workspace'
import type { AnyEditorResource, DocumentResource } from './editorResources'
import { normalizeDocumentPath } from '../editor/documentIdentity'

export type EditorResourceFactory<T extends AnyEditorResource> = () => T
export type EditorResourceHandle<T extends AnyEditorResource> = ResourceHandle<T>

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
   * What the UI marks as unsaved. A command asks `hasUnsavedResourceChanges` instead, which knows
   * of an edit before it is published, and `hasTrackedResourceWork` for one that is on its way.
   */
  readonly unsaved: Accessor<ReadonlySet<AnyEditorResource>>
  /** The files of the unsaved resources, for a row or a mark that knows only its path. */
  readonly unsavedPaths: KeySet
  readonly unsavedCount: Accessor<number>
  /** Call it after resources moved to other paths, which they don't say themselves. */
  readonly pathsChanged: () => void

  constructor() {
    const lifetime = createLifetime()
    const [read, publish] = lifetime.run(() => createSignal<readonly AnyEditorResource[]>([]))!
    let inventory: () => AnyEditorResource[] = () => []
    const changed = () => {
      const next = inventory()
      runWithOwner(null, () => publish(next))
    }
    super({ normalizePath: normalizeDocumentPath, inventoryChanged: changed })
    inventory = () => super.list()
    this.lifetime = lifetime
    this.read = read
    this.pathsChanged = () => {
      for (const resource of inventory())
        if (resource.kind === 'document') (resource as DocumentResource<unknown>).pathChanged?.()
      changed()
    }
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
  }

  /** A resource says no to a save while its file changed on disk. The user has to choose first. */
  override async save(resources: readonly AnyEditorResource[] = this.list()): Promise<boolean> {
    const saved = await super.save(resources)
    if (resources.some(hasConflict))
      throw new Error('Resolve the external file conflict before saving.')
    return saved
  }

  /** How many users of a document need more than its text. */
  private readonly parsedUsers = new WeakMap<AnyEditorResource, number>()

  /** Documents are only parsed while someone acquired them without `readsTextOnly`. */
  override acquire<T extends AnyEditorResource>(
    identity: string,
    factory: EditorResourceFactory<T>,
    readsTextOnly = false
  ): EditorResourceHandle<T> {
    const handle = this.acquireOwned(identity, factory)
    const { resource } = handle
    if (resource.kind !== 'document') return handle
    const countUser = (added: number) => {
      const users = (this.parsedUsers.get(resource) ?? 0) + added
      this.parsedUsers.set(resource, users)
      ;(resource as DocumentResource<unknown>).useParsed?.(users > 0)
    }
    countUser(readsTextOnly ? 0 : 1)
    let isReleased = readsTextOnly
    return {
      ...handle,
      release: () => {
        if (!isReleased) countUser(-1)
        isReleased = true
        handle.release()
      }
    }
  }

  private acquireOwned<T extends AnyEditorResource>(
    identity: string,
    factory: EditorResourceFactory<T>
  ): EditorResourceHandle<T> {
    return super.acquire(identity, () => {
      const owner = this.lifetime.run(() => createLifetime())
      if (!owner) throw new Error('Editor resource registry has been disposed.')
      try {
        const resource = owner.run(factory)
        if (!resource) throw new Error('Editor resource factory did not create a resource.')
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
