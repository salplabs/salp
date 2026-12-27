/**
 * Mobs on the landing page and in guides, drawn by Model Studio's own renderer. The
 * page says where each one stands and how finished it is; this draws that moment.
 */
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DataUtils,
  HalfFloatType,
  Group,
  LinearFilter,
  type Material,
  MathUtils,
  Mesh,
  type Object3D,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer
} from 'three'
import { Model } from '@salpland/model-viewer/three'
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
/** Makes a spark exactly one model pixel wide; three ignores the field of view for points. */
const POINT_SCALE = 1 / Math.tan(MathUtils.degToRad(FIELD_OF_VIEW / 2))
const SPARKS = 26
/** Width of a glowing part's light, in model units. */
const GLOW_SIZE = 26
const CLAY = [122, 124, 132, 255]

const smooth = (value: number) => value * value * (3 - 2 * value)

async function readTexture(url: string): Promise<ImageData> {
  const image = new Image()
  image.src = url
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')!
  context.drawImage(image, 0, 0)
  return context.getImageData(0, 0, image.width, image.height)
}

/** Repaints a model from grey clay to its finished texture, part by part. */
async function createPainter(model: Model, url: string) {
  const finished = await readTexture(url)
  const image = new ImageData(finished.width, finished.height)
  const texels: number[] = []
  for (let at = 0; at < finished.data.length; at += 4) if (finished.data[at + 3]) texels.push(at)
  let shown = -1
  return (amount: number) => {
    const count = Math.round(amount * texels.length)
    if (count === shown) return
    shown = count
    for (const [order, at] of texels.entries())
      image.data.set(order < count ? finished.data.subarray(at, at + 4) : CLAY, at)
    model.setTextureImage(image)
  }
}

/** Added before the last brace of a shader's `main`. */
const append = (shader: string, code: string) => {
  const end = shader.lastIndexOf('}')
  return `${shader.slice(0, end)}${code}\n${shader.slice(end)}`
}

/** Lets the water on the page show through what is below the surface, more with every unit. */
function sink(material: Material, waterline: number) {
  material.onBeforeCompile = shader => {
    shader.uniforms.waterline = { value: waterline }
    shader.vertexShader = `uniform float waterline;\nvarying float depth;\n${append(
      shader.vertexShader,
      'depth = waterline - transformed.y;'
    )}`
    // The canvas has premultiplied colours, so this fades both colour and coverage.
    shader.fragmentShader = `varying float depth;\n${append(
      shader.fragmentShader,
      'if (depth > 0.0) gl_FragColor *= mix(0.6, 0.3, min(1.0, depth / 24.0));'
    )}`
  }
}

/**
 * A soft light in one fixed colour. Only its opacity changes, in full precision,
 * and a little grain hides the steps an 8-bit screen would show in the dark.
 */
function createGlow(color: string) {
  const size = 64
  // Half floats, because phones cannot smooth full ones and would draw a black square.
  const texels = new Uint16Array(size * size * 4).fill(DataUtils.toHalfFloat(1))
  for (let index = 0; index < size * size; index++) {
    const x = (index % size) - (size - 1) / 2
    const y = Math.floor(index / size) - (size - 1) / 2
    const light = 0.36 * Math.max(0, 1 - Math.hypot(x, y) / (size / 2 - 1)) ** 2
    texels[index * 4 + 3] = DataUtils.toHalfFloat(light)
  }
  const map = new DataTexture(texels, size, size, undefined, HalfFloatType)
  map.magFilter = map.minFilter = LinearFilter
  map.needsUpdate = true
  const material = new SpriteMaterial({
    map,
    color,
    transparent: true,
    depthWrite: false,
    depthTest: false
  })
  material.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `#include <opaque_fragment>
      float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      gl_FragColor.a = max(0.0, gl_FragColor.a + grain * min(gl_FragColor.a, 0.012));`
    )
  }
  return material
}

