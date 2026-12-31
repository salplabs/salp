import { createParticleEditTab, createParticlePreviewTab } from './particle/particleContracts'
import { createModelEditTab, createModelPreviewTab } from '~/features/model/modelContracts'
import { createTextureTab } from '~/features/texture/textureContracts'
import { createFlowTab } from './flow/flowContracts'
import { describe, expect, it, vi } from 'vitest'
import { HostFailure } from '@salplabs/ide-runtime/protocol'
import {
  createAudioSession,
  createDiffSession,
  createFileSession,
  createSessionTools
} from '~/workbench/editor/editorSessionFactories'
import { createServerPreviewSession } from '~/features/serverPreview/serverPreviewSession'
import { createTextureSession } from '~/features/texture/textureSession'
import {
  createParticleEditSession,
  createParticlePreviewSession
} from '~/features/particle/particleSessions'
import { createModelEditSetup, createModelPreviewSession } from '~/features/model/modelSessions'
import { createFlowSession } from '~/features/flow/flowEditorDefinition'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import {
  createDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import type { FlowResource } from '~/features/flow/flowEditorResource'
import type { ModelResource } from '~/features/model/modelEditorResource'
import { createDiffTab, createFileTab, createMediaTab } from '~/workbench/editor/ideTabs'
import type { EditorSessionFactoryContext } from '~/workbench/editor/editorDefinitions'

describe('editor session factories', () => {
  it.each([false, true])(
    'preserves text edits held by a Flow session (background retainer: %s)',
    async retainBackground => {
      const host = new TabHost({
        registry: createEditorDefinitionRegistry(),
        services: { readExternalText: async () => '{}', parseJsonc: JSON.parse }
      })
      const file = createFileTab({ id: 'text', path: 'BP/entities/demo.json', documentId: 'demo' })
      const flowTab = createFlowTab({ id: 'flow', path: file.path, documentId: file.documentId })
      if (retainBackground) {
        host.retainDocumentResource(file.documentId, `document:json:${file.path}`, () =>
          createDocumentResource({
            identity: `document:json:${file.path}`,
            sourcePath: file.path,
            initialSource: '{}',
            parse: async source => JSON.parse(source),
            revert: async () => '{}'
          })
        )
      }
      try {
        const text = host.acquire(file).resources[0] as DocumentResource<unknown>
        const flow = host.acquire(flowTab).resources[0] as FlowResource
        await text.flush()
        await flow.flush()
        expect(flow.sourceDocuments.value.source).toBe(text)
        await text.commitSource('{"edited":true}')
        expect(flow.dirty.value).toBe(true)

        expect(host.hasExclusiveDirtyResources(file.id)).toBe(false)
        expect(await host.discard(file.id)).toBe(true)
        expect(text.source.value).toBe('{"edited":true}')
        expect(flow.dirty.value).toBe(true)

        await host.close(flowTab.id)
        expect(host.hasExclusiveDirtyResources(file.id)).toBe(true)
        expect(await host.discard(file.id)).toBe(true)
        expect(text.source.value).toBe('{}')
        expect(text.dirty.value).toBe(false)
      } finally {
        await host.clear()
      }
    }
  )

  it('hands editors plain documents when the parser returns lazy views', async () => {
    // `parseJsonc` returns proxies over the parser's buffer, which
    // `structuredClone` rejects; editors clone and freeze their documents.
    const lazy = (source: string) => new Proxy(JSON.parse(source), {})
    const resources = new EditorResourceRegistry()
    const workspace = useIdeWorkspace([], { tabHost: new TabHost({ resources }) })
    workspace.configureDocuments({ parseJsonc: lazy })
    workspace.openInBackground({ path: 'BP/shared.json', content: '{"a": {"b": [1]}}' })
    const shared = workspace.getResource('BP/shared.json')!
    shared.useParsed!(true)
    await shared.flush()
    expect(structuredClone(shared.parsed.value)).toStrictEqual({ a: { b: [1] } })
    const own = createFileSession({
      tab: createFileTab({ path: 'BP/own.json', documentId: 'own' }),
      resources,
      services: { parseJsonc: lazy, readExternalText: async () => '{"c": 2}' }
    }).resources[0]!.resource as DocumentResource<unknown>
    own.useParsed!(true)
    await own.flush()
    expect(structuredClone(own.parsed.value)).toStrictEqual({ c: 2 })
    resources.clear()
  })

  it('shares the workspace document and persistence contract with editor definitions', async () => {
    const resources = new EditorResourceRegistry()
    const saves: string[] = []
    const workspace = useIdeWorkspace([], { tabHost: new TabHost({ resources }) })
    workspace.configureDocuments({
      parseJsonc: source => JSON.parse(source),
      saveText: async path => {
        saves.push(path)
      }
    })
    workspace.openInBackground({ path: 'BP/shared.json', content: '{}' })

    const services: EditorSessionFactoryContext['services'] = {
      parseJsonc: source => JSON.parse(source),
      saveText: async path => {
        saves.push(path)
      }
    }
    const context = (tab: EditorSessionFactoryContext['tab']): EditorSessionFactoryContext => ({
      tab,
      resources,
      services
    })
    const file = createFileSession(
      context(createFileTab({ path: 'BP/shared.json', documentId: 'shared' }))
    )
    const particle = createParticleEditSession(
      context(createParticleEditTab({ path: 'BP/shared.json' }))
    )
    const model = createModelEditSetup(context(createModelEditTab({ path: 'BP/shared.json' })))
    const resource = workspace.getResource('BP/shared.json')!

    await resource.flush()
    expect(file.resources[0]?.resource).toBe(resource)
    expect(particle.resources[0]?.resource).toBe(resource)
    const modelResource = model.resources[0]?.resource as ModelResource
    modelResource.bindSources({
      geometryPath: 'BP/shared.json',
      animationPath: null,
      parseGeometry: async () => null,
      parseAnimation: async () => null
    })
    expect(modelResource.sourceDocument('BP/shared.json')).toBe(resource)

    await resource.commit('{"edited":true}')
    await resource.save()
    expect(saves).toEqual(['BP/shared.json'])
    resources.clear()
  })

  it('reflects dirty edits from a geometry source linked to a different model tab path', async () => {
    const resources = new EditorResourceRegistry()
    const geometry = resources.acquire('document:json:RP/models/cow.geo.json', () =>
      createDocumentResource({
        identity: 'document:json:RP/models/cow.geo.json',
        initialSource: '{}',
        parse: async source => JSON.parse(source),
        sourcePath: 'RP/models/cow.geo.json'
      })
    )
    const model = createModelEditSetup({
      tab: createModelEditTab({ path: 'RP/entities/cow.entity.json' }),
      resources,
      services: { parseJsonc: source => JSON.parse(source) }
    }).resources[0]!.resource as ModelResource

    model.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })
    await model.load(
      {
        geometry: { source: '{}' } as never,
        geometrySourceSnapshot: '{}',
        geometryPath: 'RP/models/cow.geo.json',
        animation: null,
        animationSourceSnapshot: null,
        animationPath: null,
        animationDirty: false,
        locks: {},
        selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
      },
      { publish: false }
    )
    expect(model.dirty.value).toBe(false)

    await geometry.resource.commit('{"edited":true}')

    await vi.waitFor(() => expect(model.dirty.value).toBe(true))
    model.markClean()
    geometry.resource.markClean()

    await model.commit({
      ...model.value.value!,
      geometry: { source: '{"model":true}' } as never,
      geometrySourceSnapshot: '{"model":true}'
    })
    expect(model.dirty.value).toBe(true)
    await model.undo()
    await model.flush()
    expect(model.dirty.value).toBe(false)
    expect(geometry.resource.dirty.value).toBe(false)

    geometry.release()
    resources.clear()
  })

  it('keeps parser and runtime identities definition-owned', () => {
    const resources = new EditorResourceRegistry()
    const modelContext = {
      readText: async () => '',
      readBytes: async () => new Uint8Array(),
      parseJsonc: async () => ({})
    }
    const services: EditorSessionFactoryContext['services'] = {
      readBytes: async () => new Uint8Array(),
      parseJsonc: source => JSON.parse(source),
      getContext: key => (key === 'model' ? modelContext : null)
    }
    const context = (tab: EditorSessionFactoryContext['tab']): EditorSessionFactoryContext => ({
      tab,
      resources,
      services
    })

    const file = createFileSession(
      context(createFileTab({ path: 'BP/demo.json', documentId: 'demo' }))
    )
    const particle = createParticleEditSession(
      context(createParticleEditTab({ path: 'BP/demo.json' }))
    )
    const model = createModelEditSetup(context(createModelEditTab({ path: 'BP/demo.json' })))
    const modelPreviewOne = createModelPreviewSession(
      context(createModelPreviewTab({ id: 'preview-one', path: 'BP/demo.json' }))
    )
    const modelPreviewTwo = createModelPreviewSession(
      context(createModelPreviewTab({ id: 'preview-two', path: 'BP/demo.json' }))
    )
    const particlePreview = createParticlePreviewSession(
      context(createParticlePreviewTab({ path: 'BP/demo.json' }))
    )
    const texture = createTextureSession(
      context(createTextureTab({ path: 'RP/demo.png', objectUrl: '', mime: 'image/png' }))
    )
    const audio = createAudioSession(
      context(
        createMediaTab({ path: 'RP/demo.ogg', kind: 'audio', objectUrl: '', mime: 'audio/ogg' })
      )
    )
    const diff = createDiffSession(
      context(createDiffTab({ path: 'BP/demo.json', patch: '', staged: false }))
    )
    const server = createServerPreviewSession(
      context({
        kind: 'server-entity-preview',
        id: 'server',
        path: 'BP/demo.json',
        title: 'server',
        preview: false
      })
    )

    expect(file.resources?.[0]?.resource.identity).toBe('document:json:BP/demo.json')
    expect(particle.resources?.[0]?.resource.identity).toBe('document:json:BP/demo.json')
    expect(particle.resources?.[0]?.resource).toBe(file.resources?.[0]?.resource)
    expect(model.resources?.[0]?.resource.identity).toBe('model:BP/demo.json:')
    const modelResource = model.resources?.[0]?.resource as ModelResource
    modelResource.bindSources({
      geometryPath: 'BP/demo.json',
      animationPath: null,
      parseGeometry: async () => null,
      parseAnimation: async () => null
    })
    expect(modelResource.sourceDocument('BP/demo.json')).toBe(file.resources?.[0]?.resource)
    expect(modelPreviewOne.resources?.[0]?.resource).toBe(modelPreviewTwo.resources?.[0]?.resource)
    expect(modelPreviewOne.resources?.[1]?.resource).toBe(modelPreviewTwo.resources?.[1]?.resource)
    expect(particlePreview.resources?.[1]?.resource.identity).toBe(
      'preview:particle:runtime:BP/demo.json'
    )
    expect(texture.resources?.[0]?.resource.identity).toBe('texture:RP/demo.png')
    // Preview contexts are layered once, where they are made: a session
    // passes the project's context through unchanged.
    const readModelContext = model.context as () => Record<string, unknown>
    expect(readModelContext()).toBe(modelContext)
    expect(audio.resources?.[0]?.resource.identity).toBe('readonly:RP/demo.ogg')
    expect(diff.resources?.[0]?.resource.identity).toContain('readonly:diff:')
    expect(
      server.resources
        ?.map(entry => entry.resource.identity)
        .filter(identity => identity.includes(':data:') || identity.includes(':viewer:'))
    ).toEqual([expect.stringContaining(':data:'), expect.stringContaining(':viewer:')])

    resources.clear()
  })

  it('keeps a document dirty when the persistence boundary rejects a save', async () => {
    const resources = new EditorResourceRegistry()
    const setup = createFileSession({
      tab: createFileTab({ path: 'BP/demo.json', documentId: 'demo' }),
      resources,
      services: {
        saveText: async () => false
      }
    })
    const resource = setup.resources[0]!.resource as DocumentResource<unknown>
    await resource.load('{}', true)
    await resource.commit('{"edited":true}')

    await expect(resource.save()).rejects.toThrow('Could not save BP/demo.json.')
    expect(resource.dirty.value).toBe(true)
    resources.clear()
  })

  it('discards a document through its session resource', async () => {
    const resources = new EditorResourceRegistry()
    const setup = createFileSession({
      tab: createFileTab({ path: 'BP/demo.json', documentId: 'demo' }),
      resources,
      services: {
        readExternalText: async () => '{"disk":true}'
      }
    })
    const resource = setup.resources[0]!.resource as DocumentResource<unknown>
    await resource.load('{"live":true}', true)
    await resource.commit('{"edited":true}')
    expect(resource.dirty.value).toBe(true)

    await resource.revert()

    expect(resource.source.value).toBe('{"disk":true}')
    expect(resource.dirty.value).toBe(false)
    resources.clear()
  })

  it('discards a Flow document when its optional layout sidecar does not exist', async () => {
    const resources = new EditorResourceRegistry()
    const reads: string[] = []
    const setup = createFlowSession({
      tab: createFlowTab({ path: 'BP/entities/demo.json', documentId: 'demo' }),
      resources,
      services: {
        parseJsonc: source => JSON.parse(source),
        readExternalText: async path => {
          reads.push(path)
          if (path === 'salp/flow-layouts.json')
            throw new HostFailure({
              code: 'not-found',
              message: 'Opaque localized detail',
              paths: [path],
              causes: []
            })
          return '{"minecraft:entity":{"components":{}}}'
        }
      }
    })
    const flow = setup.resources[0]!
      .resource as import('~/features/flow/flowEditorResource').FlowResource
    await flow.flush()
    const source = flow.sourceDocuments.value.source!
    const layout = flow.sourceDocuments.value.layout!

    await source.commit('{"edited":true}')
    await layout.commit('{"edited":"layout"}')
    expect(flow.dirty.value).toBe(true)

    await expect(resources.revert([flow])).resolves.toBe(true)
    expect(source.source.value).toBe('{"minecraft:entity":{"components":{}}}')
    expect(source.dirty.value).toBe(false)
    expect(layout.source.value).toBe('')
    expect(layout.dirty.value).toBe(false)
    expect(flow.dirty.value).toBe(false)
    expect(reads).toContain('salp/flow-layouts.json')

    resources.clear()
  })

  it.each([
    new HostFailure({
      code: 'permission-denied',
      message: 'Sidecar missing while access is denied',
      paths: [],
      causes: []
    }),
    new HostFailure({
      code: 'internal',
      message: 'File not found in an unrelated cache',
      paths: [],
      causes: []
    }),
    new HostFailure({
      code: 'cancelled',
      message: 'Missing cancelled read',
      paths: [],
      causes: []
    }),
    new DOMException('Missing sidecar permission', 'SecurityError'),
    new Error('File not found in an unrelated cache')
  ])('retains dirty Flow layout when a non-missing read rejects: %s', async failure => {
    const resources = new EditorResourceRegistry()
    let rejectLayout = false
    const setup = createFlowSession({
      tab: createFlowTab({ path: 'BP/entities/demo.json', documentId: 'demo' }),
      resources,
      services: {
        parseJsonc: source => JSON.parse(source),
        readExternalText: async path => {
          if (path === 'salp/flow-layouts.json') {
            if (rejectLayout) throw failure
            return '{"version":1,"layouts":{}}\n'
          }
          return '{"minecraft:entity":{"components":{}}}'
        }
      }
    })
    const flow = setup.resources[0]!
      .resource as import('~/features/flow/flowEditorResource').FlowResource
    const layout = flow.sourceDocuments.value.layout!
    await layout.flush()
    const edit =
      '{"version":1,"layouts":{"demo":{"viewport":{"x":12,"y":34,"scale":1},"nodes":{},"groups":{}}}}'
    await layout.commit(edit)
    rejectLayout = true

    await expect(layout.revert()).rejects.toBe(failure)
    expect(layout.source.value).toBe(edit)
    expect(layout.dirty.value).toBe(true)
    resources.clear()
  })

  it('loads Flow sidecar through the same fallback reader as its source', async () => {
    const resources = new EditorResourceRegistry()
    const reads: string[] = []
    const setup = createFlowSession({
      tab: createFlowTab({ path: 'BP/entities/demo.json', documentId: 'demo' }),
      resources,
      services: {
        parseJsonc: source => JSON.parse(source),
        readText: async path => {
          reads.push(path)
          if (path === 'salp/flow-layouts.json')
            throw new DOMException('Opaque localized detail', 'NotFoundError')
          return '{"minecraft:entity":{"components":{}}}'
        }
      }
    })
    const flow = setup.resources[0]!
      .resource as import('~/features/flow/flowEditorResource').FlowResource
    const layout = flow.sourceDocuments.value.layout!
    await layout.flush()
    await layout.commit('{"edited":true}')
    await expect(layout.revert()).resolves.toBe(true)
    expect(reads).toContain('salp/flow-layouts.json')
    expect(layout.source.value).toBe('')
    expect(layout.error.value).toBeNull()
    resources.clear()
  })

  it('keeps a multi-file model dirty when the second write fails', async () => {
    const resources = new EditorResourceRegistry()
    const writes: string[] = []
    const setup = createModelEditSetup({
      tab: createModelEditTab({
        path: 'RP/models/cow.geo.json',
        animationPath: 'RP/animations/cow.animation.json'
      }),
      resources,
      services: {
        saveText: async path => {
          writes.push(path)
          if (path.includes('animation')) throw new Error('disk full')
        }
      }
    })
    const resource = setup.resources[0]!.resource as ModelResource
    await resource.load({
      ...stateForModelFactoryTest(),
      animationSourceSnapshot: 'animation'
    })
    await resource.commit({
      ...resource.value.value!,
      geometrySourceSnapshot: 'geometry edited',
      animationSourceSnapshot: 'animation edited'
    })

    await expect(resource.save()).rejects.toThrow('disk full')
    expect(writes).toEqual(['RP/models/cow.geo.json', 'RP/animations/cow.animation.json'])
    expect(resource.dirty.value).toBe(true)
    resources.clear()
  })

  it('saves an externally dirty animation document through the model session', async () => {
    const resources = new EditorResourceRegistry()
    const writes: string[] = []
    const animationDocument = resources.acquire(
      'document:json:RP/animations/cow.animation.json',
      () =>
        createDocumentResource({
          identity: 'document:json:RP/animations/cow.animation.json',
          initialSource: 'animation edited',
          initialDirty: true,
          parse: async source => source,
          sourcePath: 'RP/animations/cow.animation.json',
          save: async () => {
            writes.push('RP/animations/cow.animation.json')
          }
        })
    )
    const setup = createModelEditSetup({
      tab: createModelEditTab({
        path: 'RP/models/cow.geo.json',
        animationPath: 'RP/animations/cow.animation.json'
      }),
      resources,
      services: {
        saveText: async path => {
          writes.push(path)
        }
      }
    })
    const resource = setup.resources[0]!.resource as ModelResource
    await resource.load({
      ...stateForModelFactoryTest(),
      animationDirty: false
    })

    await resource.save()

    expect(writes).toContain('RP/animations/cow.animation.json')
    animationDocument.release()
    resources.clear()
  })

  it('lets a JSON file that may be empty be emptied again', async () => {
    const resources = new EditorResourceRegistry()
    const { sourceResource } = createSessionTools({
      tab: createFileTab({ path: 'curves.json', documentId: 'curves' }),
      resources,
      services: { readExternalText: async () => '' }
    })
    const { resource } = sourceResource('curves.json', 'json', { allowEmpty: true })
    await resource.flush()
    expect(await resource.commit('{}')).toBe(true)
    expect(await resource.commit('')).toBe(true)
    expect(resource.snapshot()).toMatchObject({ source: '', error: null, parsed: null })
    resources.clear()
  })
})

function stateForModelFactoryTest() {
  return {
    geometry: {} as never,
    geometrySourceSnapshot: 'geometry',
    geometryPath: 'RP/models/cow.geo.json',
    animation: {} as never,
    animationSourceSnapshot: 'animation edited',
    animationPath: 'RP/animations/cow.animation.json',
    animationDirty: true,
    locks: {},
    selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' as const }
  }
}
