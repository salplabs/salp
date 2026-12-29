import { EditorMarkers } from './scene/editorMarkers'
import {
  Group,
  type SphereGeometry,
  type MeshBasicMaterial,
  DataTexture,
  Mesh,
  RGBAFormat,
  Texture,
  UnsignedByteType,
  Vector3
} from 'three'
import { describe, expect, it } from 'vite-plus/test'
import {
  biomeTintMethodMatchesCategory,
  isLegacyGeometryFormat,
  Model,
  materialDrawing
} from './Model'
import { ModelEditorViewport } from './main'
import { compileBedrockGeometry } from './core/geometryCompiler'
import type { IGeoSchema } from './Schema/Model'
import {
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  locatorScaleCompensation
} from './core/math'

describe('Bedrock model transform semantics', () => {
  function texture(alpha: number) {
    const data = new Uint8Array(16 * 16 * 4)
    for (let index = 0; index < data.length; index += 4) {
      data[index] = 255
      data[index + 1] = 255
      data[index + 2] = 255
      data[index + 3] = alpha
    }
    const result = new DataTexture(data, 16, 16, RGBAFormat, UnsignedByteType)
    result.needsUpdate = true
    return result
  }

  class SizedTextureModel extends Model {
    protected override async loadTexture() {
      const texture = new Texture()
      texture.image = { width: 16, height: 16 }
      return texture
    }
  }

  class OpaqueTextureModel extends Model {
    protected override async loadTexture() {
      return texture(255)
    }
  }

  function skinnedCenter(mesh: Mesh, boneIndex: number) {
    const pos = mesh.geometry.getAttribute('position')
    const boneAttribute = mesh.geometry.getAttribute('rigBone')
    const sum = new Vector3()
    const vertex = new Vector3()
    let count = 0
    for (let index = 0; index < pos.count; index++) {
      if (boneAttribute.getX(index) !== boneIndex) continue
      sum.add(mesh.getVertexPosition(index, vertex))
      count++
    }
    return sum.multiplyScalar(1 / count)
  }
  function mixedTexture() {
    const data = new Uint8Array(16 * 16 * 4)
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const index = (y * 16 + x) * 4
        data[index] = 255
        data[index + 1] = 255
        data[index + 2] = 255
        data[index + 3] = x < 8 ? 128 : 255
      }
    }
    const result = new DataTexture(data, 16, 16, RGBAFormat, UnsignedByteType)
    result.needsUpdate = true
    return result
  }

  it('cancels inherited signed scale for ignore_inherited_scale locators', () => {
    expect(locatorScaleCompensation([-2, 3, -4])).toEqual([-0.5, 1 / 3, -0.25])
  })

  it('uses reciprocal signed values for positive inherited scale', () => {
    expect(locatorScaleCompensation([2, 3, 4])).toEqual([0.5, 1 / 3, 0.25])
  })

  it('maps locator positions into the Blockbench / bridge viewer basis', () => {
    expect(bedrockToViewerPosition([2, 3, 4])).toEqual([-2, 3, 4])
  })

  it('maps Bedrock Euler into the right-handed viewer basis', () => {
    expect(bedrockToViewerRotation([10, 20, 30])).toEqual([-10, -20, 30])
    expect(bedrockToViewerRotation([-30, 0, 0])[0]).toBe(30)
  })

  class GeometryModel extends Model {
    protected override async loadTexture() {
      const skin = new Texture()
      skin.image = { width: 64, height: 64 }
      return skin
    }
  }

  it('places the selection proxy at the rotated cube center without an explicit pivot', async () => {
    const model = new GeometryModel(
      {
        bones: [
          {
            name: 'body',
            pivot: [0, 0, 0],
            cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], rotation: [0, 0, 90], uv: [0, 0] }]
          }
        ]
      },
      'skin.png'
    )
    await model.create()
    const center = model.getCubeProxyMesh('body', 0)!.getWorldPosition(new Vector3())
    expect(center.toArray()).toEqual([-1, 1, 1])
    model.dispose()
  })

  it('retains the editor visibility of a bone restored by undo', async () => {
    const source: IGeoSchema = {
      bones: [
        { name: 'a' },
        { name: 'b', cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }] }
      ]
    }
    const model = new GeometryModel(source, 'skin.png')
    await model.create()
    model.hideBone('b')
    model.updateGeometry({ bones: [{ name: 'a' }] }, [{ kind: 'topology' }])
    model.updateGeometry(source, [{ kind: 'topology' }])
    const rig = model.getRenderMeshes()[0]!.rig
    expect(rig.isVisible(1)).toBe(false)
    model.showBone('b')
    expect(rig.isVisible(1)).toBe(true)
    model.dispose()
  })

  it.each(['before', 'after'])('shows a restored bone when unhidden %s deletion', async order => {
    const source: IGeoSchema = {
      bones: [
        { name: 'a' },
        { name: 'b', cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }] }
      ]
    }
    const model = new GeometryModel(source, 'skin.png')
    await model.create()
    const viewport = Object.create(ModelEditorViewport.prototype) as ModelEditorViewport
    Object.assign(viewport, {
      model,
      hiddenBones: new Set(),
      setHoverHit: () => undefined,
      rebuildWireframe: () => undefined,
      rebuildSelectionOverlay: () => undefined,
      requestRendering: () => undefined
    })
    viewport.setHiddenBones(['b'])
    expect(model.getRenderMeshes()[0]!.rig.isVisible(1)).toBe(false)
    if (order === 'before') viewport.setHiddenBones([])
    model.updateGeometry({ bones: [{ name: 'a' }] }, [{ kind: 'topology' }])
    if (order === 'after') viewport.setHiddenBones([])
    model.updateGeometry(source, [{ kind: 'topology' }])
    expect(model.getRenderMeshes()[0]!.rig.isVisible(1)).toBe(true)
    model.dispose()
  })

  it('draws replaced bones on an in-place edit with a texture-driven size', async () => {
    const source: IGeoSchema = { bones: [{ name: 'old' }] }
    const model = new GeometryModel(source, 'skin.png')
    await model.create()
    source.bones = [{ name: 'new' }]
    model.updateGeometry(source, [{ kind: 'topology' }])
    expect([...model.getBoneMap().keys()]).toEqual(['new'])
    expect(model.getCompiledGeometry()!.textureSize).toEqual([64, 64])
    model.dispose()
  })

  it('refreshes Molang bind values when updating an authored rotation in place', async () => {
    const source: IGeoSchema = { bones: [{ name: 'arm', rotation: [10, 0, 0] }] }
    const model = new GeometryModel(source, 'skin.png')
    await model.create()
    expect(model.getBoneBindPose('arm')?.rotation[0]).toBe(10)
    source.bones![0]!.rotation = [30, 0, 0]
    model.updateGeometry(source, [{ kind: 'bone-transform', bone: 'arm' }])
    expect(model.getBoneBindPose('arm')?.rotation[0]).toBe(30)
    model.dispose()
  })

  it('keeps an edited width while the skin supplies the missing height', async () => {
    const source: IGeoSchema = { description: { texture_width: 16 }, bones: [{ name: 'body' }] }
    const model = new GeometryModel(source, 'skin.png')
    await model.create()
    expect(model.getCompiledGeometry()!.textureSize).toEqual([16, 64])
    source.description!.texture_width = 32
    model.updateGeometry(source, [{ kind: 'topology' }])
    expect(model.getCompiledGeometry()!.textureSize).toEqual([32, 64])
    expect(source.description!.texture_height).toBeUndefined()
    model.dispose()
  })

  it('samples onion poses in parent order when a child is authored first', async () => {
    const model = new GeometryModel(
      {
        bones: [
          {
            name: 'child',
            parent: 'parent',
            pivot: [0, 7, 0],
            cubes: [{ origin: [0, 7, 0], size: [1, 1, 1], uv: [0, 0] }]
          },
          { name: 'parent', pivot: [0, 5, 0] }
        ]
      },
      'skin.png'
    )
    await model.create()
    model.animator.addAnimation('lift', { bones: { parent: { position: [0, 3, 0] } } })
    const onion = model.createOnionGeometry('lift', 0)!
    onion.computeBoundingBox()
    expect(onion.boundingBox!.min.y).toBeCloseTo(10)
    expect(onion.boundingBox!.max.y).toBeCloseTo(11)
    onion.dispose()
    model.dispose()
  })

  it('derives texture-driven UV size again when the texture changes, never editing the geometry', async () => {
    class TestModel extends Model {
      protected override async loadTexture(url: string) {
        const texture = new Texture()
        const size = url === 'small.png' ? 32 : 64
        texture.image = { width: size, height: size }
        return texture
      }
      authored() {
        return this.modelData
      }
      drawnSize() {
        return Array.from(this.runtime!.data.textureSize)
      }
    }
    const geometry: IGeoSchema = {
      bones: [
        {
          name: 'body',
          pivot: [0, 0, 0],
          cubes: [{ origin: [0, 0, 0], size: [8, 12, 4], uv: [16, 20] }]
        }
      ]
    }
    const model = new TestModel(geometry, 'skin.png')
    await model.create()
    expect(model.drawnSize()).toEqual([64, 64])
    const compiled = model.getCompiledGeometry()
    await model.setTexture('other-skin.png')
    expect(model.getCompiledGeometry()).toBe(compiled)
    await model.setTexture('small.png')
    expect(model.drawnSize()).toEqual([32, 32])
    // Model Studio edits and saves the authored geometry: no size was added.
    expect(model.authored()).toBe(geometry)
    expect(geometry.description).toBeUndefined()
    model.updateGeometry(structuredClone(geometry), [{ kind: 'topology' }])
    expect(model.drawnSize()).toEqual([32, 32])
    model.dispose()

    const declared = new TestModel(
      { ...geometry, description: { texture_width: 16, texture_height: 16 } } as IGeoSchema,
      'skin.png'
    )
    await declared.create()
    expect(declared.drawnSize()).toEqual([16, 16])
    declared.dispose()
  })

  it('reads position `this` in the legacy frame only for legacy geometry formats', async () => {
    class TestModel extends Model {
      protected override async loadTexture() {
        return new Texture()
      }
    }
    const model = new TestModel(
      {
        bones: [{ name: 'leg0', pivot: [-2.5, 8, 7], rotation: [30, 0, 0], cubes: [] }]
      } as IGeoSchema,
      'skin.png'
    )
    await model.create()
    // 1.12.0 and newer: a bone's position starts at no offset.
    expect(model.getBoneBindPose('LEG0')).toEqual({ position: [0, 0, 0], rotation: [30, 0, 0] })
    model.setGeometryFormat('1.8.0')
    expect(model.getBoneBindPose('leg0')).toEqual({
      position: [-2.5, -16, 7],
      rotation: [30, 0, 0]
    })
    model.setGeometryFormat('1.12.0')
    expect(model.getBoneBindPose('leg0')?.position).toEqual([0, 0, 0])
    model.dispose()
  })

  it.each([
    ['1.8.0', true],
    ['1.10.0', true],
    ['1.12.0', false],
    ['1.16.0', false],
    ['1.21.0', false],
    [null, false]
  ] as const)('treats geometry format %s as legacy: %s', (version, legacy) => {
    expect(isLegacyGeometryFormat(version)).toBe(legacy)
  })

  it('matches compiler bounds for a rotated bone hierarchy', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'root',
          pivot: [0, 0, 0]
        },
        {
          name: 'torso',
          parent: 'root',
          pivot: [1, 5, 1],
          cubes: [{ origin: [-2.5, 5, -2.5], size: [5, 5, 5] }]
        },
        {
          name: 'limb',
          parent: 'torso',
          pivot: [2, 5, -3],
          rotation: [-15, 30, -22.5],
          cubes: [{ origin: [2.5, 5, -4], size: [4, 2, 2] }]
        },
        {
          name: 'leg',
          parent: 'limb',
          pivot: [6.5, 7, -3],
          rotation: [0, 0, 90],
          cubes: [{ origin: [6.5, 7, -4], size: [8, 2, 2] }]
        },
        {
          name: 'foot',
          parent: 'leg',
          pivot: [14.5, 9, -3],
          rotation: [0, 0, 60],
          cubes: [{ origin: [14.5, 8, -4], size: [4, 1, 2] }]
        }
      ]
    }
    const model = new SizedTextureModel(source, '')

    await model.create()
    model.getGroup().updateMatrixWorld(true)
    const compiled = compileBedrockGeometry(source)
    for (const entry of compiled.bones) {
      const bone = model.getBoneMap().get(entry.name)!
      bone.matrixWorld.elements.forEach((value, index) => {
        expect(value).toBeCloseTo(entry.restMatrix[index]!)
      })
    }
    // Without ancestor bind rotations, joints sit on their viewer-space pivots.
    const torso = model.getBoneMap().get('torso')!
    expect(new Vector3().setFromMatrixPosition(torso.matrixWorld).toArray()).toEqual([-1, 5, 1])
    expect(model.getCompiledGeometry()?.bounds).toEqual(compiled.bounds)
    model.dispose()
  })

  it('tips a dorsal-fin style bone onto the body (+Z) for authored -30 X rotation', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'body',
          pivot: [0, 0, -3],
          cubes: [{ origin: [-4, 0, -3], size: [8, 7, 13], uv: [0, 0] }]
        },
        {
          name: 'back_fin',
          parent: 'body',
          pivot: [0, 7, 0],
          rotation: [-30, 0, 0],
          cubes: [{ origin: [-0.5, 7, 0], size: [1, 7, 4], uv: [0, 0] }]
        }
      ]
    }
    const model = new SizedTextureModel(source, '')
    await model.create()
    model.getGroup().updateMatrixWorld(true)
    const mesh = model.getRenderMeshes()[0]!
    mesh.updatePose()
    const back = model.getBoneMap().get('back_fin')!
    const center = skinnedCenter(mesh, 1)
    expect(back.rotation.x).toBeCloseTo(Math.PI / 6)
    expect(center.z).toBeGreaterThan(1)
    expect(center.y).toBeLessThan(10.5)
    model.dispose()
  })

  it('keeps child cubes attached when a parent bone rotates around its pivot', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'arm',
          pivot: [0, 8, 0],
          cubes: [{ origin: [-2, 8, -2], size: [4, 4, 4], uv: [0, 0] }]
        },
        {
          name: 'hand',
          parent: 'arm',
          pivot: [0, 12, 0],
          cubes: [{ origin: [-1, 12, -1], size: [2, 2, 2], uv: [0, 0] }]
        }
      ]
    }
    const model = new SizedTextureModel(source, '')
    await model.create()
    const arm = model.getBoneMap().get('arm')!
    const mesh = model.getRenderMeshes()[0]!
    expect(arm.userData.defaultPosition).toEqual([0, 8, 0])
    expect(model.getBoneMap().get('hand')?.userData.defaultPosition).toEqual([0, 4, 0])

    model.getGroup().updateMatrixWorld(true)
    mesh.updatePose()
    expect(skinnedCenter(mesh, 0).toArray()).toEqual([0, 10, 0])
    expect(skinnedCenter(mesh, 1).toArray()).toEqual([0, 13, 0])

    arm.rotation.z += Math.PI / 2
    model.getGroup().updateMatrixWorld(true)
    mesh.updatePose()
    const armCenter = skinnedCenter(mesh, 0)
    const handCenter = skinnedCenter(mesh, 1)
    expect(armCenter.x).toBeCloseTo(-2)
    expect(armCenter.y).toBeCloseTo(8)
    expect(armCenter.z).toBeCloseTo(0)
    expect(handCenter.x).toBeCloseTo(-5)
    expect(handCenter.y).toBeCloseTo(8)
    expect(handCenter.z).toBeCloseTo(0)
    model.dispose()
  })

  it('classifies Bedrock material aliases without treating transparent as cutout', () => {
    expect(materialDrawing('entity_transparent')).toMatchObject({ mode: 'blend', emissive: false })
    expect(materialDrawing('entity_alphatest')).toMatchObject({ mode: 'cutout', emissive: false })
    // Alpha-tested, its alpha a glow mask, as a blaze's body draws.
    expect(materialDrawing('entity_emissive_alpha')).toMatchObject({
      mode: 'cutout',
      emissive: true
    })
    expect(materialDrawing('armor_leather_enchanted')).toMatchObject({
      colorMask: true,
      glint: true
    })
    expect(materialDrawing('entity_alphatest_one_sided').doubleSided).toBe(false)
  })

  it('matches only material instances in the selected biome tint category', () => {
    expect(biomeTintMethodMatchesCategory('grass', 'grass')).toBe(true)
    expect(biomeTintMethodMatchesCategory('water', 'grass')).toBe(false)
    expect(biomeTintMethodMatchesCategory('birch_foliage', 'foliage')).toBe(true)
    expect(biomeTintMethodMatchesCategory('dry_foliage', 'foliage')).toBe(false)
  })

  it('passes selected tint layers to matching model materials', async () => {
    class TintModel extends Model {
      protected override async loadTexture() {
        const result = new DataTexture(
          new Uint8Array([255, 255, 255, 255]),
          1,
          1,
          RGBAFormat,
          UnsignedByteType
        )
        result.needsUpdate = true
        return result
      }
    }

    const model = new TintModel(
      { description: { texture_width: 1, texture_height: 1 }, bones: [] },
      '',
      { defaultTintMethod: 'grass' }
    )
    await model.create()
    model.setTintColor([0.5, 0.5, 0.5], 'grass', { normal: false, colorable: true })

    const material = (
      model as unknown as {
        material?: { uniforms: Record<string, { value: unknown }> }
      }
    ).material
    expect(material?.uniforms.TINTNORMAL?.value).toBe(false)
    expect(material?.uniforms.TINTCOLORABLE?.value).toBe(true)

    model.setTintColor([0.5, 0.5, 0.5], 'water', { normal: true, colorable: true })
    expect(material?.uniforms.TINTNORMAL?.value).toBe(false)
    expect(material?.uniforms.TINTCOLORABLE?.value).toBe(false)
    model.dispose()
  })

  it('exposes Bedrock visible bounds for camera framing', () => {
    const model = new Model(
      {
        description: {
          visible_bounds_width: 4,
          visible_bounds_height: 6,
          visible_bounds_offset: [0, 1, 0]
        },
        bones: []
      },
      ''
    )
    expect(model.getVisibleBounds()).toEqual({
      width: 4,
      height: 6,
      offset: [0, 1, 0]
    })
  })

  it('keeps bones with missing parents visible as roots', async () => {
    const model = new SizedTextureModel({ bones: [{ name: 'orphan', parent: 'missing' }] }, '')
    await model.create()
    const orphan = model.getBoneMap().get('orphan')
    expect(orphan?.parent?.parent).toBe(model.getGroup())
    model.dispose()
  })

  it('loads locator-only geometry without requiring a renderable cube', async () => {
    class TestModel extends Model {
      protected override async loadTexture() {
        const texture = new Texture()
        texture.image = { width: 64, height: 64 }
        return texture
      }
    }
    const model = new TestModel(
      {
        description: { identifier: 'geometry.cast_portal', texture_width: 64, texture_height: 64 },
        bones: [
          {
            name: 'bone',
            pivot: [0, 0, 0],
            locators: { effect_locator: { offset: [2, 18, 4], rotation: [0, 0, -180] } }
          }
        ]
      },
      ''
    )

    await model.create()
    const locator = model.getLocator('effect_locator')
    expect(locator?.name).toBe('#pivot.bone#locator.effect_locator')
    expect(locator?.getWorldPosition(new Vector3()).toArray()).toEqual([-2, 18, 4])

    const markers = new EditorMarkers()
    markers.bones(model.getBoneMap(), true)
    markers.locators(model.getLocatorTargets(), true)
    const scene = new Group()
    markers.sync(scene)
    const batches = markers.group.children
    expect(batches.map(mesh => mesh.renderOrder)).toEqual([0, 1000])
    markers.locators(model.getLocatorTargets(), true, locator)
    markers.sync(scene)
    expect(batches[1]!.visible).toBe(false)
    expect(batches[2]!.renderOrder).toBe(1001)
    expect((batches[2] as Mesh<SphereGeometry, MeshBasicMaterial>).material.color.getHex()).toBe(
      0xf97316
    )
    expect((batches[2] as Mesh<SphereGeometry>).geometry.parameters.radius).toBeCloseTo(0.525)
    markers.dispose()
    expect(scene.children).toHaveLength(0)
    const previous = model.getCompiledGeometry()!
    const moved: IGeoSchema = {
      description: { texture_width: 64, texture_height: 64 },
      bones: [{ name: 'bone', locators: { effect_locator: [7, 3, 1] } }]
    }
    model.updateGeometry(moved, [{ kind: 'locator', bone: 'bone', locator: 'effect_locator' }])
    expect(model.getCompiledGeometry()).toBe(previous)
    expect(previous.locators[0]!.offset).toEqual([-7, 3, 1])
    expect(model.getLocator('effect_locator')).toBe(locator)
    expect(locator!.position.toArray()).toEqual([-7, 3, 1])
    expect(locator!.rotation.z).toBeCloseTo(0)
    model.updateGeometry(
      { ...moved, bones: [{ name: 'bone', locators: { renamed: [4, 3, 2] } }] },
      [{ kind: 'topology' }]
    )
    expect(model.getLocator('effect_locator')).toBeUndefined()
    expect(model.getLocator('renamed')!.position.toArray()).toEqual([-4, 3, 2])
    model.dispose()
  })

  it('reclassifies cube face materials when a live texture changes alpha mode', async () => {
    const initial = texture(255)
    const next = mixedTexture()
    class TestModel extends Model {
      private readonly textures = [initial, next]

      protected override async loadTexture() {
        return this.textures.shift()!
      }
    }
    const model = new TestModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            cubes: [
              {
                origin: [0, 0, 0],
                size: [4, 4, 4],
                uv: {
                  west: { uv: [0, 0], uv_size: [8, 8] },
                  east: { uv: [8, 0], uv_size: [8, 8] },
                  down: { uv: [0, 8], uv_size: [8, 8] },
                  up: { uv: [8, 8], uv_size: [8, 8] },
                  north: { uv: [0, 0], uv_size: [8, 8] },
                  south: { uv: [8, 0], uv_size: [8, 8] }
                }
              }
            ]
          }
        ]
      },
      'initial.png'
    )

    await model.create()
    const mesh = model.getRenderMeshes()[0]!
    const geometry = mesh.geometry
    const blendModes = () =>
      model
        .getDrawRanges()
        .map(
          range =>
            (range.material as { userData: { entityBlendMode: string } }).userData.entityBlendMode
        )
    expect(blendModes()).toEqual(['cutout'])

    await model.setTexture('next.png')
    expect(model.getRenderMeshes()[0]).toBe(mesh)
    expect(model.getRenderMeshes()[0]?.geometry).toBe(geometry)
    expect(blendModes()).toEqual(['blend'])

    model.dispose()
  })

  it('limits automatic blending to cubes sampling translucent texels, including live edits', async () => {
    class TestModel extends Model {
      protected override async loadTexture(path: string) {
        return path === 'opaque.png' ? texture(255) : mixedTexture()
      }
    }
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'body',
          cubes: [
            { origin: [0, 0, 0], size: [2, 2, 2], uv: { north: { uv: [8, 0], uv_size: [8, 8] } } },
            { origin: [4, 0, 0], size: [2, 2, 2], uv: { north: { uv: [8, 8], uv_size: [8, 8] } } }
          ]
        }
      ]
    }
    const model = new TestModel(source, 'mixed.png')
    await model.create()
    // Mid-alpha elsewhere in the atlas must not disable depth writes.
    expect(model.getDrawRanges()).toHaveLength(1)
    expect(model.getDrawRanges()[0]!.material).toMatchObject({
      transparent: false,
      depthWrite: true
    })
    const position = model.getRenderMeshes()[0]!.geometry.getAttribute('position')
    const bone = model.getBoneMap().get('body')

    const next = structuredClone(source)
    next.bones![0]!.cubes![1]!.uv = { north: { uv: [0, 0], uv_size: [8, 8] } }
    model.updateGeometry(next, [{ kind: 'cube-uv', bone: 'body', cube: 1 }])
    expect(model.getDrawRanges().map(range => range.material)).toMatchObject([
      { transparent: false, depthWrite: true },
      { transparent: true, depthWrite: false }
    ])
    expect(model.getDrawRanges().map(range => range.count)).toEqual([6, 6])
    expect(model.getRenderMeshes()).toHaveLength(1)
    expect(model.getRenderMeshes()[0]!.geometry.getAttribute('position')).toBe(position)
    expect(model.getBoneMap().get('body')).toBe(bone)

    await model.setTexture('opaque.png')
    expect(model.getDrawRanges()).toHaveLength(1)
    expect(model.getDrawRanges()[0]!.material).toMatchObject({
      transparent: false,
      depthWrite: true
    })
    await model.setTexture('mixed.png')
    expect(model.getDrawRanges()).toHaveLength(2)
    model.dispose()
  })

  it('lets only a thumbnail entity material override alpha-inferred blending', async () => {
    class TestModel extends Model {
      protected override async loadTexture() {
        return mixedTexture()
      }
    }
    const model = new TestModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            cubes: [
              { origin: [0, 0, 0], size: [2, 2, 2], uv: { north: { uv: [0, 0], uv_size: [8, 8] } } }
            ]
          }
        ]
      },
      'mixed.png'
    )
    await model.create()
    const mode = () =>
      (model.getDrawRanges()[0]!.material as { userData: { entityBlendMode: string } }).userData
        .entityBlendMode
    // An editor (no entity state, or the rest layer only) blends painted alpha.
    expect(mode()).toBe('blend')
    model.animator.setEntity({
      definition: { description: { scripts: { animate: ['idle'] } }, controllers: {} },
      clips: { idle: { loop: true, bones: {} } }
    })
    expect(mode()).toBe('blend')
    // A thumbnail draws the game's alpha-tested body material.
    model.applyEntityState({
      definition: null,
      clips: {},
      hiddenBones: () => [],
      material: 'entity_alphatest',
      texture: null
    })
    expect(mode()).toBe('cutout')
    model.setEntityMaterial(null)
    expect(mode()).toBe('blend')
    model.dispose()
  })

  it('samples onion geometry without mutating the live pose or clip playhead', async () => {
    class TestModel extends Model {
      protected override async loadTexture() {
        const result = texture(255)
        return result
      }
    }
    const model = new TestModel(
      {
        description: { texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'body',
            cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }]
          }
        ]
      },
      ''
    )
    await model.create()
    model.animator.addAnimation('move', {
      animation_length: 1,
      bones: { body: { position: { '0': [0, 0, 0], '1': [0, 4, 0] } } }
    })
    model.animator.seek('move', 0.25)
    const animation = model.animator.getAnimation('move')!
    const bone = model.getBoneMap().get('body')!
    const beforeTime = animation.currentTime
    const beforePosition = bone.position.clone()

    const onion = model.createOnionGeometry('move', 0.5)
    const positions = onion?.getAttribute('position')
    expect(positions).toBeDefined()
    // Cube origin [0,0,0] size [2,2,2] becomes viewer X in [-2, 0]; Y still rises with the clip.
    expect(
      Math.max(...Array.from(positions!.array).filter((_, index) => index % 3 === 1))
    ).toBeGreaterThan(2)
    expect(animation.currentTime).toBe(beforeTime)
    expect(bone.position.toArray()).toEqual(beforePosition.toArray())

    onion?.dispose()
    model.dispose()
  })

  it('preserves animation clips and playheads across topology rebuilds', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
    }
    const model = new OpaqueTextureModel(source, '')
    await model.create()
    model.animator.addAnimation('move', { loop: true, animation_length: 2, bones: {} })
    model.animator.play('move')
    model.animator.tick(0.75)
    const clip = model.animator.getAnimation('move')
    const mesh = model.getRenderMeshes()[0]
    const next = structuredClone(source)
    next.bones![0]!.cubes!.push({ origin: [2, 0, 0], size: [1, 1, 1], uv: [0, 0] })

    expect(model.updateGeometry(next, [{ kind: 'topology' }])).toBe(true)
    expect(model.animator.getAnimation('move')).toBe(clip)
    expect(model.animator.getAnimation('move')?.currentTime).toBeCloseTo(0.75)
    expect(model.animator.isClipPlaying('move')).toBe(true)
    expect(model.getRenderMeshes()[0]).toBe(mesh)
    expect(model.getCompiledGeometry()?.elements.count).toBe(2)
    model.dispose()
  })

  it('does not turn an animated pose into the rest pose during UV edits', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'body',
          cubes: [
            {
              origin: [0, 0, 0],
              size: [1, 1, 1],
              uv: { north: { uv: [0, 0], uv_size: [1, 1] } }
            }
          ]
        }
      ]
    }
    const model = new OpaqueTextureModel(source, '')
    await model.create()
    model.animator.addAnimation('move', {
      animation_length: 1,
      bones: { body: { position: { '0': [0, 0, 0], '1': [0, 4, 0] } } }
    })
    model.animator.seek('move', 0.5)
    const bone = model.getBoneMap().get('body')!
    expect(bone.position.y).toBeCloseTo(2)
    expect(bone.userData.defaultPosition).toEqual([0, 0, 0])

    const next = structuredClone(source)
    const cube = next.bones![0]!.cubes![0]!
    if (!Array.isArray(cube.uv)) cube.uv.north!.uv = [4, 4]
    model.updateGeometry(next, [{ kind: 'cube-uv', bone: 'body', cube: 0 }])
    expect(bone.position.y).toBeCloseTo(2)
    expect(bone.userData.defaultPosition).toEqual([0, 0, 0])
    model.animator.resetToBindPose()
    expect(bone.position.y).toBe(0)
    model.dispose()
  })

  it('keeps the live skeleton pose during same-topology cube edits', async () => {
    const source: IGeoSchema = {
      description: { texture_width: 16, texture_height: 16 },
      bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
    }
    const model = new OpaqueTextureModel(source, '')
    await model.create()
    model.animator.addAnimation('move', {
      animation_length: 1,
      bones: { body: { position: { '0': [0, 0, 0], '1': [0, 4, 0] } } }
    })
    model.animator.seek('move', 0.5)
    const bone = model.getBoneMap().get('body')!
    const mesh = model.getRenderMeshes()[0]!
    const next = structuredClone(source)
    next.bones![0]!.cubes![0]!.size = [2, 1, 1]

    model.updateGeometry(next, [{ kind: 'cube-geometry', bone: 'body', cube: 0 }])
    expect(model.getRenderMeshes()[0]).toBe(mesh)
    expect(bone.position.y).toBeCloseTo(2)
    expect(bone.userData.defaultPosition).toEqual([0, 0, 0])
    model.dispose()
  })
})
