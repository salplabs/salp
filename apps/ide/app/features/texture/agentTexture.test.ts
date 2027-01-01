import { colorHistogram, parsePalette, rgbaHex } from './agentTextureColors'
import { describe, expect, it, vi } from 'vite-plus/test'
import { makeImageData } from '@salplabs/asset-source/imageData'
import { parseGeometryDocument } from '@salplabs/editor-model'
import type { TextureOperation } from '~/workbench/agent/tools/textureToolkit'
import {
  describeLayout,
  type AgentTextureHost,
  type PreviewScene
} from '~/workbench/agent/tools/textureTools'
import {
  executeIdeTool,
  scopeAgentWorkspace,
  type AgentWorkspace
} from '~/workbench/agent/tools/tools'
import {
  applyOperations,
  geometryFaces,
  resolveFaces,
  textureAgentToolkit
} from './agentTextureToolkit'

const GEOMETRY = {
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test.critter', texture_width: 32, texture_height: 16 },
      bones: [
        { name: 'body', cubes: [{ origin: [0, 0, 0], size: [4, 3, 2], uv: [0, 0] }] },
        {
          name: 'wing',
          mirror: true,
          cubes: [{ origin: [0, 3, 0], size: [2, 1, 2], uv: [16, 0] }]
        },
        {
          name: 'eye',
          cubes: [
            { origin: [0, 0, 0], size: [1, 1, 1], uv: { north: { uv: [24, 8], uv_size: [2, 2] } } }
          ]
        }
      ]
    }
  ]
}

function geometry() {
  return parseGeometryDocument(GEOMETRY)!.geometries[0]!
}

function pixel(image: ImageData, x: number, y: number): string {
  const offset = (y * image.width + x) * 4
  return rgbaHex([...image.data.slice(offset, offset + 4)])
}

function blank(width: number, height: number) {
  return makeImageData(width, height)
}

function run(
  operations: TextureOperation[],
  options: {
    image?: ImageData
    palette?: Record<string, string>
    strict?: boolean
    faces?: boolean
  } = {}
) {
  const palette = parsePalette(options.palette ?? {})
  if (typeof palette === 'string') throw new Error(palette)
  return applyOperations({
    image: options.image ?? blank(32, 16),
    operations,
    palette,
    strict: options.strict ?? false,
    faces: options.faces === false ? null : geometryFaces(geometry())
  })
}

describe('UV layout', () => {
  it("matches the renderer's box-UV mapping, including mirrored bones and per-face UVs", () => {
    const faces = geometryFaces(geometry())
    const body = Object.fromEntries(
      faces.filter(face => face.bone === 'body').map(face => [face.face, face])
    )
    // Box UV for size [4, 3, 2] at [0, 0]: depth 2, width 4, height 3.
    expect(body.north).toMatchObject({ x: 2, y: 2, w: 4, h: 3, flipX: false, flipY: false })
    expect(body.east).toMatchObject({ x: 0, y: 2, w: 2, h: 3 })
    expect(body.south).toMatchObject({ x: 8, y: 2, w: 4, h: 3 })
    expect(body.up).toMatchObject({ x: 2, y: 0, w: 4, h: 2, flipX: true, flipY: true })
    const wing = faces.filter(face => face.bone === 'wing')
    expect(wing.find(face => face.face === 'north')).toMatchObject({ x: 18, flipX: true })
    expect(faces.filter(face => face.bone === 'eye')).toEqual([
      { bone: 'eye', cube: 0, face: 'north', x: 24, y: 8, w: 2, h: 2, flipX: false, flipY: false }
    ])
    expect(
      geometryFaces(geometry(), 2).find(face => face.bone === 'body' && face.face === 'north')
    ).toMatchObject({ x: 4, y: 4, w: 8, h: 6 })
    expect(describeLayout(faces, textureAgentToolkit.parseGeometries(GEOMETRY)[0]!)).toContain(
      'body: north 2,2 4×3'
    )
  })

  it('resolves face targets in short and object form with helpful errors', () => {
    const faces = geometryFaces(geometry())
    expect(resolveFaces(faces, 'body/north')).toHaveLength(1)
    expect(resolveFaces(faces, 'body')).toHaveLength(6)
    expect(resolveFaces(faces, { bone: 'eye', face: 'north' })).toHaveLength(1)
    expect(resolveFaces(faces, 'tail/north')).toBe('No bone "tail". Bones: body, wing, eye.')
    expect(resolveFaces(faces, 'body/front')).toContain('Unknown face')
    expect(resolveFaces(faces, 'eye/up')).toContain('has no up face')
  })
})

