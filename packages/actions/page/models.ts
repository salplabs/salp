import { geometryEntryFromValue, geometryFormatVersion } from '@salpland/editor-model'
import { ModelEditorViewport, type ISingleAnimation } from '@salpland/model-viewer'
import { resolveEntityState, type EntityState } from '@salpland/model-viewer/core'
import type { CiModelLook } from '@salpland/protocol'
import { Group } from 'three'
import type { Files } from './files'
import { createGround } from './ground'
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

export class ModelView extends ModelEditorViewport implements View {
  /** Radius of what is shown. The base constructor draws a ground before this is set. */
  private footprint = 0

  get reach() {
    return this.camera.position.distanceTo(this.controls.target)
  }

  resize({ width, height }: Size) {
    this.setSize(width, height)
  }

  follow(other: this) {
    this.cameraTween = null
    this.setProjection(other.projection, { notify: false })
    this.camera.position.copy(other.camera.position)
    this.camera.zoom = other.camera.zoom
    this.controls.target.copy(other.controls.target)
    this.camera.updateProjectionMatrix()
    // Takes the new place as seen, or the next frame would report it as a move.
    this.controls.update()
    this.requestRendering()
  }

  onCamera(listener: () => void) {
    return this.addCameraListener(listener)
  }

  setDark(dark: boolean) {
    this.setColorMode(dark ? 'dark' : 'light')
  }

  reset() {
    this.positionCamera(1.15)
    this.requestRendering()
  }

  gameState: EntityState | null = null

  /** Exclusive playback only clears other manual clips. The entity runs underneath them. */
  chooseClip(id: string) {
    this.stopAnimation()
    this.setEntityState(id ? null : this.gameState)
    // A clip may only exist on one side of the comparison.
    if (!id || !this.playAnimation(id, { exclusive: true })) this.resetToBindPose()
  }

  /** Fit the ground and the camera to the model as it stands. */
  settle() {
    const { min, max } = this.sceneBounds()
    this.footprint = Math.max(max.x, -min.x, max.z, -min.z, 0)
    this.setColorMode(this.colorMode)
    this.reset()
  }

  protected override replaceGroundGrid() {
    this.clearGroundGrid()
    const footprint = Number.isFinite(this.footprint) ? this.footprint : 0
    const ground = createGround({
      cell: 16,
      reach: Math.max(112, footprint * 4),
      shadow: footprint * 1.5,
      dark: this.colorMode === 'dark'
    })
    this.groundGrid = new Group().add(ground)
    this.groundGrid.visible = this.displayOptions.grid
    this.scene.add(this.groundGrid)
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
  const texture = look.textures[0]
  const view = new ModelView(
    canvas,
    geometry as never,
    texture === undefined ? BLANK : await files.url(texture),
    { ...size, antialias: true, colorMode: dark ? 'dark' : 'light', transparentBackground: true }
  )
  await view.loadedModel
  view.setGeometryFormat(geometryFormatVersion(document))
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
    view.gameState = state
    view.setEntityState(state)
    const stem = (path: string) => path.replace(/\.\w+$/, '')
    const picked = look.textures.find(
      index => state.texture && stem(files.path(index)).endsWith(`/${state.texture}`)
    )
    if (picked !== undefined && picked !== texture) await view.setTexture(await files.url(picked))
  }
  view.loadAnimations(clips)
  view.settle()
  return view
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
