import { describe, expect, it, vi } from 'vite-plus/test'
import { openMcstructureSession } from '@salplabs/ide-runtime/browser'
import type { WorldBlocks } from '~/features/shared/worldBlocks'
import { structureAgentToolkit as kit } from './agentStructureToolkit'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  openMcstructureSession: vi.fn(),
  createMcstructure: vi.fn(),
  applyMcstructureEdits: vi.fn()
}))

function session(indices: number[] | undefined = [-1, 0, 1]) {
  const value = {
    preview: vi.fn(async () => ({
      size: { x: 3, y: 1, z: 1 },
      palette: [
        { name: 'minecraft:air', states: {}, version: 1 },
        { name: 'minecraft:stone', states: {}, version: 1 }
      ],
      primaryBlockIndices: indices,
      secondaryBlockIndices: [1, -1, -1]
    })),
    readBlocks: vi.fn(),
    close: vi.fn(async () => {})
  }
  vi.mocked(openMcstructureSession).mockResolvedValue(
    value as unknown as Awaited<ReturnType<typeof openMcstructureSession>>
  )
  return value
}

describe('agent structure toolkit', () => {
  it('preserves primary void separately from air and secondary blocks', async () => {
    const runtime = session()
    const grid = await kit.read(new Uint8Array([1]))
    expect([...grid.cells]).toEqual([-1, 0, 1])
    expect(runtime.readBlocks).not.toHaveBeenCalled()
    expect(runtime.close).toHaveBeenCalledOnce()
    const copied = kit.applyOperations({
      grid,
      palette: new Map(),
      known: null,
      operations: [
        { op: 'copy', from: [0, 0, 0], to: [0, 0, 0], at: [2, 0, 0], include_air: true },
        { op: 'replace', match: 'void', block: 'stone' }
      ]
    })
    expect(typeof copied).not.toBe('string')
    expect([...grid.cells]).toEqual([1, 0, 1])
  })

  it('emits an explicit air edit when replacing void', async () => {
    session()
    const grid = await kit.read(new Uint8Array([1]))
    const result = kit.applyOperations({
      grid,
      palette: new Map(),
      known: null,
      operations: [{ op: 'set', at: [[0, 0, 0]], block: 'air' }]
    })
    expect(result).toMatchObject({
      changed: 1,
      edits: [{ x: 0, y: 0, z: 0, block: { name: 'minecraft:air' } }]
    })
  })

  it('closes the runtime session when raw layers are unavailable', async () => {
    const runtime = session([])
    await expect(kit.read(new Uint8Array([1]))).rejects.toThrow('raw structure blocks')
    expect(runtime.close).toHaveBeenCalledOnce()
  })

  it('knows the blocks of the layered index library as given', async () => {
    const definition = (identifier: string) => ({
      identifier,
      texture: 'stone',
      faceTextures: {},
      source: 'pack' as const,
      supported: true
    })
    const requestWorldBlocks = vi.fn(async (): Promise<WorldBlocks> => ({
      library: {
        blocks: {
          'minecraft:stone': definition('minecraft:stone'),
          'demo:lamp': definition('demo:lamp')
        },
        textures: {},
        diagnostics: []
      },
      files: { blocks: {}, terrain: {}, geometries: {} }
    }))
    expect(await kit.knownBlocks({ requestWorldBlocks })).toEqual(
      new Set(['minecraft:stone', 'demo:lamp'])
    )
    // An empty library (no release, no index) knows nothing to check against.
    requestWorldBlocks.mockResolvedValueOnce({
      library: { blocks: {}, textures: {}, diagnostics: [] },
      files: { blocks: {}, terrain: {}, geometries: {} }
    })
    expect(await kit.knownBlocks({ requestWorldBlocks })).toBeNull()
    requestWorldBlocks.mockRejectedValueOnce(new Error('index gone'))
    expect(await kit.knownBlocks({ requestWorldBlocks })).toBeNull()
  })
})
