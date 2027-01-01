/**
 * Thumbnails of a `FeatureVisual` model owner. The layered index resolved
 * its geometry, textures and animations (`ownerPreviewAssets` reads them as
 * given), and the model renders with the same `model-viewer` model, from
 * Model Studio's default camera angle, over a transparent background, drawn
 * as the game draws it at rest (Model Studio's game view): the parts,
 * materials, texture layers and passes its render controllers pick.
 */
import { type EntityScenario, type IGeoSchema } from '@salplabs/model-viewer/core'
import type { Object3D } from '@salplabs/scene'
import { ModelSurface } from '@salplabs/model-viewer/scene'
import type { EntityPassRequest, GeometryPass } from '@salplabs/model-viewer'
import type { ModelAssetOwner } from '@salplabs/ide-runtime/protocol'
import { renderAgentFrames } from '~/workbench/preview/agentPreviewRenderer'
import { readTexture } from '~/workbench/preview/renderFeatureVisual'
import type { ThumbnailContext } from '~/workbench/preview/featureThumbnails'
import { missingTexture, type MissingAsset } from '~/workbench/preview/missingAssets'
import { agentGeometry } from './agentModelToolkit'
import { entityQueries, type ScenarioQuery } from './entityScenario'
import { ownerPreviewAssets } from './previewAssets'
import { loadEntityState, restingTexturePath } from './entityStateSources'
import { loadGeometryParents } from './geometryParents'
import { geometryFormatVersion } from '@salplabs/editor-model'
import { MAIN_TEXTURE, PreviewModel } from './previewModel'

/** Model Studio's default perspective direction; Bedrock models face −Z. */
const STUDIO_DIRECTION: [number, number, number] = [-1, 0.8, -1]
/** A texture's pixels through the layered reader, at the path the index answered with. */
function decodeFirst(
  context: ThumbnailContext,
  decode: (path: string, bytes: Uint8Array) => Promise<ImageData>,
  path: string | null | undefined
): Promise<ImageData | null> {
  return readTexture(path, { readBytes: path => context.readBytes(path).catch(() => null), decode })
}

/** What shows a model owner at rest: its geometry, the texture it rests in and its pose. */
type FeatureModel = {
  geometry: IGeoSchema
  /** The geometry file's `format_version`, which decides legacy pivot frames. */
  formatVersion: ReturnType<typeof geometryFormatVersion>
  /** The texture its render controller picks, else its default. */
  texturePath: string | null
  /** Every texture the owner binds, which render controller references resolve to. */
  texturePaths: readonly string[]
  /** Attachable materials and their texture paths. */
  materials: Record<string, string>
  materialTexturePaths: Record<string, string>
  state: Awaited<ReturnType<typeof loadEntityState>>
}

/**
 * Load a client entity or attachable the layered index resolved, or null
 * when it has no renderable model: no geometry file (engine-defined shapes
 * such as armor), or only `texture_meshes`, which the renderer does not
 * compile. Thumbnails and `FeatureVisualView` share it.
 */
async function loadFeatureModel(
  context: ThumbnailContext,
  owner: ModelAssetOwner
): Promise<FeatureModel | null> {
  const assets = await ownerPreviewAssets(context, owner)
  if (!assets) return null
  const [[value, parent], state] = await Promise.all([
    context
      .readText(assets.geometryPath)
      .then(text => context.parseJsonc(text))
      .then(async value => [value, await loadGeometryParents(context, value)] as const),
    loadEntityState(context, owner.path, {
      animationPaths: assets.animationPaths ?? [],
      animationControllerPaths: owner.animationControllerPaths,
      renderControllerPaths: owner.renderControllerPaths
    })
  ])
  const geometry: IGeoSchema = agentGeometry(value, assets.geometryIdentifier ?? undefined, {
    parent
  }).geometry

  // The entity's resting state, as Model Studio shows it: its pose, parts and
  // the texture its render controller picks (a villager's skin, not a mask).
  const picked = restingTexturePath(assets.texturePaths, state.texture)
  const materials: Record<string, string> = {}
  const materialTexturePaths: Record<string, string> = {}
  for (const [key, material] of Object.entries(assets.attachableContext?.materials ?? {}))
    if (typeof material === 'string') materials[key] = material
  for (const [key, path] of Object.entries(assets.attachableContext?.materialTexturePaths ?? {}))
    if (typeof path === 'string') materialTexturePaths[key] = path
  return {
    geometry,
    formatVersion: geometryFormatVersion(value),
    texturePath: picked ?? assets.texturePath ?? null,
    texturePaths: assets.texturePaths ?? [],
    materials,
    materialTexturePaths,
    state
  }
}

