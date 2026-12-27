import { describe, expect, it, vi } from 'vitest'
import {
  IdeFeatureCatalog,
  type IdeFeatureBody,
  type IdeFeatureDescriptor
} from './ideFeatureCatalog'
import * as registrations from '../../../solid/editor/nativeRegistrations'
import type { EditorDefinition } from './editorDefinitions'
import type { FileOpenerHost } from '~/shared/fileOpeners'
import type { TextureToolkit } from '../agent/textureToolkit'

const definition = (type: EditorDefinition['type']): EditorDefinition => ({
  type,
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  getProps: () => ({}),
  actionAdapter: { getState: () => null, writeState: () => {}, createGroups: () => [] }
})
const toolkit = { id: 'texture' } as TextureToolkit
const host = {} as FileOpenerHost
const opener = (id: string, open = vi.fn()) => ({
  id,
  actionId: id + '.open',
  label: id,
  icon: 'test',
  supports: () => true,
  opensByDefault: () => true,
  open
})

describe('static IDE feature catalog', () => {
  it('retains declaration order, cold metadata and eager definitions', async () => {
    const load = vi.fn(async () => ({ editors: [definition('file')] }))
    const catalog = new IdeFeatureCatalog([
      { id: 'first', editorKinds: ['file'], openers: [opener('first')], load },
      { id: 'second', editors: [definition('audio')], openers: [opener('second')] }
    ])
    expect(catalog.listFeatureIds()).toEqual(['first', 'second'])
    expect(catalog.listFileOpeners().map(opener => opener.id)).toEqual(['first', 'second'])
    expect(catalog.defaultFileOpener({ path: 'a' })?.id).toBe('first')
    expect(catalog.list().map(editor => editor.type)).toEqual(['audio'])
    expect(load).not.toHaveBeenCalled()
    await catalog.ensure('file')
    expect(catalog.get('file').type).toBe('file')
    expect(catalog.list().map(editor => editor.type)).toEqual(['file', 'audio'])
    await catalog.ensure('missing' as never)
    expect(() => catalog.get('missing' as never)).toThrow('No editor definition')
    await expect(catalog.loadEditor('missing')).rejects.toThrow('No feature owns editor')
  })

  it('deduplicates concurrent editor and toolkit loads for one body', async () => {
    const gate = Promise.withResolvers<IdeFeatureBody>()
    const load = vi.fn(() => gate.promise)
    const unrelated = vi.fn(async () => ({}))
    const catalog = new IdeFeatureCatalog([
      { id: 'shared', editorKinds: ['file', 'audio'], agentToolkitIds: ['texture'], load },
      { id: 'unrelated', load: unrelated }
    ])
    expect(catalog.listAgentToolkitIds()).toEqual(['texture'])
    expect(catalog.listFeatures().flatMap(feature => feature.agentToolkits ?? [])).toEqual([])
    expect(await catalog.loadAgentToolkit('missing')).toBeUndefined()
    const loading = Promise.all([
      catalog.loadEditor('file'),
      catalog.loadEditor('audio'),
      catalog.loadAgentToolkit('texture')
    ])
    gate.resolve({ editors: [definition('file'), definition('audio')], agentToolkits: [toolkit] })
    expect((await loading)[2]).toBe(toolkit)
    expect(load).toHaveBeenCalledOnce()
    expect(unrelated).not.toHaveBeenCalled()
  })

  it('retries a failed import through the same cold opener', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue({ editors: [definition('file')] })
    const open = vi.fn()
    const catalog = new IdeFeatureCatalog([
      { id: 'source', editorKinds: ['file'], openers: [opener('source', open)], load }
    ])
    const entry = catalog.findFileOpener('source')!
    await expect(entry.open!({ path: 'a', intent: 'explicit' }, host)).rejects.toThrow('Offline')
    expect(open).not.toHaveBeenCalled()
    await Promise.all(['a', 'b'].map(path => entry.open!({ path, intent: 'explicit' }, host)))
    expect(load).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{ id: 'same' }, { id: 'same' }],
    [
      { id: 'a', editorKinds: ['file'], load: async () => ({}) },
      { id: 'b', editorKinds: ['file'], load: async () => ({}) }
    ],
    [
      { id: 'a', agentToolkits: [toolkit] },
      { id: 'b', agentToolkitIds: ['texture'], load: async () => ({}) }
    ]
  ] as IdeFeatureDescriptor[][])('rejects ambiguous static ownership', (...descriptors) => {
    expect(() => new IdeFeatureCatalog(descriptors)).toThrow(/Duplicate|already owned/)
  })

  it.each(['editors', 'toolkits', 'panels'])(
    'publishes nothing for invalid %s and permits a corrected retry',
    async invalid => {
      const valid = { editors: [definition('file')], agentToolkits: [toolkit] }
      const bad =
        invalid === 'editors'
          ? { ...valid, editors: [definition('audio')] }
          : invalid === 'toolkits'
            ? { ...valid, agentToolkits: [] }
            : {
                ...valid,
                panels: () => [
                  {
                    id: 'bad',
                    label: 'Bad',
                    placement: 'left',
                    defaultSize: -1,
                    minSize: 0,
                    maxSize: 10
                  }
                ]
              }
      const load = vi.fn().mockResolvedValueOnce(bad).mockResolvedValue(valid)
      const catalog = new IdeFeatureCatalog([
        { id: 'source', editorKinds: ['file'], agentToolkitIds: ['texture'], load }
      ])
      await expect(catalog.loadFeature('source')).rejects.toThrow()
      expect(catalog.listEditors()).toEqual([])
      expect(catalog.listFeatures().flatMap(feature => feature.agentToolkits ?? [])).toEqual([])
      expect(catalog.listFeatures().flatMap(feature => feature.panels?.() ?? [])).toEqual([])
      await catalog.loadFeature('source')
      expect(catalog.get('file').type).toBe('file')
      expect(catalog.listFeatures().flatMap(feature => feature.agentToolkits ?? [])).toEqual([
        toolkit
      ])
    }
  )

  it('does not open a file after its workspace changes during loading', async () => {
    const gate = Promise.withResolvers<IdeFeatureBody>()
    const open = vi.fn()
    const catalog = new IdeFeatureCatalog([
      { id: 'source', openers: [opener('source', open)], load: () => gate.promise }
    ])
    let current = true
    const opening = catalog.findFileOpener('source')!.open!(
      { path: 'a', intent: 'explicit', isCurrent: () => current },
      host
    )
    current = false
    gate.resolve({})
    await opening
    expect(open).not.toHaveBeenCalled()
  })

  it('revokes pending loads and captured openers when the whole catalog is replaced', async () => {
    const gate = Promise.withResolvers<IdeFeatureBody>()
    const open = vi.fn()
    const catalog = new IdeFeatureCatalog([
      {
        id: 'source',
        editorKinds: ['file'],
        openers: [opener('source', open)],
        load: () => gate.promise
      }
    ])
    const entry = catalog.findFileOpener('source')!
    const loading = catalog.loadEditor('file')
    await Promise.resolve()
    catalog.dispose()
    const rejected = expect(loading).rejects.toThrow('no longer active')
    gate.resolve({ editors: [definition('file')] })
    await rejected
    await expect(entry.open!({ path: 'a', intent: 'explicit' }, host)).rejects.toThrow(
      'no longer active'
    )
    expect(catalog.listEditors()).toEqual([])
    expect(open).not.toHaveBeenCalled()
  })

  it('loads orphan draft owners without opening editors', async () => {
    const load = vi.fn(async () => ({ editors: [definition('file')] }))
    const other = vi.fn(async () => ({}))
    const catalog = new IdeFeatureCatalog([
      { id: 'source', editorKinds: ['file'], openers: [opener('source')], load },
      { id: 'other', load: other }
    ])
    await catalog.ensureRecovery({
      kind: 'session',
      path: 'a',
      type: 'source',
      value: {},
      editorKind: 'file'
    })
    await catalog.ensureRecovery({
      kind: 'binary',
      path: 'a',
      bytes: new Uint8Array(),
      baseline: null
    })
    expect(load).toHaveBeenCalledOnce()
    expect(other).not.toHaveBeenCalled()
  })
})

