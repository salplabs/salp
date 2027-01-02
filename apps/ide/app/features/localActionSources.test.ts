import { editorCatalog } from '../../test/editors'
import {
  particlePreviewActions,
  particlePreviewSettingsActions
} from '~/features/particle/particlePreviewActions'
import { serverPreviewSettingsActions } from '~/features/serverPreview/serverPreviewActions'
import { createModelEditTab } from '~/features/model/modelContracts'
import { createTextureTab } from '~/features/texture/textureContracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createDiffTab, createFileTab } from '~/workbench/tabs/editorTabs'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { flattenActionGroups } from '~/workbench/editor/editorActions'
import { clearBedrockFileTypeCache } from '~/files/bedrockFileTypes'
import { modelActionAdapter } from '~/features/model/modelActionAdapter'
import { openerSupports } from '~/files/fileOpeners'

const FILE_TYPES: Record<string, string | null> = {
  'RP/entity/client.entity.json': 'clientEntity',
  'RP/models/example.geo.json': 'geometry',
  'RP/blocks/custom_block.json': null,
  'BP/entities/cow.json': 'entity',
  'BP/blocks/custom_block.json': 'block'
}

function supportsOpener(id: string, path: string): boolean {
  return openerSupports(editorCatalog().openers, id, path, FILE_TYPES[path] ?? null)
}

function actionIds(groups: ReturnType<typeof createRuntimeLocalActionGroups>, category: string) {
  return flattenActionGroups(groups)
    .filter(action => action.category === category)
    .map(action => action.id)
}

