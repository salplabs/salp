import {
  Box3,
  LineBasicMaterial,
  MeshBasicMaterial,
  Ray,
  Raycaster,
  Vector3
} from '@salpland/scene'
import { RigidMesh } from './rig'
import { describe, expect, it } from 'vite-plus/test'
import { BedrockModelInstance } from './BedrockModelInstance'
import { compileBedrockGeometry } from '../core'

const source = {
  description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
  bones: [
    {
      name: 'body',
      cubes: [
        {
          origin: [0, 0, 0] as [number, number, number],
          size: [2, 2, 2] as [number, number, number],
          uv: {
            north: { uv: [0, 0] as [number, number], uv_size: [2, 2] as [number, number] },
            south: {
              uv: [2, 0] as [number, number],
              uv_size: [2, 2] as [number, number],
              material_instance: 'glass'
            }
          }
        }
      ]
    }
  ]
}

describe('BedrockModelInstance', () => {
  it('accepts renderer-independent compiled buffers directly', () => {
    const material = new MeshBasicMaterial()
    const compiled = compileBedrockGeometry(source)
    const instance = new BedrockModelInstance(compiled, () => ({ material, key: 'base' }))
    expect(instance.data).toBe(compiled)
    expect(instance.renderMeshes).toHaveLength(1)
    instance.dispose()
    material.dispose()
  })
  it('orders faces into one draw range per host-resolved material bucket', () => {
    const cutout = new MeshBasicMaterial()
    const blend = new MeshBasicMaterial({ transparent: true })
    const instance = new BedrockModelInstance(source, alias =>
      alias === 'glass'
        ? { material: blend, key: 'glass', alphaMode: 'blend' }
        : { material: cutout, key: 'base', alphaMode: 'cutout' }
    )
    const meshes = instance.root.children.filter(child => child instanceof RigidMesh)
    expect(meshes).toHaveLength(1)
    expect(instance.drawRanges.map(range => [range.material, range.count])).toEqual([
      [cutout, 6],
      [blend, 6]
    ])
    expect(instance.data.faces.count).toBe(2)
    instance.dispose()
    cutout.dispose()
    blend.dispose()
  })

  it('retains geometry and attribute identities for same-topology edits', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const mesh = instance.root.children.find(child => child instanceof RigidMesh) as RigidMesh
    const geometry = mesh.geometry
    const position = geometry.getAttribute('position')
    const uv = geometry.getAttribute('uv')
    const positionVersion = position.version
    const uvVersion = uv.version
    const next = structuredClone(source)
    next.bones[0]!.cubes[0]!.uv.north!.uv = [4, 4]
    const result = instance.updateGeometry(next, [{ kind: 'cube-uv', bone: 'body', cube: 0 }])
    expect(result.rebuilt).toBe(false)
    expect(mesh.geometry).toBe(geometry)
    expect(geometry.getAttribute('position')).toBe(position)
    expect(geometry.getAttribute('uv')).toBe(uv)
    expect(position.version).toBe(positionVersion)
    expect(uv.version).toBeGreaterThan(uvVersion)
    expect(uv.updateRanges.reduce((sum, range) => sum + range.count, 0)).toBe(16)
    instance.dispose()
    material.dispose()
  })

  it('uploads every attribute when a UV edit changes the texture size', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const geometry = (instance.root.children.find(child => child instanceof RigidMesh) as RigidMesh)
      .geometry
    const position = geometry.getAttribute('position')
    const uv = geometry.getAttribute('uv')
    const positionVersion = position.version
    const u = uv.getX(1)
    const next = structuredClone(source)
    next.description.texture_width = 32
    instance.updateGeometry(next, [{ kind: 'cube-uv', bone: 'body', cube: 0 }])
    expect(uv.updateRanges).toEqual([{ start: 0, count: uv.array.length }])
    expect(uv.getX(1)).toBe(u / 2)
    expect(position.version).toBeGreaterThan(positionVersion)
    instance.dispose()
    material.dispose()
  })

  it('keeps hidden bones matched by name across topology changes', () => {
    const a = { ...source.bones[0]!, name: 'a' }
    const b = { ...source.bones[0]!, name: 'b' }
    const instance = new BedrockModelInstance({ ...source, bones: [a, b] })
    instance.setBoneVisible('a', false)
    instance.updateGeometry({ ...source, bones: [b, a] })
    const mesh = instance.renderMeshes[0]!
    expect(mesh.rig.isVisible(0)).toBe(true)
    expect(mesh.rig.isVisible(1)).toBe(false)
    instance.updateGeometry({ ...source, bones: [b] })
    expect(mesh.rig.isVisible(0)).toBe(true)
    instance.dispose()
  })

  it('reports the posed face normal perpendicular to its nonuniformly scaled edges', () => {
    const instance = new BedrockModelInstance({
      bones: [
        {
          name: 'body',
          cubes: [{ origin: [-1, -1, -1], size: [2, 2, 2], rotation: [0, 0, 45], uv: [0, 0] }]
        }
      ]
    })
    instance.boneMap.get('body')!.scale.set(2, 1, 1)
    instance.root.updateMatrixWorld(true)
    const raycaster = new Raycaster(new Vector3(6, 3, 0), new Vector3(-2, -1, 0).normalize())
    const [hit] = raycaster.intersectObjects([instance.renderMeshes[0]!], false)
    expect(hit!.face!.normal.dot(new Vector3(2, -1, 0))).toBeCloseTo(0)
    instance.dispose()
  })

  it('maps raycast triangles back to source element metadata', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const mesh = instance.root.children.find(child => child instanceof RigidMesh) as RigidMesh
    expect(instance.pick({ object: mesh, faceIndex: 0 } as never)).toEqual({
      bone: 'body',
      cube: 0,
      face: 'north',
      materialInstance: null
    })
    instance.dispose()
    material.dispose()
  })

  it('picks the same faces after a material switch reorders the index buffer', () => {
    const base = new MeshBasicMaterial()
    const other = new MeshBasicMaterial()
    let switched = false
    const instance = new BedrockModelInstance(source, face => ({
      material: switched && face % 2 === 0 ? other : base,
      key: switched && face % 2 === 0 ? 'other' : 'base'
    }))
    instance.root.updateMatrixWorld(true)
    const mesh = instance.root.children.find(child => child instanceof RigidMesh) as RigidMesh
    const pickAll = () => {
      const raycaster = new Raycaster(new Vector3(-1, 1, 10), new Vector3(0, 0, -1))
      return raycaster
        .intersectObjects([mesh], false)
        .map(hit => ({ distance: hit.distance, face: instance.pick(hit)?.face }))
    }
    const before = pickAll()
    expect(before.length).toBeGreaterThan(0)
    switched = true
    instance.refreshMaterials()
    expect(mesh.rayIndex).toBeDefined()
    const after = pickAll()
    expect(after).toEqual(before)
    instance.dispose()
    base.dispose()
    other.dispose()
  })

  it('retains stable material-bucket meshes across topology rebuilds', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const mesh = instance.renderMeshes[0]!
    const next = structuredClone(source)
    next.bones[0]!.cubes.push({
      origin: [3, 0, 0],
      size: [1, 1, 1],
      uv: { north: { uv: [0, 0], uv_size: [1, 1] } }
    })
    const result = instance.updateGeometry(next, [{ kind: 'topology' }])
    expect(result.rebuilt).toBe(true)
    expect(instance.renderMeshes[0]).toBe(mesh)
    expect(instance.data.elements.count).toBe(2)
    instance.dispose()
    material.dispose()
  })

  it('leaves an unpickable instance out of picking, across rebuilds', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const pickable = () => {
      instance.root.updateMatrixWorld(true)
      return instance.nearestFace(new Ray(new Vector3(-1, 1, -10), new Vector3(0, 0, 1))) !== null
    }
    expect(pickable()).toBe(true)
    instance.setPickable(false)
    expect(pickable()).toBe(false)
    const next = structuredClone(source)
    next.bones[0]!.cubes.push({
      origin: [3, 0, 0],
      size: [1, 1, 1],
      uv: { north: { uv: [0, 0], uv_size: [1, 1] } }
    })
    instance.updateGeometry(next, [{ kind: 'topology' }])
    expect(pickable()).toBe(false)
    instance.dispose()
    material.dispose()
  })

  it('measures only visible bones, as the shader hides the rest', () => {
    const material = new MeshBasicMaterial()
    const twoBones = structuredClone(source)
    twoBones.bones.push({
      name: 'far',
      cubes: [
        { origin: [20, 0, 0], size: [2, 2, 2], uv: { north: { uv: [0, 0], uv_size: [2, 2] } } }
      ]
    } as never)
    const instance = new BedrockModelInstance(twoBones, () => ({ material, key: 'base' }))
    instance.root.updateWorldMatrix(true, true)
    const mesh = instance.renderMeshes[0] as RigidMesh
    const width = () => mesh.expandByVisible(new Box3()).getSize(new Vector3()).x
    expect(width()).toBeGreaterThan(20)
    instance.setBoneVisible('far', false)
    expect(width()).toBeLessThan(3)
    instance.dispose()
    material.dispose()
  })

  it('builds posed edge overlays that share the live vertex buffers', () => {
    const material = new MeshBasicMaterial()
    const lines = new LineBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const overlay = instance.createEdgeOverlay(() => true, lines)!
    // Two faces, four edges each, two indices per edge.
    expect(overlay.geometry.index?.count).toBe(16)
    expect(overlay.geometry.getAttribute('position')).toBe(
      instance.renderMeshes[0]!.geometry.getAttribute('position')
    )
    expect((overlay as unknown as { isLineSegments: boolean }).isLineSegments).toBe(true)
    expect(overlay).toBeInstanceOf(RigidMesh)
    expect(instance.createEdgeOverlay(() => false, lines)).toBeNull()
    instance.dispose()
    material.dispose()
    lines.dispose()
  })

  it('collects bone subtrees even when children precede their parents', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(
      {
        description: { identifier: 'geometry.tree', texture_width: 16, texture_height: 16 },
        bones: [
          { name: 'hand', parent: 'arm' },
          { name: 'arm', parent: 'body' },
          { name: 'body' },
          { name: 'tail' }
        ]
      },
      () => ({ material, key: 'base' })
    )
    expect([...instance.boneSubtreeIndices('body')].sort()).toEqual([0, 1, 2])
    expect([...instance.boneSubtreeIndices('tail')]).toEqual([3])
    expect(instance.boneSubtreeIndices('missing').size).toBe(0)
    instance.dispose()
    material.dispose()
  })

  it('computes posed world bounds for filtered faces', () => {
    const material = new MeshBasicMaterial()
    const instance = new BedrockModelInstance(source, () => ({ material, key: 'base' }))
    const bounds = instance.computeWorldBounds(() => true)
    const size = bounds.getSize(new Vector3())
    expect(size.x).toBeCloseTo(2)
    expect(size.y).toBeCloseTo(2)
    expect(instance.computeWorldBounds(() => false).isEmpty()).toBe(true)
    instance.dispose()
    material.dispose()
  })
})

