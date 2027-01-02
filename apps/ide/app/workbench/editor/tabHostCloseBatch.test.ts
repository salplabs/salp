import { savesWith } from '../../../test/savedFiles'
import { describe, expect, it, vi } from 'vitest'
import { createDocumentResource } from '~/workbench/resources/editorResources'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { createFileTab } from '~/workbench/tabs/editorTabs'
import { TabHost } from './tabHost'

async function setup(outsideView: boolean | 'cold' | 'composite' = false) {
  const resources = new EditorResourceRegistry()
  const saveA = vi.fn(async () => {})
  const saveB = vi.fn(async () => {})
  const revertA = vi.fn(async () => '1')
  const revertB = vi.fn(async () => '1')
  const a = createDocumentResource({
    identity: 'a',
    file: { path: 'a.json' },
    initialSource: '1',
    save: savesWith(saveA),
    revert: revertA
  })
  const b = createDocumentResource({
    identity: 'b',
    file: { path: 'b.json' },
    initialSource: '1',
    save: savesWith(saveB),
    revert: revertB
  })
  const registry = createEditorDefinitionRegistry()
  registry.register({
    ...fileEditorStub(),
    createSession: ({ tab, resources: store }) => {
      if (tab.path === 'a.json') return { resources: [store.acquire('a', () => a)] }
      return {
        resources: [
          store.acquire('composite', () => {
            const first = store.acquire('a', () => a)
            const second = store.acquire('b', () => b)
            const composite = createResourceCollection<object>(
              'composite',
              () => [a, b],
              () => {
                first.release()
                second.release()
              }
            )
            composite.setValue({})
            return composite
          })
        ]
      }
    }
  })
  const host = new TabHost(registry, { resources })
  const composite = createFileTab({
    id: 'composite',
    path: 'composite.json'
  })
  const other = createFileTab({
    id: 'other',
    path: outsideView === 'composite' ? 'composite.json' : 'a.json'
  })
  const tabs = outsideView ? [composite, other] : [composite]
  host.configureTabs(() => tabs)
  host.acquire(composite)
  if (outsideView && outsideView !== 'cold') host.acquire(other)
  await a.commit('2')
  await b.commit('2')
  return { host, composite, other, a, b, saveA, saveB, revertA, revertB }
}

describe('batch close resource ownership', () => {
  it('counts two dirty canonical files in a composite and saves each file once across shared closing views', async () => {
    const f = await setup(true)
    try {
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id, f.other.id])).toEqual([
        'a.json',
        'b.json'
      ])
      expect(await f.host.unsavedWork.saveTabs([f.composite.id, f.other.id])).toBe(true)
      expect(f.saveA).toHaveBeenCalledOnce()
      expect(f.saveB).toHaveBeenCalledOnce()
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id, f.other.id])).toEqual([])
    } finally {
      await f.host.clear()
    }
  })

  it('discards each canonical file once when a composite and its source view close together', async () => {
    const f = await setup(true)
    try {
      expect(await f.host.unsavedWork.discardTabs([f.composite.id, f.other.id])).toBe(true)
      expect(f.revertA).toHaveBeenCalledOnce()
      expect(f.revertB).toHaveBeenCalledOnce()
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id, f.other.id])).toEqual([])
    } finally {
      await f.host.clear()
    }
  })

  it('discards only an exclusive composite child', async () => {
    const f = await setup(true)
    try {
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual(['b.json'])
      expect(await f.host.unsavedWork.discardTabs([f.composite.id])).toBe(true)
      expect(f.revertA).not.toHaveBeenCalled()
      expect(f.revertB).toHaveBeenCalledOnce()
      expect(f.a.snapshot().source).toBe('2')
      expect(f.a.snapshot().dirty).toBe(true)
      expect(f.b.snapshot().source).toBe('1')
      expect(f.b.snapshot().dirty).toBe(false)
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual([])
    } finally {
      await f.host.clear()
    }
  })

  it('protects every child retained inside another open composite view', async () => {
    const f = await setup('composite')
    try {
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual([])
      expect(await f.host.unsavedWork.discardTabs([f.composite.id])).toBe(true)
      expect(f.revertA).not.toHaveBeenCalled()
      expect(f.revertB).not.toHaveBeenCalled()
      expect(f.a.snapshot().dirty).toBe(true)
      expect(f.b.snapshot().dirty).toBe(true)
    } finally {
      await f.host.clear()
    }
  })

  it('a cold source view protects only its own source in another closing composite', async () => {
    const f = await setup('cold')
    try {
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual(['b.json'])
      expect(await f.host.unsavedWork.discardTabs([f.composite.id])).toBe(true)
      expect(f.revertA).not.toHaveBeenCalled()
      expect(f.revertB).toHaveBeenCalledOnce()
      expect(f.a.snapshot().dirty).toBe(true)
      expect(f.b.snapshot().dirty).toBe(false)
    } finally {
      await f.host.clear()
    }
  })

  it('counts only dirty child sources rather than every path indexed by a composite', async () => {
    const f = await setup()
    try {
      f.a.markClean()
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual(['b.json'])
      f.b.markClean()
      // Close commands read canonical children before their native projections settle.
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual([])
      expect(f.host.isDirtyNow(f.composite.id)).toBe(false)
      expect(f.host.unsavedWork.lostPathsNow([f.composite.id])).toEqual([])
    } finally {
      await f.host.clear()
    }
  })
})