describe('local editor action sources', () => {
  beforeEach(() => clearBedrockFileTypeCache())

  it('provides complete metadata for Settings without an active tab', () => {
    const groups = [
      ...modelActionAdapter.createSettingsGroups!(),
      ...particlePreviewSettingsActions()
    ]
    const model = actionIds(groups, 'Model Studio')
    const particle = actionIds(groups, 'Particle Studio')

    expect(model).toEqual(
      expect.arrayContaining([
        'model.addBone',
        'model.camera.front',
        'model.camera.right',
        'model.camera.top',
        'model.camera.bottom',
        'edit.model',
        'edit.animation',
        'preview.reload'
      ])
    )
    expect(particle).toEqual(expect.arrayContaining(['preview.viewParticle', 'preview.reload']))

    const settingsActions = flattenActionGroups(groups)
    expect(settingsActions.every(action => action.run === undefined)).toBe(true)
  })

  it('marks Model-owned runtime actions as requiring editor focus, including submenu leaves', () => {
    const actions = flattenActionGroups(
      modelActionAdapter.createGroups(
        {
          activeTab: createModelEditTab({ path: 'models/example.geo.json' }),
          pane: () => ({})
        } as never,
        modelActionAdapter.getState({})
      )
    )
    expect(actions.length).toBeGreaterThan(0)
    expect(actions.every(action => action.requiresEditorFocus)).toBe(true)
  })

  it('does not register a competing texture Select All shortcut', () => {
    const groups = createRuntimeLocalActionGroups({
      activeTab: createTextureTab({ path: 'RP/textures/example.png' }),
      pane: () => ({})
    })
    expect(flattenActionGroups(groups).some(entry => entry.id === 'texture.selectAll')).toBe(false)
  })

  it('exposes shared reload metadata once per owning category', () => {
    const groups = [
      ...particlePreviewSettingsActions(),
      ...serverPreviewSettingsActions('server-entity-preview'),
      ...serverPreviewSettingsActions('server-block-preview')
    ]
    const reloads = flattenActionGroups(groups).filter(action => action.id === 'preview.reload')
    expect(reloads.map(action => action.category)).toEqual([
      'Particle Studio',
      'Server Entity',
      'Server Block'
    ])
  })

  it('offers an action to open the source file from a diff tab', async () => {
    const openSource = vi.fn()
    const path = 'BP/entities/cow.json'
    const groups = createRuntimeLocalActionGroups({
      activeTab: createDiffTab({
        path,
        patch: '@@ -1 +1 @@',
        staged: false
      }),
      onOpenSource: openSource
    })
    const action = flattenActionGroups(groups).find(action => action.id === 'diff.openSource')

    expect(groups.find(group => group.id === 'diff.source')).toMatchObject({
      displayMode: 'expanded'
    })
    expect(action).toMatchObject({
      title: 'Open File',
      icon: 'i-lucide-file-code-2',
      category: 'Diff Editor'
    })
    await action?.run?.()
    expect(openSource).toHaveBeenCalledWith(path)
  })

  it('offers the Visual Editor action for a JSON source tab', async () => {
    const openJsonForm = vi.fn()
    const path = 'RP/sounds/sound_definitions.json'
    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: openJsonForm
    })
    const action = flattenActionGroups(groups).find(action => action.id === 'jsonForm.open')

    expect(action).toMatchObject({ title: 'Open Visual Editor', category: 'Visual Editor' })
    await action?.run?.()
    expect(openJsonForm).toHaveBeenCalledWith({ openerId: 'json-form', path })
  })

  it('offers the Flow action for an entity JSON source tab', async () => {
    const openFlow = vi.fn()
    const path = 'BP/entities/cow.json'
    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: openFlow,
      supportsFileOpener: supportsOpener
    })
    const action = flattenActionGroups(groups).find(action => action.id === 'flow.open')

    expect(action).toMatchObject({ title: 'Open Flow Editor', category: 'Flow' })
    await action?.run?.()
    expect(openFlow).toHaveBeenCalledWith({ openerId: 'flow', path })
  })

  it.each([
    'RP/entity/client.entity.json',
    'RP/models/example.geo.json',
    'BP/blocks/custom_block.json'
  ])('emits one model preview action group for %s file tabs', async path => {
    const openModelEdit = vi.fn()
    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: openModelEdit,
      supportsFileOpener: supportsOpener
    })

    expect(groups.filter(group => group.id === 'model-edit.editor')).toHaveLength(1)
    expect(flattenActionGroups(groups).filter(action => action.id === 'edit.model')).toHaveLength(1)
    await flattenActionGroups(groups)
      .find(action => action.id === 'edit.model')
      ?.run?.()
    expect(openModelEdit).toHaveBeenCalledWith({ openerId: 'model-edit', path })
  })

  it('does not create a model action for source files that cannot seed the editor', () => {
    const path = 'BP/entities/cow.json'

    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: vi.fn(),
      supportsFileOpener: supportsOpener
    })

    expect(groups.filter(group => group.id === 'model-edit.editor')).toHaveLength(0)
    expect(flattenActionGroups(groups).filter(action => action.id === 'edit.model')).toHaveLength(0)
  })

  it('offers both Model Studio and Server Block Preview for behavior-pack blocks', () => {
    const openModelEdit = vi.fn()
    const behaviorGroups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path: 'BP/blocks/custom_block.json' }),
      openers: editorCatalog().openers,
      onOpenWith: openModelEdit,
      supportsFileOpener: supportsOpener
    })
    const resourceGroups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path: 'RP/blocks/custom_block.json' }),
      openers: editorCatalog().openers,
      onOpenWith: openModelEdit,
      supportsFileOpener: supportsOpener
    })

    expect(actionIds(behaviorGroups, 'Model Studio')).toContain('edit.model')
    expect(actionIds(behaviorGroups, 'Server Block')).toContain('preview.viewServerBlock')
    expect(actionIds(resourceGroups, 'Model Studio')).toEqual([])
    expect(actionIds(resourceGroups, 'Server Block')).toEqual([])
  })

  it('offers server entity preview only for behavior-pack entity files', async () => {
    const path = 'BP/entities/cow.json'
    const open = vi.fn()
    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: open,
      supportsFileOpener: supportsOpener
    })
    const actions = flattenActionGroups(groups)
    expect(actions.find(action => action.id === 'preview.viewServerEntity')?.category).toBe(
      'Server Entity'
    )
    await actions.find(action => action.id === 'preview.viewServerEntity')?.run?.()
    expect(open).toHaveBeenCalledWith({ openerId: 'server-entity-preview', path })
  })

  it('offers server block preview only for behavior-pack block files', async () => {
    const path = 'BP/blocks/custom_block.json'
    const open = vi.fn()
    const groups = createRuntimeLocalActionGroups({
      activeTab: createFileTab({ path }),
      openers: editorCatalog().openers,
      onOpenWith: open,
      supportsFileOpener: supportsOpener
    })
    const actions = flattenActionGroups(groups)
    expect(actions.find(action => action.id === 'preview.viewServerBlock')?.category).toBe(
      'Server Block'
    )
    await actions.find(action => action.id === 'preview.viewServerBlock')?.run?.()
    expect(open).toHaveBeenCalledWith({ openerId: 'server-block-preview', path })
  })
  it('keeps particle preview actions owned by the particle source', () => {
    const groups = particlePreviewActions(vi.fn())

    expect(groups.filter(group => group.id === 'particle.preview')).toHaveLength(1)
    expect(actionIds(groups, 'Model Studio')).toEqual([])
    expect(actionIds(groups, 'Particle Studio')).toEqual(['preview.reload'])
  })
})