/** A flame's glow and the sparks above it. Each spark's place follows from the time alone. */
function createSparks(parent: Object3D) {
  const seeds = Array.from({ length: SPARKS }, () => ({
    angle: Math.random() * Math.PI * 2,
    reach: 2 + Math.random() * 8,
    rise: 8 + Math.random() * 14,
    life: 1.4 + Math.random() * 1.8,
    offset: Math.random() * 3
  }))
  const places = new BufferAttribute(new Float32Array(SPARKS * 3), 3)
  const colors = new BufferAttribute(new Float32Array(SPARKS * 4), 4)
  const points = new Points(
    new BufferGeometry().setAttribute('position', places).setAttribute('color', colors),
    new PointsMaterial({ vertexColors: true, transparent: true, depthWrite: false })
  )
  points.frustumCulled = false

  const glow = new Sprite(createGlow('#ff8a2a'))
  glow.renderOrder = -1
  glow.position.y = 3
  parent.add(points, glow)

  return (time: number, amount: number, share: number) => {
    points.visible = glow.visible = amount > 0
    glow.scale.setScalar(Math.max(0.01, amount * (52 + Math.sin(time * 7) + Math.sin(time * 11))))
    // Points are sized by the canvas, which may show only a share of the screen.
    points.material.size = (parent.getWorldScale(new Vector3()).x * POINT_SCALE) / share
    for (const [index, seed] of seeds.entries()) {
      const age = ((time + seed.offset) % seed.life) / seed.life
      places.setXYZ(
        index,
        Math.cos(seed.angle + age) * seed.reach * age,
        4 + seed.rise * age,
        Math.sin(seed.angle + age) * seed.reach * age
      )
      const strength = index / SPARKS < amount ? (1 - age) * Math.min(1, age * 8) : 0
      colors.setXYZW(index, 1, 0.78 - age * 0.45, 0.36 - age * 0.3, strength)
    }
    places.needsUpdate = true
    colors.needsUpdate = true
  }
}

