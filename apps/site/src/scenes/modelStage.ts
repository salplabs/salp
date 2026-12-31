/**
 * Mobs on the landing page and in guides, drawn by Model Studio's own renderer. The
 * page says where each one stands and how finished it is; this draws that moment.
 */
import {
  Color,
  Group,
  MathUtils,
  Matrix4,
  type Object3D,
  PerspectiveCamera,
  Vector3
} from '@salplabs/scene'
import { Model, EntityDrawList, RigidMesh } from '@salplabs/model-viewer/scene'
import { openEntity, type EntityDraw } from '@salplabs/pyrosome/entity'
import {
  BILLBOARD_STRIDE,
  type BillboardDraw,
  type BillboardSurface
} from '@salplabs/pyrosome/billboards'
import type { StageEffect } from './effect'
import type { Tracks } from './schema'
import { valueAt } from './tracks'

type Geometry = ConstructorParameters<typeof Model>[0]
type Bones = ReturnType<Model['getBoneMap']>

export type StageModel = {
  /** One entry of a geometry file's `minecraft:geometry`. */
  geometry: object
  /** One animation of an animation file. Without it the model holds still. */
  clip?: object
  /** The texture's address. */
  texture: string
  /** The height, in model units, that sits on the given screen position. */
  anchor: number
  /** A bone that shines as far as a placement is `lit`, `y` units from its pivot. */
  glow?: { bone: string; y: number; color: string }
  /** How far unbuilt parts stay from their parent. Without it they hang below the body. */
  apart?: number
  /** Bones that come and go: how much of each there is by step. */
  parts?: Record<string, Tracks['turn']>
  /** A particle effect that rises from one of the bones. */
  effect?: StageEffect
  /** The model stands in water up to this height, in model units, and fades into it below. */
  waterline?: number
  /** Whether `painted` shows the texture part by part. */
  paintable?: boolean
  /** Moves bones on top of the clip. */
  pose?: (bones: Bones, placement: Placement) => void
}

export type Placement<Name extends string = string> = {
  mob: Name
  /** Position as fractions of the viewport from its top left. */
  x: number
  y: number
  /** One model unit as a fraction of the viewport's height. */
  unit: number
  turn: number
  tilt: number
  /** Leans the mob to its side on screen, in radians counterclockwise. */
  roll?: number
  /** Animation speed; 0 holds the resting pose. */
  alive: number
  /** Holds the clip at this second instead of playing it. */
  time?: number
  /** From 0 to 1: parts joined, texture painted, candle or glow burning. */
  built?: number
  painted?: number
  lit?: number
  /** Where the mob looks, from -1 to 1. */
  gaze?: number
  /** Progress in steps, which picks the version of the effect and the parts on show. */
  at?: number
}

const VIEW_HEIGHT = 100
const FIELD_OF_VIEW = 24
const SPARKS = 26
/** Width of a glowing part's light, in model units. */
const GLOW_SIZE = 26
const smooth = (value: number) => value * value * (3 - 2 * value)
const WHITE = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) }
const updatePose = (part: Object3D) => {
  if (part instanceof RigidMesh) part.updatePose()
}

class StageBody extends Model {
  /** Painting reveals nonempty texels in scanline order. Keep only the
   * offsets so scrolling changes one uniform and never uploads pixels. */
  paintOrder() {
    const image = this.texture!.image as HTMLImageElement
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0)
    const { data } = context.getImageData(0, 0, image.width, image.height)
    let count = 0
    for (let i = 3; i < data.length; i += 4) if (data[i]) count++
    const offsets = data.length <= 262144 ? new Uint16Array(count) : new Uint32Array(count)
    count = 0
    for (let i = 3; i < data.length; i += 4) if (data[i]) offsets[count++] = i >>> 2
    return offsets
  }
}

/** Camera looks down -Z. Spark positions are transformed from their parent
 * once. The shared billboard pass handles expansion and scene depth. */
