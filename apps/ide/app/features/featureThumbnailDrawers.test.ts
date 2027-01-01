import { describe, expect, it } from 'vitest'
import { recordingContext, type ThumbnailContext } from '~/workbench/preview/featureThumbnails'
import { blockContext, recordBlockSources } from './featureThumbnailDrawers'

describe('block thumbnail contexts', () => {
  it('load the block library again for each index revision, not once per preview context', async () => {
    let revision = 1
    const context: ThumbnailContext = {
      readBytes: async () => new Uint8Array(),
      readText: async path => path,
      parseJsonc: async text => JSON.parse(text),
      requestLightningFind: async () => [],
      revision: () => revision
    }
    const first = blockContext(context, null)
    // One drawing's recording context shares its preview context's library.
    expect(blockContext(recordingContext(context).context, null)).toBe(first)
    // An edit advances the revision: a fresh context, so a fresh library.
    revision++
    const edited = blockContext(context, null)
    expect(edited).not.toBe(first)
    expect(blockContext(context, null)).toBe(edited)
  })

  it("count only what the drawn block came from, not the library's every read", async () => {
    const context: ThumbnailContext = {
      readBytes: async () => new Uint8Array(),
      readText: async path => path,
      parseJsonc: async text => JSON.parse(text),
      requestLightningFind: async ({ fileType }) =>
        fileType === 'terrainTexture' ? ['__vanilla__/stable/1/r/resource_pack/t.json'] : [],
      requestTextureFiles: async references => references.map(() => 'RP/textures/blocks/ore.png'),
      requestWorldBlocks: async () => ({
        library: { blocks: {}, textures: {}, diagnostics: [] },
        files: { blocks: { 'demo:other': ['RP/blocks/other.json'] }, terrain: {}, geometries: {} }
      })
    }
    // The library holds RP/blocks/other.json too; this icon never names it.
    await blockContext(context, null).requestWorldBlocks!()
    const recording = recordingContext(context)
    await recordBlockSources(recording.context, 'demo:ore', {
      files: ['RP/blocks/ore.json'],
      textures: ['textures/blocks/ore'],
      terrainKeys: ['ore'],
      geometry: null
    })
    expect([...recording.reads].sort()).toEqual([
      'RP/blocks/ore.json',
      'RP/textures/blocks/ore.png'
    ])
    expect(recording.finds.map(find => find.params.fileType)).toEqual([
      'block',
      'clientBlock',
      'terrainTexture'
    ])
    expect(recording.textures).toEqual([
      { references: ['textures/blocks/ore'], paths: ['RP/textures/blocks/ore.png'] }
    ])
  })
})
