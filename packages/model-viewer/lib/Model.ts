import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  BoxGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  Group,
  Euler,
  Matrix4,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  Object3D,
  Quaternion,
  SphereGeometry,
  Texture,
  type Material,
  Vector3,
  type Intersection,
  type Ray
} from 'three'
import { Animator, type BoneRestPose } from './Animations/Animator'
import { PoseHistory } from './Animations/poseHistory'
import { loadSharedImage } from './three/imageCache'
import type { EntityState } from './Animations/entityState'

import {
  advanceEntityMaterialTime,
  createEntityTextureMaterial,
  setEntityTextureTint,
  setEntityTextureTints,
  setEntityTextureLayers,
  setEntityTextureLighting,
  setEntityTextureMap,
  setEntityTextureTraits,
  setEntityTextureUvAnim,
  type EntityTextureBlendMode,
  type EntityTextureMaterial,
  type EntityTextureMaterialOptions,
  type EntityTextureTintLayers
} from './entityTextureMaterial'
import type { IGeoSchema } from './Schema/Model'
import { compileBedrockGeometryAsync } from './core/compileAsync'
import { MaterialCatalog, NAMED_MATERIALS } from './materials'
import { FACE_DIRECTIONS, POLYGON_DIRECTION, type CompiledBedrockGeometry } from './core/types'
import {
  elementHasTranslucency,
  readTexturePixels,
  repaintTexturePixels,
  type PixelRect,
  type TexturePixels
} from './cubeTranslucency'
import type { RenderFrame, RenderPass } from './Animations/renderControllers'
import {
  bedrockToViewerCubeOrigin,
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  locatorScaleCompensation
} from './core/math'
import {
  BedrockModelInstance,
  type BedrockMaterialBinding,
  type BedrockModelHit,
  type GeometryChange
} from './three/BedrockModelInstance'

/** What Molang's `this` reads for a bone's channels before any clip applies. */
export type BoneBindPose = {
  position: [number, number, number]
  rotation: [number, number, number]
}

/**
 * Geometry formats before 1.12.0 (`geometry.*` keys at the document root).
 * Clips written for them, such as vanilla setup clips, read a bone's
 * position `this` as its pivot in the legacy frame: y measured down from 24.
 */
export function isLegacyGeometryFormat(formatVersion: string | null | undefined): boolean {
  if (!formatVersion) return false
  const [major = 0, minor = 0] = formatVersion
    .split('.')
    .map(part => Number.parseInt(part, 10) || 0)
  return major < 1 || (major === 1 && minor < 12)
}

/** A render controller pass the host should load: its geometry and textures by identifier and path. */
export type EntityPassRequest = {
  controller: string
  geometry: string
  textures: string[]
  material: string | null
}

/** A loaded pass: the geometry and texture layers (bottom first) a render controller draws. */
export type GeometryPass = {
  controller: string
  geometry: IGeoSchema
  textureUrls: readonly string[]
  material: string | null
  /** Where the pass stands beside the model, in model units (a neighbouring block). */
  offset?: readonly [number, number, number]
}

export type EdgeOverlayTarget = { bone: string; cube: number | null; subtree?: boolean }

export type ModelMaterialContext = {
  materials?: Record<string, string>
  textures?: Record<string, string>
  tintMethods?: Record<string, string | null>
  defaultTintMethod?: string | null
  /** The colour each tinted instance draws in while no matching biome colour is picked. */
  tints?: Record<string, readonly [number, number, number]>
  /** Instances whose sides all draw at the same brightness. */
  unshaded?: readonly string[]
  /** How materials draw; guessed from their names when absent. */
  materialCatalog?: MaterialCatalog
}

/**
 * How a material draws in the preview, from its traits in `catalog`: blend and
 * additive materials blend, the rest alpha-test, opaque ones included, so empty
 * texels stay empty; emissive ones glow, glinting
 * ones sweep the enchantment glint, colour-masked ones dye by texture alpha.
 */
export function materialDrawing(
  materialName: string,
  catalog: MaterialCatalog = NAMED_MATERIALS
): EntityTextureMaterialOptions & { mode: EntityTextureBlendMode } {
  const traits = catalog.traits(materialName)
  return {
    mode: traits.blend === 'blend' || traits.blend === 'additive' ? 'blend' : 'cutout',
    emissive: traits.emissive,
    doubleSided: traits.doubleSided,
    colorMask: traits.colorMask,
    glint: traits.glint
  }
}

export function biomeTintMethodMatchesCategory(
  method: string | null | undefined,
  category?: string | null
): boolean {
  if (!category) return true
  if (category === 'foliage') {
    return (
      method === 'default_foliage' || method === 'birch_foliage' || method === 'evergreen_foliage'
    )
  }
  return method === category
}

type PassRestPoses = Map<string, { position: Vector3; rotation: Euler }>
type PassBoneLink = {
  bone: Bone
  source: Bone
  rest: { position: Vector3; rotation: Euler }
}

type CubeSelectionProxy = {
  key: string
  outer: Group
  pivot: Group
  mesh: Mesh
  size: [number, number, number]
}

/**
 * Editor-facing facade backed by the compiled, material-bucketed skinned
 * runtime. Cubes are buffer records, not Object3Ds; only the actively edited
 * cube receives a temporary invisible gizmo proxy.
 */
export class Model {
  protected readonly model: Group
  protected runtime?: BedrockModelInstance
  protected boneMap = new Map<string, Bone>()
  /** The names and bones of `boneMap`, in its order, for the per-frame loops. */
  private boneNames: readonly string[] = []
  private boneList: readonly Bone[] = []
  protected locators = new Map<string, Group>()
  /** Each locator once; `locators` lists it under two names. */
  private locatorList: Group[] = []
  protected boneMarkers = new Map<string, Mesh>()
  protected locatorMarkers = new Map<string, Mesh>()
  protected selectionProxy?: CubeSelectionProxy
  protected material?: EntityTextureMaterial
  protected blendMaterial?: EntityTextureMaterial
  protected materialInstanceMaterials = new Map<string, EntityTextureMaterial>()
  protected materialInstanceTextures = new Map<string, Texture>()
  private textureGeneration = 0
  protected texture?: Texture
  private translucencyGeometry?: CompiledBedrockGeometry
  /** Material traits: the project's catalog, or guesses from names without one. */
  protected get materialCatalog(): MaterialCatalog {
    return this.materialContext.materialCatalog ?? NAMED_MATERIALS
  }
  private translucentElements = new Uint8Array(0)
  /** The base texture's translucency index; undefined until a cube asks for it. */
  private texturePixels?: TexturePixels
  public readonly animator = new Animator(this)

  constructor(
    protected modelData: IGeoSchema,
    protected texturePath: string,
    protected materialContext: ModelMaterialContext = {}
  ) {
    this.model = new Group()
    this.model.name = modelData.description?.identifier ?? 'geometry.unknown'
  }

