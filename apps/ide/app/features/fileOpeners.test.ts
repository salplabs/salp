import { defaultEditorFor, TEXT_EDITOR } from '~/files/editorDefaults'
import { describe, expect, it, vi } from 'vitest'
import { createFileOpenActions } from '~/files/fileOpeners'
import { editorCatalog } from '~/workbench/editor/editorCatalog'

describe('contributed file opening policy', () => {
  it('uses feature metadata for both action eligibility and default editor selection', async () => {
    const run = vi.fn()
    const target = { path: 'RP/particles/spark.json', fileType: 'particle' }
    const openers = editorCatalog().openers.filter(opener =>
      ['particle-edit', 'model-edit'].includes(opener.id)
    )
    const actions = createFileOpenActions(target, openers, run)
    expect(actions.map(action => action.id)).toEqual(['explorer.particleEditor'])
    expect(defaultEditorFor(target, 'balanced', {})).toBe('particle-edit')
    await actions[0]!.run?.()
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: 'particle-edit' }), target.path)
    expect(
      defaultEditorFor({ path: 'RP/models/cow.geo.json', fileType: 'geometry' }, 'balanced', {})
    ).toBe('model-edit')
    expect(
      defaultEditorFor({ path: 'BP/entities/cow.json', fileType: 'entity' }, 'balanced', {}, false)
    ).toBe(TEXT_EDITOR)
  })

  it('uses the Structure feature policy for configured roots and writable binary structures', () => {
    const openers = editorCatalog().openers.filter(opener => opener.id.startsWith('structure-'))
    const target = {
      path: 'behavior/worldgen/structures/a.json',
      behaviorPackRoot: 'behavior',
      fileType: 'jigsawStructure'
    }
    expect(createFileOpenActions(target, openers, vi.fn()).map(action => action.id)).toEqual([
      'explorer.structurePreview'
    ])
    expect(
      createFileOpenActions({ ...target, path: 'RP/worldgen/structures/a.json' }, openers, vi.fn())
    ).toEqual([])
    expect(
      createFileOpenActions({ path: 'behavior/structures/a.mcstructure' }, openers, vi.fn())
    ).toHaveLength(2)
  })
})
