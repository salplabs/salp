import type { EntityTextureMaterial } from './entityTextureMaterial'
import { rgba } from './fixtures/rgba'
import { MeshBasicMaterial } from '@salplabs/scene'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Model } from './model'
import { BedrockModelInstance } from './scene/bedrockModelInstance'
import type { IGeoSchema } from './schema/model'

class PreviewModel extends Model {
  protected override async loadTexture() {
    const pixels = new Uint8Array(64 * 64 * 4).fill(255)
    for (let y = 0; y < 64; y++) for (let x = 0; x < 16; x++) pixels[(y * 64 + x) * 4 + 3] = 128
    return rgba(64, 64, pixels)
  }
}
function fixture(): IGeoSchema {
  return {
    description: { texture_width: 64, texture_height: 64 },
    bones: [
      {
        name: 'root',
        pivot: [0, 1, 0],
        rotation: [0, 20, 0],
        cubes: Array.from({ length: 24 }, (_, index) => ({
          origin: [index, 0, 0],
          size: [1, 1, 1],
          uv: [index % 2 ? 40 : 0, 0]
        }))
      },
      {
        name: 'mesh',
        parent: 'root',
        poly_mesh: {
          positions: [
            [0, 0, 0],
            [0, 1, 0],
            [1, 0, 0]
          ],
          normals: [[0, 0, 1]],
          uvs: [
            [0, 0],
            [0, 1],
            [1, 0]
          ],
          polys: [
            [
              [0, 0, 0],
              [1, 0, 1],
              [2, 0, 2]
            ]
          ]
        }
      },
      {
        name: 'child',
        parent: 'root',
        pivot: [1, 1, 1],
        cubes: [
          {
            origin: [0, 3, 0],
            size: [2, 2, 2],
            uv: { north: { uv: [40, 0], material_instance: 'detail' }, south: { uv: [0, 0] } }
          }
        ]
      }
    ]
  }
}
function snapshot(model: PreviewModel) {
  const runtime = (model as unknown as { runtime: BedrockModelInstance }).runtime
  return {
    buffers: ['positions', 'normals', 'uvs', 'indices', 'boneIndices'].map(name =>
      Array.from(runtime.data[name as 'positions'])
    ),
    meshes: runtime.renderMeshes.map(mesh => ({
      name: mesh.name,
      indices: Array.from(mesh.geometry.index!.array),
      groups: mesh.geometry.groups.map(group => ({ ...group })),
      uv: Array.from(mesh.geometry.getAttribute('uv').array)
    })),
    ranges: runtime.drawRanges.map(range => ({
      key: range.key,
      start: range.start,
      count: range.count,
      alpha: (range.material as MeshBasicMaterial).userData.entityBlendMode
    }))
  }
}
async function expectFresh(model: PreviewModel, source: IGeoSchema) {
  const fresh = new PreviewModel(structuredClone(source), 'memory.png')
  await fresh.create()
  expect(snapshot(model)).toEqual(snapshot(fresh))
  fresh.dispose()
}

