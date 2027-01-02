import { onionGeometry } from './onionGeometry'
import { CubeSelection } from './cubeSelection'
import { ModelLocators } from './modelLocators'
import { GeometryPasses, type GeometryPass } from './scene/geometryPasses'
import { Bone, Group, Object3D, type Intersection, type Material, type Ray } from '@salplabs/scene'
import { Animator } from './animations/animator'
import { PoseHistory } from './animations/poseHistory'
import {
  loadSharedImage,
  markPaint,
  paintTexture,
  type ModelTexture as Texture
} from './scene/imageCache'
import { type EntityState } from './animations/entityState'
import {
  advanceEntityMaterialTime,
  createEntityTextureMaterial,
  materialDrawing,
  setEntityTextureLayers,
  setEntityTextureLighting,
  setEntityTextureMap,
  setEntityTextureTint,
  setEntityTextureTints,
  setEntityTextureTraits,
  setEntityTextureUvAnim,
  type EntityTextureBlendMode,
  type EntityTextureMaterial,
  type EntityTextureTintLayers
} from './entityTextureMaterial'
import { type IGeoSchema } from './schema/model'
import { compileBedrockGeometryAsync } from '#geometry-compiler'
import { MaterialCatalog, NAMED_MATERIALS } from './materials'
import { FACE_DIRECTIONS, type CompiledBedrockGeometry } from './core/types'
import {
  elementHasTranslucency,
  readTexturePixels,
  repaintTexturePixels,
  type PixelRect,
  type TexturePixels
} from './cubeTranslucency'
import { BoneColumns, type RenderPass } from './animations/renderControllers'
import {
  BedrockModelInstance,
  type BedrockMaterialBinding,
  type BedrockModelHit,
  type GeometryChange
} from './scene/bedrockModelInstance'

