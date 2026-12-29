import { MeshBasicMaterial, Raycaster, Vector3 } from '@salpland/scene'
import { describe, expect, it } from 'vite-plus/test'
import type { IGeoSchema, ICubeSchema } from '../Schema/Model'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import { BedrockModelInstance, type GeometryChange } from './BedrockModelInstance'
import { RigidMesh } from './rig'

function fixture(): IGeoSchema {
  const cubes: ICubeSchema[] = Array.from({ length: 40 }, (_, index) => ({
    origin: [index + 10, 10, 10],
    size: [1.25, 2.5, 0.75],
    uv: [index, 0]
  }))
  return {
    description: { identifier: 'geometry.local', texture_width: 64, texture_height: 64 },
    bones: [
      {
        name: 'hand',
        parent: 'arm',
        pivot: [3, 4, 5],
        rotation: [12, -23, 34],
        mirror: true,
        inflate: 0.2,
        cubes
      },
      {
        name: 'body',
        pivot: [1, 2, 3],
        rotation: [-4, 5, 6],
        locators: { marker: [2, 3, 4] },
        cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: {} }],
        poly_mesh: {
          positions: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, 0]
          ],
          normals: [[0, 0, 1]],
          uvs: [
            [0, 0],
            [1, 0],
            [0, 1]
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
        name: 'arm',
        parent: 'body',
        pivot: [-1, 2, 0],
        bind_pose_rotation: [3, 5, 7],
        cubes: [{ origin: [40, 40, 40], size: [1, 1, 1], uv: [0, 0] }]
      }
    ]
  }
}
function setup(source = fixture()) {
  const material = new MeshBasicMaterial()
  const instance = new BedrockModelInstance(source, () => ({ material, key: 'shared' }))
  return {
    source,
    instance,
    close: () => {
      instance.dispose()
      material.dispose()
    }
  }
}
const change = (cube = 0): GeometryChange => ({ kind: 'cube-geometry', bone: 'hand', cube })

