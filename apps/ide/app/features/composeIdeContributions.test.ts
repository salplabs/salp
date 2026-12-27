import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { composeIdeEditorContexts, createIdeComposition } from './composeIdeContributions'
import { ideActionMetadata } from '~/workbench/editor/ideComposition'
import { flattenActionGroups } from '~/utils/actions'
import type { IdeFeatureDescriptor } from '~/workbench/editor/ideFeatureCatalog'

describe('composeIdeContributions', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('publishes structure under textureImage from the feature editorContext binding', () => {
    const texture = { id: 'image' }
    const contexts = composeIdeEditorContexts({
      model: { id: 'model' },
      texture: texture as never,
      particle: { id: 'particle' },
      textureActions: { updatePreview: vi.fn(), requestSetup: vi.fn() },
      project: () => ({}),
      controller: () => ({ sources: { active: true } as never })
    })
    expect(contexts.structure).toBe(texture)
    expect(contexts.texture).not.toBe(texture)
    expect(contexts.texture).toMatchObject(texture)
    expect(contexts.model).toEqual({ id: 'model' })
    expect(contexts.particle).toEqual({ id: 'particle' })
  })

  it('applies only declared editorContext bindings when composing a custom catalog', () => {
    const texture = { id: 'image' }
    const features = [
      { id: 'alias', editorContext: { key: 'borrowed', source: 'textureImage' } }
    ] as IdeFeatureDescriptor[]
    const contexts = composeIdeEditorContexts(
      {
        model: null,
        texture: texture as never,
        particle: null,
        textureActions: { updatePreview: vi.fn(), requestSetup: vi.fn() },
        project: () => ({}),
        controller: () => ({ sources: { active: true } as never })
      },
      features
    )
    expect(contexts.borrowed).toBe(texture)
    expect(contexts.structure).toBeUndefined()
  })

  it('retains cold metadata without scheduling studio implementation loads', async () => {
    const idle = vi.fn()
    vi.stubGlobal('requestIdleCallback', idle)
    const composition = createIdeComposition()
    const { contributions } = composition
    for (const id of [
      'workbench',
      'flow',
      'texture',
      'spatial',
      'texture-agent',
      'structure-agent'
    ]) {
      expect(contributions.listFeatureIds()).toContain(id)
    }
    expect(contributions.listAgentToolkitIds()).toContain('texture')
    expect(contributions.listFeatures().flatMap(feature => feature.agentToolkits ?? [])).toEqual([])
    expect(contributions.listEditors().some(definition => definition.type === 'image')).toBe(false)
    expect(contributions.listFileOpeners().map(opener => opener.id)).toEqual(
      expect.arrayContaining(['flow', 'image', 'dialogue', 'structure-preview'])
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(idle).not.toHaveBeenCalled()
    expect(contributions.listFeatures().flatMap(feature => feature.agentToolkits ?? [])).toEqual([])
    expect(contributions.listEditors().map(definition => definition.type)).not.toEqual(
      expect.arrayContaining(['flow', 'image', 'world', 'structure', 'dialogue'])
    )
    composition.dispose()
  })

  it('loads only the requested editor through its own cold identity metadata', async () => {
    const composition = createIdeComposition()
    await composition.contributions.loadEditor('flow')
    expect(composition.contributions.listEditors().map(definition => definition.type)).toContain(
      'flow'
    )
    expect(composition.contributions.listEditors().map(definition => definition.type)).not.toEqual(
      expect.arrayContaining(['world', 'image', 'dialogue'])
    )
    expect(
      composition.contributions
        .listFeatures()
        .find(feature => feature.id === 'flow')
        ?.panels?.().length
    ).toBeGreaterThan(0)
    composition.dispose()
  })

  it('registers the shared voxel studio once for both spatial editor kinds', async () => {
    const composition = createIdeComposition()
    await composition.contributions.loadEditor('structure')
    expect(composition.contributions.nativeEditors.renderer('spatial')).toBeDefined()
    expect(composition.contributions.nativeEditors.hasAdapter('structure')).toBe(true)
    expect(composition.contributions.nativeEditors.hasAdapter('world')).toBe(true)
    expect(composition.contributions.listEditors().map(definition => definition.type)).toEqual(
      expect.arrayContaining(['structure', 'world'])
    )
    expect(
      composition.contributions
        .listFeatures()
        .filter(feature => feature.panels)
        .map(feature => feature.id)
    ).toEqual(['spatial'])
    expect(
      composition.contributions
        .listFeatures()
        .flatMap(feature => feature.panels?.() ?? [])
        .map(panel => panel.id)
    ).toEqual(['preview', 'blocks', 'inspector', 'parts'])
    composition.dispose()
  })
})

it('loads Agent texture capabilities without constructing either studio', async () => {
  const composition = createIdeComposition()
  const { contributions } = composition
  const [first, second] = await Promise.all([
    contributions.loadAgentToolkit('texture'),
    contributions.loadAgentToolkit('texture')
  ])
  expect(first?.id).toBe('texture')
  expect(second).toBe(first)
  expect(
    contributions
      .listEditors()
      .some(editor => ['image', 'model-edit', 'model-preview'].includes(editor.type))
  ).toBe(false)
  composition.dispose()
  expect(await contributions.loadAgentToolkit('texture')).toBeUndefined()
})

it('keeps inactive server preview keybindings available without loading either editor', async () => {
  const composition = createIdeComposition()
  const metadata = () => flattenActionGroups(ideActionMetadata(composition.contributions))
  const cold = metadata().filter(
    action => action.category === 'Server Entity' || action.category === 'Server Block'
  )
  expect(cold.map(action => action.id)).toEqual(
    expect.arrayContaining([
      'preview.viewServerEntity',
      'preview.viewServerBlock',
      'preview.reload'
    ])
  )
  expect(cold.filter(action => action.id === 'preview.reload')).toHaveLength(2)
  expect(
    composition.contributions.listEditors().some(editor => editor.type.startsWith('server-'))
  ).toBe(false)
  await composition.contributions.loadEditor('server-entity-preview')
  expect(
    metadata().filter(
      action => action.category === 'Server Entity' || action.category === 'Server Block'
    )
  ).toEqual(cold)
  composition.dispose()
})

it('loads inspection toolkits without constructing Model, Particle or Structure studio sessions', async () => {
  const composition = createIdeComposition()
  try {
    expect(composition.contributions.listAgentToolkitIds()).toEqual([
      'texture',
      'model',
      'particle',
      'structure',
      'model-commands'
    ])
    for (const id of ['model', 'particle', 'structure'])
      expect((await composition.contributions.loadAgentToolkit(id))?.id).toBe(id)
    expect(
      composition.contributions
        .listEditors()
        .some(editor =>
          [
            'model-edit',
            'model-preview',
            'particle-edit',
            'particle-preview',
            'structure'
          ].includes(editor.type)
        )
    ).toBe(false)
  } finally {
    composition.dispose()
  }
})

it('loads numeric model commands without constructing Model Studio or a rendering context', async () => {
  const composition = createIdeComposition()
  const toolkit = await composition.contributions.loadAgentToolkit('model-commands')
  expect(toolkit?.id).toBe('model-commands')
  expect(
    composition.contributions
      .listEditors()
      .some(editor => ['model-edit', 'model-preview'].includes(editor.type))
  ).toBe(false)
  composition.dispose()
})
