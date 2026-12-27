import { describe, expect, it, vi } from 'vitest'
import { createFileOpenActions } from '~/shared/fileOpeners'
import { listIdeFileOpeners } from '~/workbench/editor/ideComposition'

describe('contributed file opening policy', () => {
  it('uses feature metadata for both action eligibility and default editor selection', async () => {
    const run = vi.fn()
    const target = { path: 'RP/particles/spark.json', fileType: 'particle' }
    const openers = listIdeFileOpeners().filter(opener =>
      ['particle-edit', 'model-edit'].includes(opener.id)
    )
    const actions = createFileOpenActions(target, openers, run)
    expect(actions.map(action => action.id)).toEqual(['explorer.particleEditor'])
    expect(openers.find(opener => opener.opensByDefault?.(target))?.id).toBe('particle-edit')
    await actions[0]!.run?.()
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: 'particle-edit' }), target.path)
    expect(
      openers.find(opener =>
        opener.opensByDefault?.({ path: 'RP/models/cow.geo.json', fileType: 'geometry' })
      )?.id
    ).toBe('model-edit')
    expect(
      openers.some(opener =>
        opener.opensByDefault?.({ path: 'BP/entities/cow.json', fileType: 'entity' })
      )
    ).toBe(false)
  })

  it('uses the Structure feature policy for configured roots and writable binary structures', () => {
    const openers = listIdeFileOpeners().filter(opener => opener.id.startsWith('structure-'))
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