/**
 * A render controller pass (a sheep's wool, a horse's markings) loaded: its
 * geometry by identifier through the layered index, and its texture layers
 * through `texture`, which answers the key the model loads a path under.
 */
async function loadPass(
  context: ThumbnailContext,
  loaded: FeatureModel,
  pass: EntityPassRequest,
  texture: (path: string) => Promise<string | null>,
  missing: MissingAsset[]
): Promise<GeometryPass | null> {
  const [path] = await context
    .requestLightningFind({
      fileType: 'geometry',
      cacheKey: 'identifier',
      matches: [pass.geometry]
    })
    .catch(() => [] as string[])
  if (!path) return null
  const value = await context
    .readText(path)
    .then(text => context.parseJsonc(text))
    .catch(() => null)
  if (!value) return null
  const parent = await loadGeometryParents(context, value).catch(() => undefined)
  const geometry = (() => {
    try {
      return agentGeometry(value, pass.geometry, { parent }).geometry
    } catch {
      return null
    }
  })()
  if (!geometry) return null
  const { base, layers } = await textureLayers(loaded, pass.textures, texture, missing)
  // Without its base, an overlay would draw as the pass's body.
  if (!base) return null
  return {
    controller: pass.controller,
    geometry,
    textureUrls: [base, ...layers],
    material: pass.material
  }
}

/**
 * The keys of the textures the render controllers pick: the base (null when
 * it does not resolve, so the caller keeps its default rather than drawing
 * an overlay as the body) and the overlays above it, bottom first, with
 * unresolved ones left out.
 */
async function textureLayers(
  loaded: FeatureModel,
  references: readonly string[],
  texture: (path: string) => Promise<string | null>,
  missing: MissingAsset[]
): Promise<{ base: string | null; layers: string[] }> {
  const urls = await Promise.all(
    references.map(reference => {
      const path = restingTexturePath(loaded.texturePaths, reference)
      return path ? texture(path) : null
    })
  )
  references.forEach((reference, index) => {
    if (!reference || urls[index]) return
    const asset = missingTexture(reference)
    if (!missing.some(entry => entry.name === asset.name)) missing.push(asset)
  })
  const [base = null, ...layers] = urls
  return { base, layers: layers.filter((url): url is string => !!url) }
}

/**
 * A loaded model owner as a model to put in a scene, its textures decoded.
 * `texture` answers the key the model loads a path under, for the layers and
 * passes its render controllers ask for later.
 */
