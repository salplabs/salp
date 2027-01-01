import { readTextDocument } from '~/workbench/editor/sourceText'
import { describe, expect, it, vi } from 'vitest'
import { createEffect, flush, onSettled, onCleanup } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import {
  createDocumentResource,
  createReadonlyResource,
  type DocumentResource
} from './editorResources'
import { EditorResourceRegistry } from './editorResourceStore'

describe('EditorResourceRegistry', () => {
  it('releases every entry after a disposer fails and ignores later handle releases', () => {
    const store = new EditorResourceRegistry()
    const resources = ['a', 'b'].map(identity =>
      createDocumentResource({
        identity,
        sourcePath: identity,
        initialSource: '',
        readValue: readTextDocument
      })
    )
    const disposers = resources.map((resource, index) => {
      const dispose = resource.dispose.bind(resource)
      return vi.spyOn(resource, 'dispose').mockImplementation(() => {
        dispose()
        if (index === 0) throw new Error('cleanup failed')
      })
    })
    const handles = resources.map(resource => store.acquire(resource.identity, () => resource))
    expect(() => store.clear()).toThrow('cleanup failed')
    expect(store.list()).toEqual([])
    expect(store.forPath('a')).toEqual([])
    expect(store.forPath('b')).toEqual([])
    for (const handle of handles) {
      expect(handle.references()).toBe(0)
      handle.release()
    }
    store.clear()
    for (const dispose of disposers) expect(dispose).toHaveBeenCalledOnce()
  })

  it.each(['unchanged', 'edited', 'conflict', 'replaced', 'unsaved'] as const)(
    'does not acknowledge another resource solely because it shares a path (%s)',
    async change => {
      const store = new EditorResourceRegistry()
      const create = () =>
        createDocumentResource({
          identity: 'document:text:a.json',
          sourcePath: 'a.json',
          initialSource: 'old',
          readValue: readTextDocument
        })
      const child = store.acquire('document:text:a.json', create)
      await child.resource.commit('saved', { allowInvalid: true })
      let finish!: () => void
      const save = vi.fn(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          })
      )
      const independent = createDocumentResource({
        identity: 'independent',
        sourcePath: 'a.json',
        readValue: readTextDocument,
        save
      })
      await independent.load('old', true)
      await independent.commit('saved')
      const saving = store.save([independent])
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
      let current = child.resource
      if (change === 'edited') await current.commit('newer', { allowInvalid: true })
      if (change === 'conflict') await current.applyExternal('external')
      if (change === 'replaced') {
        child.release()
        current = store.acquire('document:text:a.json', create).resource
        await current.commit('replacement', { allowInvalid: true })
      }
      finish()
      await saving
      expect(current.dirty.value).toBe(true)
      store.clear()
      independent.dispose()
    }
  )

  it('shares resources and disposes them after the final release', async () => {
    const store = new EditorResourceRegistry()
    const dispose = vi.fn()
    const first = store.acquire('document:test', () =>
      createReadonlyResource({
        identity: 'document:test',
        loader: async () => 'value',
        disposeValue: dispose
      })
    )
    const second = store.acquire('document:test', () =>
      createReadonlyResource({
        identity: 'document:test',
        loader: async () => 'other',
        disposeValue: dispose
      })
    )

    expect(first.resource).toBe(second.resource)
    expect(store.list()).toHaveLength(1)
    await vi.waitFor(() => expect(first.resource.value.value).toBe('value'))
    first.release()
    expect(store.list()).toHaveLength(1)
    second.release()
    expect(store.list()).toHaveLength(0)
    expect(dispose).toHaveBeenCalledWith('value')
  })

  it('keeps shared resource graph ownership until its final handle is released', async () => {
    const registry = new EditorResourceRegistry()
    const firstPane = createLifetime(),
      siblingPane = createLifetime()
    const released = vi.fn()
    const first = firstPane.run(() =>
      registry.acquire('shared', () => {
        onCleanup(released)
        return createDocumentResource({
          identity: 'shared',
          initialSource: 'first',
          readValue: readTextDocument
        })
      })
    )!
    const sibling = siblingPane.run(() =>
      registry.acquire('shared', () => {
        throw new Error('Must share the canonical resource')
      })
    )!
    const resource = first.resource
    const seen: boolean[] = []
    siblingPane.run(() =>
      createEffect(
        () => resource.dirty.value,
        value => {
          seen.push(value)
        }
      )
    )
    flush()
    firstPane.dispose()
    expect(released).not.toHaveBeenCalled()
    await resource.commit('edited by surviving view', { allowInvalid: true })
    flush()
    expect(seen).toEqual([false, true])
    expect(sibling.resource).toBe(resource)
    const history = resource.history
    await resource.undo()
    flush()
    expect(seen).toEqual([false, true, false])
    expect(resource.history).toBe(history)
    first.release()
    expect(released).not.toHaveBeenCalled()
    siblingPane.dispose()
    sibling.release()
    expect(released).toHaveBeenCalledOnce()
    expect(registry.list()).toEqual([])
    registry.clear()
    expect(released).toHaveBeenCalledOnce()
  })

  it('clears every live resource exactly once', async () => {
    const store = new EditorResourceRegistry()
    const dispose = vi.fn()
    const first = store.acquire('a', () =>
      createReadonlyResource({ identity: 'a', loader: async () => 'a', disposeValue: dispose })
    )
    const second = store.acquire('b', () =>
      createReadonlyResource({ identity: 'b', loader: async () => 'b', disposeValue: dispose })
    )
    await vi.waitFor(() => expect(first.resource.value.value).toBe('a'))
    await vi.waitFor(() => expect(second.resource.value.value).toBe('b'))
    store.clear()
    expect(store.list()).toHaveLength(0)
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('returns resource counts to baseline after repeated document open/close', async () => {
    const store = new EditorResourceRegistry()
    const baseline = store.list().length
    for (let index = 0; index < 5; index++) {
      const handle = store.acquire(`document:leak:${index}`, () =>
        createDocumentResource({
          identity: `document:leak:${index}`,
          initialSource: 'x',
          readValue: readTextDocument
        })
      )
      await handle.resource.close!()
      handle.release()
    }
    expect(store.list()).toHaveLength(baseline)
  })
})