function createLight(parent: Object3D, y: number, color: string, sparks: boolean) {
  const values = new Float32Array((sparks ? SPARKS : 1) * BILLBOARD_STRIDE)
  const glow = new Float32Array(BILLBOARD_STRIDE)
  const tint = new Color(color).convertLinearToSRGB()
  glow.set([0, 0, 0, 0, 0, 0, 1, 1, 1, tint.r, tint.g, tint.b, 1, 0, 0, 1, 1])
  const seeds = new Float32Array(sparks ? SPARKS * 5 : 0)
  for (let i = 0; i < seeds.length; i += 5) {
    seeds[i] = Math.random() * Math.PI * 2
    seeds[i + 1] = 2 + Math.random() * 8
    seeds[i + 2] = 8 + Math.random() * 14
    seeds[i + 3] = 1.4 + Math.random() * 1.8
    seeds[i + 4] = Math.random() * 3
  }
  const point = new Vector3()
  let halo: BillboardDraw | undefined, points: BillboardDraw | undefined
  return (
    surface: BillboardSurface,
    clip: Float32Array<ArrayBuffer>,
    time: number,
    amount: number
  ) => {
    if (amount <= 0) return
    const m = parent.matrixWorld
    const scale = point.setFromMatrixColumn(m, 0).length()
    point.set(0, y, 0).applyMatrix4(m).toArray(glow, 0)
    glow[7] = glow[8] =
      scale * amount * (sparks ? 52 + Math.sin(time * 7) + Math.sin(time * 11) : GLOW_SIZE) * 0.5
    halo ??= surface.batch(WHITE, 1, 'glow')
    halo.draw(clip, glow, 1)
    if (!sparks) return
    const n = Math.min(SPARKS, Math.ceil(amount * SPARKS))
    for (let i = 0; i < n; i++) {
      const j = i * 5,
        k = i * BILLBOARD_STRIDE
      const age = ((time + seeds[j + 4]!) % seeds[j + 3]!) / seeds[j + 3]!
      const angle = seeds[j]! + age,
        r = seeds[j + 1]! * age
      point
        .set(Math.cos(angle) * r, 4 + seeds[j + 2]! * age, Math.sin(angle) * r)
        .applyMatrix4(m)
        .toArray(values, k)
      values[k + 6] = 1
      values[k + 7] = values[k + 8] = scale * 0.5
      values[k + 9] = 1
      values[k + 10] = 1.055 * (0.78 - age * 0.45) ** (1 / 2.4) - 0.055
      values[k + 11] = 1.055 * (0.36 - age * 0.3) ** (1 / 2.4) - 0.055
      values[k + 12] = (1 - age) * Math.min(1, age * 8)
    }
    points ??= surface.batch(WHITE, SPARKS, 'blend')
    points.draw(clip, values, n)
  }
}

async function createMob(source: StageModel) {
  const { clip, texture, anchor, glow, apart: distance } = source
  const geometry = source.geometry as Geometry
  const model = new StageBody(geometry, texture, undefined, 'off')
  await model.create()
  if (clip) {
    model.animator.addAnimation('clip', clip as never)
    model.animator.play('clip')
  }
  model.getGroup().position.y = -anchor
  const list = new EntityDrawList()
  list.waterline = source.waterline
  const body = new Group()
  body.rotation.order = 'ZXY'
  body.add(model.getGroup())

  const bones = model.getBoneMap()
  const paint = source.paintable ? model.paintOrder() : null
  const candle = bones.get('tall')
  const flame = bones.get('flame')
  const burn = candle && createLight(candle, 3, '#ff8a2a', true)
  const shine = glow && createLight(bones.get(glow.bone)!, glow.y, glow.color, false)
  const effect =
    source.effect && (await (await import('./effect')).createEffect(source.effect, bones))
  const parts = Object.entries(source.parts ?? {}).map(([name, track]) => ({
    part: bones.get(name)!,
    track
  }))
  // Unbuilt parts hang away from the body, each in the direction it belongs.
  const first = geometry.bones?.[0]?.name
  const scatter = [...bones].map(([bone, part]) => {
    const { position } = part
    const parent = geometry.bones?.find(({ name }) => name === bone)?.parent
    if (distance && bone === first) return [part, new Vector3()] as const
    if (distance) {
      // A part without a parent belongs to the first one.
      const joint = parent ? position : position.clone().sub(bones.get(first!)!.position)
      return [part, joint.clone().setLength(distance)] as const
    }
    if (!parent) return [part, new Vector3(0, 6, 0)] as const
    return [part, new Vector3(position.x * 0.8, -7, position.z * 0.45)] as const
  })
  let time = 0,
    lit = 1

  return {
    body,
    effect,
    at: 0,
    collect(camera: PerspectiveCamera) {
      body.updateMatrixWorld(true)
      body.traverseVisible(updatePose)
      return list.collect(body, camera)
    },
    light(surface: BillboardSurface, clip: Float32Array<ArrayBuffer>) {
      shine?.(surface, clip, time, lit)
      burn?.(surface, clip, time, lit)
    },
    pose(placement: Placement, delta: number, aspect: number, lag: number) {
      time += delta
      if (placement.time === undefined) model.tick(delta * placement.alive)
      else model.animator.seek('clip', placement.time)
      const apart = 1 - smooth(placement.built ?? 1)
      if (apart > 0)
        for (let i = 0; i < scatter.length; i++) {
          const pair = scatter[i]!
          pair[0].position.addScaledVector(pair[1], apart)
        }
      for (let i = 0; i < parts.length; i++) {
        const { part, track } = parts[i]!
        part.scale.setScalar(Math.max(0.0001, valueAt(track, placement.at ?? 0)))
      }
      if (paint) list.paintedTexels = paint[Math.round((placement.painted ?? 1) * paint.length)]
      source.pose?.(bones, placement)
      const scale = placement.unit * VIEW_HEIGHT
      body.scale.setScalar(scale)
      body.position.set(
        (placement.x - 0.5) * VIEW_HEIGHT * aspect,
        (0.5 - placement.y - lag) * VIEW_HEIGHT,
        0
      )
      body.rotation.set(placement.tilt, placement.turn, placement.roll ?? 0)
      lit = placement.lit ?? 1
      if (burn && flame) {
        flame.rotation.y = -placement.turn
        flame.scale.setScalar(Math.max(0.001, Math.min(1, lit * 2)))
      }
    }
  }
}

