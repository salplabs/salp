import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorCatalog } from '../../test/editors'
import { describe, expect, it } from 'vitest'
import { type SerializedEditorTab } from '~/workbench/tabs/editorTabRecovery'

describe('feature-owned recovery tabs', () => {
  it('recreates the tabs of every editor from JSON metadata and preserves source associations', () => {
    const records: SerializedEditorTab[] = [
      { kind: 'file', path: 'BP/source.json', sourceDocument: true },
      { kind: 'flow', path: 'BP/source.json', sourceDocument: true },
      { kind: 'dialogue', path: 'BP/source.json', sourceDocument: true },
      { kind: 'json-form', path: 'BP/source.json', sourceDocument: true },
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
      const tab = editorCatalog().tabs.restoredTab(stored)
      expect(tab, String(record.kind)).not.toBeNull()
      if (!tab) continue
      expect(tab.id).toBe(stored.id)
      expect(tab.title).toBe(stored.title)
      expect(tab.path).toBe(stored.path)
      expect(tab).not.toHaveProperty('lifecycle')
      expect(tab).not.toHaveProperty('presentation')
      expect(tab).not.toHaveProperty('objectUrl')
      expect(tab).not.toHaveProperty('mime')
      if (tab.kind === 'image') expect(tab.textureSetPath).toBe('RP/a.texture_set.json')
      expect(tab).not.toHaveProperty('projectPath')
      if (tab.kind === 'model-edit') {
        expect(tab.animateLaunchId).toBe(4)
        editorCatalog().tabs.moveTabPaths(
          tab,
          new WorkspaceMove('RP/a.animation.json', 'RP/renamed.animation.json')
        )
        expect(tab.animationPath).toBe('RP/renamed.animation.json')
      }
    }
  })

  it('lets features open the drafts of files without a tab', () => {
    const bytes = new Uint8Array([1])
    expect(
      editorCatalog().tabForDraft({ kind: 'binary', path: 'BP/a.mcstructure', bytes })
    ).toMatchObject({
      kind: 'structure',
      mode: 'edit',
      preview: false
    })
    expect(
      editorCatalog().tabForDraft({
        kind: 'session',
        path: 'worlds/demo',
        type: 'salp-world-cells-v1',
        value: {}
      })
    ).toMatchObject({ kind: 'world', path: 'worlds/demo' })
    expect(editorCatalog().tabForDraft({ kind: 'binary', path: 'RP/a.png', bytes })).toMatchObject({
      kind: 'image',
      path: 'RP/a.png',
      preview: false
    })
  })
})
