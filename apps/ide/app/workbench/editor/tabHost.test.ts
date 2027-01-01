import { readTextDocument } from '~/workbench/editor/sourceText'
import { describe, expect, it, vi } from 'vitest'
import { createSignal, createMemo, createEffect, onCleanup, type Setter } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'

import { createFileTab } from './ideTabs'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { TabHost } from './tabHost'
import { TabStateStore } from './tabState'
import {
  createDocumentResource,
  createReadonlyResource,
  type DocumentResource
} from '../resources/editorResources'
import { EditorResourceRegistry } from '../resources/editorResourceStore'
import { createAgentTab } from '../agent/agentContracts'

describe('TabHost', () => {
  it('keeps contributed agent thread identities distinct even though their project paths are empty', () => {
    const host = new TabHost()
    const first = createAgentTab({ threadId: 'first', title: 'First conversation' })
    const second = createAgentTab({ threadId: 'second', title: 'Second conversation' })
    expect(host.identity(first)).toBe('agent:first')
    expect(host.identity(second)).toBe('agent:second')
    expect(host.identity({ ...first, title: 'Renamed conversation' })).toBe(host.identity(first))
  })

  it('can close a reused tab id after an empty session finished closing', async () => {
    const registry = createEditorDefinitionRegistry()
    registry.register({ ...registry.get('file'), createSession: () => ({ resources: [] }) })
    const host = new TabHost({ registry })
    const first = createFileTab({ id: 'reused', path: 'first.ts', documentId: 'first' })
    host.acquire(first)
    await host.close(first.id)
    expect(host.get(first.id)).toBeUndefined()
    const second = createFileTab({ id: 'reused', path: 'second.ts', documentId: 'second' })
    host.acquire(second)
    await host.close(second.id)
    expect(host.get(second.id)).toBeUndefined()
  })
  it('keeps a retained session context independent of its first pane', async () => {
    const registry = createEditorDefinitionRegistry()
    const released = vi.fn()
    registry.register({
      ...registry.get('file'),
      createSession: () => {
        onCleanup(released)
        const [value, setValue] = createSignal(0)
        return { resources: [], context: { setValue, label: createMemo(() => `Value ${value()}`) } }
      }
    })
    const host = new TabHost({ registry })
    const tab = createFileTab({ id: 'retained-context', path: 'file.json', documentId: 'file' })
    const originalPane = createLifetime(),
      reopenedPane = createLifetime()
    const first = originalPane.run(() => host.acquire(tab))!
    originalPane.dispose()
    expect(released).not.toHaveBeenCalled()
    const reopened = reopenedPane.run(() => host.acquire(tab))!
    const context = reopened.context as {
      setValue: Setter<number>
      label: () => string
    }
    const seen: string[] = []
    reopenedPane.run(() =>
      createEffect(context.label, label => {
        seen.push(label)
      })
    )
    await whenSettled()
    context.setValue(1)
    await whenSettled()
    expect(reopened).toBe(first)
    expect(seen).toEqual(['Value 0', 'Value 1'])
    reopenedPane.dispose()
    expect(released).not.toHaveBeenCalled()
    await host.close(tab.id)
    expect(released).toHaveBeenCalledOnce()
    await host.clear()
    expect(released).toHaveBeenCalledOnce()
  })

  it('waits for background resource closure before clearing the registry', async () => {
    const host = new TabHost()
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const close = vi.fn(() => gate)
    const dispose = vi.fn()
    host.retainDocumentResource('background', 'background', () => ({
      ...createReadonlyResource({ identity: 'background', loader: async () => 'source' }),
      close,
      dispose
    }))
    let cleared = false
    const clearing = host.clear().then(() => {
      cleared = true
    })
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(cleared).toBe(false)
    expect(dispose).not.toHaveBeenCalled()
    finish()
    await clearing
    expect(dispose).toHaveBeenCalledOnce()
    expect(host.resources.list()).toHaveLength(0)
  })

  it('reports background cleanup failures while releasing every resource', async () => {
    const host = new TabHost()
    const closeFailure = new Error('background close failed')
    const disposeFailure = new Error('background release failed')
    const otherDispose = vi.fn()
    host.retainDocumentResource('failed', 'failed', () => ({
      ...createReadonlyResource({ identity: 'failed', loader: async () => 'source' }),
      close: async () => {
        throw closeFailure
      },
      dispose: () => {
        throw disposeFailure
      }
    }))
    host.retainDocumentResource('other', 'other', () => ({
      ...createReadonlyResource({ identity: 'other', loader: async () => 'source' }),
      dispose: otherDispose
    }))
    await expect(host.clear()).rejects.toMatchObject({ errors: [closeFailure, disposeFailure] })
    expect(otherDispose).toHaveBeenCalledOnce()
    expect(host.resources.list()).toHaveLength(0)
    await host.clear()
  })
  it('replaces an instance when the same id receives new tab metadata', () => {
    const registry = createEditorDefinitionRegistry()
    const host = new TabHost({ registry })
    const first = createFileTab({ id: 'shared', path: 'BP/one.json', documentId: 'one' })
    const second = createFileTab({ id: 'shared', path: 'BP/two.json', documentId: 'two' })

    const firstInstance = host.acquire(first)
    const secondInstance = host.acquire(second)

    expect(secondInstance).not.toBe(firstInstance)
    expect(secondInstance.tab.path).toBe('BP/two.json')
  })

  it('resets tab state when an id is reused for different content', () => {
    const state = new TabStateStore()
    const host = new TabHost({ state, registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'stateful', path: 'BP/one.json', documentId: 'one' })
    const second = createFileTab({ id: 'stateful', path: 'BP/two.json', documentId: 'two' })

    const firstInstance = host.acquire(first)
    ;(firstInstance.viewState as { cursor?: unknown }).cursor = { line: 9, column: 4 }
    const secondInstance = host.acquire(second)

    expect(secondInstance.viewState).not.toBe(firstInstance.viewState)
    expect((secondInstance.viewState as { cursor?: unknown }).cursor).toEqual({
      line: 1,
      column: 1
    })
  })

  it('keeps the runtime instance for equivalent tab proxies', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'stable', path: 'BP/demo.json', documentId: 'demo' })
    const second = { ...first }

    expect(host.acquire(second)).toBe(host.acquire(first))
  })

  it('keeps the runtime instance for equivalent document paths', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'normalized', path: 'BP/demo.json', documentId: 'demo' })
    const equivalent = { ...first, path: './BP\\demo.json' }

    expect(host.acquire(equivalent)).toBe(host.acquire(first))
  })

  it('keeps tab panel state when the pane remounts for the same tab', async () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const tab = createFileTab({ id: 'panel-state', path: 'BP/demo.json', documentId: 'demo' })
    const first = host.acquire(tab)
    first.updateViewState!(state => {
      state.panels = { outline: true }
    })
    expect(first.snapshotViewState!().panels).toEqual({ outline: true })

    host.release(tab.id)
    const remounted = host.acquire({ ...tab })

    expect(remounted.viewState).toBe(first.viewState)
    await whenSettled()
    expect((remounted.viewState as { panels?: { outline?: boolean } }).panels).toEqual({
      outline: true
    })
  })

  it('invalidates a stale session when a tab id is reused for another path', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'reused', path: 'BP/first.json', documentId: 'first' })
    const second = createFileTab({ id: 'reused', path: 'BP/second.json', documentId: 'second' })

    const firstInstance = host.acquire(first)
    expect(host.get(second.id, second)).toBeUndefined()
    const secondInstance = host.acquire(second)

    expect(secondInstance).not.toBe(firstInstance)
    expect(host.get(second.id, second)).toBe(secondInstance)
  })

  it('keeps a shared resource alive across sessions until the final tab closes', async () => {
    const resources = new EditorResourceRegistry()
    let disposed = 0
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources: store }) => ({
        resources: [
          store.acquire('shared-document', () =>
            createReadonlyResource({
              identity: 'shared-document',
              loader: async () => 'shared',
              disposeValue: () => {
                disposed++
              }
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const first = createFileTab({ id: 'one', path: 'BP/one.json', documentId: 'one' })
    const second = createFileTab({ id: 'two', path: 'BP/two.json', documentId: 'two' })

    const firstInstance = host.acquire(first)
    const secondInstance = host.acquire(second)
    expect(firstInstance.resources[0]).toBe(secondInstance.resources[0])
    await vi.waitFor(() => expect(firstInstance.resources[0]?.value.value).toBe('shared'))

    host.release(first.id)
    expect(resources.list()).toHaveLength(1)
    expect(disposed).toBe(0)
    await host.close(second.id)
    expect(resources.list()).toHaveLength(0)
    expect(disposed).toBe(1)
  })

  function sharedDocumentTabs(revert?: () => Promise<string>) {
    const resources = new EditorResourceRegistry()
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources: store }) => ({
        resources: [
          store.acquire('document:json:BP/shared.json', () =>
            createDocumentResource({
              identity: 'document:json:BP/shared.json',
              initialSource: '{"ok":true}',
              readValue: doc => JSON.parse(doc.text.toString()),
              sourcePath: 'BP/shared.json',
              ...(revert && { revert })
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const first = createFileTab({ id: 'one', path: 'BP/shared.json', documentId: 'shared' })
    const second = createFileTab({ id: 'two', path: 'BP/shared.json', documentId: 'shared' })
    const firstInstance = host.acquire(first)
    const secondInstance = host.acquire(second)
    const document = firstInstance.resources[0] as DocumentResource<unknown>
    return { resources, host, first, second, secondInstance, document }
  }
  it('does not close a document resource while another tab still shares it', async () => {
    const { resources, host, first, second, secondInstance, document } = sharedDocumentTabs()
    expect(document).toBe(secondInstance.resources[0])
    await document.flush()
    await document.commit('{"edited":true}')

    await host.close(first.id)

    expect(resources.list()).toHaveLength(1)
    expect(document.dirty.value).toBe(true)
    expect(document.source.value).toBe('{"edited":true}')
    expect(await document.commit('{"still":"alive"}')).toBe(true)
    expect(secondInstance.resources[0]?.dirty.value).toBe(true)

    await host.close(second.id)
    expect(resources.list()).toHaveLength(0)
  })

  it('drains a resource before closing it and still closes after a flush failure', async () => {
    const events: string[] = []
    const failure = new Error('queued edit failed')
    let failFlush!: () => void
    const gate = new Promise<void>((_, reject) => {
      failFlush = () => reject(failure)
    })
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources }) => ({
        resources: [
          resources.acquire('drained-resource', () => ({
            ...createReadonlyResource({
              identity: 'drained-resource',
              loader: async () => 'source'
            }),
            flush: async () => {
              events.push('flush')
              await gate
            },
            close: async () => {
              events.push('close')
            }
          }))
        ]
      })
    })
    const host = new TabHost({ registry })
    const tab = createFileTab({ id: 'drained', path: 'BP/drained.json', documentId: 'drained' })
    host.acquire(tab)
    const closing = host.close(tab.id)
    await vi.waitFor(() => expect(events).toEqual(['flush']))
    failFlush()
    await expect(closing).rejects.toBe(failure)
    expect(events).toEqual(['flush', 'close'])
  })

  it('preserves shared edits on close-discard but allows explicit revert', async () => {
    const { host, first, second, document } = sharedDocumentTabs(async () => '{"ok":true}')
    await document.flush()
    await document.commit('{"edited":true}')
    expect(document.dirty.value).toBe(true)
    expect(host.hasExclusiveDirtyResources(first.id)).toBe(false)
    expect(host.hasExclusiveDirtyResources(second.id)).toBe(false)

    expect(await host.discard(first.id)).toBe(true)
    expect(document.dirty.value).toBe(true)
    expect(document.source.value).toBe('{"edited":true}')

    expect(document.detectDiskConflict('external')).toBe(true)
    expect(await host.revert(first.id)).toBe(true)
    expect(document.source.value).toBe('{"ok":true}')
    expect(document.sourceConflict.value).toBe(false)
    expect(document.dirty.value).toBe(false)
    await document.commit('{"edited":"again"}')

    await host.close(first.id)
    expect(host.hasExclusiveDirtyResources(second.id)).toBe(true)
    expect(await host.discard(second.id)).toBe(true)
    expect(document.dirty.value).toBe(false)
  })

  it('treats a dirty document whose only other holder is the background retainer as exclusive', async () => {
    const resources = new EditorResourceRegistry()
    const registry = createEditorDefinitionRegistry()
    const identity = 'document:json:BP/retained.json'
    const factory = () =>
      createDocumentResource({
        identity,
        initialSource: '{"ok":true}',
        readValue: doc => JSON.parse(doc.text.toString()),
        sourcePath: 'BP/retained.json',
        revert: async () => '{"ok":true}'
      })
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources: store }) => ({ resources: [store.acquire(identity, factory)] })
    })
    const host = new TabHost({ registry, resources })
    // The workspace retains every open text document in the background.
    const document = host.retainDocumentResource(
      'retained',
      identity,
      factory
    ) as DocumentResource<unknown>
    const tab = createFileTab({
      id: 'retained-tab',
      path: 'BP/retained.json',
      documentId: 'retained'
    })
    host.acquire(tab)
    await document.flush()
    await document.commit('{"edited":true}')
    expect(host.hasExclusiveDirtyResources(tab.id)).toBe(true)
    expect(await host.discard(tab.id)).toBe(true)
    expect(document.dirty.value).toBe(false)
    await host.clear()
  })

  it.each([false, true])(
    'does not discard a session when one exclusive resource cannot revert (reverse: %s)',
    async reverse => {
      const resources = new EditorResourceRegistry()
      const registry = createEditorDefinitionRegistry()
      const first = createDocumentResource({
        identity: 'first',
        initialSource: '1',
        readValue: readTextDocument,
        revert: async () => '1'
      })
      const missing = createDocumentResource({
        identity: 'missing',
        initialSource: '1',
        readValue: readTextDocument,
        revert: async () => undefined
      })
      await first.commit('2')
      await missing.commit('2')
      registry.register({
        ...fileEditorStub(),
        createSession: ({ resources: store }) => ({
          resources: (reverse ? [missing, first] : [first, missing]).map(resource =>
            store.acquire(resource.identity, () => resource)
          )
        })
      })
      const host = new TabHost({ registry, resources })
      const tab = createFileTab({ id: 'mixed', path: 'mixed.json', documentId: 'mixed' })
      host.acquire(tab)
      expect(await host.discard(tab.id)).toBe(false)
      expect(missing.dirty.value).toBe(true)
      expect(missing.source.value).toBe('2')
      expect(host.hasExclusiveDirtyResources(tab.id)).toBe(true)
      await host.clear()
    }
  )

  it('closes a sole-owner document when a tab id is reused for another path', async () => {
    const resources = new EditorResourceRegistry()
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources: store, tab }) => ({
        resources: [
          store.acquire(`document:json:${tab.path}`, () =>
            createDocumentResource({
              identity: `document:json:${tab.path}`,
              initialSource: '{}',
              readValue: doc => JSON.parse(doc.text.toString()),
              sourcePath: tab.path
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const first = createFileTab({ id: 'reused', path: 'BP/first.json', documentId: 'first' })
    const session = host.acquire(first)
    const document = session.resources[0] as DocumentResource<unknown>
    await document.flush()
    await document.commit('{"dirty":true}')
    expect(document.dirty.value).toBe(true)

    const second = createFileTab({ id: 'reused', path: 'BP/second.json', documentId: 'second' })
    expect(host.get(second.id, second)).toBeUndefined()
    await vi.waitFor(() => expect(resources.list()).toHaveLength(0))
    host.acquire(second)
    expect(resources.list()).toHaveLength(1)
    await host.clear()
  })

  it('closes a sole-owner document on tab close', async () => {
    const resources = new EditorResourceRegistry()
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources: store }) => ({
        resources: [
          store.acquire('document:json:BP/alone.json', () =>
            createDocumentResource({
              identity: 'document:json:BP/alone.json',
              initialSource: '{}',
              readValue: doc => JSON.parse(doc.text.toString()),
              sourcePath: 'BP/alone.json'
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const tab = createFileTab({ id: 'alone', path: 'BP/alone.json', documentId: 'alone' })
    const session = host.acquire(tab)
    const document = session.resources[0] as DocumentResource<unknown>
    await document.flush()
    await host.close(tab.id)
    expect(resources.list()).toHaveLength(0)
    expect(await document.commit('{"nope":true}')).toBe(false)
  })

  it.each([
    createFileTab({ id: 'dirty-file', path: 'BP/demo.json', documentId: 'demo', preview: true })
  ])(
    'makes an editable temporary $kind tab permanent when its resource becomes dirty',
    async tab => {
      const registry = createEditorDefinitionRegistry()
      registry.register({
        ...fileEditorStub(),
        createSession: ({ resources }) => ({
          resources: [
            resources.acquire(`document:${tab.id}`, () =>
              createDocumentResource({
                identity: `document:${tab.id}`,
                initialSource: '{}',
                readValue: doc => JSON.parse(doc.text.toString()),
                sourcePath: tab.path
              })
            )
          ]
        })
      })
      const host = new TabHost({ registry })
      const session = host.acquire(tab)
      const document = session.resources[0] as DocumentResource<unknown>
      await document.flush()

      expect(tab.preview).toBe(true)
      await document.commit('{"edited":true}')

      expect(host.isDirty(tab.id)).toBe(true)
      expect(tab.preview).toBe(false)
      await host.clear()
    }
  )

  it('owns background document references independently from pane sessions', async () => {
    const resources = new EditorResourceRegistry()
    let disposed = 0
    const host = new TabHost({ resources, registry: createEditorDefinitionRegistry() })
    const background = host.retainDocumentResource('document-one', 'shared-document', () =>
      createReadonlyResource({
        identity: 'shared-document',
        loader: async () => 'source',
        disposeValue: () => {
          disposed++
        }
      })
    )
    const pane = resources.acquire('shared-document', () =>
      createReadonlyResource({
        identity: 'shared-document',
        loader: async () => 'source',
        disposeValue: () => {
          disposed++
        }
      })
    )

    await vi.waitFor(() => expect(background.value.value).toBe('source'))
    host.releaseDocumentResource('document-one')
    expect(resources.list()).toContain(background)
    expect(disposed).toBe(0)

    pane.release()
    expect(resources.list()).toHaveLength(0)
    expect(disposed).toBe(1)
  })

  it('preserves the disk source as the undo baseline for dirty text overlays', async () => {
    const resources = new EditorResourceRegistry()
    const handle = resources.acquire('document:json:BP/demo.json', () =>
      createDocumentResource({
        identity: 'document:json:BP/demo.json',
        initialSource: 'before',
        readValue: readTextDocument,
        sourcePath: 'BP/demo.json'
      })
    )
    await handle.resource.flush()

    await handle.resource.commit('after')
    expect(handle.resource.source.value).toBe('after')
    expect(handle.resource.dirty.value).toBe(true)

    expect(await handle.resource.undo()).toBe(true)
    expect(handle.resource.source.value).toBe('before')
    handle.release()
  })
  it('releases replacement handles if the previous session throws while disposing', () => {
    const registry = createEditorDefinitionRegistry()
    const resources = new EditorResourceRegistry()
    const replacementDisposed = vi.fn()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ tab }) => ({
        resources: [
          resources.acquire(tab.path, () => ({
            ...createReadonlyResource({ identity: tab.path, loader: async () => undefined }),
            dispose: () => {
              if (tab.path === 'old.json') throw new Error('old cleanup failed')
              replacementDisposed()
            }
          }))
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const tab = createFileTab({ id: 'cleanup', path: 'old.json', documentId: 'same' })
    host.acquire(tab)
    expect(() => host.acquire({ ...tab, path: 'new.json' })).toThrow('old cleanup failed')
    expect(replacementDisposed).toHaveBeenCalledOnce()
    expect(resources.list()).toHaveLength(0)
  })
})

it('captures authored workspace scope on the canonical session independently of tab identity', () => {
  const registry = createEditorDefinitionRegistry()
  registry.register({ ...registry.get('file'), createSession: () => ({ resources: [] }) })
  const host = new TabHost({
    registry,
    services: { authoredProject: { id: 'panel-project', fs: {} } }
  })
  const tab = createFileTab({ id: 'panel-view', path: 'BP/one.json', documentId: 'one' })
  const instance = host.acquire(tab)
  expect(instance.workspaceKey).toBe('project:panel-project')
  host.services.authoredProject = { id: 'replacement', fs: {} }
  expect(instance.workspaceKey).toBe('project:panel-project')
})

it('keeps departing native snapshots bound to their original identity when a tab id is reused', () => {
  const host = new TabHost({ registry: createEditorDefinitionRegistry() })
  const first = host.acquire(
    createFileTab({ id: 'reused-state', path: 'first.txt', documentId: 'first' })
  )
  first.updateViewState!(draft => {
    draft.textSelection = { anchor: 7 }
  })
  const second = host.acquire(
    createFileTab({ id: 'reused-state', path: 'second.txt', documentId: 'second' })
  )
  second.updateViewState!(draft => {
    draft.textSelection = { anchor: 19 }
  })
  expect(first.snapshotViewState!().textSelection).toEqual({ anchor: 7 })
  expect(second.snapshotViewState!().textSelection).toEqual({ anchor: 19 })
  first.updateViewState!(() => {
    throw new Error('retired view must not write replacement state')
  })
  expect(second.snapshotViewState!().textSelection).toEqual({ anchor: 19 })
})
