import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { editorServices } from '../../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import {
  createSignal,
  createMemo,
  createEffect,
  flush,
  onCleanup,
  type Setter
} from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'

import { createFileTab } from '~/workbench/tabs/ideTabs'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { TabHost } from './tabHost'
import { TabStateStore } from '~/workbench/tabs/tabState'
import {
  createDocumentResource,
  createReadonlyResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { createAgentTab } from '~/workbench/agent/agentContracts'

describe('TabHost', () => {
  it('keeps contributed agent thread identities distinct even though their project paths are empty', () => {
    const host = new TabHost()
    const first = createAgentTab({ threadId: 'first', title: 'First conversation' })
    const second = createAgentTab({ threadId: 'second', title: 'Second conversation' })
    expect(host.identity(first)).not.toBe(host.identity(second))
    expect(host.identity({ ...first, title: 'Renamed conversation' })).toBe(host.identity(first))
  })

  it('can close a reused tab id after an empty session finished closing', async () => {
    const registry = createEditorDefinitionRegistry()
    registry.register({ ...registry.get('file'), createSession: () => ({ resources: [] }) })
    const host = new TabHost({ registry })
    const first = createFileTab({ id: 'reused', path: 'first.ts' })
    host.acquire(first)
    await host.close(first.id)
    expect(host.get(first.id)).toBeUndefined()
    const second = createFileTab({ id: 'reused', path: 'second.ts' })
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
    const tab = createFileTab({ id: 'retained-context', path: 'file.json' })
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
    host.resources.acquire('background', () => ({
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
    host.resources.acquire('failed', () => ({
      ...createReadonlyResource({ identity: 'failed', loader: async () => 'source' }),
      close: async () => {
        throw closeFailure
      },
      dispose: () => {
        throw disposeFailure
      }
    }))
    host.resources.acquire('other', () => ({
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
    const first = createFileTab({ id: 'shared', path: 'BP/one.json' })
    const second = createFileTab({ id: 'shared', path: 'BP/two.json' })

    const firstInstance = host.acquire(first)
    const secondInstance = host.acquire(second)

    expect(secondInstance).not.toBe(firstInstance)
    expect(secondInstance.tab.path).toBe('BP/two.json')
  })

  it('resets tab state when an id is reused for different content', () => {
    const state = new TabStateStore()
    const host = new TabHost({ state, registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'stateful', path: 'BP/one.json' })
    const second = createFileTab({ id: 'stateful', path: 'BP/two.json' })

    const firstInstance = host.acquire(first)
    firstInstance.updateViewState!(state => {
      ;(state as { cursor?: unknown }).cursor = { line: 9, column: 4 }
    })
    flush()
    expect(firstInstance.viewState).toMatchObject({ cursor: { line: 9 } })
    const secondInstance = host.acquire(second)

    expect(secondInstance.viewState).not.toBe(firstInstance.viewState)
    expect((secondInstance.viewState as { cursor?: unknown }).cursor).toEqual({
      line: 1,
      column: 1
    })
  })

  it('keeps the runtime instance for equivalent tab proxies', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'stable', path: 'BP/demo.json' })
    const second = { ...first }

    expect(host.acquire(second)).toBe(host.acquire(first))
  })

  it('keeps the runtime instance for equivalent document paths', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const first = createFileTab({ id: 'normalized', path: 'BP/demo.json' })
    const equivalent = { ...first, path: './BP\\demo.json' }

    expect(host.acquire(equivalent)).toBe(host.acquire(first))
  })

  it('keeps tab panel state when the pane remounts for the same tab', async () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const tab = createFileTab({ id: 'panel-state', path: 'BP/demo.json' })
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
    const first = createFileTab({ id: 'reused', path: 'BP/first.json' })
    const second = createFileTab({ id: 'reused', path: 'BP/second.json' })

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
    const first = createFileTab({ id: 'one', path: 'BP/one.json' })
    const second = createFileTab({ id: 'two', path: 'BP/two.json' })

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
              file: { path: 'BP/shared.json' },
              ...(revert && { revert })
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const first = createFileTab({ id: 'one', path: 'BP/shared.json' })
    const second = createFileTab({ id: 'two', path: 'BP/shared.json' })
    const tabs = [first, second]
    host.configureTabs(() => tabs)
    const close = (tab: typeof first) => {
      tabs.splice(tabs.indexOf(tab), 1)
      return host.close(tab.id)
    }
    const firstInstance = host.acquire(first)
    const secondInstance = host.acquire(second)
    const document = firstInstance.resources[0] as DocumentResource
    return { resources, host, close, first, second, secondInstance, document }
  }
  it('does not close a document resource while another tab still shares it', async () => {
    const { resources, close, first, second, secondInstance, document } = sharedDocumentTabs()
    expect(document).toBe(secondInstance.resources[0])
    await document.flush()
    await document.commit('{"edited":true}')

    await close(first)

    expect(resources.list()).toHaveLength(1)
    expect(document.dirty.value).toBe(true)
    expect(document.source.value).toBe('{"edited":true}')
    expect(await document.commit('{"still":"alive"}')).toBe(true)
    expect(secondInstance.resources[0]?.dirty.value).toBe(true)

    resources.discardOnRelease([document], new DiscardedEdits([document]))
    await close(second)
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
    const tab = createFileTab({ id: 'drained', path: 'BP/drained.json' })
    host.acquire(tab)
    const closing = host.close(tab.id)
    await vi.waitFor(() => expect(events).toEqual(['flush']))
    failFlush()
    await expect(closing).rejects.toBe(failure)
    expect(events).toEqual(['flush', 'close'])
  })

  it('preserves shared edits on close-discard but allows explicit revert', async () => {
    const { host, close, first, second, document } = sharedDocumentTabs(async () => '{"ok":true}')
    await document.flush()
    await document.commit('{"edited":true}')
    expect(document.dirty.value).toBe(true)
    expect(host.unsavedWork.lostPathsNow([first.id])).toEqual([])
    expect(host.unsavedWork.lostPathsNow([second.id])).toEqual([])

    expect(await host.unsavedWork.discardTabs([first.id])).toBe(true)
    expect(document.dirty.value).toBe(true)
    expect(document.source.value).toBe('{"edited":true}')

    expect(await document.applyExternal('external')).toBe('conflict')
    expect(await host.revert(first.id)).toBe(true)
    expect(document.source.value).toBe('{"ok":true}')
    expect(document.sourceConflict.value).toBe(false)
    expect(document.dirty.value).toBe(false)
    await document.commit('{"edited":"again"}')

    await close(first)
    expect(host.unsavedWork.lostPathsNow([second.id])).not.toEqual([])
    expect(await host.unsavedWork.discardTabs([second.id])).toBe(true)
    expect(document.dirty.value).toBe(false)
  })

  it('treats a dirty document that was also opened without a tab as exclusive', async () => {
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ tab, resources }) => ({ resources: [resources.acquireDocument(tab.path)] })
    })
    const host = new TabHost({
      registry,
      resources: new EditorResourceRegistry(
        editorServices({ readExternalText: async () => '{"ok":true}' })
      )
    })
    const opened = host.resources.acquireDocument('BP/retained.json')
    const document = opened.resource
    host.resources.openInBackground(opened)
    const tab = createFileTab({
      id: 'retained-tab',
      path: 'BP/retained.json'
    })
    host.acquire(tab)
    await document.flush()
    await document.commit('{"edited":true}')
    expect(host.unsavedWork.lostPathsNow([tab.id])).not.toEqual([])
    expect(await host.unsavedWork.discardTabs([tab.id])).toBe(true)
    expect(document.dirty.value).toBe(false)
    await host.clear()
  })

  it('keeps an edit made while the files before it are discarded', async () => {
    const second = createDocumentResource({
      identity: 'second',
      initialSource: '1',
      revert: async () => '1'
    })
    const first = createDocumentResource({
      identity: 'first',
      initialSource: '1',
      async revert() {
        await second.commit('3')
        return '1'
      }
    })
    await first.commit('2')
    await second.commit('2')
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ resources }) => ({
        resources: [first, second].map(resource =>
          resources.acquire(resource.identity, () => resource)
        )
      })
    })
    const host = new TabHost({ registry, resources: new EditorResourceRegistry() })
    const tab = createFileTab({ id: 'both', path: 'both.json' })
    host.acquire(tab)
    expect(await host.unsavedWork.discardTabs([tab.id])).toBe(false)
    expect(first.dirty.value).toBe(false)
    expect(second.source.value).toBe('3')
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
        revert: async () => '1'
      })
      const missing = createDocumentResource({
        identity: 'missing',
        initialSource: '1',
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
      const tab = createFileTab({ id: 'mixed', path: 'mixed.json' })
      host.acquire(tab)
      expect(await host.unsavedWork.discardTabs([tab.id])).toBe(false)
      expect(missing.dirty.value).toBe(true)
      expect(missing.source.value).toBe('2')
      expect(host.unsavedWork.lostPathsNow([tab.id])).not.toEqual([])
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
              file: { path: tab.path }
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const first = createFileTab({ id: 'reused', path: 'BP/first.json' })
    const session = host.acquire(first)
    const document = session.resources[0] as DocumentResource
    await document.flush()
    await document.commit('{"dirty":true}')
    expect(document.dirty.value).toBe(true)

    const second = createFileTab({ id: 'reused', path: 'BP/second.json' })
    expect(host.get(second.id, second)).toBeUndefined()
    expect(resources.list()).toHaveLength(1)
    resources.discardOnRelease([document], new DiscardedEdits([document]))
    host.closeReplaced(second)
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
              file: { path: 'BP/alone.json' }
            })
          )
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const tab = createFileTab({ id: 'alone', path: 'BP/alone.json' })
    const session = host.acquire(tab)
    const document = session.resources[0] as DocumentResource
    await document.flush()
    await host.close(tab.id)
    expect(resources.list()).toHaveLength(0)
    expect(await document.commit('{"nope":true}')).toBe(false)
  })

  it.each([createFileTab({ id: 'dirty-file', path: 'BP/demo.json', preview: true })])(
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
                file: { path: tab.path }
              })
            )
          ]
        })
      })
      const host = new TabHost({ registry })
      const session = host.acquire(tab)
      const document = session.resources[0] as DocumentResource
      await document.flush()

      expect(tab.preview).toBe(true)
      await document.commit('{"edited":true}')

      expect(host.isDirtyNow(tab.id)).toBe(true)
      expect(tab.preview).toBe(false)
      await host.clear()
    }
  )

  it('keeps a document that was opened without a tab until it is dropped', () => {
    const resources = new EditorResourceRegistry()
    const opened = resources.acquireDocument('a.txt', { initialSource: 'a' })
    const background = opened.resource
    resources.openInBackground(opened)
    const dispose = vi.spyOn(background, 'dispose')
    const pane = resources.acquireDocument('a.txt')
    expect(pane.resource).toBe(background)

    resources.releaseBackground(background)
    expect(resources.list()).toContain(background)
    expect(dispose).not.toHaveBeenCalled()

    pane.release()
    expect(resources.list()).toHaveLength(0)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('preserves the disk source as the undo baseline for dirty text overlays', async () => {
    const resources = new EditorResourceRegistry()
    const handle = resources.acquire('document:json:BP/demo.json', () =>
      createDocumentResource({
        identity: 'document:json:BP/demo.json',
        initialSource: 'before',
        file: { path: 'BP/demo.json' }
      })
    )
    await handle.resource.flush()

    await handle.resource.commit('after', { allowInvalid: true })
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
    const tab = createFileTab({ id: 'cleanup', path: 'old.json' })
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
    resources: new EditorResourceRegistry(
      editorServices({ project: { id: 'panel-project', fs: {} } })
    )
  })
  const tab = createFileTab({ id: 'panel-view', path: 'BP/one.json' })
  const instance = host.acquire(tab)
  expect(instance.workspaceKey).toBe('project:panel-project')
  host.resources.bindServices(editorServices({ project: { id: 'replacement', fs: {} } }))
  expect(instance.workspaceKey).toBe('project:panel-project')
})

it('keeps departing native snapshots bound to their original identity when a tab id is reused', () => {
  const host = new TabHost({ registry: createEditorDefinitionRegistry() })
  const first = host.acquire(createFileTab({ id: 'reused-state', path: 'first.txt' }))
  first.updateViewState!(draft => {
    draft.textSelection = { anchor: 7 }
  })
  const second = host.acquire(createFileTab({ id: 'reused-state', path: 'second.txt' }))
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