  async create() {
    const texture = await this.loadTexture(this.texturePath)
    this.texture = texture
    this.material = createEntityTextureMaterial(texture, 'cutout')
    this.blendMaterial = createEntityTextureMaterial(texture, 'blend')
    // Material-instance textures and geometry compilation are independent once
    // the base texture is loaded; run them concurrently.
    const [, compiled] = await Promise.all([
      this.createMaterialInstanceMaterials(texture),
      compileBedrockGeometryAsync(this.drawnGeometry())
    ])
    this.runtime = new BedrockModelInstance(
      compiled,
      (instance, face, geometry) => this.resolveMaterial(instance, face, geometry),
      FACE_DIRECTIONS.some(direction => this.materialInstanceMaterials.has(direction))
    )
    this.model.add(this.runtime.root)
    this.installRuntimeHelpers()
    this.animator.setupDefaultBonePoses()
    this.updateLocatorScaleCompensation()
  }

  /**
   * The geometry as drawn: `modelData` stays as authored, and one that
   * declares no texture size maps its UVs onto the texture it is drawn with,
   * as the game does (`geometry.villager_v2` on a 64px skin). Derived again
   * whenever the geometry or texture changes.
   */
  protected drawnGeometry(geometry: IGeoSchema = this.modelData): IGeoSchema {
    const size = this.textureDrivenSize(geometry)
    if (!size) return geometry
    const cached = this.drawn
    if (
      cached?.source === geometry &&
      cached.geometry.bones === geometry.bones &&
      cached.size[0] === size[0] &&
      cached.size[1] === size[1]
    )
      return cached.geometry
    const description = geometry.description
    const drawn = {
      ...geometry,
      description: {
        ...description,
        texture_width: size[0],
        texture_height: size[1]
      }
    } as IGeoSchema
    this.drawn = { source: geometry, size, geometry: drawn }
    return drawn
  }
  private drawn?: { source: IGeoSchema; size: [number, number]; geometry: IGeoSchema }

  /** The bound texture's size when it, not the geometry, decides UV scale. */
  private textureDrivenSize(geometry: IGeoSchema): [number, number] | null {
    const description = geometry.description
    if ((description?.texture_width ?? 0) > 0 && (description?.texture_height ?? 0) > 0) return null
    const image = this.texture?.image as { width?: number; height?: number } | undefined
    // A 1px placeholder is a missing texture, not a size.
    if (!image?.width || !image.height || image.width <= 1) return null
    return [description?.texture_width || image.width, description?.texture_height || image.height]
  }

  private faceMaterialInstance(instance: string | null, direction: string | null | undefined) {
    if (instance && this.materialInstanceMaterials.has(instance)) return instance
    return direction && this.materialInstanceMaterials.has(direction) ? direction : instance
  }

  private resolveMaterial(
    instance: string | null,
    face: number,
    compiled: CompiledBedrockGeometry
  ): BedrockMaterialBinding {
    // Like block material instances: the face's instance, then its direction, then the default.
    const direction = FACE_DIRECTIONS[compiled.faces.direction[face]!]
    const alias = this.faceMaterialInstance(instance, direction) ?? 'default'
    // A known entity material decides; otherwise texture alpha does.
    const boneMode = this.entityBoneBlend.get(compiled.faces.bone[face]!) ?? this.entityBlendMode
    const blend = boneMode
      ? boneMode === 'blend'
      : this.elementHasTranslucency(compiled, compiled.faces.element[face]!)
    const material =
      this.materialInstanceMaterials.get(alias) ?? (blend ? this.blendMaterial! : this.material!)
    return {
      material,
      key: alias,
      alphaMode: material.userData.entityBlendMode ?? 'cutout',
      emissive: material.userData.entityEmissive === true
    }
  }

  private elementHasTranslucency(compiled: CompiledBedrockGeometry, elementIndex: number): boolean {
    if (this.translucencyGeometry !== compiled) {
      this.translucencyGeometry = compiled
      this.translucentElements = new Uint8Array(compiled.elements.count)
      this.updateTranslucency(compiled, this.translucentElements.keys())
    }
    return this.translucentElements[elementIndex] === 1
  }

  /** Classify `elements` against the base texture; returns those that changed. */
  private updateTranslucency(
    compiled: CompiledBedrockGeometry,
    elements: Iterable<number>
  ): number[] {
    if (this.texturePixels === undefined) this.texturePixels = readTexturePixels(this.texture!)
    const pixels = this.texturePixels
    const changed: number[] = []
    for (const index of elements) {
      const translucent = pixels && elementHasTranslucency(pixels, compiled, index) ? 1 : 0
      if (this.translucentElements[index] === translucent) continue
      this.translucentElements[index] = translucent
      changed.push(index)
    }
    return changed
  }

  protected async createMaterialInstanceMaterials(baseTexture: Texture) {
    const names = [
      ...new Set([
        ...Object.keys(this.materialContext.materials ?? {}),
        ...Object.keys(this.materialContext.textures ?? {}),
        ...Object.keys(this.materialContext.tintMethods ?? {})
      ])
    ]
    const resolved = await Promise.all(
      names.map(async name => {
        const materialName = this.materialContext.materials?.[name] ?? ''
        const textureUrl = this.materialContext.textures?.[name]
        let texture = baseTexture
        let loaded = textureUrl === this.texturePath && !!textureUrl
        if (textureUrl && textureUrl !== this.texturePath) {
          try {
            texture = await this.loadTexture(textureUrl)
            loaded = true
          } catch {
            texture = baseTexture
          }
        }
        return { name, materialName, texture, loaded }
      })
    )
    for (const { name, materialName, texture, loaded } of resolved) {
      if (loaded) this.materialInstanceTextures.set(name, texture)
      const drawing = materialDrawing(materialName, this.materialCatalog)
      const material = createEntityTextureMaterial(texture, drawing.mode, {
        ...drawing,
        unshaded: this.materialContext.unshaded?.includes(name)
      })
      setEntityTextureTint(material, this.materialContext.tints?.[name] ?? null)
      this.materialInstanceMaterials.set(name, material)
    }
  }

  /**
   * The geometry's format version (`1.8.0`), which decides how clips read a
   * bone's bind pose; null for 1.12.0 and newer semantics.
   */
  setGeometryFormat(formatVersion: string | null) {
    const legacy = isLegacyGeometryFormat(formatVersion)
    if (legacy === this.legacyFormat) return
    this.legacyFormat = legacy
    this.bindPoses = undefined
    this.animator.resamplePreviewPose()
  }
  private legacyFormat = false