/** The part of the page that placements are measured in. */
export type Viewport = { width: number; height: number }

/**
 * A canvas that is part of the page and shows only its own mobs. The browser
 * scrolls it with the text around it, so a mob never trails behind the page;
 * drawing only has to show the piece of the viewport the canvas covers.
 */
export async function createMobStage<Name extends string>(
  canvas: HTMLCanvasElement,
  models: Readonly<Record<Name, StageModel>>
) {
  const camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 1, 2000)
  camera.position.z = VIEW_HEIGHT / (2 * Math.tan(MathUtils.degToRad(FIELD_OF_VIEW / 2)))
  camera.updateMatrixWorld()
  const entries = Object.entries<StageModel>(models)
  const sprites = entries.some(
    ([, m]) => m.effect || m.glow || (m.geometry as Geometry).bones?.some(b => b.name === 'tall')
  )
  let lost = false
  const [renderer, bodies] = await Promise.all([
    openEntity(
      canvas,
      true,
      () => {
        lost = true
        delete canvas.dataset.drawn
      },
      true,
      sprites
    ),
    Promise.all(entries.map(async ([name, model]) => [name, await createMob(model)] as const))
  ])
  const mobs = new Map(bodies)
  const active: Awaited<ReturnType<typeof createMob>>[] = []
  const list: EntityDraw[] = []
  const clip = new Float32Array(16)
  const matrix = new Matrix4()
  let elapsed = 0
  let seen: number | undefined
  const rest = () => {
    if (seen !== undefined || canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = canvas.height = 1
      if (!lost) renderer.draw([])
    }
    seen = undefined
  }
  rest()
  function after(surface: BillboardSurface) {
    surface.begin()
    for (let i = 0; i < active.length; i++) active[i]!.light(surface, clip)
    surface.end()
    for (let i = 0; i < active.length; i++) {
      const mob = active[i]!
      mob.effect?.(surface, camera, mob.body, mob.at, elapsed)
    }
  }
  const draw = (
    placements: Placement<Name>[],
    delta: number,
    bounds: DOMRect,
    { width, height }: Viewport
  ) => {
    if (lost || !width || !height || !bounds.width || !bounds.height) return
    const ratio = Math.min(2, devicePixelRatio || 1)
    const w = Math.max(1, Math.floor(canvas.clientWidth * ratio)),
      h = Math.max(1, Math.floor(canvas.clientHeight * ratio))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    seen = MathUtils.damp(seen ?? bounds.top, bounds.top, 10, delta)
    const lag = (seen - bounds.top) / height
    camera.setViewOffset(width, height, bounds.left, seen, bounds.width, bounds.height)
    matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(clip)
    elapsed = delta
    active.length = placements.length
    let count = 0
    for (let i = 0; i < placements.length; i++) {
      const placement = placements[i]!
      const mob = (active[i] = mobs.get(placement.mob)!)
      mob.at = placement.at ?? 0
      mob.pose(placement, delta, camera.aspect, lag)
      const draws = mob.collect(camera)
      for (let j = 0; j < draws.length; j++) list[count++] = draws[j]!
    }
    list.length = count
    if (count > 1) list.sort(byPass)
    renderer.draw(list, undefined, undefined, sprites ? after : undefined)
  }
  return { draw, rest }
}
function byPass(a: EntityDraw, b: EntityDraw) {
  return Number(a.blend) - Number(b.blend)
}