describe('preview material dirty projections', () => {
  it('keeps compiler indices intact when a UV edit first exposes translucent pixels', async () => {
    const source = fixture()
    source.bones = source.bones!.slice(0, 1)
    const bone = source.bones[0]!
    bone.cubes = bone.cubes!.slice(0, 2)
    bone.cubes[0]!.uv = [40, 40]
    const model = new PreviewModel(source, 'memory.png')
    await model.create()
    const original = model.getCompiledGeometry()!.indices
    const saved = original.slice()
    const mesh = model.getRenderMeshes()[0]!
    expect(mesh.geometry.index!.array).toBe(original)
    bone.cubes[0]!.uv = [0, 0]
    model.updateGeometry(source, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])
    expect(mesh.geometry.index!.array).not.toBe(original)
    expect(original).toEqual(saved)
    await expectFresh(model, source)
    model.dispose()
  })

  it('checks the displayed material before painting a direction-specific face', async () => {
    const model = new PreviewModel(
      {
        bones: [
          {
            name: 'root',
            cubes: [
              {
                size: [1, 1, 1],
                uv: { north: { uv: [0, 0] }, south: { uv: [0, 0], material_instance: 'detail' } }
              }
            ]
          }
        ]
      },
      'base.png',
      {
        textures: {
          default: 'base.png',
          north: 'north.png',
          south: 'south.png',
          detail: 'base.png'
        }
      }
    )
    await model.create()
    try {
      const hits = [model.pickFace(0)!, model.pickFace(1)!]
      const north = hits.find(hit => hit.face === 'north')!
      const south = hits.find(hit => hit.face === 'south')!
      expect(model.instanceHasOwnTexture(north.materialInstance)).toBe(true)
      expect(model.instanceHasOwnTexture(south.materialInstance)).toBe(false)
    } finally {
      model.dispose()
    }
  })

  it('matches fresh rendering buffers and buckets across UV alpha transitions, local geometry and full fallbacks', async () => {
    const source = fixture()
    const model = new PreviewModel(source, 'memory.png')
    await model.create()
    for (const x of [41, 43, 0, 1, 45, 46]) {
      source.bones![0]!.cubes![0]!.uv = [x, 0]
      model.updateGeometry(source, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])
      await expectFresh(model, source)
    }
    source.bones![2]!.cubes![0]!.size = [3, 4, 5]
    source.bones![2]!.cubes![0]!.origin = [3, 3, 3]
    model.updateGeometry(source, [{ kind: 'cube-geometry', bone: 'child', cube: 0 }])
    await expectFresh(model, source)
    source.description!.texture_width = 128
    model.updateGeometry(source, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])
    await expectFresh(model, source)
    source.bones![0]!.cubes!.push({ origin: [50, 0, 0], size: [1, 1, 1], uv: [0, 0] })
    model.updateGeometry(source, [{ kind: 'topology' }])
    await expectFresh(model, source)
    source.bones![0]!.cubes![24]!.uv = [40, 0]
    model.updateGeometry(source, [
      { kind: 'cube-uv', bone: 'root', cube: 24 },
      { kind: 'cube-uv', bone: 'root', cube: 24 }
    ])
    await expectFresh(model, source)
    model.dispose()
  })

  it('invalidates retained element layout when faceless cubes move between bones', () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        { name: 'first', cubes: [{ uv: {} }, { uv: {} }] },
        { name: 'last', cubes: [{ uv: {} }, { uv: {} }] }
      ]
    }
    const instance = new BedrockModelInstance(source)
    source.bones![0]!.cubes = []
    expect(instance.updateGeometry(source, [{ kind: 'topology' }]).rebuilt).toBe(true)
    expect(() =>
      instance.updateGeometry(source, [{ kind: 'cube-uv', bone: 'last', cube: 0 }])
    ).not.toThrow()
    instance.dispose()
  })

  it('keeps first-face binding ownership in dirty and exhaustive refreshes', () => {
    const source = fixture()
    const first = new MeshBasicMaterial()
    const later = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, (_alias, face, geometry) => ({
      material: geometry.faces.element[face] === 0 ? first : later,
      key: 'shared'
    }))
    const materials = () => instance.drawRanges.map(range => range.material)
    expect(materials()).toEqual([first])
    instance.refreshMaterials([1])
    expect(materials()).toEqual([first])
    instance.refreshMaterials()
    expect(materials()).toEqual([first])
    instance.dispose()
    first.dispose()
    later.dispose()
  })

  it('resolves only dirty faces, re-sorting ranges when one moves, and keeps hidden faces in range', () => {
    const source = fixture()
    const cutout = new MeshBasicMaterial()
    const blend = new MeshBasicMaterial()
    let translucent = false
    let calls = 0
    const instance = new BedrockModelInstance(source, (_alias, face, geometry) => {
      calls++
      const firstCube = geometry.faces.element[face] === 0
      return {
        material: translucent && firstCube ? blend : cutout,
        key: 'same',
        alphaMode: translucent && firstCube ? 'blend' : 'cutout'
      }
    })
    calls = 0
    instance.refreshMaterials([0])
    // One call binds the cube's six faces, which share a material instance.
    expect(calls).toBe(1)
    translucent = true
    instance.refreshMaterials([0])
    expect(instance.drawRanges.map(range => range.material)).toEqual([cutout, blend])
    // Hiding writes the rig's state texture; hidden faces keep their range
    // and binding, so showing them again needs no repartition.
    const ranges = instance.drawRanges
    instance.setBoneVisible('root', false)
    expect(instance.drawRanges).toEqual(ranges)
    calls = 0
    instance.refreshMaterials([0])
    expect(calls).toBe(1)
    instance.setBoneVisible('root', true)
    expect(instance.drawRanges).toEqual(ranges)
    instance.dispose()
    cutout.dispose()
    blend.dispose()
  })

  it('binds block faces by instance, then direction, then the default', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 64, texture_height: 64 },
      bones: [
        {
          name: 'block',
          cubes: [
            {
              origin: [0, 0, 0],
              size: [16, 16, 16],
              uv: {
                north: { uv: [16, 0], uv_size: [16, 16] },
                south: { uv: [16, 0], uv_size: [16, 16], material_instance: 'glow' },
                up: { uv: [16, 0], uv_size: [16, 16] },
                down: { uv: [16, 0], uv_size: [16, 16] },
                east: { uv: [16, 0], uv_size: [16, 16] },
                west: { uv: [16, 0], uv_size: [16, 16] }
              }
            }
          ]
        }
      ]
    }
    const model = new PreviewModel(source, 'memory.png', {
      materials: { default: 'entity', north: 'entity_alphablend', glow: 'entity_emissive' }
    })
    await model.create()
    const runtime = (model as unknown as { runtime: BedrockModelInstance }).runtime
    const bound = runtime.drawRanges.map(range => [range.key.split('\0')[1], range.count / 6])
    expect(bound).toEqual([
      ['default', 4],
      ['glow', 1],
      ['north', 1]
    ])
    model.dispose()
  })

  const instanceMap = (model: Model, name: string) =>
    (
      model.getDrawRanges().find(range => range.key.split('\0')[1] === name)!
        .material as EntityTextureMaterial
    ).map as unknown as ReturnType<typeof rgba> & { name: string }

  it('restores a separate material after temporarily selecting its file as the base', async () => {
    const model = new PreviewModel(fixture(), 'memory.png', {
      textures: { default: 'memory.png', detail: 'detail.png' }
    })
    await model.create()
    const detail = instanceMap(model, 'detail')
    await model.setTexture('detail.png')
    await model.setTexture('memory.png')
    expect(instanceMap(model, 'detail')).toBe(detail)
    model.dispose()
  })

  it('discards an earlier texture decode after selecting a named material', async () => {
    const slow = Promise.withResolvers<ReturnType<typeof rgba>>()
    class AsyncModel extends Model {
      protected override async loadTexture(url: string) {
        if (url === 'slow.png') return slow.promise
        const texture = rgba(1, 1)
        Object.assign(texture, { name: url })
        return texture
      }
    }
    const model = new AsyncModel(fixture(), 'memory.png', { textures: { detail: 'detail.png' } })
    await model.create()
    const loading = model.setTexture('slow.png')
    await model.setTexture('detail.png')
    const stale = rgba(1, 1)
    const dispose = (stale.dispose = vi.fn())
    slow.resolve(stale)
    await loading
    expect(instanceMap(model, 'detail').name).toBe('detail.png')
    expect(dispose).toHaveBeenCalledOnce()
    model.dispose()
  })

  it('finishes a requested texture switch while the previous image is being painted', async () => {
    const model = new PreviewModel(fixture(), 'memory.png', {
      textures: { detail: 'detail.png' }
    })
    await model.create()
    const image = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) } as ImageData
    model.setTextureImage(image)
    const loading = model.setTexture('detail.png')
    model.setTextureImage(image)
    await loading
    expect(model.instanceHasOwnTexture('detail')).toBe(false)
    expect(instanceMap(model, 'default').image.data.buffer).not.toBe(image.data.buffer)
    model.dispose()
  })

  it('paints an instance naming the base texture without replacing independent textures', async () => {
    const model = new PreviewModel(fixture(), 'memory.png', {
      textures: { default: 'memory.png', detail: 'detail.png' }
    })
    await model.create()
    const detail = instanceMap(model, 'detail')
    expect(model.instanceHasOwnTexture('default')).toBe(false)
    const image = {
      width: 64,
      height: 64,
      data: new Uint8ClampedArray(64 * 64 * 4).fill(255)
    } as ImageData
    model.setTextureImage(image)
    expect(instanceMap(model, 'default').image.data.buffer).toBe(image.data.buffer)
    expect(instanceMap(model, 'detail')).toBe(detail)
    model.dispose()
  })

  it.each([
    [17, 0, 15, 0],
    [-2, 0, 0, 0],
    [0, 17, 0, 15],
    [0, -2, 0, 0]
  ])('samples edge alpha for UVs outside the texture at %i,%i', async (u, v, x, y) => {
    const model = new PreviewModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            cubes: [{ size: [1, 1, 1], uv: { north: { uv: [u, v], uv_size: [1, 1] } } }]
          }
        ]
      },
      'memory.png'
    )
    await model.create()
    const image = {
      width: 16,
      height: 16,
      data: new Uint8ClampedArray(16 * 16 * 4).fill(255)
    } as ImageData
    image.data[(y * 16 + x) * 4 + 3] = 128
    model.setTextureImage(image)
    expect((model.getDrawRanges()[0]!.material as MeshBasicMaterial).userData.entityBlendMode).toBe(
      'blend'
    )
    model.dispose()
  })

  it('reclassifies translucency when painted pixels change in place', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 4, texture_height: 4 },
      bones: [{ name: 'b', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
    }
    const model = new PreviewModel(source, 'memory.png')
    await model.create()
    const image = {
      width: 4,
      height: 4,
      data: new Uint8ClampedArray(4 * 4 * 4).fill(255)
    } as unknown as ImageData
    const runtime = () => (model as unknown as { runtime: BedrockModelInstance }).runtime
    const modes = () =>
      runtime().drawRanges.map(
        range => (range.material as MeshBasicMaterial).userData.entityBlendMode
      )
    model.setTextureImage(image)
    expect(modes()).toEqual(['cutout'])
    for (let at = 3; at < image.data.length; at += 4) image.data[at] = 128
    model.setTextureImage(image)
    expect(modes()).toEqual(['blend'])
    model.dispose()
  })

  it('rebinds only the cubes a dab turns translucent or opaque', async () => {
    const cube = (u: number) => ({
      origin: [u, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [u, 0] as [number, number]
    })
    const source: IGeoSchema = {
      description: { texture_width: 8, texture_height: 2 },
      bones: [{ name: 'b', cubes: [cube(0), cube(4)] }]
    }
    const model = new PreviewModel(source, 'memory.png')
    await model.create()
    const image = {
      width: 8,
      height: 2,
      data: new Uint8ClampedArray(8 * 2 * 4).fill(255)
    } as unknown as ImageData
    const runtime = (model as unknown as { runtime: BedrockModelInstance }).runtime
    const ranges = () =>
      runtime.drawRanges.map(range => [
        (range.material as MeshBasicMaterial).userData.entityBlendMode,
        range.count / 36
      ])
    model.setTextureImage(image)
    const refresh = vi.spyOn(runtime, 'refreshMaterials')
    // Replacing a cutout image with another cannot change any alpha bucket.
    model.setTextureImage({ ...image, data: image.data.slice() } as ImageData)
    model.setTextureImage(image)
    expect(refresh).not.toHaveBeenCalled()
    const dab = (x: number, y: number, channel: number, value: number) => {
      image.data[(y * 8 + x) * 4 + channel] = value
      model.setTextureImage(image)
    }
    // A colour, or an alpha that stays outside the translucent band, rebinds nothing.
    dab(5, 1, 0, 40)
    dab(5, 1, 3, 252)
    expect(refresh).not.toHaveBeenCalled()
    dab(5, 1, 3, 128)
    expect(refresh).toHaveBeenLastCalledWith([1])
    expect(ranges()).toEqual([
      ['cutout', 1],
      ['blend', 1]
    ])
    // Another translucent texel of the same cube changes no binding.
    dab(6, 1, 3, 90)
    dab(5, 1, 3, 255)
    expect(refresh).toHaveBeenCalledTimes(1)
    dab(1, 1, 3, 1)
    expect(refresh).toHaveBeenLastCalledWith([0])
    expect(ranges()).toEqual([['blend', 2]])
    dab(6, 1, 3, 0)
    expect(refresh).toHaveBeenLastCalledWith([1])
    expect(ranges()).toEqual([
      ['cutout', 1],
      ['blend', 1]
    ])
    model.dispose()
  })
})