  /**
   * What Molang's `this` reads for a bone, matched like animations match
   * bones (ignoring case): its authored rotation, and for position nothing,
   * or in a legacy format its pivot in the legacy frame (y down from 24),
   * which vanilla setup clips such as the wolf's subtract to place bones.
   */
  getBoneBindPose(name: string): BoneBindPose | undefined {
    if (this.bindPoses?.geometry !== this.modelData) {
      const vector = (value: unknown): [number, number, number] =>
        Array.isArray(value)
          ? ([0, 1, 2].map(index => Number(value[index]) || 0) as [number, number, number])
          : [0, 0, 0]
      this.bindPoses = {
        geometry: this.modelData,
        byName: new Map(
          (this.modelData.bones ?? []).flatMap(bone =>
            bone.name
              ? [
                  [
                    bone.name.toLowerCase(),
                    {
                      position: this.legacyFormat
                        ? (([x, y, z]) => [x, y - 24, z] as [number, number, number])(
                            vector(bone.pivot)
                          )
                        : [0, 0, 0],
                      rotation: vector(bone.rotation)
                    }
                  ]
                ]
              : []
          )
        )
      }
    }
    return this.bindPoses.byName.get(name.toLowerCase())
  }
  private bindPoses?: { geometry: IGeoSchema; byName: Map<string, BoneBindPose> }

  private installRuntimeHelpers() {
    this.disposeHelpers()
    this.boneMap = new Map(this.runtime?.boneMap ?? [])
    this.boneNames = [...this.boneMap.keys()]
    this.boneList = [...this.boneMap.values()]
    for (const pass of this.passes.values()) pass.links = this.linkPassBones(pass)
    for (const [name, bone] of this.boneMap) {
      this.syncBoneVisibility(name)
      const marker = new Mesh(
        new SphereGeometry(0.18, 10, 6),
        new MeshBasicMaterial({ color: 0x4f6dff, transparent: true, opacity: 0.9 })
      )
      marker.name = '#bone-marker'
      marker.userData.boneName = name
      marker.visible = false
      bone.add(marker)
      this.boneMarkers.set(name, marker)
    }
    this.installLocators()
  }

