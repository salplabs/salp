import {
  ParticleRuntime,
  ParticleDrawList,
  expandBillboardBounds
} from '@salplabs/particle-renderer'
import type { CiParticleLook } from '@salplabs/protocol'
import { Vector3 } from '@salplabs/pyrosome/spatial'
import { frameLoop, orbit, OrbitCamera } from '@salplabs/pyrosome/orbit'
import type { BillboardSurface } from '@salplabs/pyrosome/billboards'
import { openBillboardSurface } from '@salplabs/pyrosome/billboardSurface'
import type { Files } from './files'

import type { Size, View } from './view'

const FOV = 45
type Sphere = { center: Vector3; radius: number }
const PERIOD = 6
/** Bounds hold the centres of particles, so leave room for their size. */
const MARGIN = 3.4

export class ParticleView implements View {
  private surface: BillboardSurface | null = null
  private readonly list = new ParticleDrawList()
  private aspect = 1
  private readonly grid = new Float32Array([1, 4, 0, 0])
  private dirty = true
  private moved = false
  private listener: (() => void) | undefined
  private lost = false
  private readonly camera = new OrbitCamera()
  private runtime: ParticleRuntime | undefined
  private readonly controls: ReturnType<typeof orbit>
  /** Asks the clock that plays this view for a frame. */
  request = () => {}
  private sphere = { center: new Vector3(), radius: 1 }

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly files: Files,
    private readonly look: CiParticleLook,
    size: Size,
    private dark: boolean
  ) {
    this.controls = orbit(
      canvas,
      () => {
        this.moved = true
        this.invalidate()
      },
      FOV
    )
    this.resize(size)
  }

  private invalidate() {
    this.dirty = true
    this.request()
  }

  get reach() {
    return this.controls.state.radius
  }

  resize({ width, height }: Size) {
    const ratio = Math.min(devicePixelRatio, 2)
    const w = Math.max(1, Math.floor(width * ratio)),
      h = Math.max(1, Math.floor(height * ratio))
    this.canvas.style.width = `${width}px`
    this.canvas.style.height = `${height}px`
    this.aspect = width / height
    if (this.canvas.width === w && this.canvas.height === h) return
    this.canvas.width = w
    this.canvas.height = h
    this.dirty = true
    // Resizing clears the canvas. WebKit may need more than this one frame to show the new picture.
    this.draw(0, 0)
    this.request()
  }

  follow(other: this) {
    this.controls.follow(other.controls)
    this.moved = false
  }

  onCamera(listener: () => void) {
    this.listener = listener
    return () => {
      this.listener = undefined
    }
  }

  setDark(dark: boolean) {
    this.dark = dark
    this.grid[1] = Math.max(4, this.sphere.radius * 6)
    this.grid[3] = dark ? 1 : 0
    this.invalidate()
  }

  private updateCamera(seconds: number) {
    const moving = this.camera.update(this.controls, 2000, seconds)
    this.dirty = moving
    if (this.moved) this.listener?.()
    this.moved = moving
  }

  async connect() {
    this.surface = await openBillboardSurface(
      this.canvas.width,
      this.canvas.height,
      () => {
        this.lost = true
      },
      undefined,
      false,
      this.canvas
    )
    if (!this.surface) throw new Error('Particle rendering unavailable.')
  }

  /** Start over with the same random numbers, so both sides stay comparable. */
  async restart() {
    this.stop()
    const { definition, texture } = this.look
    const runtime = new ParticleRuntime({
      seed: 7,
      maxParticles: 500,
      assets: {
        resolveTexture: async () =>
          texture === null
            ? null
            : { url: await this.files.url(texture), resolvedPath: this.files.path(texture) }
      }
    })
    this.runtime = runtime
    this.dirty = true
    runtime.setCamera(this.camera)
    const source = structuredClone(this.files.json(definition)) as Record<string, unknown>
    await runtime.loadEffect({ path: this.files.path(definition), source })
  }

  /** How far the effect reaches in its first seconds. */
  async measure() {
    const bounds = {
      min: new Vector3(Infinity, Infinity, Infinity),
      max: new Vector3(-Infinity, -Infinity, -Infinity)
    }
    await this.restart()
    for (let step = 0; step < 90; step++) {
      this.runtime?.advance(1 / 30)
      if (this.runtime)
        for (const effect of this.runtime.effects) {
          const batch = effect.billboardBatch
          if (batch) expandBillboardBounds(bounds, batch.stream, batch.count, batch.centersOnly)
        }
    }
    const { min, max } = bounds
    const radius = min.distanceTo(max) * 0.5
    const sphere = { center: min.addScaledVector(max.sub(min), 0.5), radius }
    return Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere : undefined
  }

  /** Show an effect of this size. */
  frame(sphere: Sphere) {
    this.sphere = { center: sphere.center, radius: Math.max(sphere.radius, 0.1) }
    this.setDark(this.dark)
    this.reset()
  }

  reset() {
    const { center, radius } = this.sphere
    const narrow = Math.min(1, this.aspect)
    const distance = (MARGIN * radius) / Math.sin((FOV * Math.PI) / 360) / narrow
    this.controls.frame(center.x, center.y, center.z, distance, [-0.5, 0.35, -0.8])
    this.moved = true
    this.updateCamera(0)
    this.invalidate()
  }

  /** `elapsed` moves the camera, `seconds` the effect. Says whether the camera still moves. */
  draw(elapsed: number, seconds: number) {
    if (!this.runtime || !this.surface || this.lost) return false
    if (this.dirty) this.updateCamera(elapsed)
    this.runtime.advance(seconds, this.camera)
    this.list.render(this.surface, this.runtime, this.camera.clip, this.grid)
    return this.dirty
  }

  stop() {
    this.list.dispose()
    this.runtime?.dispose()
    this.runtime = undefined
  }

  dispose() {
    this.stop()
    this.controls.dispose()
    this.surface?.dispose()
    this.surface = null
  }
}

/** Frame all views alike, from their largest effect. */
export async function frameParticles(views: readonly ParticleView[]) {
  const results = await Promise.allSettled([
    ...views.map(view => view.measure()),
    ...views.map(view => view.connect())
  ])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  const spheres = results.flatMap(result =>
    result.status === 'fulfilled' && result.value ? [result.value] : []
  )
  const largest = spheres
    .filter(sphere => sphere !== undefined)
    .sort((a, b) => b.radius - a.radius)[0]
  for (const view of views) view.frame(largest ?? { center: new Vector3(), radius: 1 })
}

/** Plays the views together, over and over. */
export class ParticleClock {
  private running = true
  private readonly frames = frameLoop(seconds => this.draw(seconds))
  private elapsed = 0
  private restarting: Promise<unknown> | undefined

  constructor(private readonly views: readonly ParticleView[]) {
    for (const view of views) view.request = this.frames.request
    void this.restart()
  }

  get playing() {
    return this.running
  }
  set playing(value: boolean) {
    this.running = value
    this.frames.request()
  }

  async restart() {
    this.elapsed = 0
    const restarting = Promise.all(this.views.map(view => view.restart()))
    this.restarting = restarting
    await restarting
    if (this.restarting !== restarting) return
    this.restarting = undefined
    this.frames.request()
  }

  dispose() {
    this.frames.dispose()
  }

  private draw(elapsed: number) {
    // The old frame stays while the effect loads again.
    if (this.restarting) return false
    const seconds = this.running ? elapsed : 0
    this.elapsed += seconds
    let moving = this.running
    for (const view of this.views) if (view.draw(elapsed, seconds)) moving = true
    if (this.elapsed > PERIOD) void this.restart()
    return moving
  }
}
