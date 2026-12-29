import {
  ParticleRuntime,
  ParticleDrawList,
  expandBillboardBounds
} from '@salpland/particle-renderer/three'
import type { CiParticleLook } from '@salpland/protocol'
import { Box3, PerspectiveCamera, Matrix4, Sphere, Vector3 } from 'three'
import { orbit } from '@salpland/pyrosome/orbit'
import { openBillboardSurface, type BillboardSurface } from '@salpland/pyrosome/billboards'
import type { Files } from './files'

import type { Size, View } from './view'

const PERIOD = 6
/** Bounds hold the centres of particles, so leave room for their size. */
const MARGIN = 3.4

export class ParticleView implements View {
  private surface: BillboardSurface | null = null
  private readonly list = new ParticleDrawList()
  private readonly matrix = new Float32Array(16)
  private readonly clip = new Matrix4()
  private readonly axes = new Float32Array(16)
  private readonly target = new Vector3()
  private readonly snapshot = new Float64Array(6)
  private readonly grid = new Float32Array([1, 4, 0, 0])
  private dirty = true
  private moved = false
  private listener: (() => void) | undefined
  private lost = false
  private readonly camera = new PerspectiveCamera(45, 1, 0.01, 2000)
  private runtime: ParticleRuntime | undefined
  private readonly controls: ReturnType<typeof orbit>
  private sphere = new Sphere(new Vector3(), 1)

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
        this.dirty = true
        this.moved = true
      },
      this.camera.fov
    )
    this.resize(size)
  }

  get reach() {
    return this.controls.distance
  }

  resize({ width, height }: Size) {
    const ratio = Math.min(devicePixelRatio, 2)
    const w = Math.max(1, Math.floor(width * ratio)),
      h = Math.max(1, Math.floor(height * ratio))
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    this.dirty = true
    this.canvas.style.width = `${width}px`
    this.canvas.style.height = `${height}px`
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  follow(other: this) {
    other.controls.snapshot(this.snapshot)
    this.controls.restore(this.snapshot)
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
    this.dirty = true
  }

  private updateCamera() {
    const a = this.axes
    const moving = this.controls.write(a)
    this.camera.position.fromArray(a, 12)
    this.camera.up.fromArray(a, 4)
    this.camera.lookAt(this.target.set(a[12]! - a[8]!, a[13]! - a[9]!, a[14]! - a[10]!))
    this.camera.updateMatrixWorld()
    this.clip
      .multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse)
      .toArray(this.matrix)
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
    const bounds = new Box3()
    await this.restart()
    for (let step = 0; step < 90; step++) {
      this.runtime?.advance(1 / 30)
      if (this.runtime)
        for (const effect of this.runtime.effects) {
          const batch = effect.billboardBatch
          if (batch) expandBillboardBounds(bounds, batch.data, batch.count)
        }
    }
    const sphere = bounds.getBoundingSphere(new Sphere())
    return Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere : undefined
  }

  /** Show an effect of this size. */
  frame(sphere: Sphere) {
    this.sphere = new Sphere(sphere.center, Math.max(sphere.radius, 0.1))
    this.setDark(this.dark)
    this.reset()
  }

  reset() {
    const { center, radius } = this.sphere
    const narrow = Math.min(1, this.camera.aspect)
    const distance = (MARGIN * radius) / Math.sin((this.camera.fov * Math.PI) / 360) / narrow
    this.controls.frame(center.x, center.y, center.z, distance, [-0.5, 0.35, -0.8])
    this.dirty = this.moved = true
    this.updateCamera()
    this.dirty = true
  }

  draw(seconds: number) {
    if (!this.runtime || !this.surface || this.lost || (!seconds && !this.dirty)) return
    if (this.dirty) this.updateCamera()
    this.runtime.advance(seconds, this.camera)
    this.list.render(this.surface, this.runtime, this.matrix, this.grid)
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
  for (const view of views) view.frame(largest ?? new Sphere(new Vector3(), 1))
}

/** Plays the views together, over and over. */
export class ParticleClock {
  playing = true
  private frame: number | undefined
  private last = performance.now()
  private elapsed = 0
  private restarting: Promise<unknown> | undefined

  constructor(private readonly views: readonly ParticleView[]) {
    void this.restart()
    this.frame = requestAnimationFrame(this.tick)
  }

  async restart() {
    this.elapsed = 0
    const restarting = Promise.all(this.views.map(view => view.restart()))
    this.restarting = restarting
    await restarting
    if (this.restarting === restarting) this.restarting = undefined
  }

  dispose() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
  }

  private readonly tick = (now: number) => {
    const seconds = this.playing && !this.restarting ? Math.min(0.1, (now - this.last) / 1000) : 0
    this.last = now
    this.elapsed += seconds
    // The old frame stays while the effect loads again.
    if (!this.restarting) for (const view of this.views) view.draw(seconds)
    if (this.elapsed > PERIOD) void this.restart()
    this.frame = requestAnimationFrame(this.tick)
  }
}