const nativeAdapter = () => ({ pane: () => null, handle: () => null })
const nativeRenderer = () => null
const imageBody = (): IdeFeatureBody => ({
  editors: [definition('image')],
  native: { adapters: { image: nativeAdapter }, renderers: { texture: nativeRenderer } }
})

describe('scoped native feature activation', () => {
  it('isolates application registries, deduplicates concurrent activation and publishes complete definitions', async () => {
    const firstLoad = vi.fn(async () => imageBody())
    const first = new IdeFeatureCatalog([
      { id: 'texture', editorKinds: ['image'], load: firstLoad }
    ])
    const second = new IdeFeatureCatalog([
      { id: 'texture', editorKinds: ['image'], load: async () => imageBody() }
    ])
    expect(first.nativeEditors.hasAdapter('image')).toBe(false)
    const check = vi.fn(() => {
      if (first.nativeEditors.hasAdapter('image')) expect(first.get('image').type).toBe('image')
    })
    first.nativeEditors.subscribe(check)
    await Promise.all([first.loadFeature('texture'), first.loadFeature('texture')])
    expect(firstLoad).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledOnce()
    expect(second.nativeEditors.hasAdapter('image')).toBe(false)
    await second.loadFeature('texture')
    first.dispose()
    first.dispose()
    expect(first.nativeEditors.renderer('texture')).toBeUndefined()
    expect(second.nativeEditors.renderer('texture')).toBe(nativeRenderer)
    second.dispose()
  })

  it('rolls back failed native publication and retries without duplicate registrations', async () => {
    const load = vi.fn(async () => imageBody())
    const catalog = new IdeFeatureCatalog([{ id: 'texture', editorKinds: ['image'], load }])
    const listener = vi.fn().mockImplementationOnce(() => {
      throw new Error('Feature activation failed')
    })
    catalog.nativeEditors.subscribe(listener)
    await expect(catalog.loadEditor('image')).rejects.toThrow('Feature activation failed')
    expect(catalog.nativeEditors.adapter('image')).toBeUndefined()
    expect(catalog.listEditors()).toEqual([])
    await catalog.loadEditor('image')
    expect(load).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(catalog.nativeEditors.adapter('image')).toBe(nativeAdapter)
    catalog.dispose()
    expect(catalog.nativeEditors.adapter('image')).toBeUndefined()
  })

  it('rejects native identity mismatches before activation and leaves no registrations', async () => {
    const catalog = new IdeFeatureCatalog([
      {
        id: 'texture',
        editorKinds: ['image'],
        load: async () => ({
          ...imageBody(),
          native: { adapters: { file: nativeAdapter } }
        })
      }
    ])
    await expect(catalog.loadEditor('image')).rejects.toThrow(/Native adapters.*cold identity/)
    expect(catalog.nativeEditors.adapter('file')).toBeUndefined()
    expect(catalog.listEditors()).toEqual([])
    catalog.dispose()
  })

  it('does not activate a contribution whose load resolves after application disposal', async () => {
    const { promise: loading, resolve } = Promise.withResolvers<IdeFeatureBody>()
    const catalog = new IdeFeatureCatalog([
      { id: 'texture', editorKinds: ['image'], load: () => loading }
    ])
    const pending = catalog.loadEditor('image')
    await Promise.resolve()
    catalog.dispose()
    resolve(imageBody())
    await expect(pending).rejects.toThrow(/no longer active/)
    expect(catalog.nativeEditors.adapter('image')).toBeUndefined()
  })

  it.each([false, true])(
    'rolls back earlier eager registrations on conflict (cleanup throws: %s)',
    throws => {
      const native = registrations.createNativeEditorRegistrations()
      const cleanupFailure = new Error('Earlier feature cleanup failed')
      const factory = vi
        .spyOn(registrations, 'createNativeEditorRegistrations')
        .mockReturnValueOnce(native)
      const released = vi.fn(() => {
        if (throws) throw cleanupFailure
      })
      native.subscribe(() => {
        if (!native.hasAdapter('image')) released()
      })
      try {
        new IdeFeatureCatalog([
          { id: 'texture', ...imageBody() },
          { id: 'conflict', native: { renderers: { texture: () => null } } }
        ])
      } catch (cause) {
        expect(released).toHaveBeenCalledOnce()
        expect(native.renderer('texture')).toBeUndefined()
        const conflict = expect.objectContaining({
          message: 'Native renderer already owned: texture'
        })
        if (throws) expect((cause as AggregateError).errors).toEqual([conflict, cleanupFailure])
        else expect(cause).toEqual(conflict)
        return
      } finally {
        factory.mockRestore()
      }
      throw new Error('Failed activation must reject construction')
    }
  )
})

it('releases every feature and native registration when an application cleanup fails', () => {
  const catalog = new IdeFeatureCatalog([
    { id: 'first', native: { renderers: { first: nativeRenderer } } },
    { id: 'last', ...imageBody() }
  ])
  catalog.nativeEditors.registerAdapter('test-disposal', nativeAdapter)
  const released: string[] = []
  catalog.nativeEditors.subscribe(() => {
    if (catalog.nativeEditors.renderer('first')) {
      released.push('last')
      throw new Error('cleanup failure')
    }
    released.push(catalog.nativeEditors.hasAdapter('test-disposal') ? 'first' : 'registry')
  })
  expect(() => catalog.dispose()).toThrow('cleanup failure')
  expect(released).toEqual(['last', 'first', 'registry'])
  expect(catalog.nativeEditors.adapter('test-disposal')).toBeUndefined()
  expect(() => catalog.dispose()).not.toThrow()
})
