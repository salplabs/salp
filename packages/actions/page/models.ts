import { geometryEntryFromValue, geometryFormatVersion } from '@salpland/editor-model'
import type {
  ISingleAnimation,
  ModelViewerCameraState,
  ModelViewerCameraView,
  ModelViewerProjection
} from '@salpland/model-viewer'
import { Model, ModelSurface } from '@salpland/model-viewer/three'
import { resolveEntityState, type EntityState } from '@salpland/model-viewer/core'
import type { CiModelLook } from '@salpland/protocol'
import type { Files } from './files'
import type { Size, View } from './view'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** A model that nothing textures. */
const BLANK =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path fill="#9aa4b2" d="M0 0h16v16H0z"/></svg>'
  )

export class ModelView implements View {
  gameState: EntityState | null = null
  private readonly surface: ModelSurface
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly model: Model,
    size: Size
  ) {
    this.surface = new ModelSurface(canvas, model, 0.92)
    this.resize(size)
  }
  async open(dark: boolean) {
    await this.surface.open(true)
    this.setDark(dark)
  }
  get reach() {
    return this.surface.reach
  }
  resize({ width, height }: Size) {
    this.canvas.style.width = width + 'px'
    this.canvas.style.height = height + 'px'
    this.surface.resize(width, height, Math.min(devicePixelRatio || 1, 2))
  }
  follow(other: this) {
    this.surface.follow(other.surface)
  }
  onCamera(listener: () => void) {
    return this.surface.addCameraListener(listener)
  }
  addCameraListener(listener: (state: ModelViewerCameraState) => void) {
    return this.surface.addCameraListener(listener)
  }
  setCameraView(view: ModelViewerCameraView) {
    this.surface.setCameraView(view)
  }
  setProjection(next: ModelViewerProjection) {
    this.surface.setProjection(next)
  }
  setDark(dark: boolean) {
    this.surface.setGround(dark)
  }
  reset() {
    this.surface.reset()
  }
  dispose() {
    this.surface.dispose()
    this.model.dispose()
  }
  listAnimationIds() {
    return this.model.animator.listAnimationIds()
  }
  setClipPlaying(id: string, playing: boolean) {
    this.model.animator.setClipPlaying(id, playing)
    this.surface.invalidate(true)
  }
  pauseAnimation(id: string) {
    this.model.animator.pause(id)
    this.surface.invalidate(true)
  }
  seekAnimation(id: string, time: number) {
    this.model.animator.seek(id, time)
    this.surface.invalidate(true)
  }
  getAnimationState() {
    const animator = this.model.animator
    const id = animator.getActiveAnimationId() ?? animator.listAnimationIds()[0]
    const animation = id ? animator.getAnimation(id) : undefined
    return {
      time: animation?.currentTime ?? 0,
      length: animation?.length ?? 0,
      playing: animation?.running ?? false
    }
  }
  chooseClip(id: string) {
    const animator = this.model.animator
    animator.stop()
    animator.setEntity(id ? null : this.gameState)
    if (!id || !animator.play(id, { exclusive: true })) animator.resetToBindPose()
    this.surface.invalidate(true)
  }
}

/** Entries under `root` of all files at `indexes`; earlier files win. */
function entries(files: Files, indexes: number[], root: string): Json {
  const found: Json = {}
  for (const index of indexes) {
    const document = files.json(index)
    const own = isObject(document) ? document[root] : undefined
    if (isObject(own)) Object.assign(found, { ...own, ...found })
  }
  return found
}

export const clipsOf = (files: Files, look: CiModelLook | null) =>
  look ? (entries(files, look.animations, 'animations') as Record<string, ISingleAnimation>) : {}

/** Draw `look` as it stands in the game. */
export async function openModel(
  canvas: HTMLCanvasElement,
  files: Files,
  look: CiModelLook,
  size: Size,
  dark: boolean
): Promise<ModelView> {
  const document = files.json(look.geometry)
  const geometry = geometryEntryFromValue(document, look.identifier)
  if (!geometry) throw new Error(`${look.identifier} can’t be read`)
  let texture = look.textures[0]
  let gameState: EntityState | null = null
  const clips = clipsOf(files, look)
  const definition = look.owner === null ? undefined : files.json(look.owner)
  const body = isObject(definition) ? Object.values(definition).find(isObject) : undefined
  // Blocks have no animations or controllers.
  if (body && !('minecraft:block' in (definition as Json))) {
    const controllers = entries(files, look.animationControllers, 'animation_controllers')
    const renderers = entries(files, look.renderControllers, 'render_controllers')
    const state = await resolveEntityState(body.description, {
      animationController: async id => controllers[id],
      renderController: async id => renderers[id],
      animations: async ids =>
        Object.fromEntries(ids.filter(id => id in clips).map(id => [id, clips[id]]))
    })
    gameState = state
    const stem = (path: string) => path.replace(/\.\w+$/, '')
    const picked = look.textures.find(
      index => state.texture && stem(files.path(index)).endsWith(`/${state.texture}`)
    )
    if (picked !== undefined) texture = picked
  }
  const model = new Model(
    geometry as never,
    texture === undefined ? BLANK : await files.url(texture),
    undefined,
    'off'
  )
  const view = new ModelView(canvas, model, size)
  try {
    await model.create()
    model.setGeometryFormat(geometryFormatVersion(document))
    view.gameState = gameState
    model.animator.setEntity(gameState)
    for (const id in clips) model.animator.addAnimation(id, clips[id]!)
    await view.open(dark)
    return view
  } catch (error) {
    view.dispose()
    throw error
  }
}

/** Bones and cubes of a model. */
export function modelCounts(files: Files, look: CiModelLook) {
  const geometry = geometryEntryFromValue(files.json(look.geometry), look.identifier)
  const bones = (geometry as { bones?: { cubes?: unknown[] }[] } | null | undefined)?.bones ?? []
  return {
    bones: bones.length,
    cubes: bones.reduce((sum, bone) => sum + (bone.cubes?.length ?? 0), 0)
  }
}