describe('texture operations', () => {
  it('paints a face in face-local coordinates and clips to it', () => {
    const outcome = run(
      [
        { op: 'fill', face: 'body/north', color: 'fur' },
        { op: 'rect', face: 'body/north', x: 1, y: 1, w: 9, h: 1, color: 'eye' }
      ],
      { palette: { fur: '#c98a54', eye: '#111111' } }
    )
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(pixel(outcome.image, 2, 2)).toBe('#c98a54')
    expect(pixel(outcome.image, 3, 3)).toBe('#111111')
    // The rectangle ran past the face but stopped at its edge.
    expect(pixel(outcome.image, 5, 3)).toBe('#111111')
    expect(pixel(outcome.image, 6, 3)).toBe('#00000000')
    expect(outcome.changed).toBe(12)
  })

  it('draws lines, pixels and stamped sprites', () => {
    const outcome = run(
      [
        { op: 'line', from: [0, 0], to: [3, 0], color: '#ff0000' },
        {
          op: 'pixels',
          points: [
            [0, 5],
            [1, 5]
          ],
          color: '#00ff00'
        },
        { op: 'stamp', x: 10, y: 10, rows: ['ab', '.a'], key: { a: '#0000ff', b: '#ffffff' } }
      ],
      { faces: false }
    )
    if (typeof outcome === 'string') throw new Error(outcome)
    expect([0, 1, 2, 3].map(x => pixel(outcome.image, x, 0))).toEqual(Array(4).fill('#ff0000'))
    expect(pixel(outcome.image, 1, 5)).toBe('#00ff00')
    expect([
      pixel(outcome.image, 10, 10),
      pixel(outcome.image, 11, 10),
      pixel(outcome.image, 10, 11),
      pixel(outcome.image, 11, 11)
    ]).toEqual(['#0000ff', '#ffffff', '#00000000', '#0000ff'])
  })

  it('flood fills within a face, replaces colors and selects by color', () => {
    const outcome = run([
      { op: 'flood_fill', face: 'body/north', x: 0, y: 0, color: '#123456' },
      { op: 'replace_color', from: '#123456', to: '#654321' },
      { op: 'select', color: '#654321' },
      { op: 'fill', color: '#abcdef' },
      { op: 'select', all: true },
      { op: 'pixels', points: [[0, 0]], color: '#000000' }
    ])
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(pixel(outcome.image, 2, 2)).toBe('#abcdef')
    expect(pixel(outcome.image, 1, 2)).toBe('#00000000')
    expect(pixel(outcome.image, 0, 0)).toBe('#000000')
    expect(colorHistogram(outcome.image)[0]).toEqual({ hex: '#abcdef', count: 12 })
  })

  it.each([
    { op: 'clear', face: 'eye/north' },
    { op: 'copy', from: 'eye/north', to: 'body/north' }
  ] as const)(
    'does not erase painted texels when $op uses a face that rounds to zero pixels',
    operation => {
      const model = geometry()
      model.bones[2]!.cubes[0]!.uv = { north: { uv: [4, 3], uv_size: [0.25, 2] } }
      const image = blank(16, 16)
      image.data.fill(255)
      const result = applyOperations({
        image,
        operations: [operation],
        palette: new Map(),
        strict: false,
        faces: geometryFaces(model)
      })
      expect(result).toMatchObject({ changed: 0 })
    }
  )

  it('mirrors missing source pixels as transparent instead of reading the next row', () => {
    const outcome = run(
      [
        { op: 'fill', color: '#123456' },
        { op: 'mirror', axis: 'horizontal', region: { x: 12, y: 0, w: 8, h: 1 } }
      ],
      { image: blank(16, 2) }
    )
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(pixel(outcome.image, 12, 0)).toBe('#00000000')
    expect(pixel(outcome.image, 3, 1)).toBe('#123456')
  })

  it('bounds region work by the image, including source snapshots', () => {
    const image = blank(2, 2)
    let reads = 0
    vi.stubGlobal(
      'ImageData',
      class {
        constructor(
          readonly data: Uint8ClampedArray,
          readonly width: number,
          readonly height: number
        ) {
          Object.defineProperty(this, 'width', {
            get() {
              if (++reads > 500) throw new Error('Visited pixels outside the image')
              return width
            }
          })
        }
      }
    )
    try {
      const region = { x: 0, y: 0, w: 512, h: 512 }
      const result = run(
        [
          { op: 'fill', region, color: '#123456' },
          { op: 'clear', region },
          { op: 'replace_color', from: '#00000000', to: '#abcdef', region },
          { op: 'copy', from: region, to: [1, 0] },
          { op: 'mirror', region, axis: 'vertical' }
        ],
        { image, faces: false }
      )
      if (typeof result === 'string') throw new Error(result)
      expect(result.changed).toBe(4)
      expect(pixel(result.image, 0, 0)).toBe('#00000000')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('mirrors for symmetry and copies one face onto another', () => {
    const outcome = run([
      { op: 'pixels', face: 'body/north', points: [[0, 0]], color: '#ff00ff' },
      { op: 'mirror', face: 'body/north', axis: 'horizontal', mode: 'symmetry' },
      { op: 'copy', from: 'body/north', to: 'body/south', flip: 'horizontal' }
    ])
    if (typeof outcome === 'string') throw new Error(outcome)
    expect(pixel(outcome.image, 2, 2)).toBe('#ff00ff')
    expect(pixel(outcome.image, 5, 2)).toBe('#ff00ff')
    expect(pixel(outcome.image, 8, 2)).toBe('#ff00ff')
    expect(pixel(outcome.image, 11, 2)).toBe('#ff00ff')
  })

  it('enforces a strict palette and names the failing operation', () => {
    expect(
      run([{ op: 'fill', color: '#ff0000' }], { palette: { fur: '#c98a54' }, strict: true })
    ).toBe('Operation 1 (fill): #ff0000 is not in the palette. Use one of: fur.')
    expect(
      run(
        [
          { op: 'fill', color: 'fur' },
          { op: 'spray', color: 'fur' } as unknown as TextureOperation
        ],
        { palette: { fur: '#c98a54' } }
      )
    ).toContain('Operation 2: operation does not match an allowed input variant.')
    expect(run([{ op: 'fill', face: 'body/north', color: '#ffffff' }], { faces: false })).toContain(
      'need a geometry'
    )
  })
})

/** Images "encoded" as JSON so the tools can be exercised without a canvas. */
function memoryHost(scenes: PreviewScene[]): AgentTextureHost {
  return {
    toolkit: textureAgentToolkit,
    async decode(_path, bytes) {
      const { width, height, data } = JSON.parse(new TextDecoder().decode(bytes)) as {
        width: number
        height: number
        data: number[]
      }
      return makeImageData(width, height, new Uint8ClampedArray(data))
    },
    async encode(_path, image) {
      return new TextEncoder().encode(
        JSON.stringify({ width: image.width, height: image.height, data: [...image.data] })
      )
    },
    async render(scene) {
      scenes.push(scene)
      return 'iVBORw0KGgo='
    }
  }
}

function workspaceWith(
  files: Record<string, string>,
  bytes: Record<string, Uint8Array>,
  scenes: PreviewScene[]
): AgentWorkspace {
  return {
    readText: async path => files[path] ?? null,
    listDirectory: async () => [],
    listFiles: async () => [...Object.keys(files), ...Object.keys(bytes)],
    async search(query) {
      return Object.entries(files).flatMap(([path, text]) =>
        text.includes(query.pattern.replace(/\\/g, ''))
          ? [{ path, line: 1, column: 1, preview: '' }]
          : []
      )
    },
    readBytes: async path => bytes[path] ?? null,
    async writeBytes(path, data) {
      if (bytes[path]) throw new Error('exists')
      bytes[path] = data
    },
    async writeImage(path, data) {
      bytes[path] = data
    },
    writeText: async (path, contents) => {
      files[path] = contents
    },
    remove: async () => {},
    diagnostics: async () => [],
    build: async () => '',
    gitStatus: async () => '',
    gitDiff: async () => '',
    textures: async () => memoryHost(scenes)
  }
}

describe('texture tools', () => {
  const model = 'RP/models/entity/critter.geo.json'

  it('controls previews, reports crop origins and returns exact bounded palette rows', async () => {
    const scenes: PreviewScene[] = [],
      bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({}, bytes, scenes),
      path = 'RP/a.png'
    await executeIdeTool(workspace, 'EditTexture', {
      path,
      create: { width: 16, height: 16 },
      preview: 'none',
      operations: [{ op: 'fill', color: '#ffffff' }]
    })
    expect(scenes).toHaveLength(0)
    const edited = await executeIdeTool(workspace, 'EditTexture', {
      path,
      operations: [{ op: 'pixels', points: [[3, 4]], color: '#000000' }]
    })
    expect(scenes).toHaveLength(1)
    expect(scenes[0]!.tiles[0]!.image.width).toBe(1)
    expect(edited.output).toContain('Preview region: {"x":3,"y":4,"w":1,"h":1}')
    const grid = await executeIdeTool(workspace, 'ViewTexture', {
      path,
      detail: 'grid',
      region: { x: 2, y: 4, w: 2, h: 1 }
    })
    expect(grid.images).toBeUndefined()
    expect(grid.output).toContain('c0=#ffffff c1=#000000\nc0 c1')
    expect(scenes).toHaveLength(1)
    const previous = bytes[path]
    expect(
      (
        await executeIdeTool(workspace, 'EditTexture', {
          path,
          preview: 'region',
          preview_region: { x: 15, y: 0, w: 2, h: 1 },
          operations: [{ op: 'fill', color: '#ff0000' }]
        })
      ).ok
    ).toBe(false)
    expect(bytes[path]).toBe(previous)
    await executeIdeTool(workspace, 'EditTexture', {
      path,
      preview: 'full',
      operations: [{ op: 'fill', color: '#ff0000' }]
    })
    expect(scenes.at(-1)!.tiles[0]!.image.width).toBe(16)
  })

  it('does not replay writes for no-ops or report a preview failure as a failed save', async () => {
    const scenes: PreviewScene[] = [],
      bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({}, bytes, scenes),
      path = 'RP/a.png'
    await executeIdeTool(workspace, 'EditTexture', {
      path,
      create: { width: 2, height: 2 },
      preview: 'none',
      operations: [{ op: 'fill', color: '#ffffff' }]
    })
    const previous = bytes[path]
    expect(
      (
        await executeIdeTool(workspace, 'EditTexture', {
          path,
          operations: [{ op: 'fill', color: '#ffffff' }]
        })
      ).output
    ).toContain('nothing was written')
    expect(bytes[path]).toBe(previous)
    const host = memoryHost(scenes)
    host.render = async () => {
      throw new Error('No canvas')
    }
    workspace.textures = async () => host
    const result = await executeIdeTool(workspace, 'EditTexture', {
      path,
      operations: [{ op: 'fill', color: '#ff0000' }]
    })
    expect(result).toMatchObject({
      ok: true,
      data: { changedPaths: [path], checks: [{ kind: 'preview', state: 'unavailable' }] }
    })
    expect(bytes[path]).not.toBe(previous)
  })

  it('finds an exact geometry after a longer identifier in an earlier file', async () => {
    const source = JSON.stringify(GEOMETRY)
    const workspace = workspaceWith(
      {
        'RP/models/entity/a.geo.json': source.replace(
          'geometry.test.critter',
          'geometry.test.critter2'
        ),
        [model]: source
      },
      {},
      []
    )
    const result = await executeIdeTool(workspace, 'TextureLayout', {
      geometry: 'geometry.test.critter'
    })
    expect(result.output).toContain(`geometry.test.critter (${model})`)
    expect(result.ok).toBe(true)
  })

  it('reports the created model texture even if its preview fails', async () => {
    const bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({ [model]: JSON.stringify(GEOMETRY) }, bytes, [])
    const host = memoryHost([])
    host.render = async () => {
      throw new Error('No canvas')
    }
    workspace.textures = async () => host
    const path = 'RP/textures/entity/critter.png'
    const result = await executeIdeTool(workspace, 'CreateModelTexture', { geometry: model, path })
    expect(bytes[path]?.length).toBeGreaterThan(0)
    expect(result).toMatchObject({
      ok: true,
      data: { changedPaths: [path], checks: [{ kind: 'preview', state: 'unavailable' }] }
    })
    expect(result.output).toContain('No canvas')
  })

  it('creates a model texture sized from the geometry and returns a labeled preview', async () => {
    const scenes: PreviewScene[] = []
    const bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({ [model]: JSON.stringify(GEOMETRY) }, bytes, scenes)
    const result = await executeIdeTool(workspace, 'CreateModelTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: 'geometry.test.critter',
      resolution: 2
    })
    expect(result.ok).toBe(true)
    expect(result.output).toContain(
      'Created RP/textures/entity/critter.png (64×32) for geometry.test.critter'
    )
    expect(result.images).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }])
    expect(scenes[0]!.overlays!.some(overlay => overlay.label === 'body/N')).toBe(true)
    const again = await executeIdeTool(workspace, 'CreateModelTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: model
    })
    expect(again).toMatchObject({ ok: false, output: expect.stringContaining('already exists') })
  })

  it('edits an existing texture with face targets and returns the result', async () => {
    const scenes: PreviewScene[] = []
    const bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({ [model]: JSON.stringify(GEOMETRY) }, bytes, scenes)
    await executeIdeTool(workspace, 'CreateModelTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: model
    })
    const result = await executeIdeTool(workspace, 'EditTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: model,
      palette: { eye: '#000000' },
      operations: [{ op: 'pixels', face: 'eye/north', points: [[0, 0]], color: 'eye' }]
    })
    expect(result.ok).toBe(true)
    expect(result.output).toMatch(
      /^Edited RP\/textures\/entity\/critter\.png: 1 operation, 1 pixel changed\./
    )
    expect(result.images).toHaveLength(1)
    const decoded = await (await workspace.textures!())!.decode(
      'x.png',
      bytes['RP/textures/entity/critter.png']!
    )
    expect(pixel(decoded, 24, 8)).toBe('#000000')
  })

  it('needs create for a new plain texture and writes nothing on an invalid batch', async () => {
    const bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({}, bytes, [])
    expect(
      await executeIdeTool(workspace, 'EditTexture', {
        path: 'RP/textures/blocks/lamp.png',
        operations: [{ op: 'fill', color: '#ffffff' }]
      })
    ).toMatchObject({ ok: false, output: expect.stringContaining('create: { width, height }') })
    expect(
      await executeIdeTool(workspace, 'EditTexture', {
        path: 'RP/textures/blocks/lamp.png',
        create: { width: 16, height: 16 },
        operations: [{ op: 'nope' }]
      })
    ).toMatchObject({ ok: false, output: expect.stringContaining('Nothing was read or written.') })
    expect(bytes).toEqual({})
    const created = await executeIdeTool(workspace, 'EditTexture', {
      path: 'RP/textures/blocks/lamp.png',
      create: { width: 16, height: 16 },
      operations: [{ op: 'fill', color: '#ffcc00' }]
    })
    expect(created.output).toContain(
      'Created RP/textures/blocks/lamp.png: 1 operation, 256 pixels changed.'
    )
  })

  it('views textures with UV faces and builds a reference sheet of project textures', async () => {
    const scenes: PreviewScene[] = []
    const bytes: Record<string, Uint8Array> = {}
    const workspace = workspaceWith({ [model]: JSON.stringify(GEOMETRY) }, bytes, scenes)
    await executeIdeTool(workspace, 'CreateModelTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: model
    })
    scenes.length = 0
    const view = await executeIdeTool(workspace, 'ViewTexture', {
      path: 'RP/textures/entity/critter.png',
      geometry: model,
      grid: true
    })
    expect(view.output).toContain('RP/textures/entity/critter.png: 32×16')
    expect(view.output).toContain('UV faces:\nbody: north 2,2 4×3')
    expect(scenes[0]).toMatchObject({ grid: true, scale: 24 })
    const references = await executeIdeTool(workspace, 'TextureReferences', {})
    expect(references.output).toContain('1. RP/textures/entity/critter.png — 32×16')
    expect(scenes.at(-1)!.cell).toBe(96)
    const layout = await executeIdeTool(workspace, 'TextureLayout', {
      geometry: model,
      texture: 'RP/textures/entity/critter.png'
    })
    expect(layout.output).toContain(
      'geometry.test.critter (RP/models/entity/critter.geo.json): texture 32×16, shown on RP/textures/entity/critter.png'
    )
  })
})