describe('texel picking', () => {
  it('finds the texture point a ray meets on each face of a posed cube', () => {
    const instance = new BedrockModelInstance({
      description: { identifier: 'geometry.texel', texture_width: 64, texture_height: 64 },
      bones: [
        {
          name: 'root',
          pivot: [0, 0, 0],
          rotation: [0, 30, 0],
          cubes: [{ origin: [-8, 0, -8], size: [16, 16, 16], uv: [0, 0] }]
        }
      ]
    } as never)
    instance.root.updateMatrixWorld(true)
    const { faces, positions, normals, uvs } = instance.data
    for (let face = 0; face < faces.count; face++) {
      const start = faces.vertexStart[face]!
      const count = faces.vertexCount[face]!
      const center = new Vector3()
      const uv = [0, 0]
      for (let vertex = start; vertex < start + count; vertex++) {
        center.add(new Vector3().fromArray(positions, vertex * 3))
        uv[0] += uvs[vertex * 2]! / count
        uv[1] += uvs[vertex * 2 + 1]! / count
      }
      center.divideScalar(count)
      const normal = new Vector3().fromArray(normals, start * 3)
      // Compiled positions are at rest pose (the bone's rotation included); the rig adds motion.
      const hit = instance.faceTexel(
        face,
        new Ray(center.clone().addScaledVector(normal, 5), normal.clone().negate())
      )
      expect(hit, `face ${face}`).not.toBeNull()
      expect(hit![0]).toBeCloseTo(uv[0]!, 3)
      expect(hit![1]).toBeCloseTo(uv[1]!, 3)
    }
    instance.dispose()
  })
})

