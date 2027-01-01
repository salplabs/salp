import { describe, expect, it, vi } from 'vitest'
import type { EditorSessionFactoryContext } from '~/workbench/editor/editorDefinitions'
import { createWorldTab } from './worldContracts'
import { createWorldPreviewSession } from './worldEditorDefinition'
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
      tab: createWorldTab({ path: 'worlds/demo', projectPath: '/project' }),
      resources: {
        acquire: () => ({ value: null, release() {} }),
        services: { getContext: (key: string) => (key === 'texture' ? preview : null) }
      }
    } as unknown as EditorSessionFactoryContext)
    const read = session.context as () => WorldPreviewContext
    const context = read()
    // Without these, worlds draw vanilla textures over the project's packs.
    expect(context.requestWorldBlocks).toBe(requestWorldBlocks)
    expect(context.requestBlockTextures).toBe(requestBlockTextures)
    expect(context.revision).toBe(revision)
    // Worlds wait for the index so they draw once, with the packs.
    expect(context.indexReady).toBe(indexReady)
    expect(context.indexError).toBe(indexError)
    expect(read()).toBe(context)
  })
})
