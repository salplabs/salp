import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorServices } from '../../../test/editorServices'
import { savesText, savesWith } from '../../../test/savedFiles'
import { describe, expect, it, vi } from 'vitest'
import { createEffect, flush, onSettled, onCleanup } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { createDocumentResource, createReadonlyResource } from './editorResources'
import { EditorResourceRegistry } from './editorResourceStore'

describe('EditorResourceRegistry', () => {
  it('releases every entry after a disposer fails and ignores later handle releases', () => {
    const store = new EditorResourceRegistry()
    const resources = ['a', 'b'].map(identity =>
      createDocumentResource({
        identity,
        file: { path: identity },
        initialSource: ''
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
          file: { path: 'a.json' },
          initialSource: 'old'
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
        file: { path: 'a.json' },
        save: savesWith(save)
      })
      await independent.load('old')
      await independent.commit('saved', { allowInvalid: true })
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
          initialSource: 'first'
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
          initialSource: 'x'
        })
      )
      await handle.resource.close!()
      handle.release()
    }
    expect(store.list()).toHaveLength(baseline)
  })
})

describe('the document of a file', () => {
  it('is the same for everyone, however the path is written', () => {
    const store = new EditorResourceRegistry()
    const first = store.acquireDocument('BP/a.json', { initialSource: '{}' })
    const second = store.acquireDocument('./BP\\a.json', { initialSource: 'ignored' })
    expect(second.resource).toBe(first.resource)
    expect(store.documentAt('BP/a.json')).toBe(first.resource)
    first.release()
    expect(store.documentAt('BP/a.json')).toBe(second.resource)
    second.release()
    expect(store.documentAt('BP/a.json')).toBeUndefined()
  })

  it('moves with its file, and a new file at the old path gets its own', async () => {
    const saved: string[][] = []
    const store = new EditorResourceRegistry(
      editorServices({
        saveText: savesText(async (path, source) => void saved.push([path, source]))
      })
    )
    const original = store.acquireDocument('old/a.ts', { initialSource: 'original' })
    const moved = original.resource
    const { identity } = moved
    const dispose = vi.spyOn(moved, 'dispose')
    await moved.commit('edited')
    store.moveFiles(new WorkspaceMove('old', 'new'))

    const replacement = store.acquireDocument('old/a.ts', { initialSource: 'replacement' })
    const renamed = store.acquireDocument('new/a.ts')
    expect(renamed.resource).toBe(moved)
    expect(moved.identity).toBe(identity)
    expect(replacement.resource).not.toBe(moved)
    expect(store.list()).toEqual([moved, replacement.resource])
    expect(store.forPath('new/a.ts')).toEqual([moved])
    expect(store.forPath('old/a.ts')).toEqual([replacement.resource])
    await store.save()
    expect(saved).toEqual([['new/a.ts', 'edited']])
    await moved.undo()
    expect(moved.snapshot()).toMatchObject({ source: 'original', dirty: true })

    store.clear()
    expect(dispose).toHaveBeenCalledOnce()
    expect(store.forPath('new/a.ts')).toEqual([])
    for (const handle of [original, renamed, replacement]) handle.release()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('keeps the services that it was opened with', async () => {
    const save = vi.fn(async () => {})
    const store = new EditorResourceRegistry(editorServices({ saveText: savesText(save) }))
    const { resource, release } = store.acquireDocument('a.txt', { initialSource: 'a' })
    store.retireServices()
    store.bindServices(editorServices({ saveText: savesText(vi.fn()) }))
    await resource.commit('b')
    await resource.save()
    expect(save).toHaveBeenCalledExactlyOnceWith('a.txt', 'b')
    release()
  })

  it('is saved with services that came after it', async () => {
    const saveText = vi.fn(async () => {})
    const store = new EditorResourceRegistry()
    const { resource, release } = store.acquireDocument('a.txt', { initialSource: 'a' })
    store.bindServices(editorServices({ saveText: savesText(saveText) }))
    await resource.commit('b')
    await resource.save()
    expect(saveText).toHaveBeenCalledExactlyOnceWith('a.txt', 'b')
    release()
  })

  it.each<[string, (() => Promise<string | null>) | null, string | null]>([
    ['missing', async () => null, null],
    ['missing', () => Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })), null],
    ['unreadable', () => Promise.reject(new Error('Offline')), 'Offline'],
    ['unreadable', null, 'Reading is not available for a.json.']
  ])('says whether its file is %s', async (kind, read, error) => {
    const store = new EditorResourceRegistry(
      editorServices(read ? { readExternalText: read as () => Promise<string> } : {})
    )
    const { resource, release } = store.acquireDocument('a.json')
    await resource.flush()
    expect(resource.snapshot()).toMatchObject({ missing: kind === 'missing', error, source: '' })
    release()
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
      file: { path },
      initialSource: '{}',
      save: savesWith(save)
    })
  )
  await resource.commit('{"mine":true}')
  await resource.applyExternal('{"theirs":true}')
  await expect(registry.save()).rejects.toThrow('conflict')
  expect(save).not.toHaveBeenCalled()
  await resource.resolveConflict(false)
  expect(await registry.save()).toBe(true)
  expect(save).toHaveBeenCalledOnce()
})

it('releases external subscriptions when a move reservation rejects a new resource', async () => {
  const store = new EditorResourceRegistry()
  const release = await store.reserveMove([['from', 'to']], async () => false)
  const unsubscribe = vi.fn()
  try {
    expect(() =>
      store.acquireAt('sound', 'to', (identity, file) => {
        const sound = createReadonlyResource({ identity, loader: async () => 'audio' })
        return {
          ...sound,
          sourcePaths: [file.path],
          dispose() {
            unsubscribe()
            sound.dispose()
          }
        }
      })
    ).toThrow('is being moved')
    expect(store.list()).toEqual([])
    expect(unsubscribe).toHaveBeenCalledOnce()
  } finally {
    release()
    store.clear()
  }
})
