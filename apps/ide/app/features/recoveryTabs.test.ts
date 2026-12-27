import { describe, expect, it, vi } from 'vitest'
import { configureIdeFeatureEditors } from '~/workbench/editor/ideComposition'
import { TabHost } from '~/workbench/editor/tabHost'
import type {
  EditorTabRecoveryContext,
  SerializedEditorTab
} from '~/workbench/editor/editorTabRecovery'

describe('feature-owned recovery tabs', () => {
  it('recreates every editor lifecycle from JSON metadata and preserves source associations', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:restored')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const host = new TabHost()
    const registration = configureIdeFeatureEditors(host)
    const context: EditorTabRecoveryContext = {
      projectPath: '/current-project',
      readBytes: async () => new Uint8Array([1]),
      isCurrent: () => true
    }
    const records: SerializedEditorTab[] = [
      { kind: 'file', path: 'BP/source.json', documentId: 'source' },
      { kind: 'flow', path: 'BP/source.json', documentId: 'source' },
      { kind: 'dialogue', path: 'BP/source.json', documentId: 'source' },
      { kind: 'json-form', path: 'BP/source.json', documentId: 'source' },
      { kind: 'structure', path: 'BP/a.mcstructure', mode: 'edit' },
      { kind: 'world', path: 'worlds/demo', projectPath: '/previous-project' },
      { kind: 'image', path: 'RP/a.png', textureSetPath: 'RP/a.texture_set.json' },
      { kind: 'audio', path: 'RP/a.ogg' },
      { kind: 'model-preview', path: 'RP/a.geo.json', seedIdentifier: 'geometry.a' },
      {
        kind: 'model-edit',
        path: 'RP/a.geo.json',
        seedIdentifier: 'geometry.a',
        animationPath: 'RP/a.animation.json',
        initialTool: 'animate',
        animateLaunchId: 4
      },
      { kind: 'particle-preview', path: 'RP/particle.json' },
      { kind: 'particle-edit', path: 'RP/particle.json' },
      { kind: 'server-entity-preview', path: 'BP/entity.json' },
      { kind: 'server-block-preview', path: 'BP/block.json' }
    ]
    try {
      for (const [index, record] of records.entries()) {
        const stored = JSON.parse(
          JSON.stringify({
            ...record,
            id: `saved-${index}`,
            title: `Saved ${index}`,
            preview: false,
            lifecycle: { identity: 'invalid serialized callback' },
            presentation: { icon: 'invalid serialized presentation' },
            objectUrl: 'blob:expired',
            mime: 'invalid/persisted-mime'
          })
        ) as SerializedEditorTab
        const tab = await host.restoreTab(stored, context)
        expect(tab, String(record.kind)).not.toBeNull()
        if (!tab) continue
        expect(tab.id).toBe(stored.id)
        expect(tab.title).toBe(stored.title)
        expect(tab.path).toBe(stored.path)
        expect(() => host.identity(tab)).not.toThrow()
        expect(tab.presentation?.icon).not.toBe('invalid serialized presentation')
        if (tab.kind === 'image') {
          expect(tab.objectUrl).toBe('blob:restored')
          expect(tab.textureSetPath).toBe('RP/a.texture_set.json')
          expect(tab.mime).toBe('image/png')
        }
        if (tab.kind === 'world') expect(tab.projectPath).toBe('/current-project')
        if (tab.kind === 'model-edit') {
          expect(tab.animateLaunchId).toBe(4)
          tab.lifecycle?.remapPath?.(tab, 'RP/a.animation.json', 'RP/renamed.animation.json')
          expect(host.identity(tab)).toContain('RP/renamed.animation.json')
        }
        host.releaseRecoveryTab(tab)
      }
      expect(createUrl).toHaveBeenCalledTimes(2)
      expect(revokeUrl).toHaveBeenCalledTimes(2)
    } finally {
      await registration.close()
      createUrl.mockRestore()
      revokeUrl.mockRestore()
    }
  })

  it('lets features open orphaned asset drafts and cancels stale preview allocations', async () => {
    const host = new TabHost()
    const registration = configureIdeFeatureEditors(host)
    const context: EditorTabRecoveryContext = {
      projectPath: '/current-project',
      readBytes: async () => null,
      isCurrent: () => true
    }
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      const structure = await host.openDraft(
        { kind: 'binary', path: 'BP/a.mcstructure', bytes: new Uint8Array([1]), baseline: null },
        context
      )
      expect(structure).toMatchObject({ kind: 'structure', mode: 'edit', preview: false })
      const world = await host.openDraft(
        {
          kind: 'session',
          path: 'worlds/demo',
          type: 'salp-world-cells-v1',
          value: {},
          editorKind: 'world'
        },
        context
      )
      expect(world).toMatchObject({ kind: 'world', projectPath: '/current-project' })
      const texture = await host.openDraft(
        { kind: 'binary', path: 'RP/a.png', bytes: new Uint8Array([1]), baseline: null },
        context
      )
      expect(texture).toMatchObject({ kind: 'image', objectUrl: 'blob:draft', preview: false })
      if (texture) host.releaseRecoveryTab(texture)
      let current = true
      createUrl.mockImplementation(() => {
        current = false
        return 'blob:cancelled'
      })
      expect(
        await host.openDraft(
          { kind: 'binary', path: 'RP/a.png', bytes: new Uint8Array([1]), baseline: null },
          { ...context, isCurrent: () => current }
        )
      ).toBeNull()
      expect(revokeUrl).toHaveBeenCalledWith('blob:cancelled')
    } finally {
      await registration.close()
      createUrl.mockRestore()
      revokeUrl.mockRestore()
    }
  })
})