/** What Molang's `this` reads for a bone's channels before any clip applies. */
type BoneBindPose = {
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

const emptyBones = new Map<string, Bone>()

/**
 * Editor-facing facade backed by the compiled, material-bucketed skinned
 * runtime. Cubes are buffer records, not Object3Ds; only the actively edited
 * cube receives a temporary invisible gizmo proxy.
 */
export class Model {
  protected readonly model: Group
  protected runtime?: BedrockModelInstance
  protected boneMap: ReadonlyMap<string, Bone> = emptyBones
  /** The names and bones of `boneMap`, in its order, for the per-frame loops. */
  private boneNames: readonly string[] = []
  private boneList: readonly Bone[] = []
  readonly locators = new ModelLocators()
  private readonly selection = new CubeSelection()
  protected material?: EntityTextureMaterial
  protected blendMaterial?: EntityTextureMaterial
  private readonly bodyMaterials: EntityTextureMaterial[] = []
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
    protected materialContext: ModelMaterialContext = {},
    readonly history: 'record' | 'off' = 'record'
  ) {
    this.model = new Group()
    this.model.name = modelData.description?.identifier ?? 'geometry.unknown'
  }

  private disposed = false

  async create() {
    const texture = await this.loadTexture(this.texturePath)
    if (this.disposed) {
      texture.dispose?.()
      return
    }
    this.texture = texture
    this.material = createEntityTextureMaterial(texture, 'cutout')
    this.blendMaterial = createEntityTextureMaterial(texture, 'blend')
    this.bodyMaterials.push(this.material, this.blendMaterial)
    // Material-instance textures and geometry compilation are independent once
    // the base texture is loaded; run them concurrently.
    const [, compiled] = await Promise.all([
      this.createMaterialInstanceMaterials(texture),
      compileBedrockGeometryAsync(this.drawnGeometry())
    ])
    if (this.disposed) return
    this.runtime = new BedrockModelInstance(
      compiled,
      (instance, face, geometry) => this.resolveMaterial(instance, face, geometry),
      FACE_DIRECTIONS.some(direction => this.materialInstanceMaterials.has(direction))
    )
    this.model.add(this.runtime.root)
    this.installRuntimeHelpers()
    this.animator.setupDefaultBonePoses()
    this.locators.compensateScale()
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

  // Adjacent elements often resolve to the same material. Ranges retain
  // their immutable binding until an edit changes its drawing traits.
  private previousBinding?: BedrockMaterialBinding

  private resolveMaterial(
    instance: string | null,
    face: number,
    compiled: CompiledBedrockGeometry
  ): BedrockMaterialBinding {
    // Like block material instances: the face's instance, then its direction, then the default.
    const direction = FACE_DIRECTIONS[compiled.faces.direction[face]!]
    const alias = this.faceMaterialInstance(instance, direction) ?? 'default'
    // A known entity material decides; otherwise texture alpha does.
    const boneMode = this.entityBoneBlend[compiled.faces.bone[face]!]
    const blend = boneMode
      ? boneMode === 2
      : this.entityBlendMode
        ? this.entityBlendMode === 'blend'
        : this.elementHasTranslucency(compiled, compiled.faces.element[face]!)
    const material =
      this.materialInstanceMaterials.get(alias) ?? (blend ? this.blendMaterial! : this.material!)
    const alphaMode = material.userData.entityBlendMode ?? 'cutout'
    const emissive = material.userData.entityEmissive === true
    const previous = this.previousBinding
    if (
      previous?.material === material &&
      previous.key === alias &&
      previous.alphaMode === alphaMode &&
      previous.emissive === emissive
    )
      return previous
    return (this.previousBinding = { material, key: alias, alphaMode, emissive })
  }

  private elementHasTranslucency(compiled: CompiledBedrockGeometry, elementIndex: number): boolean {
    if (this.translucencyGeometry !== compiled) {
      this.translucencyGeometry = compiled
      this.translucentElements = new Uint8Array(compiled.elements.count)
      if (this.texturePixels === undefined) this.texturePixels = readTexturePixels(this.texture!)
      if (this.texturePixels) this.updateTranslucency(compiled, this.translucentElements.keys())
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
    if (this.disposed) {
      const textures = new Set(resolved.map(entry => entry.texture))
      textures.delete(baseTexture)
      for (const texture of textures) texture.dispose?.()
      return
    }
    for (const { name, materialName, texture, loaded } of resolved) {
      if (loaded) this.materialInstanceTextures.set(name, texture)
      const drawing = materialDrawing(materialName, this.materialCatalog)
      const material = createEntityTextureMaterial(texture, drawing.mode, {
        ...drawing,
        unshaded: this.materialContext.unshaded?.includes(name)
      })
      setEntityTextureTint(material, this.materialContext.tints?.[name] ?? null)
      this.materialInstanceMaterials.set(name, material)
      this.bodyMaterials.push(material)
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
    this.boneMap = this.runtime?.boneMap ?? emptyBones
    this.boneNames = [...this.boneMap.keys()]
    this.boneList = [...this.boneMap.values()]
    this.columns = new BoneColumns(this.boneNames)
    this.boneIndices = Uint32Array.from(this.boneNames, name => this.runtime!.boneIndex(name)!)
    this.entityBoneBlend = new Uint8Array(this.runtime?.data.bones.length ?? 0)
    this.entityVisible = Uint8Array.from(this.boneNames, name =>
      this.entityHidden.has(name) ? 0 : 1
    )
    this.passes.relink()
    for (const name of this.boneNames) this.syncBoneVisibility(name)
    this.locators.install(this.runtime!.data, this.boneMap)
  }

  /**
   * Draw `image` as the base texture now, without a file: what a brush
   * stroke shows while it paints. Painting the same image again uploads
   * only its new pixels' texture; another image replaces it. `dirty` bounds
   * the pixels changed since this image was last drawn, all when omitted.
   */
  setTextureImage(image: ImageData, dirty?: PixelRect) {
    if (this.texture && this.paintedImage === image) {
      const region = markPaint(this.texture, dirty)
      if (region) this.repaintTranslucency(image, dirty ?? region)
      return
    }
    this.applyBaseTexture(paintTexture(image))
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
      texture.dispose?.()
      return
    }
    this.texturePath = texturePath
    this.applyBaseTexture(texture)
  }

  private applyBaseTexture(texture: Texture) {
    this.paintedImage = null
    const previous = this.texture
    this.texture = texture
    for (const material of [this.material, this.blendMaterial]) {
      if (!material) continue
      setEntityTextureMap(material, texture)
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
    const size = this.textureDrivenSize(this.modelData)
    if (
      this.runtime &&
      size &&
      (this.runtime.data.textureSize[0] !== size[0] || this.runtime.data.textureSize[1] !== size[1])
    )
      this.runtime.updateGeometry(this.drawnGeometry(), [{ kind: 'topology' }])
    // Switching from a decoded skin to its paint buffer usually leaves all
    // faces cut out. A pixel scan suffices when UVs and bindings are intact.
    const cutout = this.texturePixels === null && this.translucencyGeometry === this.runtime?.data
    this.texturePixels = cutout ? readTexturePixels(texture) : undefined
    if (this.texturePixels !== null) {
      this.translucencyGeometry = undefined
      this.runtime?.refreshMaterials()
    }
    if (!retained) previous?.dispose?.()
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
    if (this.disposed || this.layerKey !== key) {
      for (const texture of loaded) texture?.dispose?.()
      return
    }
    const previous = this.layerTextures
    this.layerTextures = loaded.filter((texture): texture is Texture => !!texture)
    for (const material of [this.material, this.blendMaterial])
      if (material) setEntityTextureLayers(material, this.layerTextures)
    for (const texture of previous) texture.dispose?.()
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
    const { rebuilt, materialElements, locatorsOnly } = this.runtime.updateGeometry(
      this.drawnGeometry(next),
      changes
    )
    if (locatorsOnly) {
      this.modelData = next
      this.locators.install(this.runtime!.data, this.boneMap)
      this.locators.compensateScale()
      return true
    }
    if (!rebuilt && materialElements && cached) {
      this.translucencyGeometry = this.runtime.data
      this.updateTranslucency(this.runtime.data, materialElements)
      this.runtime.refreshMaterials(materialElements)
    } else {
      if (!rebuilt) this.translucencyGeometry = undefined
      this.runtime.refreshMaterials()
    }
    this.modelData = next
    if (!options.keepSelectionProxy) this.selection.clear()
    const restChanged =
      rebuilt ||
      changes.some(
        change =>
          change.kind === 'bone-transform' ||
          change.kind === 'bone-hierarchy' ||
          change.kind === 'topology'
      )
    if (rebuilt) this.installRuntimeHelpers()
    else if (previous !== this.runtime.data) this.locators.install(this.runtime!.data, this.boneMap)
    if (restChanged) {
      this.bindPoses = undefined
      this.animator.setupDefaultBonePoses()
      this.animator.resamplePreviewPose()
    }
    this.locators.compensateScale()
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
    return onionGeometry(compiled, this.boneMap, animation.sampleTransformsAt(time), boneNames)
  }

  getEditObject(selection: {
    bone: string
    cube: number | null
    locator?: string | null
  }): Object3D | null {
    if (selection.locator)
      return this.locators.get(`${selection.bone}:${selection.locator}`) ?? null
    if (selection.cube !== null)
      return this.cubeProxy(selection.bone, selection.cube)?.outer ?? null
    return this.boneMap.get(selection.bone) ?? null
  }

  cubeProxy(bone: string, index: number) {
    return this.selection.select(this.modelData, this.boneMap, bone, index)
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
    for (const target of targets) {
      const boneIndex = runtime.boneIndex(target.bone)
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

  nearestFace(
    ray: Ray,
    near: number,
    far: number,
    result?: { distance: number; texel?: import('@salplabs/scene').Vector2 }
  ) {
    return this.model.visible ? (this.runtime?.nearestFace(ray, near, far, result) ?? null) : null
  }

  pick(intersection: Intersection<Object3D>): BedrockModelHit | null {
    return this.runtime?.pick(intersection) ?? null
  }

  /** The bone, cube and face a face-table row draws. */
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

  tick(deltaSeconds?: number) {
    if (this.rewound) return
    this.animator.tick(deltaSeconds)
    advanceEntityMaterialTime(deltaSeconds ?? 1 / 60)
    const recorded = this.animator.getEntityRuntime()?.latestTrace?.time
    if (recorded !== undefined)
      (this.poseHistory ??= new PoseHistory()).record(recorded, this.boneList)
    this.renderEntity()
    this.locators.compensateScale()
  }

  /**
   * Hold the entity at an earlier moment of its trace (its time), its bones
   * posed as they were then; null plays on from where it was paused.
   */
  rewindTo(time: number | null) {
    const held = this.rewound
    this.rewound = time !== null && this.poseHistory?.apply(time) === true
    if (this.rewound) {
      this.passes.pose()
      this.locators.compensateScale()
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
  private poseHistory?: PoseHistory

  resetPoseHistory() {
    this.rewound = false
    this.poseHistory?.clear(this.boneList)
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
  private readonly passes = new GeometryPasses(this)
  private entityHidden = new Set<string>()
  private editorHidden = new Set<string>()
  private columns = new BoneColumns([])
  private entityBoneBlend = new Uint8Array(0)
  private entityVisible = new Uint8Array(0)
  private boneIndices = new Uint32Array(0)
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
    this.locators.compensateScale()
  }

  /**
   * Draw render controllers' other geometries (a sheep's wool) as their own
   * meshes, posed each frame by this model's bones of the same names. Passes
   * not listed are removed; one already drawn with the same geometry and
   * textures is kept.
   */
  setGeometryPasses(passes: readonly GeometryPass[]) {
    return this.passes.replace(passes, this.model, this.materialCatalog, url =>
      this.loadTexture(url)
    )
  }

  private renderEntity() {
    this.passes.pose()
    const runtime = this.animator.getEntityRuntime()
    if (!this.entityRendering || !this.runtime) return
    // The entity stopped: nothing it hid, tinted or blended stays on the model.
    if (!runtime) return this.clearEntityRender()
    this.model.scale.set(...runtime.scale())
    const frame = runtime.draw(this.columns)
    const previous = this.passes.frame
    this.passes.frame = frame
    for (const pass of frame.passes) this.passes.apply(frame, pass)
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
    let changed = false
    const { shown, materials } = this.columns
    let previousMaterial: string | undefined
    let blend = 0
    for (let i = 0; i < shown.length; i++) {
      const index = this.boneIndices[i]!
      if (this.entityVisible[i] !== shown[i]) {
        this.entityVisible[i] = shown[i]!
        const name = this.boneNames[i]!
        if (shown[i]) this.entityHidden.delete(name)
        else this.entityHidden.add(name)
        this.runtime.setBoneVisibleByIndex(index, !!shown[i] && !this.editorHidden.has(name))
      }
      const material = materials[i]
      if (material !== previousMaterial) {
        previousMaterial = material
        blend =
          material === undefined ? 0 : blendMode(material, this.materialCatalog) === 'blend' ? 2 : 1
      }
      if (this.entityBoneBlend[index] !== blend) {
        this.entityBoneBlend[index] = blend
        changed = true
      }
    }
    this.setBodyTraits(frame.material)
    const mode = frame.material ? blendMode(frame.material, this.materialCatalog) : undefined
    if (mode !== this.entityBlendMode || changed) {
      this.entityBlendMode = mode
      this.runtime.refreshMaterials()
    }
    for (const material of this.bodyMaterials) {
      setEntityTextureTints(material, frame.color, frame.overlay)
      setEntityTextureUvAnim(material, frame.uvAnim)
      setEntityTextureLighting(material, frame.lighting)
    }
    // Only a layered (multi-texture) material samples more than the first texture.
    const sampled =
      frame.textures.length > 1 &&
      frame.material &&
      !this.materialCatalog.traits(frame.material).layered
        ? frame.textures.slice(0, 1)
        : frame.textures
    if (!sameStrings(sampled, this.entityTextures)) {
      this.entityTextures = sampled
      this.entityTextureListener?.(sampled)
    }
  }

  private clearEntityRender() {
    this.model.scale.set(1, 1, 1)
    this.entityVisible.fill(1)
    const hidden = [...this.entityHidden]
    this.entityHidden.clear()
    for (const bone of hidden) this.syncBoneVisibility(bone)
    this.setBodyTraits(null)
    if (this.entityBoneBlend.some(Boolean) || this.entityBlendMode) {
      this.entityBoneBlend.fill(0)
      this.entityBlendMode = undefined
      this.runtime?.refreshMaterials()
    }
    for (const material of this.bodyMaterials) {
      setEntityTextureTints(material, null, null)
      setEntityTextureUvAnim(material, null)
      setEntityTextureLighting(material, null)
    }
    this.entityTextures = []
    void this.setTextureLayers([])
    this.passes.clear()
  }

  private syncBoneVisibility(bone: string) {
    this.runtime?.setBoneVisible(bone, !this.editorHidden.has(bone) && !this.entityHidden.has(bone))
  }

  get shouldTick() {
    return this.animator.shouldTick || this.materialsMove()
  }

  /** A glint sweeps or UVs scroll over something drawn, so frames keep coming. */
  private materialsMove(): boolean {
    for (const material of this.bodyMaterials) if (material.moving) return true
    for (const pass of this.passes.drawn.values()) if (pass.material.moving) return true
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
    this.disposed = true
    this.textureGeneration++
    this.passes.clear()
    for (const texture of this.layerTextures) texture.dispose?.()
    this.layerTextures = []
    // Layers still loading are disposed when they land, not drawn.
    this.layerKey = ''
    this.animator.dispose()
    this.poseHistory = undefined
    this.disposeHelpers()
    this.runtime?.dispose()
    this.runtime = undefined
    this.previousBinding = undefined
    this.translucencyGeometry = undefined
    this.translucentElements = new Uint8Array(0)
    this.paintedImage = null
    for (const material of this.bodyMaterials) material.dispose()
    this.bodyMaterials.length = 0
    const textures = new Set(this.materialInstanceTextures.values())
    if (this.texture) textures.add(this.texture)
    for (const texture of textures) texture.dispose?.()
    this.material = undefined
    this.blendMaterial = undefined
    this.materialInstanceMaterials.clear()
    this.materialInstanceTextures.clear()
    this.texture = undefined
    this.texturePixels = undefined
  }

  private disposeHelpers() {
    this.selection.clear()
    this.locators.clear()
    this.boneMap = emptyBones
    this.boneNames = []
    this.boneList = []
  }

  protected async loadTexture(url: string): Promise<Texture> {
    return { image: await loadSharedImage(url), version: 0 }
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

function blendMode(name: string, catalog: MaterialCatalog): EntityTextureBlendMode {
  const { blend } = catalog.traits(name)
  return blend === 'blend' || blend === 'additive' ? 'blend' : 'cutout'
}