it('does not load a toolkit for unrelated tools or publish after a cancelled provider load', async () => {
  const files = { 'BP/test.json': '{}' }
  const bytes: Record<string, Uint8Array> = {}
  const workspace = workspaceWith(files, bytes, [])
  let resolve!: (host: AgentTextureHost) => void
  workspace.textures = vi.fn(
    () =>
      new Promise<AgentTextureHost>(finish => {
        resolve = finish
      })
  )
  let current = true
  const scoped = scopeAgentWorkspace(workspace, () => current)
  const read = await executeIdeTool(scoped, 'Read', { path: 'BP/test.json' })
  expect(read.ok).toBe(true)
  expect(workspace.textures).not.toHaveBeenCalled()
  const pending = executeIdeTool(scoped, 'EditTexture', {
    path: 'RP/textures/new.png',
    create: { width: 4, height: 4 },
    operations: [{ op: 'fill', color: '#ff0000' }]
  })
  await vi.waitFor(() => expect(workspace.textures).toHaveBeenCalledOnce())
  current = false
  resolve(memoryHost([]))
  expect(await pending).toMatchObject({
    ok: false,
    output: expect.stringContaining('project changed')
  })
  expect(bytes).toEqual({})
})

it('counts distinct changed pixels across overlapping fills on a restricted atlas', () => {
  const image = blank(64, 64)
  image.data.set([1, 0, 0, 255], 4)
  const result = run(
    [
      { op: 'select', region: { x: 0, y: 0, w: 4, h: 1 } },
      { op: 'flood_fill', x: 0, y: 0, color: '#ff0000' },
      { op: 'flood_fill', x: 0, y: 0, color: '#010000', tolerance: 255 },
      { op: 'flood_fill', x: 0, y: 0, color: '#010000' }
    ],
    { image }
  )
  if (typeof result === 'string') throw new Error(result)
  expect(result.changed).toBe(3)
  expect(pixel(result.image, 3, 0)).toBe('#010000')
  expect(pixel(result.image, 4, 0)).toBe('#00000000')
  expect(pixel(image, 0, 0)).toBe('#00000000')
})
