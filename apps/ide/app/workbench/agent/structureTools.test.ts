import { describe, expect, it, vi } from 'vite-plus/test'
import type { AgentWorkspace } from './tools'
import { executeIdeTool } from './tools'
import type { StructureGrid, StructureToolkit } from './structureToolkit'
import type { AgentVisualHost } from './visualToolkit'

const image = {
  width: 1,
  height: 1,
  data: new Uint8ClampedArray(4),
  colorSpace: 'srgb'
} as ImageData
const block = (name: string) => ({ name, states: {}, version: 1 })

/** A 3×2×2 structure: a stone floor with one jigsaw, stored as its grid behind fake bytes. */
function fixture(options: { exists?: boolean } = {}) {
  const grids = new Map<string, StructureGrid>()
  const floor: StructureGrid = {
    size: [3, 2, 2],
    palette: [
      block('minecraft:air'),
      block('minecraft:stone'),
      { name: 'minecraft:jigsaw', states: { facing_direction: 2 }, version: 1 }
    ],
    cells: Int32Array.from([1, 1, 0, 0, 1, 2, 0, 0, 1, 1, 0, 0]),
    jigsaws: [{ at: [1, 0, 1], facing: 'north' }],
    entities: []
  }
  const bytesOf = (grid: StructureGrid) => {
    const key = `grid${grids.size}`
    grids.set(key, grid)
    return new TextEncoder().encode(key)
  }
  const gridOf = (bytes: Uint8Array) => grids.get(new TextDecoder().decode(bytes))!
  const files = new Map<string, Uint8Array>(
    options.exists === false ? [] : [['BP/structures/floor.mcstructure', bytesOf(floor)]]
  )
  const toolkit: StructureToolkit = {
    id: 'structure',
    maxBlocks: 1000,
    create: vi.fn(async size =>
      bytesOf({
        size,
        palette: [block('minecraft:air')],
        cells: new Int32Array(size[0] * size[1] * size[2]),
        jigsaws: [],
        entities: []
      })
    ),
    read: vi.fn(async bytes => structuredClone(gridOf(bytes))),
    resize: vi.fn(async bytes => bytes),
    write: vi.fn(async (_bytes, edits) =>
      bytesOf({
        ...floor,
        palette: [...floor.palette],
        cells: Int32Array.from(floor.cells).fill(1, 0, edits.length)
      })
    ),
    knownBlocks: vi.fn(async () => new Set(['minecraft:stone'])),
    parseBlock: vi.fn(spec => block(spec)),
    applyOperations: vi.fn<StructureToolkit['applyOperations']>(({ operations }) =>
      operations.some(operation => 'block' in operation && operation.block === 'bad')
        ? 'operations[0] (set): unknown block minecraft:bad.'
        : {
            edits: [{ x: 0, y: 1, z: 0, paletteIndex: -1, block: block('minecraft:stone') }],
            changed: 1
          }
    ),
    render: vi.fn<StructureToolkit['render']>(async (_grid, input) =>
      input.views.map(view => ({ image, label: view }))
    )
  }
  const host: AgentVisualHost = {
    toolkit,
    isCurrent: () => true,
    decode: vi.fn(),
    render: vi.fn(async () => 'iVBORw0KGgo='),
    readBytes: vi.fn(async path => files.get(path) ?? null)
  }
  const workspace = {
    readText: vi.fn(async () => null),
    listFiles: vi.fn(async () => [...files.keys()]),
    readBytes: vi.fn(async (path: string) => files.get(path) ?? null),
    writeBytes: vi.fn(async (path: string, bytes: Uint8Array) => {
      files.set(path, bytes)
    }),
    writeStructure: vi.fn(async (path: string, bytes: Uint8Array) => {
      files.set(path, bytes)
    }),
    visuals: vi.fn(async () => host)
  } as unknown as AgentWorkspace
  return { workspace, toolkit, host, files }
}