async function buildFeatureModel(
  context: ThumbnailContext,
  loaded: FeatureModel,
  decode: (path: string, bytes: Uint8Array) => Promise<ImageData>
): Promise<{
  model: PreviewModel
  texture(path: string): Promise<string | null>
  /** The texture it rests in, if there is none to draw. */
  missing: MissingAsset[]
} | null> {
  const textures = new Map<string, ImageData>()
  /** Decodes by path, shared by the layers and passes that read the same file. */
  const decoded = new Map<string, Promise<string | null>>()
  /** A texture's pixels under its path, the key the model loads it by; null when it does not decode. */
  const texture = (path: string) => {
    let key = decoded.get(path)
    if (!key)
      decoded.set(
        path,
        (key = decodeFirst(context, decode, path).then(image => {
          if (!image) return null
          textures.set(path, image)
          return path
        }))
      )
    return key
  }
  const materialTextures: Record<string, string> = {}
  const entries = Object.entries(loaded.materialTexturePaths)
  const [main, ...resolved] = await Promise.all([
    loaded.texturePath ? texture(loaded.texturePath) : null,
    ...entries.map(([, path]) => texture(path))
  ])
  if (main) textures.set(MAIN_TEXTURE, textures.get(main)!)
  for (let i = 0; i < resolved.length; i++) {
    const path = resolved[i]
    if (path) materialTextures[entries[i]![0]] = path
  }
  const model = new PreviewModel(loaded.geometry, textures, {
    materials: loaded.materials,
    textures: materialTextures
  })
  try {
    await model.create()
    if (!model.getCompiledGeometry()?.elements.count) {
      model.dispose()
      return null
    }
    model.setGeometryFormat(loaded.formatVersion)
  } catch (error) {
    model.dispose()
    throw error
  }
  const missing = loaded.texturePath && !main ? [missingTexture(loaded.texturePath)] : []
  return { model, texture, missing }
}

/** A client entity or attachable to stand in another studio's scene, run by its clock. */
export type StageEntity = {
  object: Object3D
  /** What it needs to look as in the game and no file has. */
  missing: readonly MissingAsset[]
  /** The queries it reads, for its scenario. */
  queries: readonly ScenarioQuery[]
  /** Locators effects can attach to, by name. */
  locators: readonly string[]
  /** Start over at time 0 under `scenario`. */
  run(scenario: EntityScenario): void
  tick(deltaSeconds: number): void
  /** Where a locator is now, below `object`; null when the model has none of that name. */
  locator(name: string): Object3D | null
  dispose(): void
}

/**
 * Load an owner for a scene; null when it has no renderable model. `drawn`
 * shows it as the game does; otherwise it only moves, for tracing.
 */
export async function createStageEntity(input: {
  context: ThumbnailContext
  owner: ModelAssetOwner
  drawn: boolean
  onMissing?(part: 'layers' | 'passes', missing: MissingAsset[]): void
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
}): Promise<StageEntity | null> {
  const { context } = input
  const loaded = await loadFeatureModel(context, input.owner)
  if (!loaded) return null
  const built = await buildFeatureModel(
    context,
    input.drawn
      ? loaded
      : { ...loaded, texturePath: null, materials: {}, materialTexturePaths: {} },
    input.decode
  )
  if (!built) return null
  const { model, texture } = built
  let disposed = false
  // Textures answered after a newer request, or after disposal, are dropped.
  let layerRequest = 0
  let passRequest = 0
  const applyLayers = async (references: string[]) => {
    const request = ++layerRequest
    const missing: MissingAsset[] = []
    const picked = await textureLayers(loaded, references, texture, missing)
    if (disposed || request !== layerRequest) return
    if (picked.base) await model.setTexture(picked.base)
    if (disposed || request !== layerRequest) return
    input.onMissing?.('layers', missing)
    await model.setTextureLayers(picked.layers)
  }
  const applyPasses = async (requested: EntityPassRequest[]) => {
    const request = ++passRequest
    const missing: MissingAsset[] = []
    const passes = await Promise.all(
      requested.map(pass => loadPass(context, loaded, pass, texture, missing))
    )
    if (disposed || request !== passRequest) return
    input.onMissing?.('passes', missing)
    await model.setGeometryPasses(passes.filter(pass => !!pass))
  }
  const failed = () => {
    // A layer or pass that cannot load leaves the entity drawn without it.
  }
  return {
    object: model.getGroup(),
    missing: built.missing,
    queries: entityQueries(loaded.state),
    locators: [
      ...new Set((loaded.geometry.bones ?? []).flatMap(bone => Object.keys(bone.locators ?? {})))
    ].sort(),
    run(scenario) {
      model.animator.setEntity(loaded.state, scenario)
      if (input.drawn)
        model.setEntityRendering(
          true,
          references => void applyLayers(references).catch(failed),
          passes => void applyPasses(passes).catch(failed)
        )
      model.tick(0)
    },
    tick: deltaSeconds => model.tick(deltaSeconds),
    locator: name => model.locators.get(name) ?? null,
    dispose() {
      disposed = true
      model.dispose()
    }
  }
}

