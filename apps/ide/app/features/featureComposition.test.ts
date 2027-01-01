import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { composeIdeEditorContexts } from './featureComposition'
import { createIdeComposition } from '../../solid/features/ideFeatures'
import { ideActionMetadata } from '~/workbench/editor/ideComposition'
import { flattenActionGroups } from '~/utils/actions'

describe('featureComposition', () => {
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
    ] as const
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
    expect(
      contributions.listFeatures().find(feature => feature.id === 'spatial')?.editorContext
    ).toEqual({ key: 'structure', source: 'textureImage' })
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
    expect(composition.contributions.paneRegistrations.hasAdapter('flow')).toBe(true)
    composition.dispose()
  })

  it('opens structures and worlds in one studio, but loads worlds only for a world', async () => {
    const { contributions, dispose } = createIdeComposition()
    const { paneRegistrations } = contributions
    const panels = () =>
      contributions
        .listFeatures()
        .flatMap(feature => (feature.panels ? [[feature.id, feature.panels().map(p => p.id)]] : []))
    await contributions.loadEditor('structure')
    const studio = paneRegistrations.renderer('spatial')
    expect(studio).toBeDefined()
    expect(paneRegistrations.hasAdapter('structure')).toBe(true)
    expect(paneRegistrations.hasAdapter('world')).toBe(false)
    expect(panels()).toEqual([['spatial', ['preview', 'blocks', 'inspector', 'parts']]])
    await contributions.loadEditor('world')
    expect(paneRegistrations.renderer('spatial')).toBe(studio)
    expect(paneRegistrations.hasAdapter('world')).toBe(true)
    expect(panels()).toEqual([
      ['spatial', ['preview', 'blocks', 'inspector', 'parts']],
      ['world', ['preview', 'blocks', 'inspector']]
    ])
    dispose()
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

it('finds actions for the keybinding page of every feature that has one', async () => {
  const { contributions, dispose } = createIdeComposition()
  const pages = contributions.listFeatures().filter(feature => feature.settings)
  await Promise.all(pages.map(feature => contributions.loadFeature(feature.id)))
  const categories = new Set(
    flattenActionGroups(ideActionMetadata(contributions)).map(action => action.category)
  )
  expect(pages.length).toBeGreaterThan(0)
  expect(pages.filter(feature => !categories.has(feature.settings!.category))).toEqual([])
  dispose()
})