async function createMob(source: StageModel) {
  const { clip, texture, anchor, glow, apart: distance } = source
  const geometry = source.geometry as Geometry
  const model = new Model(geometry, texture)
  await model.create()
  if (clip) {
    model.animator.addAnimation('clip', clip as never)
    model.animator.play('clip')
  }
  model.getGroup().position.y = -anchor
  if (source.waterline !== undefined)
    model.getGroup().traverse(part => {
      if (part instanceof Mesh)
        for (const material of [part.material].flat()) sink(material, source.waterline!)
    })
  const body = new Group()
  body.rotation.order = 'ZXY'
  body.add(model.getGroup())

  const bones = model.getBoneMap()
  const paint = source.paintable ? await createPainter(model, texture) : undefined
  const candle = bones.get('tall')
  const burn = candle && createSparks(candle)
  const shine = glow && new Sprite(createGlow(glow.color))
  if (shine) {
    const bone = bones.get(glow.bone)
    if (!bone) throw new Error(`The model has no bone ${glow.bone}`)
    shine.renderOrder = -1
    shine.position.y = glow.y
    bone.add(shine)
  }
  // Loaded only where it is used, so scenes without an effect stay as light as before.
  const effect =
    source.effect && (await (await import('./effect')).createEffect(source.effect, bones))
  // Unbuilt parts hang away from the body, each in the direction it belongs.
  const first = geometry.bones?.[0]?.name
  const scatter = [...bones].map(([bone, { position }]) => {
    const parent = geometry.bones?.find(({ name }) => name === bone)?.parent
    if (distance && bone === first) return [bone, new Vector3()] as const
    if (distance) {
      // A part without a parent belongs to the first one.
      const joint = parent ? position : position.clone().sub(bones.get(first!)!.position)
      return [bone, joint.clone().setLength(distance)] as const
    }
    if (!parent) return [bone, new Vector3(0, 6, 0)] as const
    return [bone, new Vector3(position.x * 0.8, -7, position.z * 0.45)] as const
  })
  let time = 0

  return {
    body,
    effect,
    pose(placement: Placement, delta: number, aspect: number, share: number) {
      time += delta
      if (placement.time === undefined) model.tick(delta * placement.alive)
      else model.animator.seek('clip', placement.time)
      const apart = 1 - smooth(placement.built ?? 1)
      if (apart > 0)
        for (const [bone, away] of scatter) bones.get(bone)?.position.addScaledVector(away, apart)
      for (const [bone, track] of Object.entries(source.parts ?? {})) {
        const part = bones.get(bone)
        if (!part) throw new Error(`The model has no bone ${bone}`)
        // All parts share one mesh, so a missing one is only too small to see.
        part.scale.setScalar(Math.max(0.0001, valueAt(track, placement.at ?? 0)))
      }
      paint?.(placement.painted ?? 1)
      source.pose?.(bones, placement)
      const scale = placement.unit * VIEW_HEIGHT
      body.scale.setScalar(scale)
      body.position.set(
        (placement.x - 0.5) * VIEW_HEIGHT * aspect,
        (0.5 - placement.y) * VIEW_HEIGHT,
        0
      )
      body.rotation.set(placement.tilt, placement.turn, placement.roll ?? 0)
      if (shine) shine.scale.setScalar(Math.max(0.01, (placement.lit ?? 1) * GLOW_SIZE))
      if (burn) {
        const lit = placement.lit ?? 1
        const flame = bones.get('flame')!
        // The flame is a flat plane, so it always turns to the viewer.
        flame.rotation.y = -placement.turn
        flame.scale.setScalar(Math.max(0.001, Math.min(1, lit * 2)))
        burn(time, lit, share)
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
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true })
  const scene = new Scene()
  const camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 1, 2000)
  camera.position.z = VIEW_HEIGHT / (2 * Math.tan(MathUtils.degToRad(FIELD_OF_VIEW / 2)))

  const mobs = new Map(
    await Promise.all(
      Object.entries<StageModel>(models).map(
        async ([name, model]) => [name, await createMob(model)] as const
      )
    )
  )
  for (const { body } of mobs.values()) scene.add(body)

  // Phones run out of graphics memory and then stop painting the page itself, so
  // a canvas only holds full-size buffers while it is on screen.
  const size = new Vector2()
  const fit = (width: number, height: number) => {
    // Zooming or moving the window to another screen changes the ratio.
    const ratio = Math.min(2, devicePixelRatio || 1)
    if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio)
    renderer.getSize(size)
    if (size.x !== width || size.y !== height) renderer.setSize(width, height, false)
  }
  /** Where the canvas seems to be on screen, which decides the angle its mobs are seen from. */
  let seen: number | undefined
  const rest = () => {
    fit(1, 1)
    seen = undefined
  }
  rest()
  // Shaders and textures load now instead of in the middle of a scroll.
  renderer.render(scene, camera)

  const draw = (
    placements: Placement<Name>[],
    delta: number,
    bounds: DOMRect,
    { width, height }: Viewport
  ) => {
    fit(canvas.clientWidth, canvas.clientHeight)
    for (const { body } of mobs.values()) body.visible = false
    camera.aspect = width / height
    // Phones scroll more often than they let a page draw. The angle glides to hide
    // those steps; the mob itself stays exactly where the page has it.
    seen = MathUtils.damp(seen ?? bounds.top, bounds.top, 10, delta)
    const lag = (seen - bounds.top) / height
    camera.setViewOffset(width, height, bounds.left, seen, bounds.width, bounds.height)
    for (const placement of placements) {
      const mob = mobs.get(placement.mob)!
      mob.body.visible = true
      mob.pose({ ...placement, y: placement.y + lag }, delta, camera.aspect, bounds.height / height)
    }
    renderer.render(scene, camera)
    for (const { mob, at = 0 } of placements) {
      const { body, effect } = mobs.get(mob)!
      effect?.(renderer, camera, body, at, delta)
    }
  }
  return { draw, rest }
}