/** Resolve every material and pass before publishing the resting pose. */
async function restingModel(
  context: ThumbnailContext,
  loaded: FeatureModel,
  decode: (path: string, bytes: Uint8Array) => Promise<ImageData>
) {
  const built = await buildFeatureModel(context, loaded, decode)
  if (!built) return null
  const { model, texture, missing } = built
  try {
    model.applyEntityState(loaded.state)
    // As the game draws it at rest: the texture layers and passes its render controllers pick.
    let references: string[] = []
    let passes: EntityPassRequest[] = []
    model.setEntityRendering(
      true,
      picked => (references = picked),
      requested => (passes = requested)
    )
    const [picked, loadedPasses] = await Promise.all([
      textureLayers(loaded, references, texture, missing),
      Promise.all(passes.map(pass => loadPass(context, loaded, pass, texture, missing)))
    ])
    if (picked.base) await model.setTexture(picked.base)
    await model.setTextureLayers(picked.layers)
    await model.setGeometryPasses(loadedPasses.filter(pass => !!pass))
    return { model, missing }
  } catch (error) {
    model.dispose()
    throw error
  }
}

/** A thumbnail of a client entity or attachable, or null when it has no renderable model. */
export async function renderFeatureModelPreview(input: {
  context: ThumbnailContext
  /** A `FeatureVisual` model owner, its paths resolved by the layered index. */
  owner: ModelAssetOwner
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  size?: number
}): Promise<ImageData | null> {
  const { context } = input
  const loaded = await loadFeatureModel(context, input.owner)
  if (!loaded) return null
  const model = (await restingModel(context, loaded, input.decode))?.model
  if (!model) return null
  try {
    const [frame] = await renderAgentFrames({
      root: model.getGroup(),
      isCurrent: () => true,
      frames: [{ time: 0, view: 'isometric', label: 'preview' }],
      beforeFrame: () => {},
      transparent: true,
      direction: STUDIO_DIRECTION,
      size: input.size ?? 256
    })
    return frame?.image ?? null
  } finally {
    model.dispose()
  }
}

/**
 * Mount a model owner with native orbit controls on `canvas`: orbit, zoom
 * and its resting pose. Null when it has no renderable model.
 */
export async function mountFeatureModelView(input: {
  canvas: HTMLCanvasElement
  context: ThumbnailContext
  owner: ModelAssetOwner
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
}): Promise<{ dispose(): void; missing: readonly MissingAsset[] } | null> {
  const { canvas, context } = input
  const loaded = await loadFeatureModel(context, input.owner)
  if (!loaded) return null
  const resting = await restingModel(context, loaded, input.decode)
  if (!resting) return null
  const { model, missing } = resting
  const surface = new ModelSurface(canvas, model)
  const resize = () =>
    surface.resize(
      canvas.clientWidth || 256,
      canvas.clientHeight || 256,
      window.devicePixelRatio || 1
    )
  const observer = new ResizeObserver(resize)
  const dispose = () => {
    observer.disconnect()
    surface.dispose()
    model.dispose()
  }
  try {
    resize()
    await surface.open(window.devicePixelRatio < 2)
    observer.observe(canvas)
    return { dispose, missing }
  } catch {
    // The model is fine, and only this device can't show it. It can still be drawn as a picture.
    dispose()
    return null
  }
}