describe('EditorResourceRegistry path migration', () => {
  it('retains a renamed resource when its old path is reused before reacquiring the new path', async () => {
    const store = new EditorResourceRegistry()
    let path = 'old/a.ts'
    const persisted: string[] = []
    const moved: DocumentResource<string> = createDocumentResource({
      identity: 'document:text:old/a.ts',
      sourcePath: () => path,
      initialSource: 'original',
      readValue: readTextDocument,
      save: async () => {
        persisted.push(moved.source.value)
      }
    })
    const dispose = vi.spyOn(moved, 'dispose')
    const retained = store.acquire(moved.identity, () => moved)
    await moved.commit('edited', { allowInvalid: true })
    path = 'new/a.ts'
    const replacement = store.acquire('document:text:old/a.ts', () =>
      createDocumentResource({
        identity: 'document:text:old/a.ts',
        sourcePath: 'old/a.ts',
        initialSource: 'replacement',
        readValue: readTextDocument
      })
    )
    expect(store.list()).toEqual([moved, replacement.resource])
    await store.save()
    expect(persisted).toEqual(['edited'])
    store.clear()
    expect(dispose).toHaveBeenCalledOnce()
    expect(store.forPath('new/a.ts')).toEqual([])
    retained.release()
    replacement.release()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('shares a document resource after its source path changes', () => {
    const store = new EditorResourceRegistry()
    const document = createDocumentResource({
      identity: 'document:text:old/a.ts',
      sourcePath: () => 'new/a.ts',
      initialSource: 'source',
      readValue: readTextDocument
    })
    const first = store.acquire('document:text:old/a.ts', () => document)
    const second = store.acquire('document:text:new/a.ts', () =>
      createDocumentResource({
        identity: 'document:text:new/a.ts',
        sourcePath: 'new/a.ts',
        readValue: readTextDocument
      })
    )

    expect(second.resource).toBe(document)
    first.release()
    second.release()
    expect(store.list()).toHaveLength(0)
  })

  it('does not reuse a renamed resource for a new file at its former path', () => {
    const store = new EditorResourceRegistry()
    let currentPath = 'old/a.ts'
    const movedDocument = createDocumentResource({
      identity: 'document:text:old/a.ts',
      sourcePath: () => currentPath,
      initialSource: 'moved',
      readValue: readTextDocument
    })
    const original = store.acquire('document:text:old/a.ts', () => movedDocument)

    currentPath = 'new/a.ts'
    expect(store.forPath(currentPath)).toContain(movedDocument)
    const renamed = store.acquire('document:text:new/a.ts', () => {
      throw new Error('The renamed document should retain its resource.')
    })
    const replacement = store.acquire('document:text:old/a.ts', () =>
      createDocumentResource({
        identity: 'document:text:old/a.ts',
        sourcePath: 'old/a.ts',
        initialSource: 'replacement',
        readValue: readTextDocument
      })
    )

    expect(renamed.resource).toBe(movedDocument)
    expect(replacement.resource).not.toBe(movedDocument)
    expect(store.forPath('new/a.ts')).toEqual([movedDocument])
    expect(store.forPath('old/a.ts')).toEqual([replacement.resource])

    original.release()
    renamed.release()
    replacement.release()
    expect(store.list()).toHaveLength(0)
  })
})

it('publishes native inventory membership while retaining opaque resource identity', async () => {
  const workspace = createLifetime()
  const registry = workspace.run(() => new EditorResourceRegistry())
  const seen: string[][] = []
  const pane = workspace.run(() => createLifetime())
  pane.run(() =>
    createEffect(
      () => registry.read(),
      resources => {
        seen.push(resources.map(resource => resource.identity))
      }
    )
  )
  await new Promise<void>(resolve =>
    onSettled(() => {
      resolve()
    })
  )
  const first = registry.acquire('opaque', () =>
    createReadonlyResource({ identity: 'opaque', loader: async () => null })
  )
  const second = registry.acquire('opaque', () => {
    throw new Error('shared resource must not be recreated')
  })
  expect(registry.list()[0]).toBe(first.resource)
  expect(second.resource).toBe(first.resource)
  await new Promise<void>(resolve =>
    onSettled(() => {
      resolve()
    })
  )
  expect(seen).toEqual([[], ['opaque']])
  first.release()
  expect(registry.list()[0]).toBe(second.resource)
  second.release()
  expect(registry.list()).toEqual([])
  await new Promise<void>(resolve =>
    onSettled(() => {
      resolve()
    })
  )
  expect(seen).toEqual([[], ['opaque'], []])
  workspace.dispose()
})

it('refuses to save a file that changed on disk, until the user has chosen', async () => {
  const registry = new EditorResourceRegistry()
  const save = vi.fn(async () => {})
  const path = 'BP/entities/bee.json'
  const { resource } = registry.acquire(path, () =>
    createDocumentResource({
      identity: path,
      sourcePath: path,
      initialSource: '{}',
      readValue: readTextDocument,
      save
    })
  )
  await resource.commit('{"mine":true}')
  resource.detectDiskConflict!('{"theirs":true}')
  await expect(registry.save()).rejects.toThrow('conflict')
  expect(save).not.toHaveBeenCalled()
  await resource.resolveConflict(false)
  expect(await registry.save()).toBe(true)
  expect(save).toHaveBeenCalledOnce()
})
