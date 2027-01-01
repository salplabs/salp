import { expect, it, vi } from 'vitest'
import { editors } from '../../solid/features/editors'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { TabHost } from '~/workbench/editor/tabHost'

it('loads only the features needed by saved tabs and orphaned recovery drafts', async () => {
  const host = new TabHost({ registry: new EditorCatalog(editors) })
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
    await host.clear()
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})