describe('sparse geometry updates', () => {
  it('clears only touched words after a batch and skips duplicate tracking on single edits', () => {
    const { source, instance, close } = setup()
    try {
      const bounds = instance.data.bounds
      instance.updateGeometry(source, [change(1)])
      expect(instance['dirtyMarks']).toBeUndefined()
      expect(instance.data.bounds).toBe(bounds)
      for (let i = 0; i < 3; i++) {
        const changes = [change(31), change(32), change(0), change(31), change(0)]
        const result = instance.updateGeometry(source, changes)
        expect(result.materialElements).toEqual([31, 32, 0])
      }
      expect(instance['dirtyMarks']).toEqual(new Uint32Array(2))
      expect(instance.data).toEqual(compileBedrockGeometry(source))
    } finally {
      close()
    }
  })

  it('matches every canonical buffer, metadata, and exact bound after repeated local edits', () => {
    const { source, instance, close } = setup()
    const compiled = instance.data
    const mesh = instance.renderMeshes[0]!
    const attributes = { ...mesh.geometry.attributes }
    const indices = compiled.indices
    const bone = instance.boneMap.get('hand')!
    bone.rotation.y += 0.2
    const pose = bone.quaternion.clone()
    for (let edit = 0; edit < 24; edit++) {
      const index = edit % 4
      const cube = source.bones![0]!.cubes![index]!
      cube.origin = [10 - edit, 7.5, -2.25]
      cube.size = [edit % 3 === 0 ? -2.5 : 1.25, edit % 2 ? 0 : 3.75, 2]
      cube.rotation = [edit * 3, -edit * 2, 17]
      cube.pivot = edit % 2 ? [3, -2, 1] : undefined
      cube.inflate = edit % 3 ? -0.2 : 0.6
      cube.mirror = edit % 2 === 0
      const result = instance.updateGeometry(source, [change(index), change(index)])
      expect(result).toEqual({ rebuilt: false, materialElements: [index] })
      expect(instance.data).toBe(compiled)
      expect(instance.data).toEqual(compileBedrockGeometry(source))
      expect(mesh.geometry.getAttribute('position').array).toEqual(instance.data.positions)
      expect(mesh.geometry.getAttribute('normal').array).toEqual(instance.data.normals)
      expect(instance.data.indices).toBe(indices)
      expect(mesh.geometry.attributes).toEqual(attributes)
      for (const [name, attribute] of Object.entries(attributes))
        expect(mesh.geometry.getAttribute(name)).toBe(attribute)
      expect(bone.quaternion.toArray()).toEqual(pose.toArray())
      expect(instance.pick({ object: mesh, faceIndex: 0 } as never)).toMatchObject({
        bone: 'hand',
        cube: 0,
        face: 'west'
      })
    }
    close()
  })
  it('ray picks a locally edited cube at its new bounds, not its old ones', () => {
    const cubes: ICubeSchema[] = Array.from({ length: 40 }, (_, index) => ({
      origin: [index * 4, 0, 0],
      size: [2, 2, 2],
      uv: [0, 0]
    }))
    const source: IGeoSchema = {
      description: { identifier: 'geometry.pick', texture_width: 64, texture_height: 64 },
      bones: [{ name: 'hand', pivot: [0, 0, 0], cubes }]
    }
    const { instance, close } = setup(source)
    instance.root.updateMatrixWorld(true)
    const mesh = instance.root.children.find(child => child instanceof RigidMesh) as RigidMesh
    const center = (element: number) => {
      const b = instance.data.elements.bounds
      return new Vector3(
        (b[element * 6]! + b[element * 6 + 3]!) / 2,
        (b[element * 6 + 1]! + b[element * 6 + 4]!) / 2,
        50
      )
    }
    const pickedCube = (origin: Vector3) => {
      const hit = new Raycaster(origin, new Vector3(0, 0, -1)).intersectObjects([mesh], false)[0]
      return hit ? instance.pick(hit)?.cube : undefined
    }
    const before = center(0)
    expect(pickedCube(before)).toBe(0)
    source.bones![0]!.cubes![0]!.origin = [0, 30, 0]
    expect(instance.updateGeometry(source, [change(0)])).toEqual({
      rebuilt: false,
      materialElements: [0]
    })
    expect(pickedCube(center(0))).toBe(0)
    expect(pickedCube(before)).toBeUndefined()
    close()
  })
  it('patches several bones atomically, including mixed UV and geometry edits', () => {
    const { source, instance, close } = setup()
    const original = instance.data
    source.bones![0]!.cubes![4]!.origin = [-200, 3, 4]
    source.bones![0]!.cubes![6]!.uv = [23, 17]
    source.bones![2]!.cubes![0]!.size = [3, 2, 1]
    instance.updateGeometry(source, [
      change(4),
      { kind: 'cube-uv', bone: 'hand', cube: 6 },
      { kind: 'cube-geometry', bone: 'arm', cube: 0 }
    ])
    expect(instance.data).toBe(original)
    expect(instance.data).toEqual(compileBedrockGeometry(source))
    close()
  })
  it('uses component update ranges only for dirty faces and updates posed world bounds', () => {
    const { source, instance, close } = setup()
    const geometry = instance.renderMeshes[0]!.geometry
    source.bones![0]!.cubes![0]!.origin = [1000, 2000, 3000]
    instance.updateGeometry(source, [change()])
    for (const name of ['position', 'normal'])
      expect(
        geometry.getAttribute(name).updateRanges.reduce((total, range) => total + range.count, 0)
      ).toBe(72)
    expect(
      geometry.getAttribute('uv').updateRanges.reduce((total, range) => total + range.count, 0)
    ).toBe(48)
    const oracle = setup(source)
    expect(instance.computeWorldBounds(() => true).getSize(new Vector3())).toEqual(
      oracle.instance.computeWorldBounds(() => true).getSize(new Vector3())
    )
    oracle.close()
    close()
  })

  it('retains pending GPU slices across different edits before the next draw', () => {
    const { source, instance, close } = setup()
    const geometry = instance.renderMeshes[0]!.geometry
    source.bones![0]!.cubes![0]!.size = [8, 9, 10]
    instance.updateGeometry(source, [change(0)])
    source.bones![0]!.cubes![5]!.origin = [200, 300, 400]
    instance.updateGeometry(source, [change(5)])
    source.bones![0]!.cubes![6]!.uv = [33, 44]
    instance.updateGeometry(source, [{ kind: 'cube-uv', bone: 'hand', cube: 6 }])
    const covers = (name: string, start: number, count: number) =>
      geometry
        .getAttribute(name)
        .updateRanges.some(
          range => range.start <= start && range.start + range.count >= start + count
        )
    for (const name of ['position', 'normal']) {
      expect(covers(name, 0, 72)).toBe(true)
      expect(covers(name, 5 * 72, 72)).toBe(true)
    }
    for (const index of [0, 5, 6]) expect(covers('uv', index * 48, 48)).toBe(true)
    expect(instance.data).toEqual(compileBedrockGeometry(source))
    close()
  })

  it('bounds queued range storage by disjoint attribute coverage across alternating edits', () => {
    const { source, instance, close } = setup()
    const geometry = instance.renderMeshes[0]!.geometry
    for (let index = 0; index < 200; index++) {
      const cube = index % 2 ? 0 : 5
      source.bones![0]!.cubes![cube]!.origin = [index, 2, 3]
      instance.updateGeometry(source, [change(cube)])
    }
    for (const name of ['position', 'normal', 'uv'])
      expect(geometry.getAttribute(name).updateRanges).toHaveLength(2)
    expect(instance.data).toEqual(compileBedrockGeometry(source))
    close()
  })

  it('handles faceless cubes and retains exact per-face UV rotations', () => {
    const source = fixture()
    source.bones![0]!.cubes![0]!.uv = {}
    source.bones![0]!.cubes![1]!.uv = {
      north: { uv: [1, 2], uv_size: [-3, 4], uv_rotation: 90, material_instance: 'face' }
    }
    const { instance, close } = setup(source)
    const previous = instance.data
    source.bones![0]!.cubes![0]!.origin = [40, 50, 60]
    source.bones![0]!.cubes![1]!.uv = {
      north: { uv: [3, 2], uv_size: [-3, 4], uv_rotation: 270, material_instance: 'face' }
    }
    instance.updateGeometry(source, [change(), change(1)])
    expect(instance.data).toBe(previous)
    expect(instance.data).toEqual(compileBedrockGeometry(source))
    close()
  })
  it.each(['faces', 'material', 'texture', 'bone', 'dense', 'invalid', 'cube-count'] as const)(
    'falls back atomically for %s changes',
    kind => {
      const { source, instance, close } = setup()
      const previous = instance.data
      const cube = source.bones![0]!.cubes![0]!
      cube.origin = [-30, 2, 3]
      let changes = [change()]
      if (kind === 'faces') cube.uv = { north: { uv: [0, 0] } }
      if (kind === 'material')
        cube.uv = {
          west: { uv: [0, 0], material_instance: 'new' },
          east: { uv: [0, 0] },
          down: { uv: [0, 0] },
          up: { uv: [0, 0] },
          north: { uv: [0, 0] },
          south: { uv: [0, 0] }
        }
      if (kind === 'texture') source.description!.texture_width = 128
      if (kind === 'cube-count') source.bones![0]!.cubes!.pop()
      if (kind === 'bone') {
        source.bones![0]!.rotation = [30, 20, 10]
        changes = [{ kind: 'bone-transform', bone: 'hand' }]
      }
      if (kind === 'dense') changes = Array.from({ length: 20 }, (_, index) => change(index))
      if (kind === 'invalid') cube.uv = { north: { uv: [0, 0], uv_rotation: 42 } }
      instance.updateGeometry(source, changes)
      expect(instance.data).not.toBe(previous)
      expect((instance as unknown as { geometryBounds: unknown }).geometryBounds).toBeUndefined()
      expect(instance.data).toEqual(compileBedrockGeometry(source))
      close()
    }
  )
  it('releases admission after topology/fallback and supports undo and later local edits', () => {
    const { source, instance, close } = setup()
    const original = structuredClone(source)
    source.bones![0]!.cubes![0]!.size = [8, 9, 10]
    instance.updateGeometry(source, [change()])
    expect((instance as unknown as { geometryBounds: unknown }).geometryBounds).toBeDefined()
    instance.updateGeometry(original, [change()])
    expect(instance.data).toEqual(compileBedrockGeometry(original))
    original.bones![0]!.cubes!.push({ origin: [10, 0, 0], size: [1, 1, 1], uv: [0, 0] })
    instance.updateGeometry(original, [{ kind: 'topology' }])
    expect((instance as unknown as { geometryBounds: unknown }).geometryBounds).toBeUndefined()
    original.bones![0]!.cubes![0]!.origin = [12, 13, 14]
    instance.updateGeometry(original, [change()])
    expect(instance.data).toEqual(compileBedrockGeometry(original))
    close()
  })
  it('keeps tiny controls on the full compiler without allocating a bounds tree', () => {
    const source: IGeoSchema = {
      description: { identifier: 'geometry.tiny', texture_width: 16, texture_height: 16 },
      bones: [{ name: 'hand', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
    }
    const { instance, close } = setup(source)
    const original = instance.data
    source.bones![0]!.cubes![0]!.origin = [1, 2, 3]
    instance.updateGeometry(source, [change()])
    expect(instance.data).not.toBe(original)
    expect(instance.data).toEqual(compileBedrockGeometry(source))
    expect((instance as unknown as { geometryBounds: unknown }).geometryBounds).toBeUndefined()
    close()
  })
})