describe('agent structure tools', () => {
  it('pages lossless region cells and reports region-scoped palette counts', async () => {
    const f = fixture()
    const path = 'BP/structures/floor.mcstructure'
    const summary = await executeIdeTool(f.workspace, 'InspectStructure', {
      path,
      mode: 'summary',
      from: [0, 1, 0],
      to: [2, 1, 1]
    })
    expect(JSON.parse(summary.output)).toMatchObject({
      regionCells: 6,
      counts: [{ block: 'minecraft:air', count: 6 }],
      complete: true
    })
    const revision = summary.data!.revisions![0]!.after
    expect(
      (
        await executeIdeTool(f.workspace, 'InspectStructure', {
          path,
          mode: 'detail',
          expected_revision: revision
        })
      ).ok
    ).toBe(true)
    expect(
      (
        await executeIdeTool(f.workspace, 'InspectStructure', {
          path,
          mode: 'detail',
          expected_revision: `sha256:${'0'.repeat(64)}`
        })
      ).data?.error?.code
    ).toBe('CONFLICT')
    expect(
      (
        await executeIdeTool(f.workspace, 'EditStructure', {
          path,
          expected_revision: `sha256:${'0'.repeat(64)}`,
          operations: [{ op: 'set', at: [[0, 1, 0]], block: 'stone' }]
        })
      ).data?.error?.code
    ).toBe('CONFLICT')
    expect(f.workspace.writeStructure).not.toHaveBeenCalled()
    const cells: string[] = []
    let offset = 0
    for (;;) {
      const result = await executeIdeTool(f.workspace, 'InspectStructure', {
        path,
        mode: 'detail',
        limit: 5,
        offset
      })
      const page = JSON.parse(result.output)
      for (const run of page.runs) cells.push(...Array(run.count).fill(page.palette[run.id]))
      expect(result.data?.completeness?.returned).toBe(page.returned)
      if (page.next_offset === null) break
      offset = page.next_offset
    }
    expect(cells).toEqual([
      'minecraft:stone',
      'minecraft:stone',
      'minecraft:stone',
      'minecraft:stone',
      'minecraft:jigsaw[facing_direction=2]',
      'minecraft:stone',
      ...Array(6).fill('minecraft:air')
    ])
    expect(
      (
        await executeIdeTool(f.workspace, 'InspectStructure', {
          path,
          mode: 'detail',
          layers: [1],
          from: [0, 0, 0],
          to: [2, 0, 1]
        })
      ).ok
    ).toBe(false)
  })
  it('retires inspection results if the owner changes during decoding', async () => {
    const f = fixture()
    vi.mocked(f.toolkit.read).mockImplementationOnce(async () => {
      f.host.isCurrent = () => false
      return {
        size: [1, 1, 1],
        palette: [block('minecraft:air')],
        cells: new Int32Array(1),
        jigsaws: [],
        entities: []
      }
    })
    expect(
      (
        await executeIdeTool(f.workspace, 'InspectStructure', {
          path: 'BP/structures/floor.mcstructure',
          mode: 'detail'
        })
      ).data?.error?.code
    ).toBe('SOURCE_CHANGED')
  })
  it('inspects palette counts, jigsaws and top-down slices', async () => {
    const f = fixture()
    const result = await executeIdeTool(f.workspace, 'InspectStructure', {
      path: 'BP/structures/floor.mcstructure'
    })
    expect(result.ok).toBe(true)
    expect(result.output).toContain('3×2×2 (x×y×z), 12 cells, 6 non-air blocks.')
    expect(result.output).toContain('[1, 0, 1] facing north')
    // y=0: rows are z, columns x. Stone everywhere except the jigsaw at x=1, z=1.
    expect(result.output).toMatch(/y=0:\n {2}aaa\n {2}aba\ny=1:\n {2}\.\.\.\n {2}\.\.\./)
  })

  it('counts repeated palette entries as one block and separates void from air', async () => {
    const f = fixture()
    const wall: StructureGrid = {
      size: [4, 3, 2],
      palette: [
        block('minecraft:dirt'),
        block('minecraft:air'),
        block('minecraft:stone'),
        block('minecraft:stone'),
        block('minecraft:gold_block')
      ],
      // Void, except for a stone wall at x 1..2, y 1, dirt and air at its ends.
      cells: Int32Array.from({ length: 24 }, () => -1),
      jigsaws: [],
      entities: []
    }
    const set = (x: number, y: number, z: number, index: number) => {
      wall.cells[(x * 3 + y) * 2 + z] = index
    }
    set(0, 1, 0, 1)
    set(1, 1, 0, 2)
    set(1, 1, 1, 3)
    set(2, 1, 0, 3)
    set(2, 1, 1, 0)
    vi.mocked(f.toolkit.read).mockResolvedValue(wall)
    const path = 'BP/structures/floor.mcstructure'
    const { output } = await executeIdeTool(f.workspace, 'InspectStructure', { path })
    expect(output).toContain('24 cells, 4 non-air blocks.')
    expect(output).toContain('Non-air bounds: [1, 1, 0] to [2, 1, 1].')
    // By use, then in the order cells first use them; unused entries are left out.
    expect(output).toMatch(
      /Palette by use:\n +19 minecraft:structure_void\n +3 minecraft:stone\n +1 minecraft:air\n +1 minecraft:dirt\n/
    )
    expect(output).toContain('Slice key: . air or void, a minecraft:stone, b minecraft:dirt.')
    expect(output).toMatch(/y=1:\n {2}\.aa\.\n {2}\.ab\.\ny=2:/)
    const summary = await executeIdeTool(f.workspace, 'InspectStructure', { path, mode: 'summary' })
    expect(JSON.parse(summary.output).counts).toEqual([
      { block: 'minecraft:air', count: 1 },
      { block: 'minecraft:dirt', count: 1 },
      { block: 'minecraft:stone', count: 3 },
      { block: 'void', count: 19 }
    ])
  })

  it('refuses slices past the result budget', async () => {
    const f = fixture()
    const size: StructureGrid['size'] = [64, 64, 64]
    vi.mocked(f.toolkit.read).mockResolvedValue({
      size,
      palette: [block('minecraft:stone')],
      cells: new Int32Array(64 ** 3),
      jigsaws: [],
      entities: []
    })
    const inspect = (count: number) =>
      executeIdeTool(f.workspace, 'InspectStructure', {
        path: 'BP/structures/floor.mcstructure',
        layers: Array.from({ length: count }, (_, y) => y)
      })
    // A layer is 64 rows of 67 characters and its heading.
    expect((await inspect(13)).ok).toBe(true)
    expect(await inspect(14)).toMatchObject({
      ok: false,
      output: expect.stringContaining('exceed the result budget')
    })
  })

  it('reads unsaved editor bytes for inspection and views', async () => {
    const f = fixture()
    await executeIdeTool(f.workspace, 'ViewStructure', {
      path: 'BP/structures/floor.mcstructure',
      views: ['isometric', 'top'],
      cut_y: 0
    })
    expect(f.host.readBytes).toHaveBeenCalled()
    expect(f.workspace.readBytes).not.toHaveBeenCalled()
    expect(f.toolkit.render).toHaveBeenCalledWith(expect.anything(), {
      views: ['isometric', 'top'],
      box: undefined,
      cutY: 0
    })
  })

  it('edits an existing structure through the overwrite port and returns a preview', async () => {
    const f = fixture()
    const result = await executeIdeTool(f.workspace, 'EditStructure', {
      path: 'BP/structures/floor.mcstructure',
      operations: [{ op: 'set', at: [[0, 1, 0]], block: 'minecraft:stone' }]
    })
    expect(result.ok).toBe(true)
    expect(result.output).toMatch(
      /^Edited BP\/structures\/floor.mcstructure: 1 operation, 1 cell changed\./
    )
    expect(f.workspace.writeStructure).toHaveBeenCalledOnce()
    expect(f.toolkit.knownBlocks).toHaveBeenCalled()
    expect(result.images).toHaveLength(1)
  })

  it('creates a new structure only with create, and never overwrites with create', async () => {
    const missing = fixture({ exists: false })
    expect(
      (
        await executeIdeTool(missing.workspace, 'EditStructure', {
          path: 'BP/structures/new.mcstructure',
          operations: [{ op: 'set', at: [[0, 0, 0]], block: 'stone' }]
        })
      ).output
    ).toMatch(/Pass create/)
    const created = await executeIdeTool(missing.workspace, 'EditStructure', {
      path: 'BP/structures/new.mcstructure',
      create: { size: [2, 2, 2] },
      operations: [{ op: 'set', at: [[0, 0, 0]], block: 'stone' }],
      view: false
    })
    expect(created.ok).toBe(true)
    expect(created.output).toMatch(/^Created /)
    expect(missing.toolkit.create).toHaveBeenCalledWith([2, 2, 2], undefined)
    const existing = fixture()
    expect(
      (
        await executeIdeTool(existing.workspace, 'EditStructure', {
          path: 'BP/structures/floor.mcstructure',
          create: { size: [1, 1, 1] }
        })
      ).output
    ).toMatch(/already exists/)
  })

  it('writes nothing when an operation fails', async () => {
    const f = fixture()
    const result = await executeIdeTool(f.workspace, 'EditStructure', {
      path: 'BP/structures/floor.mcstructure',
      operations: [{ op: 'set', at: [[0, 0, 0]], block: 'bad' }]
    })
    expect(result.ok).toBe(false)
    expect(result.output).toMatch(/unknown block minecraft:bad\.\nNothing was written\./)
    expect(f.toolkit.write).not.toHaveBeenCalled()
    expect(f.workspace.writeStructure).not.toHaveBeenCalled()
  })

  it('validates create.fill identifiers even without operations', async () => {
    const f = fixture({ exists: false })
    const result = await executeIdeTool(f.workspace, 'EditStructure', {
      path: 'BP/structures/new.mcstructure',
      create: { size: [1, 1, 1], fill: 'minecraft:typo' },
      view: false
    })
    expect(result).toMatchObject({
      ok: false,
      output: expect.stringContaining('create.fill: unknown block minecraft:typo')
    })
    expect(f.toolkit.create).not.toHaveBeenCalled()
    expect(f.workspace.writeStructure).not.toHaveBeenCalled()
    expect(
      (
        await executeIdeTool(f.workspace, 'EditStructure', {
          path: 'BP/structures/new.mcstructure',
          create: { size: [1, 1, 1], fill: 'minecraft:stone' },
          view: false
        })
      ).ok
    ).toBe(true)
  })

  it('reports a successful save when the optional preview cannot render', async () => {
    const f = fixture()
    vi.mocked(f.toolkit.render).mockRejectedValue(new Error('Canvas2D is unavailable.'))
    const result = await executeIdeTool(f.workspace, 'EditStructure', {
      path: 'BP/structures/floor.mcstructure',
      operations: [{ op: 'set', at: [[0, 1, 0]], block: 'stone' }]
    })
    expect(result).toMatchObject({
      ok: true,
      output: expect.stringContaining('saved, but its preview could not be rendered')
    })
    expect(f.workspace.writeStructure).toHaveBeenCalledOnce()
    expect(result.images).toBeUndefined()
  })

  it('rejects malformed input before loading the toolkit', async () => {
    const f = fixture()
    for (const input of [
      { path: 'BP/structures/floor.mcstructure', operations: [{ op: 'explode', at: [0, 0, 0] }] },
      {
        path: 'BP/structures/floor.mcstructure',
        operations: [{ op: 'fill', from: [0, 0], to: [1, 1, 1], block: 'stone' }]
      },
      { path: 'BP/structures/floor.mcstructure', create: { size: [0, 1, 1] } }
    ])
      expect((await executeIdeTool(f.workspace, 'EditStructure', input)).ok).toBe(false)
    expect(
      (
        await executeIdeTool(f.workspace, 'ViewStructure', {
          path: 'BP/structures/floor.mcstructure',
          views: ['diagonal']
        })
      ).ok
    ).toBe(false)
    expect(f.workspace.visuals).not.toHaveBeenCalled()
  })

  it('refuses paths that are not structures', async () => {
    const f = fixture()
    expect(
      (await executeIdeTool(f.workspace, 'InspectStructure', { path: 'BP/structures/floor.json' }))
        .output
    ).toMatch(/\.mcstructure/)
  })
})
