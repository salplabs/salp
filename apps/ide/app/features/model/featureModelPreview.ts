/**
 * Thumbnails of a `FeatureVisual` model owner. The layered index resolved
 * its geometry, textures and animations (`ownerPreviewAssets` reads them as
 * given), and the model renders with the same `model-viewer` model, from
 * Model Studio's default camera angle, over a transparent background, drawn
 * as the game draws it at rest (Model Studio's game view): the parts,
 * materials, texture layers and passes its render controllers pick.
 */
import {
  compileBedrockGeometry,
  type EntityScenario,
  type IGeoSchema
} from '@salpland/model-viewer/core'
import type { Object3D } from 'three'
import type { EntityPassRequest, GeometryPass } from '@salpland/model-viewer'
import type { ModelAssetOwner } from '@salpland/ide-runtime/protocol'
import { renderAgentFrames } from '~/shared/preview/agentPreviewRenderer'
import { imageDataToPreviewUrl } from '~/shared/image/imageCodec'
import { readTexture } from '~/shared/featureVisuals/renderFeatureVisual'
import type { ThumbnailContext } from '~/shared/preview/featureThumbnails'
import { agentGeometry } from './agentModelToolkit'
import { entityQueries, type ScenarioQuery } from './entityScenario'
import { ownerPreviewAssets } from './previewAssets'
import { loadEntityState, restingTexturePath } from './entityStateSources'
import { loadGeometryParents } from './geometryParents'
import { geometryFormatVersion } from '@salpland/editor-model'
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
  const value = await context.parseJsonc(await context.readText(assets.geometryPath))
  const parent = await loadGeometryParents(context, value)
  const geometry: IGeoSchema = agentGeometry(value, assets.geometryIdentifier ?? undefined, {
    parent
  }).geometry
  if (!compileBedrockGeometry(geometry).elements.count) return null
  // The entity's resting state, as Model Studio shows it: its pose, parts and
  // the texture its render controller picks (a villager's skin, not a mask).
  const state = await loadEntityState(context, owner.path, {
    animationPaths: assets.animationPaths ?? [],
    animationControllerPaths: owner.animationControllerPaths,
    renderControllerPaths: owner.renderControllerPaths
  })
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
  texture: (path: string) => Promise<string | null>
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
  const { base, layers } = await textureLayers(loaded, pass.textures, texture)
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
  texture: (path: string) => Promise<string | null>
): Promise<{ base: string | null; layers: string[] }> {
  const [base = null, ...layers] = await Promise.all(
    references.map(reference => {
      const path = restingTexturePath(loaded.texturePaths, reference)
      return path ? texture(path) : null
    })
  )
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
): Promise<{ model: PreviewModel; texture(path: string): Promise<string | null> }> {
  const textures = new Map<string, ImageData>()
  const main = await decodeFirst(context, decode, loaded.texturePath)
  if (main) textures.set(MAIN_TEXTURE, main)
  /** Decodes by path, shared by the layers and passes that read the same file. */
  const decoded = new Map<string, Promise<string | null>>()
  if (main && loaded.texturePath) {
    textures.set(loaded.texturePath, main)
    decoded.set(loaded.texturePath, Promise.resolve(loaded.texturePath))
  }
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
  const resolvedMaterialTextures = await Promise.all(
    Object.entries(loaded.materialTexturePaths).map(async ([key, path]) => ({
      key,
      image: await decodeFirst(context, decode, path)
    }))
  )
  for (const { key, image } of resolvedMaterialTextures) {
    if (!image) continue
    const url = `feature-preview:${key}`
    textures.set(url, image)
    materialTextures[key] = url
  }
  const model = new PreviewModel(loaded.geometry, textures, {
    materials: loaded.materials,
    textures: materialTextures
  })
  try {
    await model.create()
    model.setGeometryFormat(loaded.formatVersion)
  } catch (error) {
    model.dispose()
    throw error
  }
  return { model, texture }
}

