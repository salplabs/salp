import { whenSettled } from '~/shared/settled'
import { describe, expect, it, vi } from 'vitest'
import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { createModelPreviewTab } from './modelContracts'
import { modelPreviewActionAdapter, modelPreviewControls } from './modelPreviewControls'
import {
  modelEditSessionDefinition,
  modelPreviewSessionDefinition
} from './modelSessionDefinitions'
import {
  serverBlockSessionDefinition,
  serverEntitySessionDefinition
} from '~/features/serverPreview/serverPreviewSessionDefinitions'
import {
  createServerEntityPreviewTab,
  createServerBlockPreviewTab
} from '~/features/serverPreview/serverPreviewContracts'

const selection = (suffix: string) => ({
  geometries: [`first-${suffix}`, `second-${suffix}`],
  textures: [`a-${suffix}.png`, `b-${suffix}.png`],
  selectedGeometry: `first-${suffix}`,
  selectedTexture: `a-${suffix}.png`
})

describe('Model viewer toolbar ownership', () => {
  it.each([createServerEntityPreviewTab, createServerBlockPreviewTab])(
    'keeps model and server preview controls in their own sessions',
    async serverTab => {
      const registry = createEditorDefinitionRegistry([
        modelPreviewSessionDefinition,
        modelEditSessionDefinition,
        serverEntitySessionDefinition,
        serverBlockSessionDefinition
      ])
      const host = new TabHost({ registry })
      const model = host.acquire(createModelPreviewTab({ id: 'model', path: 'RP/entity/cow.json' }))
      const server = host.acquire(serverTab({ id: 'server', path: 'BP/entities/cow.json' }))
      model.updateViewState?.(draft =>
        modelPreviewActionAdapter.writeState(draft, selection('model'))
      )
      server.updateViewState?.(draft =>
        server.definition.actionAdapter.writeState(draft, selection('server'))
      )
      await whenSettled()
      const selectGeometry = vi.fn()
      const selectTexture = vi.fn()
      const pane = { capabilities: { model: { selectGeometry, selectTexture } } }
      const controls = modelPreviewControls(model, () => pane)
      expect(controls.map(control => control.value)).toEqual(['first-model', 'a-model.png'])
      controls[0]!.select('second-model')
      controls[1]!.select('b-model.png')
      expect(selectGeometry).toHaveBeenCalledExactlyOnceWith('second-model')
      expect(selectTexture).toHaveBeenCalledExactlyOnceWith('b-model.png')
      expect(
        server.definition.toolbarControls?.(server, () => pane).map(control => control.value)
      ).toEqual(['first-server', 'a-server.png'])
      // A late state event updates only the captured inactive session.
      server.updateViewState?.(draft =>
        server.definition.actionAdapter.writeState(draft, selection('later'))
      )
      await whenSettled()
      expect(modelPreviewControls(model, () => pane).map(control => control.value)).toEqual([
        'first-model',
        'a-model.png'
      ])
      const split = host.acquire(createModelPreviewTab({ id: 'split', path: 'RP/entity/cow.json' }))
      expect(modelPreviewControls(split, () => pane)).toEqual([])
      expect(host.acquire(model.tab).viewState).toBe(model.viewState)
      expect(host.identity(server.tab)).toContain(server.tab.kind)
    }
  )
})
