import { createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { createLifetime, type Lifetime } from '~/runtime/owner'
import {
  WorkspaceResourceRegistry,
  type EditorResourceHandle as ResourceHandle
} from '@salplabs/ide-core/workspace'
import type { AnyEditorResource, DocumentResource } from './editorResources'
import { normalizeDocumentPath } from '../editor/documentIdentity'

export type EditorResourceFactory<T extends AnyEditorResource> = () => T
export type EditorResourceHandle<T extends AnyEditorResource> = ResourceHandle<T>

/** Solid collection observation over the framework-independent resource owner. */
export class EditorResourceRegistry extends WorkspaceResourceRegistry<AnyEditorResource> {
  private readonly lifetime: Lifetime
  readonly read: Accessor<readonly AnyEditorResource[]>

  constructor() {
    const lifetime = createLifetime()
    const [read, publish] = lifetime.run(() => createSignal<readonly AnyEditorResource[]>([]))!
    let inventory: () => AnyEditorResource[] = () => []
    super({
      normalizePath: normalizeDocumentPath,
      inventoryChanged: () => {
        const next = inventory()
        runWithOwner(null, () => publish(next))
      }
    })
    inventory = () => super.list()
    this.lifetime = lifetime
    this.read = read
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