/** A client entity or attachable to stand in another studio's scene, run by its clock. */
export type StageEntity = {
  object: Object3D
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
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
}): Promise<StageEntity | null> {
  const { context } = input
  const loaded = await loadFeatureModel(context, input.owner)
  if (!loaded) return null
  const { model, texture } = await buildFeatureModel(
    context,
    input.drawn
      ? loaded
      : { ...loaded, texturePath: null, materials: {}, materialTexturePaths: {} },
    input.decode
  )
  let disposed = false
  // Textures answered after a newer request, or after disposal, are dropped.
  let layerRequest = 0
  let passRequest = 0
  const applyLayers = async (references: string[]) => {
    const request = ++layerRequest
    const picked = await textureLayers(loaded, references, texture)
    if (disposed || request !== layerRequest) return
    if (picked.base) await model.setTexture(picked.base)
    if (disposed || request !== layerRequest) return
    await model.setTextureLayers(picked.layers)
  }
  const applyPasses = async (requested: EntityPassRequest[]) => {
    const request = ++passRequest
    const passes = await Promise.all(
      requested.map(pass => loadPass(context, loaded, pass, texture))
    )
    if (disposed || request !== passRequest) return
    await model.setGeometryPasses(passes.filter(pass => !!pass))
  }
  const failed = () => {
    // A layer or pass that cannot load leaves the entity drawn without it.
  }
  return {
    object: model.getGroup(),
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
    locator: name => model.getLocator(name) ?? null,
    dispose() {
      disposed = true
      model.dispose()
    }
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
  const { model, texture } = await buildFeatureModel(context, loaded, input.decode)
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
      textureLayers(loaded, references, texture),
      Promise.all(passes.map(pass => loadPass(context, loaded, pass, texture)))
    ])
    if (picked.base) await model.setTexture(picked.base)
    await model.setTextureLayers(picked.layers)
    await model.setGeometryPasses(loadedPasses.filter(pass => !!pass))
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
 * Mount a model owner in Model Studio's viewport on `canvas`: orbit, zoom
 * and its resting pose. Null when it has no renderable model.
 */
export async function mountFeatureModelView(input: {
  canvas: HTMLCanvasElement
  context: ThumbnailContext
  owner: ModelAssetOwner
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
}): Promise<{ dispose(): void } | null> {
  const { canvas, context } = input
  const loaded = await loadFeatureModel(context, input.owner)
  if (!loaded) return null
  let disposed = false
  /** Object URLs of decoded textures by path, revoked with the view. */
  const urls = new Map<string, Promise<string | null>>()
  const textureUrl = (path: string) => {
    if (disposed) return Promise.resolve(null)
    let url = urls.get(path)
    if (!url)
      urls.set(
        path,
        (url = decodeFirst(context, input.decode, path).then(async pixels => {
          if (!pixels || disposed) return null
          const created = await imageDataToPreviewUrl(pixels)
          // Disposed while encoding: its revoke pass already ran.
          if (disposed) {
            URL.revokeObjectURL(created)
            return null
          }
          return created
        }))
      )
    return url
  }
  const [texture, { ModelEditorViewport }] = await Promise.all([
    loaded.texturePath ? textureUrl(loaded.texturePath).then(url => url || '') : '',
    import('@salpland/model-viewer')
  ])
  const viewport = new ModelEditorViewport(canvas, loaded.geometry, texture, {
    antialias: window.devicePixelRatio < 2,
    transparentBackground: true,
    width: canvas.clientWidth || 256,
    height: canvas.clientHeight || 256
  })
  const resize = new ResizeObserver(() => {
    viewport.setSize(canvas.clientWidth, canvas.clientHeight)
    viewport.requestRendering(true)
  })
  const dispose = () => {
    disposed = true
    resize.disconnect()
    viewport.dispose()
    for (const url of urls.values()) void url.then(value => value && URL.revokeObjectURL(value))
  }
  // Requests answered after a newer one, or after disposal, are dropped.
  let layerRequest = 0
  let passRequest = 0
  const applyLayers = async (references: string[]) => {
    const request = ++layerRequest
    const picked = await textureLayers(loaded, references, textureUrl)
    if (disposed || request !== layerRequest) return
    // An unresolved base draws the default texture, not an earlier pick.
    const base = picked.base ?? texture
    if (base) await viewport.setTexture(base)
    if (disposed || request !== layerRequest) return
    viewport.setTextureLayers(picked.layers)
  }
  const applyPasses = async (passes: EntityPassRequest[]) => {
    const request = ++passRequest
    const loadedPasses = await Promise.all(
      passes.map(pass => loadPass(context, loaded, pass, textureUrl))
    )
    if (disposed || request !== passRequest) return
    viewport.setGeometryPasses(loadedPasses.filter(pass => !!pass))
  }
  try {
    await viewport.loadedModel
    viewport.setGeometryFormat(loaded.formatVersion)
    viewport.setEntityState(loaded.state)
    // A preview shows the entity as the game draws it: the parts, materials,
    // texture layers and passes its render controllers pick.
    viewport.setEntityRendering(
      true,
      references => void applyLayers(references),
      passes => void applyPasses(passes)
    )
    viewport.positionCamera()
    resize.observe(canvas)
    return { dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
