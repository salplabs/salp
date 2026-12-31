import { memoryStorage as storage } from '../../../test/memoryStorage'
import { describe, expect, it } from 'vitest'
import {
  createEditorPanelLayoutState,
  type EditorPanelDescriptor
} from '@salplabs/ui/editor-panel-model'
import { createEditorPanelLayout } from './createEditorPanelLayout'
import { createEditorPanelLayoutCache, editorPanelWorkspaceKey } from './editorPanelLayoutCache'

const descriptors: EditorPanelDescriptor[] = [
  {
    id: 'outline',
    label: 'Outline',
    placement: 'left',
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    collapsible: true
  },
  {
    id: 'settings',
    label: 'Settings',
    placement: 'right',
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    defaultOpen: false
  }
]
const key = (resource = 'BP/test.json', workspace = 'project-one', editor = 'json-form') => ({
  workspace,
  editor,
  resource
})
function controller(
  cache: ReturnType<typeof createEditorPanelLayoutCache>,
  resource = key(),
  restored?: Parameters<typeof createEditorPanelLayout>[3]
) {
  const cell = { value: createEditorPanelLayoutState(descriptors) }
  const port = {
    load: () => cache.load(resource),
    save: (state: typeof cell.value) => cache.save(resource, state)
  }
  return createEditorPanelLayout(() => descriptors, cell.value, { cache: port }, restored)
}

describe('file-scoped editor panel layouts', () => {
  it('persists active panel, visibility, collapse and sizes across controller and storage reloads', () => {
    const saved = storage()
    const cache = createEditorPanelLayoutCache({ storage: saved })
    const first = controller(cache)
    first.setSize('outline', 315)
    first.setCollapsed('outline', true)
    first.activate('settings')
    const restored = controller(createEditorPanelLayoutCache({ storage: saved }))
    expect(restored.snapshot()).toEqual(first.snapshot())
    expect(restored.snapshot()).toMatchObject({
      sizes: { outline: 315 },
      collapsed: { outline: true },
      open: { settings: true },
      activeMobileTab: 'settings'
    })
    restored.setOpen('outline', true)
    expect(first.snapshot().collapsed.outline).toBe(true)
  })

  it('isolates workspace, resource, editor type, and live state from cached copies', () => {
    const cache = createEditorPanelLayoutCache({ storage: storage() })
    const first = controller(cache)
    first.setOpen('outline', false)
    for (const distinct of [
      key('BP/other.json'),
      key(undefined, 'project-two'),
      key(undefined, undefined, 'flow')
    ])
      expect(controller(cache, distinct).snapshot().open.outline).toBe(true)
    const loaded = cache.load(key())!
    loaded.open.outline = true
    expect(cache.load(key())!.open.outline).toBe(false)
  })

  it('honors explicit restored session state before the file cache and supports deferred initialization', () => {
    const cache = createEditorPanelLayoutCache({ storage: storage() })
    controller(cache).setSize('outline', 350)
    const restored = controller(cache, key(), { sizes: { outline: 125 } })
    expect(restored.snapshot().sizes.outline).toBe(125)
    restored.sync(null)
    expect(restored.snapshot().sizes.outline).toBe(350)
  })

  it('evicts least recently used entries, disables at zero, and clears one workspace or the complete cache', () => {
    const saved = storage()
    let capacity = 2
    const cache = createEditorPanelLayoutCache({ storage: saved, capacity: () => capacity })
    const state = createEditorPanelLayoutState(descriptors)
    cache.save(key('a'), state)
    cache.save(key('b'), state)
    cache.load(key('a'))
    cache.save(key('c'), state)
    expect(cache.load(key('b'))).toBeNull()
    expect(cache.stats().entries).toBe(2)
    cache.save(key('other', 'project-two'), state)
    cache.clear('project-one')
    expect(cache.stats().entries).toBe(1)
    capacity = 0
    cache.resize()
    cache.save(key(), state)
    expect(cache.stats().entries).toBe(0)
    expect(saved.values.size).toBe(0)
    capacity = 2
    cache.save(key(), state)
    cache.clear()
    expect(createEditorPanelLayoutCache({ storage: saved }).stats().entries).toBe(0)
  })

  it('ignores corrupt or denied optional storage and clamps cached dimensions through the normal layout API', () => {
    const saved = storage()
    saved.setItem('salp.editorPanelLayouts.v1', '{bad json')
    expect(
      controller(createEditorPanelLayoutCache({ storage: saved })).snapshot().sizes.outline
    ).toBe(200)
    const denied = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
      removeItem() {
        throw new Error('denied')
      }
    }
    expect(() =>
      controller(createEditorPanelLayoutCache({ storage: denied })).setOpen('outline', false)
    ).not.toThrow()
    const cache = createEditorPanelLayoutCache({ storage: saved })
    cache.save(key(), {
      sizes: { outline: 9000 },
      collapsed: {},
      open: { outline: true },
      activeMobileTab: 'deleted-panel'
    })
    const restored = controller(cache)
    expect(restored.snapshot().sizes.outline).toBe(400)
    expect(restored.snapshot().activeMobileTab).not.toBe('deleted-panel')
  })

  it('keeps lazy panel dimensions cached while another visible panel changes', () => {
    const cache = createEditorPanelLayoutCache({ storage: storage() })
    cache.save(key(), createEditorPanelLayoutState(descriptors, { sizes: { settings: 375 } }))
    const available = descriptors.filter(panel => panel.id !== 'settings')
    const cell = { value: createEditorPanelLayoutState(available) }
    const layout = createEditorPanelLayout(() => available, cell.value, {
      cache: { load: () => cache.load(key()), save: state => cache.save(key(), state) }
    })
    layout.setSize('outline', 315)
    expect(controller(cache).snapshot().sizes.settings).toBe(375)
  })

  it('uses durable project identity and isolates loose-file owner grants', () => {
    const fs = {}
    expect(editorPanelWorkspaceKey({ id: 'one', fs })).toBe(
      editorPanelWorkspaceKey({ id: 'one', fs: {} })
    )
    expect(editorPanelWorkspaceKey({ id: 'one', fs })).not.toBe(
      editorPanelWorkspaceKey({ id: 'two', fs })
    )
    expect(editorPanelWorkspaceKey({ id: 'opened-files', fs })).toBe(
      editorPanelWorkspaceKey({ id: 'opened-files', fs })
    )
    expect(editorPanelWorkspaceKey({ id: 'opened-files', fs })).not.toBe(
      editorPanelWorkspaceKey({ id: 'opened-files', fs: {} })
    )
    expect(editorPanelWorkspaceKey(undefined)).toBeUndefined()
  })
})
