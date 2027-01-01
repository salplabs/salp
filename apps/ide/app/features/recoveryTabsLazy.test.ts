import { expect, it, vi } from 'vitest'
import { createIdeComposition } from './composeIdeContributions'
import {
  configureIdeFeatureEditors,
  ideContributions,
  installIdeComposition
} from '~/workbench/editor/ideComposition'
import { TabHost } from '~/workbench/editor/tabHost'

// The spatial feature owns both the structure and world editor kinds, so they load together.
it('loads only the features needed by saved tabs and orphaned recovery drafts', async () => {
  installIdeComposition(createIdeComposition)
  const host = new TabHost()
  const registration = configureIdeFeatureEditors(host)
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovery')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const context = {
    projectPath: '/project',
    readBytes: async () => new Uint8Array([1]),
    isCurrent: () => true
  }
  try {
    expect(host.hasDefinition('structure')).toBe(false)
    expect(host.hasDefinition('image')).toBe(false)
    expect(host.hasDefinition('world')).toBe(false)
    const structure = await host.restoreTab(
      { kind: 'structure', id: 'saved', path: 'BP/a.mcstructure', mode: 'edit' },
      context
    )
    expect(structure).toMatchObject({ kind: 'structure', id: 'saved' })
    expect(host.hasDefinition('structure')).toBe(true)
    expect(host.hasDefinition('image')).toBe(false)
    expect(host.hasDefinition('world')).toBe(false)
    const texture = await host.openDraft(
      { kind: 'binary', path: 'RP/a.png', bytes: new Uint8Array([1]), baseline: null },
      context
    )
    expect(texture).toMatchObject({ kind: 'image' })
    expect(host.hasDefinition('image')).toBe(true)
    expect(host.hasDefinition('world')).toBe(false)
    const world = await host.openDraft(
      {
        kind: 'session',
        path: 'worlds/demo',
        type: 'salp-world-cells-v1',
        editorKind: 'world',
        value: {}
      },
      context
    )
    expect(world).toMatchObject({ kind: 'world', projectPath: '/project' })
    expect(host.hasDefinition('world')).toBe(true)
    expect(host.hasDefinition('model-edit')).toBe(false)
    expect(host.resources.list()).toEqual([])
    for (const tab of [structure, texture, world]) if (tab) host.releaseRecoveryTab(tab)
  } finally {
    await registration.close()
    createUrl.mockRestore()
    revokeUrl.mockRestore()
    // Other tests opt into all implementation contracts explicitly in setup.
    installIdeComposition(createIdeComposition)
    const contributions = ideContributions()
    await Promise.all(contributions.listFeatureIds().map(id => contributions.loadFeature(id)))
  }
})
