import { describe, expect, it, vi } from 'vitest'
import { createWorldTab } from './worldContracts'
import { createWorldPreviewSession } from './worldSessionDefinition'
import type { WorldPreviewContext } from './worldPreviewContext'

describe('world preview session context', () => {
  it("passes the project's layered block library, block textures and index revision", () => {
    const requestWorldBlocks = vi.fn(async () => ({
      library: { blocks: {}, textures: {}, diagnostics: [] },
      files: { blocks: {}, terrain: {}, geometries: {} }
    }))
    const revision = () => 3
    const requestBlockTextures = vi.fn()
    const indexReady = () => true
    const indexError = () => null
    const preview = {
      readBytes: vi.fn(),
      requestWorldBlocks,
      requestBlockTextures,
      revision,
      indexReady,
      indexError
    }
    const session = createWorldPreviewSession({
      tab: createWorldTab({ path: 'worlds/demo' }),
      resources: {
        acquire: () => ({ value: null, release() {} }),
        services: { contexts: { texture: preview } }
      }
    } as unknown as Parameters<typeof createWorldPreviewSession>[0])
    const context = session.context as WorldPreviewContext
    // Without these, worlds draw vanilla textures over the project's packs.
    expect(context.requestWorldBlocks).toBe(requestWorldBlocks)
    expect(context.requestBlockTextures).toBe(requestBlockTextures)
    expect(context.revision).toBe(revision)
    // Worlds wait for the index so they draw once, with the packs.
    expect(context.indexReady).toBe(indexReady)
    expect(context.indexError).toBe(indexError)
  })
})