  private installLocators() {
    for (const locator of new Set(this.locators.values())) locator.removeFromParent()
    for (const marker of this.locatorMarkers.values()) this.disposeMarker(marker)
    this.locators.clear()
    this.locatorList = []
    this.locatorMarkers.clear()
    for (const boneData of this.modelData.bones ?? []) {
      if (!boneData.name) continue
      const bone = this.boneMap.get(boneData.name)
      if (!bone) continue
      for (const [locatorName, locatorData] of Object.entries(boneData.locators ?? {})) {
        const locator = new Group()
        locator.name = `#pivot.${boneData.name}#locator.${locatorName}`
        if (Array.isArray(locatorData)) {
          locator.position.set(...bedrockToViewerPosition(locatorData))
        } else {
          locator.position.set(...bedrockToViewerPosition(locatorData.offset ?? [0, 0, 0]))
          const [x, y, z] = bedrockToViewerRotation(locatorData.rotation ?? [0, 0, 0])
          locator.rotation.order = 'ZYX'
          locator.rotation.set(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z))
          locator.userData.ignoreInheritedScale = locatorData.ignore_inherited_scale ?? false
        }
        const marker = new Mesh(
          new SphereGeometry(0.3, 8, 6),
          new MeshBasicMaterial({
            color: 0xff9f43,
            transparent: true,
            opacity: 0.95,
            depthTest: false,
            depthWrite: false
          })
        )
        marker.name = '#locator-marker'
        marker.userData.locatorName = locatorName
        marker.renderOrder = 1000
        marker.visible = false
        locator.add(marker)
        bone.add(locator)
        this.locatorList.push(locator)
        this.locators.set(`${boneData.name}:${locatorName}`, locator)
        if (!this.locators.has(locatorName)) this.locators.set(locatorName, locator)
        this.locatorMarkers.set(`${boneData.name}:${locatorName}`, marker)
      }
    }
  }

  /**
   * Draw `image` as the base texture now, without a file: what a brush
   * stroke shows while it paints. Painting the same image again uploads
   * only its new pixels' texture; another image replaces it. `dirty` bounds
   * the pixels changed since this image was last drawn, all when omitted.
   */
  setTextureImage(image: ImageData, dirty?: PixelRect) {
    if (this.texture && this.paintedImage === image) {
      this.texture.needsUpdate = true
      this.repaintTranslucency(
        image,
        dirty ?? { left: 0, top: 0, right: image.width, bottom: image.height }
      )
      return
    }
    const pixels = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength)
    const texture = this.configureTexture(new DataTexture(pixels, image.width, image.height))
    // Image rows run top first, like a loaded PNG.
    texture.flipY = true
    this.applyBaseTexture(texture)
    this.paintedImage = image
  }
  private paintedImage: ImageData | null = null

  /** Painted alpha may turn a part translucent or opaque: rebind only those parts. */
  private repaintTranslucency(image: ImageData, dirty: PixelRect) {
    // Never read: an entity's materials decide every part's blending.
    if (this.texturePixels === undefined) return
    const { pixels, changed } = repaintTexturePixels(this.texturePixels, image, dirty)
    this.texturePixels = pixels
    if (!changed) return
    const compiled = this.runtime?.data
    if (!compiled || this.translucencyGeometry !== compiled) {
      this.translucencyGeometry = undefined
      return
    }
    const elements = this.updateTranslucency(compiled, this.translucentElements.keys())
    if (elements.length) this.runtime!.refreshMaterials(elements)
  }

  async setTexture(texturePath: string): Promise<void> {
    const generation = ++this.textureGeneration
    const texture = await this.loadTexture(texturePath)
    if (generation !== this.textureGeneration) {
      texture.dispose()
      return
    }
    this.texturePath = texturePath
    this.applyBaseTexture(texture)
  }

  private applyBaseTexture(texture: Texture) {
    this.paintedImage = null
    const previous = this.texture
    this.texture = texture
    this.texturePixels = undefined
    this.translucencyGeometry = undefined
    for (const material of [this.material, this.blendMaterial]) {
      if (!material) continue
      setEntityTextureMap(material, texture)
      // Unused layer slots sample the base, which just changed.
      setEntityTextureLayers(material, this.layerTextures)
    }
    // A named material borrows the painted base while its file is selected.
    // Restore its own texture when the editor switches to another file.
    let retained = false
    for (const [name, material] of this.materialInstanceMaterials) {
      const own = this.materialInstanceTextures.get(name)
      if (own === previous) retained = true
      const next = own && this.instanceHasOwnTexture(name) ? own : texture
      if (material.map === next) continue
      setEntityTextureMap(material, next)
      setEntityTextureLayers(material, [])
    }
    // A geometry without its own texture size is drawn at the new one.
    if (this.runtime && this.textureDrivenSize(this.modelData))
      this.runtime.updateGeometry(this.drawnGeometry(), [{ kind: 'topology' }])
    this.runtime?.refreshMaterials()
    if (!retained) previous?.dispose()
  }

  /**
   * Draw texture layers over the base texture (`urls` bottom first, the base
   * excluded), as a render controller's `textures` list does. An empty list
   * draws the base alone.
   */
  async setTextureLayers(urls: readonly string[]): Promise<void> {
    const key = urls.join('\n')
    if (key === this.layerKey) return
    this.layerKey = key
    const loaded = await Promise.all(urls.map(url => this.loadTexture(url).catch(() => null)))
    if (this.layerKey !== key) {
      for (const texture of loaded) texture?.dispose()
      return
    }
    const previous = this.layerTextures
    this.layerTextures = loaded.filter((texture): texture is Texture => !!texture)
    for (const material of [this.material, this.blendMaterial])
      if (material) setEntityTextureLayers(material, this.layerTextures)
    for (const texture of previous) texture.dispose()
  }
  private layerKey = ''
  private layerTextures: Texture[] = []

  setTintColor(
    color: [number, number, number] | null,
    category?: string | null,
    layers: EntityTextureTintLayers = { normal: true, colorable: true }
  ) {
    const matches = (method: string | null | undefined) =>
      Boolean(color) && biomeTintMethodMatchesCategory(method, category)
    if (this.material) {
      setEntityTextureTint(
        this.material,
        matches(this.materialContext.defaultTintMethod) ? color : null,
        layers
      )
    }
    if (this.blendMaterial) {
      setEntityTextureTint(
        this.blendMaterial,
        matches(this.materialContext.defaultTintMethod) ? color : null,
        layers
      )
    }
    for (const [name, material] of this.materialInstanceMaterials) {
      if (matches(this.materialContext.tintMethods?.[name]))
        setEntityTextureTint(material, color, layers)
      else setEntityTextureTint(material, this.materialContext.tints?.[name] ?? null)
    }
  }

  /**
   * Apply a new geometry. `keepSelectionProxy` keeps the selected cube's
   * gizmo proxy while a drag is moving it, so the drag carries on while the
   * cube itself redraws live.
   */
  updateGeometry(
    next: IGeoSchema,
    changes: readonly GeometryChange[],
    options: { keepSelectionProxy?: boolean } = {}
  ): boolean {
    if (!this.runtime) return false
    const previous = this.runtime.data
    const cached = this.translucencyGeometry === previous
    const { rebuilt, materialElements } = this.runtime.updateGeometry(
      this.drawnGeometry(next),
      changes
    )
    if (!rebuilt && materialElements && cached) {
      this.translucencyGeometry = this.runtime.data
      this.updateTranslucency(this.runtime.data, materialElements)
      this.runtime.refreshMaterials(materialElements)
    } else {
      if (!rebuilt) this.translucencyGeometry = undefined
      this.runtime.refreshMaterials()
    }
    this.modelData = next
    if (!options.keepSelectionProxy) this.clearSelectionProxy()
    const restChanged =
      rebuilt ||
      changes.some(
        change =>
          change.kind === 'bone-transform' ||
          change.kind === 'bone-hierarchy' ||
          change.kind === 'topology'
      )
    if (rebuilt) this.installRuntimeHelpers()
    else if (changes.some(change => change.kind === 'locator')) this.installLocators()
    if (restChanged) {
      this.bindPoses = undefined
      this.animator.setupDefaultBonePoses()
      this.animator.resamplePreviewPose()
    }
    this.updateLocatorScaleCompensation()
    return true
  }

  getGroup() {
    return this.model
  }

  getVisibleBounds(): { width: number; height: number; offset: [number, number, number] } | null {
    const description = this.modelData.description
    const width = description?.visible_bounds_width
    const height = description?.visible_bounds_height
    if (!Number.isFinite(width) || !Number.isFinite(height) || width! <= 0 || height! <= 0)
      return null
    const rawOffset = description?.visible_bounds_offset
    return {
      width: width!,
      height: height!,
      offset: [
        Number(rawOffset?.[0]) || 0,
        Number(rawOffset?.[1]) || 0,
        Number(rawOffset?.[2]) || 0
      ]
    }
  }

  getBoneMap() {
    return this.boneMap
  }

  getCompiledGeometry() {
    return this.runtime?.data
  }

  getRenderMeshes() {
    return this.runtime?.renderMeshes ?? []
  }

  /** The model mesh's draw ranges: one per material bucket, cutout first. */
  getDrawRanges() {
    return this.runtime?.drawRanges ?? []
  }

  /** Build a CPU-skinned line geometry without touching the live animation pose. */
  createOnionGeometry(animationId: string, time: number, boneNames?: ReadonlySet<string> | null) {
    const compiled = this.runtime?.data
    const animation = this.animator.getAnimation(animationId)
    if (!compiled || !animation) return null
    const sampled = animation.sampleTransformsAt(time)
    const worldMatrices = new Array<Matrix4>(compiled.bones.length)
    const skinMatrices = compiled.bones.map(() => new Matrix4())
    const quaternion = new Quaternion()
    const euler = new Euler(0, 0, 0, 'ZYX')
    const position = new Vector3()
    const scale = new Vector3()

    // The compiler preserves authored order, so a parent can follow its children.
    const pose = (index: number): Matrix4 => {
      const known = worldMatrices[index]
      if (known) return known
      const entry = compiled.bones[index]!
      const parent = entry.parentIndex >= 0 ? pose(entry.parentIndex) : null
      const bone = this.boneMap.get(entry.name)
      // The clip composes on the rest pose, as it does live.
      const rest = bone?.userData.restPose as BoneRestPose | undefined
      const defaultPosition =
        rest?.position ?? (bone?.userData.defaultPosition as [number, number, number] | undefined)
      const defaultRotation =
        rest?.rotation ?? (bone?.userData.defaultRotation as [number, number, number] | undefined)
      const transform = sampled.get(entry.name)
      const weight = transform?.weight ?? 1
      position.set(
        (defaultPosition?.[0] ?? bone?.position.x ?? 0) + (transform?.position?.[0] ?? 0) * weight,
        (defaultPosition?.[1] ?? bone?.position.y ?? 0) + (transform?.position?.[1] ?? 0) * weight,
        (defaultPosition?.[2] ?? bone?.position.z ?? 0) + (transform?.position?.[2] ?? 0) * weight
      )
      euler.set(
        (defaultRotation?.[0] ?? bone?.rotation.x ?? 0) +
          MathUtils.degToRad((transform?.rotation?.[0] ?? 0) * weight),
        (defaultRotation?.[1] ?? bone?.rotation.y ?? 0) +
          MathUtils.degToRad((transform?.rotation?.[1] ?? 0) * weight),
        (defaultRotation?.[2] ?? bone?.rotation.z ?? 0) +
          MathUtils.degToRad((transform?.rotation?.[2] ?? 0) * weight),
        'ZYX'
      )
      quaternion.setFromEuler(euler)
      const sampledScale = transform?.scale
      const restScale = rest?.scale ?? [1, 1, 1]
      scale.set(
        restScale[0] + ((sampledScale?.[0] ?? 1) - 1) * weight,
        restScale[1] + ((sampledScale?.[1] ?? 1) - 1) * weight,
        restScale[2] + ((sampledScale?.[2] ?? 1) - 1) * weight
      )
      const world = new Matrix4().compose(position, quaternion, scale)
      if (parent) world.premultiply(parent)
      worldMatrices[index] = world
      skinMatrices[index]!.multiplyMatrices(world, new Matrix4().fromArray(entry.inverseBindMatrix))
      return world
    }
    for (let index = 0; index < compiled.bones.length; index++) pose(index)

    const linePositions: number[] = []
    const transformed = new Vector3()
    const appendEdge = (a: number, b: number, boneIndex: number) => {
      const matrix = skinMatrices[boneIndex]!
      for (const vertex of [a, b]) {
        transformed.fromArray(compiled.positions, vertex * 3).applyMatrix4(matrix)
        linePositions.push(transformed.x, transformed.y, transformed.z)
      }
    }
    const { faces } = compiled
    for (let face = 0; face < faces.count; face++) {
      const bone = faces.bone[face]!
      if (boneNames && !boneNames.has(compiled.bones[bone]!.name)) continue
      if (faces.direction[face] !== POLYGON_DIRECTION) {
        const start = faces.vertexStart[face]!
        appendEdge(start, start + 1, bone)
        appendEdge(start + 1, start + 3, bone)
        appendEdge(start + 3, start + 2, bone)
        appendEdge(start + 2, start, bone)
        continue
      }
      const end = faces.indexStart[face]! + faces.indexCount[face]!
      for (let offset = faces.indexStart[face]!; offset < end; offset += 3) {
        const a = compiled.indices[offset]
        const b = compiled.indices[offset + 1]
        const c = compiled.indices[offset + 2]
        if (a == null || b == null || c == null) continue
        appendEdge(a, b, bone)
        appendEdge(b, c, bone)
        appendEdge(c, a, bone)
      }
    }
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(linePositions), 3))
    return geometry
  }

  getLocator(name: string) {
    return this.locators.get(name)
  }

  getEditObject(selection: {
    bone: string
    cube: number | null
    locator?: string | null
  }): Object3D | null {
    if (selection.locator)
      return this.locators.get(`${selection.bone}:${selection.locator}`) ?? null
    if (selection.cube !== null)
      return this.ensureCubeSelectionProxy(selection.bone, selection.cube)?.outer ?? null
    return this.boneMap.get(selection.bone) ?? null
  }

  private ensureCubeSelectionProxy(boneName: string, cubeIndex: number): CubeSelectionProxy | null {
    const key = `${boneName}:${cubeIndex}`
    if (this.selectionProxy?.key === key) return this.selectionProxy
    this.clearSelectionProxy()
    const boneData = this.modelData.bones?.find(entry => entry.name === boneName)
    const cube = boneData?.cubes?.[cubeIndex]
    const bone = this.boneMap.get(boneName)
    if (!cube || !bone) return null
    const size = (cube.size ?? [0, 0, 0]) as [number, number, number]
    const inflate = cube.inflate ?? boneData?.inflate ?? 0
    const origin = bedrockToViewerCubeOrigin(
      (cube.origin ?? [0, 0, 0]) as [number, number, number],
      size
    )
    const center: [number, number, number] = [
      origin[0] + size[0] / 2,
      origin[1] + size[1] / 2,
      origin[2] + size[2] / 2
    ]
    const bonePivot = bedrockToViewerPosition(
      (boneData?.pivot ?? [0, 0, 0]) as [number, number, number]
    )
    const pivot = cube.pivot ? bedrockToViewerPosition(cube.pivot) : center
    const outer = new Group()
    outer.name = `#bone.${boneName}#cube.${cubeIndex}`
    // Bone joints sit at their viewer-space pivots; keep the proxy bone-local.
    outer.position.set(center[0] - bonePivot[0], center[1] - bonePivot[1], center[2] - bonePivot[2])
    const pivotGroup = new Group()
    pivotGroup.position.set(pivot[0] - center[0], pivot[1] - center[1], pivot[2] - center[2])
    pivotGroup.rotation.order = 'ZYX'
    const [rx, ry, rz] = bedrockToViewerRotation(cube.rotation ?? [0, 0, 0])
    pivotGroup.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
    const geometry = new BoxGeometry(
      Math.max(0.001, size[0] + inflate * 2),
      Math.max(0.001, size[1] + inflate * 2),
      Math.max(0.001, size[2] + inflate * 2)
    )
    const mesh = new Mesh(geometry, new MeshBasicMaterial({ visible: false }))
    mesh.position.set(center[0] - pivot[0], center[1] - pivot[1], center[2] - pivot[2])
    pivotGroup.add(mesh)
    outer.add(pivotGroup)
    bone.add(outer)
    this.selectionProxy = { key, outer, pivot: pivotGroup, mesh, size: [...size] }
    return this.selectionProxy
  }

  private clearSelectionProxy() {
    const proxy = this.selectionProxy
    if (!proxy) return
    proxy.outer.removeFromParent()
    proxy.mesh.geometry.dispose()
    const material = proxy.mesh.material
    if (Array.isArray(material)) material.forEach(entry => entry.dispose())
    else material.dispose()
    this.selectionProxy = undefined
  }

  /** Invisible box matching the selected cube; follows gizmo drags before commit. */
  getCubeProxyMesh(boneName: string, cubeIndex: number) {
    return this.ensureCubeSelectionProxy(boneName, cubeIndex)?.mesh
  }

  /**
   * Skinned edge outline for whole bones (optionally with descendants) and
   * individual cubes. Pass `'all'` for a wireframe of every visible face.
   */
  createEdgeOverlay(targets: 'all' | readonly EdgeOverlayTarget[], material: Material) {
    const runtime = this.runtime
    if (!runtime) return null
    if (targets === 'all') return runtime.createEdgeOverlay(() => true, material)
    const filter = this.edgeTargetFilter(targets)
    return filter ? runtime.createEdgeOverlay(filter, material) : null
  }

  /** Posed world bounds of the target elements, or null when they have no faces. */
  getEdgeTargetBounds(targets: readonly EdgeOverlayTarget[]) {
    const filter = this.edgeTargetFilter(targets)
    const bounds = filter ? this.runtime?.computeWorldBounds(filter) : null
    return bounds && !bounds.isEmpty() ? bounds : null
  }

  private edgeTargetFilter(targets: readonly EdgeOverlayTarget[]) {
    const runtime = this.runtime
    if (!runtime) return null
    const bones = new Set<number>()
    const cubes = new Set<string>()
    const indexByName = new Map(runtime.data.bones.map(bone => [bone.name, bone.index]))
    for (const target of targets) {
      const boneIndex = indexByName.get(target.bone)
      if (boneIndex === undefined) continue
      if (target.cube !== null) cubes.add(`${boneIndex}:${target.cube}`)
      else if (target.subtree)
        for (const index of runtime.boneSubtreeIndices(target.bone)) bones.add(index)
      else bones.add(boneIndex)
    }
    if (bones.size === 0 && cubes.size === 0) return null
    return (boneIndex: number, cubeIndex: number | null) =>
      bones.has(boneIndex) || (cubeIndex !== null && cubes.has(`${boneIndex}:${cubeIndex}`))
  }

  getCubePivotGroup(boneName: string, cubeIndex: number) {
    return this.ensureCubeSelectionProxy(boneName, cubeIndex)?.pivot
  }

  getCubeSize(boneName: string, cubeIndex: number) {
    return this.ensureCubeSelectionProxy(boneName, cubeIndex)?.size
  }

  pick(intersection: Intersection<Object3D>): BedrockModelHit | null {
    return this.runtime?.pick(intersection) ?? null
  }

  /** The bone, cube and face a face-table row draws (a GPU pick's result). */
  pickFace(face: number): BedrockModelHit | null {
    if (!this.runtime || face >= this.runtime.data.faces.count) return null
    const hit = this.runtime.faceHit(face)
    hit.materialInstance = this.faceMaterialInstance(hit.materialInstance, hit.face)
    return hit
  }

  /** Where a world-space ray meets `face` in the current pose, or null. */
  faceRayDistance(face: number, ray: Ray): number | null {
    return this.runtime?.faceRayDistance(face, ray) ?? null
  }

  /** Whether faces of a material instance draw a texture other than the base one. */
  instanceHasOwnTexture(instance: string | null): boolean {
    const url = this.materialContext.textures?.[instance ?? 'default']
    return !!url && url !== this.texturePath
  }

  /** The texture point (logical texels) `ray` meets on `face`, or null. */
  faceTexel(face: number, ray: Ray): [number, number] | null {
    return this.runtime?.faceTexel(face, ray) ?? null
  }

  /** Editor markers a pointer can hit: bone pivots and locators. */
  getPickHelpers(): Object3D[] {
    return [...this.boneMarkers.values(), ...this.locatorMarkers.values()]
  }

  private readonly scaleScratch = new Vector3()
  updateLocatorScaleCompensation() {
    for (const locator of this.locatorList) {
      if (!locator.userData.ignoreInheritedScale) {
        locator.scale.set(1, 1, 1)
        continue
      }
      const parent = locator.parent
      if (!parent) continue
      const scale = parent.getWorldScale(this.scaleScratch)
      locator.scale.set(...locatorScaleCompensation([scale.x, scale.y, scale.z]))
    }
  }

  setEditHelpersVisible(
    visible: boolean,
    selectedLocator?: { bone: string; locator: string } | null
  ) {
    for (const marker of this.boneMarkers.values()) marker.visible = visible
    for (const [key, marker] of this.locatorMarkers) {
      const selected =
        selectedLocator != null && key === `${selectedLocator.bone}:${selectedLocator.locator}`
      const material = marker.material as MeshBasicMaterial
      marker.visible = visible || selected
      marker.scale.setScalar(selected ? 1.75 : 1)
      material.color.setHex(selected ? 0xf97316 : 0xff9f43)
      material.opacity = selected ? 1 : 0.95
      marker.renderOrder = selected ? 1001 : 1000
    }
  }

  setKeyframeBoneHighlights(names: Iterable<string> | null, helpersVisible: boolean) {
    const highlight = new Set(names ?? [])
    for (const [name, marker] of this.boneMarkers) {
      const material = marker.material as MeshBasicMaterial
      if (highlight.has(name)) {
        marker.visible = true
        material.color.setHex(0xf59e0b)
        material.opacity = 1
      } else {
        marker.visible = helpersVisible
        material.color.setHex(0x4f6dff)
        material.opacity = 0.9
      }
    }
  }

  tick(deltaSeconds?: number) {
    if (this.rewound) return
    this.animator.tick(deltaSeconds)
    advanceEntityMaterialTime(deltaSeconds ?? 1 / 60)
    const recorded = this.animator.getEntityRuntime()?.latestTrace?.time
    if (recorded !== undefined) this.poseHistory.record(recorded, this.boneList)
    this.renderEntity()
    this.updateLocatorScaleCompensation()
  }

  /**
   * Hold the entity at an earlier moment of its trace (its time), its bones
   * posed as they were then; null plays on from where it was paused.
   */
  rewindTo(time: number | null) {
    const held = this.rewound
    this.rewound = time !== null && this.poseHistory.apply(time)
    if (this.rewound) {
      this.posePasses()
      this.updateLocatorScaleCompensation()
    }
    if (!this.rewound && !held) return
    // Particles start from where the bones now stand, and only then.
    this.model.updateMatrixWorld(true)
    this.animator.rewindEntityParticles(this.rewound ? time : null)
  }
  /** Whether the entity is held at an earlier moment of its trace. */
  get isRewound() {
    return this.rewound
  }
  private rewound = false
  private readonly poseHistory = new PoseHistory()

  resetPoseHistory() {
    this.rewound = false
    this.poseHistory.clear(this.boneList)
  }

  /**
   * Draw what the entity's render controllers pick, every frame: the parts
   * they hide (beside the editor's own hidden parts), each part's material
   * blending, the tints, and the texture layers (reported to `onTextures`
   * bottom first, as the host resolves texture paths and loads them with
   * `setTexture` and `setTextureLayers`). Off by default: an editor painting
   * alpha and owning visibility shows the geometry as authored.
   */
  setEntityRendering(
    enabled: boolean,
    onTextures?: (textures: string[]) => void,
    onPasses?: (passes: EntityPassRequest[]) => void
  ) {
    this.entityRendering = enabled
    this.entityTextureListener = onTextures
    this.entityPassListener = onPasses
    if (enabled) this.renderEntity()
    else this.clearEntityRender()
  }
  private entityRendering = false
  private entityTextureListener?: (textures: string[]) => void
  private entityPassListener?: (passes: EntityPassRequest[]) => void
  private entityFrame?: RenderFrame
  private entityHidden = new Set<string>()
  private editorHidden = new Set<string>()
  private entityBoneBlend = new Map<number, EntityTextureBlendMode>()
  private entityTextures: readonly string[] = []

  /** Evaluate the entity once more now (after a scenario change), without advancing time. */
  updateEntity() {
    this.animator.tick(0)
    this.renderEntity()
  }

  /** Run the entity alone for `seconds` at once, and draw where it ends up. */
  runEntity(seconds: number) {
    this.animator.runEntity(seconds)
    this.renderEntity()
    this.updateLocatorScaleCompensation()
  }

  /**
   * Draw render controllers' other geometries (a sheep's wool) as their own
   * meshes, posed each frame by this model's bones of the same names. Passes
   * not listed are removed; one already drawn with the same geometry and
   * textures is kept.
   */
  async setGeometryPasses(passes: readonly GeometryPass[]): Promise<void> {
    const generation = ++this.passGeneration
    const wanted = new Map(passes.map(pass => [pass.controller, pass]))
    for (const [controller, drawn] of this.passes)
      if (!wanted.has(controller)) {
        this.disposePass(drawn)
        this.passes.delete(controller)
      }
    await Promise.all(
      Array.from(wanted.values(), async request => {
        const { controller, geometry, textureUrls, material: name, offset } = request
        const key = JSON.stringify({ controller, geometry, textureUrls, material: name, offset })
        const existing = this.passes.get(controller)
        if (existing?.key === key) return
        // Build from the same snapshot even if the editor mutates geometry during decode.
        const pass = JSON.parse(key) as GeometryPass
        const loaded = await Promise.all(
          pass.textureUrls.map(url => this.loadTexture(url).catch(() => null))
        )
        if (generation !== this.passGeneration) {
          for (const texture of loaded) texture?.dispose()
          return
        }
        if (existing) {
          this.disposePass(existing)
          this.passes.delete(pass.controller)
        }
        const [texture, ...overlays] = loaded
        if (!texture) {
          for (const overlay of overlays) overlay?.dispose()
          return
        }
        const layers = overlays.filter((entry): entry is Texture => !!entry)
        const blend = materialDrawing(pass.material ?? 'entity_alphatest', this.materialCatalog)
        const material = createEntityTextureMaterial(texture, blend.mode, blend)
        if (layers.length) setEntityTextureLayers(material, layers)
        // A geometry declaring no texture size maps onto its own texture, as the main model does.
        const image = texture.image as { width?: number; height?: number } | undefined
        const description = pass.geometry.description
        const sized =
          (description?.texture_width ?? 0) > 0 && (description?.texture_height ?? 0) > 0
            ? pass.geometry
            : image?.width && image.height && image.width > 1
              ? {
                  ...pass.geometry,
                  description: {
                    ...description,
                    texture_width: image.width,
                    texture_height: image.height
                  }
                }
              : pass.geometry
        const instance = new BedrockModelInstance(sized as IGeoSchema, () => ({
          material,
          key: 'pass',
          alphaMode: blend.mode
        }))
        const rest: PassRestPoses = new Map()
        for (const [name, bone] of instance.boneMap)
          rest.set(name.toLowerCase(), {
            position: bone.position.clone(),
            rotation: bone.rotation.clone()
          })
        instance.setPickable(false)
        if (pass.offset) instance.root.position.set(...pass.offset)
        this.model.add(instance.root)
        this.passes.set(pass.controller, {
          key,
          instance,
          material,
          textures: [texture, ...layers],
          rest,
          boneNames: [...instance.boneMap.keys()],
          links: this.linkPassBones({ instance, rest })
        })
        const frame = this.entityFrame
        const current = frame?.passes.find(entry => entry.controller === pass.controller)
        if (frame && current) this.applyPass(frame, current)
      })
    )
    if (generation === this.passGeneration) this.posePasses()
  }
  private passGeneration = 0
  private passes = new Map<
    string,
    {
      key: string
      instance: BedrockModelInstance
      material: EntityTextureMaterial
      textures: Texture[]
      rest: PassRestPoses
      boneNames: readonly string[]
      /** Its bones that follow one of this model's; relinked when those are rebuilt. */
      links: PassBoneLink[]
    }
  >()

  /** Pair a pass's bones with this model's bones of the same names. */
  private linkPassBones(pass: {
    instance: BedrockModelInstance
    rest: PassRestPoses
  }): PassBoneLink[] {
    const sources = new Map<string, Bone>()
    for (const [name, bone] of this.boneMap) sources.set(name.toLowerCase(), bone)
    const links: PassBoneLink[] = []
    for (const [name, bone] of pass.instance.boneMap) {
      const source = sources.get(name.toLowerCase())
      const rest = pass.rest.get(name.toLowerCase())
      if (source && rest) links.push({ bone, source, rest })
    }
    return links
  }

  private disposePass(pass: {
    instance: BedrockModelInstance
    material: EntityTextureMaterial
    textures: readonly Texture[]
  }) {
    pass.instance.dispose()
    pass.material.dispose()
    for (const texture of pass.textures) texture.dispose()
  }

  /** Pose each pass's bones as this model's bones of the same names moved from rest. */
  private posePasses() {
    for (const pass of this.passes.values())
      for (const { bone, source, rest } of pass.links) {
        const restPosition = source.userData.defaultPosition as [number, number, number] | undefined
        const restRotation = source.userData.defaultRotation as [number, number, number] | undefined
        bone.position.set(
          rest.position.x + source.position.x - (restPosition?.[0] ?? source.position.x),
          rest.position.y + source.position.y - (restPosition?.[1] ?? source.position.y),
          rest.position.z + source.position.z - (restPosition?.[2] ?? source.position.z)
        )
        bone.rotation.set(
          rest.rotation.x + source.rotation.x - (restRotation?.[0] ?? source.rotation.x),
          rest.rotation.y + source.rotation.y - (restRotation?.[1] ?? source.rotation.y),
          rest.rotation.z + source.rotation.z - (restRotation?.[2] ?? source.rotation.z)
        )
        bone.scale.copy(source.scale)
      }
  }

  private applyPass(frame: RenderFrame, pass: RenderPass) {
    const drawn = this.passes.get(pass.controller)
    if (!drawn) return
    const hidden = new Set(pass.hiddenBones(drawn.boneNames))
    for (const bone of drawn.boneNames) drawn.instance.setBoneVisible(bone, !hidden.has(bone))
    setEntityTextureTints(drawn.material, frame.color, frame.overlay)
    setEntityTextureLighting(drawn.material, pass.lighting)
  }

  private renderEntity() {
    this.posePasses()
    const runtime = this.animator.getEntityRuntime()
    if (!this.entityRendering || !this.runtime) return
    // The entity stopped: nothing it hid, tinted or blended stays on the model.
    if (!runtime) return this.clearEntityRender()
    this.model.scale.set(...runtime.scale())
    const frame = runtime.render(this.boneNames)
    const previous = this.entityFrame
    this.entityFrame = frame
    for (const pass of frame.passes) this.applyPass(frame, pass)
    if (previous ? !samePasses(frame.passes, previous.passes) : frame.passes.length > 0) {
      this.entityPassListener?.(
        frame.passes.map(({ controller, geometry, textures, material }) => ({
          controller,
          geometry,
          textures,
          material
        }))
      )
    }
    const hidden = new Set(frame.hiddenBones)
    for (const bone of this.entityHidden) {
      if (hidden.has(bone)) continue
      this.entityHidden.delete(bone)
      this.syncBoneVisibility(bone)
    }
    for (const bone of hidden) {
      if (this.entityHidden.has(bone)) continue
      this.entityHidden.add(bone)
      this.syncBoneVisibility(bone)
    }
    const blend = new Map<number, EntityTextureBlendMode>()
    for (const [bone, material] of frame.boneMaterials) {
      const index = this.runtime.boneIndex(bone)
      if (index !== undefined)
        blend.set(index, materialDrawing(material, this.materialCatalog).mode)
    }
    this.setBodyTraits(frame.material)
    const mode = frame.material
      ? materialDrawing(frame.material, this.materialCatalog).mode
      : undefined
    if (mode !== this.entityBlendMode || !sameEntries(blend, this.entityBoneBlend)) {
      this.entityBlendMode = mode
      this.entityBoneBlend = blend
      this.runtime.refreshMaterials()
    }
    for (const material of this.entityMaterials()) {
      setEntityTextureTints(material, frame.color, frame.overlay)
      setEntityTextureUvAnim(material, frame.uvAnim)
      setEntityTextureLighting(material, frame.lighting)
    }
    // Only a layered (multi-texture) material samples more than the first texture.
    const sampled =
      frame.material && !this.materialCatalog.traits(frame.material).layered
        ? frame.textures.slice(0, 1)
        : frame.textures
    if (!sameStrings(sampled, this.entityTextures)) {
      this.entityTextures = sampled
      this.entityTextureListener?.(sampled)
    }
  }

  private clearEntityRender() {
    this.model.scale.set(1, 1, 1)
    const hidden = [...this.entityHidden]
    this.entityHidden.clear()
    for (const bone of hidden) this.syncBoneVisibility(bone)
    this.setBodyTraits(null)
    if (this.entityBoneBlend.size || this.entityBlendMode) {
      this.entityBoneBlend = new Map()
      this.entityBlendMode = undefined
      this.runtime?.refreshMaterials()
    }
    for (const material of this.entityMaterials()) {
      setEntityTextureTints(material, null, null)
      setEntityTextureUvAnim(material, null)
      setEntityTextureLighting(material, null)
    }
    this.entityTextures = []
    this.entityFrame = undefined
    void this.setTextureLayers([])
    void this.setGeometryPasses([])
  }

  private entityMaterials(): EntityTextureMaterial[] {
    return [this.material, this.blendMaterial, ...this.materialInstanceMaterials.values()].filter(
      (material): material is EntityTextureMaterial => !!material
    )
  }

  private syncBoneVisibility(bone: string) {
    this.runtime?.setBoneVisible(bone, !this.editorHidden.has(bone) && !this.entityHidden.has(bone))
  }

  get shouldTick() {
    return this.animator.shouldTick || this.materialsMove()
  }

  /** A glint sweeps or UVs scroll over something drawn, so frames keep coming. */
  private materialsMove(): boolean {
    const moving = (material: EntityTextureMaterial) =>
      material.uniforms.GLINT!.value === true || material.uniforms.UVANIMATED!.value === true
    for (const material of this.entityMaterials()) if (moving(material)) return true
    for (const pass of this.passes.values()) if (moving(pass.material)) return true
    return false
  }

  /**
   * Draw the entity exactly as it rests in the game: its started clips on
   * the animator's rest layer, the parts its render controllers hide, and its
   * body material's blending. Editors that own visibility and alpha (Model
   * Studio's `ModelEditorViewport.setEntityState`) set only the rest layer.
   */
  applyEntityState(state: EntityState) {
    this.animator.setEntity(state)
    for (const bone of state.hiddenBones(this.bones)) this.hideBone(bone)
    this.setEntityMaterial(state.material)
  }

  /**
   * Draw with an entity material's blend mode (`blaze_body` is cutout even
   * though its alpha holds a glow mask); null infers it per cube from texture
   * alpha, which is what an editor painting that alpha must show.
   */
  setEntityMaterial(material: string | null) {
    this.setBodyTraits(material)
    const mode = material ? materialDrawing(material, this.materialCatalog).mode : undefined
    if (mode === this.entityBlendMode) return
    this.entityBlendMode = mode
    this.runtime?.refreshMaterials()
  }
  private entityBlendMode?: EntityTextureBlendMode

  /** Give the body's shared materials an entity material's traits (none for null). */
  private setBodyTraits(material: string | null) {
    if (material === this.bodyTraitsMaterial) return
    this.bodyTraitsMaterial = material
    const drawing = material ? materialDrawing(material, this.materialCatalog) : {}
    for (const body of [this.material, this.blendMaterial])
      if (body) setEntityTextureTraits(body, drawing)
  }
  private bodyTraitsMaterial: string | null = null

  hideBone(name: string) {
    this.editorHidden.add(name)
    this.syncBoneVisibility(name)
  }

  showBone(name: string) {
    this.editorHidden.delete(name)
    this.syncBoneVisibility(name)
  }

  get bones() {
    return [...this.boneNames]
  }

  dispose() {
    this.textureGeneration++
    this.passGeneration++
    for (const pass of this.passes.values()) this.disposePass(pass)
    this.passes.clear()
    for (const texture of this.layerTextures) texture.dispose()
    this.layerTextures = []
    // Layers still loading are disposed when they land, not drawn.
    this.layerKey = '\0disposed'
    this.animator.dispose()
    this.disposeHelpers()
    this.runtime?.dispose()
    this.runtime = undefined
    this.material?.dispose()
    this.blendMaterial?.dispose()
    for (const material of this.materialInstanceMaterials.values()) material.dispose()
    const textures = new Set(this.materialInstanceTextures.values())
    if (this.texture) textures.add(this.texture)
    for (const texture of textures) texture.dispose()
    this.material = undefined
    this.blendMaterial = undefined
    this.materialInstanceMaterials.clear()
    this.materialInstanceTextures.clear()
    this.texture = undefined
    this.texturePixels = undefined
  }

  private disposeHelpers() {
    this.clearSelectionProxy()
    for (const marker of [...this.boneMarkers.values(), ...this.locatorMarkers.values()]) {
      marker.removeFromParent()
      this.disposeMarker(marker)
    }
    for (const locator of new Set(this.locators.values())) locator.removeFromParent()
    this.boneMarkers.clear()
    this.locatorMarkers.clear()
    this.locators.clear()
    this.locatorList = []
    this.boneMap.clear()
    this.boneNames = []
    this.boneList = []
  }

  private disposeMarker(marker: Mesh) {
    marker.geometry.dispose()
    const material = marker.material
    if (Array.isArray(material)) material.forEach(entry => entry.dispose())
    else material.dispose()
  }

  protected configureTexture(texture: Texture) {
    // Keep TextureLoader's default flipY=true — Bedrock face UVs are authored
    // for that sampling convention. Particle textures force flipY=false instead.
    texture.magFilter = NearestFilter
    texture.minFilter = NearestFilter
    texture.generateMipmaps = false
    texture.wrapS = ClampToEdgeWrapping
    texture.wrapT = ClampToEdgeWrapping
    texture.needsUpdate = true
    return texture
  }

  /** A texture of the image at `url`, decoded once per window (see `loadSharedImage`). */
  protected async loadTexture(url: string) {
    const texture = new Texture(await loadSharedImage(url))
    return this.configureTexture(texture)
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

function samePasses(left: readonly RenderPass[], right: readonly RenderPass[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.controller !== b.controller ||
      a.geometry !== b.geometry ||
      a.material !== b.material ||
      !sameStrings(a.textures, b.textures)
    )
      return false
  }
  return true
}

function sameEntries<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) if (right.get(key) !== value) return false
  return true
}