it('matches a full compile on repeated box edits, inflation, mirrored UVs and a changed pivot', () => {
  const material = new MeshBasicMaterial()
  const bone = {
    name: 'body',
    pivot: [1, 2, 3] as [number, number, number],
    cubes: Array.from({ length: 48 }, (_, i) => ({
      origin: [i, 0, 0] as [number, number, number],
      size: [1, 2, 3] as [number, number, number],
      uv: [1, 2] as [number, number],
      inflate: 0,
      mirror: false
    }))
  }
  const doc = { description: source.description, bones: [bone] }
  const instance = new BedrockModelInstance(doc, () => ({ material, key: 'base' }))
  for (let i = 0; i < 5; i++) {
    const cube = bone.cubes[7]!
    cube.origin = [-3.1 * i, i, 1.3]
    cube.size = [1 - i, 2, 3]
    cube.inflate = i * 0.1
    cube.mirror = !!(i & 1)
    if (i === 4) bone.pivot[1]++
    instance.updateGeometry(doc, [{ kind: 'cube-geometry', bone: 'body', cube: 7 }])
    const full = compileBedrockGeometry(doc)
    for (const key of ['bounds', 'positions', 'normals', 'uvs', 'bones'] as const)
      expect(instance.data[key]).toEqual(full[key])
    expect(instance.data.elements.bounds).toEqual(full.elements.bounds)
  }
  instance.dispose()
  material.dispose()
})
