import { ParticleRuntime } from '@salpland/particle-renderer/three'
import type { CiParticleLook } from '@salpland/protocol'
import { Box3, Color, PerspectiveCamera, Scene, Sphere, Vector3, WebGLRenderer } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Files } from './files'
import { createGround, type Ground } from './ground'
import type { Size, View } from './view'

const PERIOD = 6
/** Bounds hold the centres of particles, so leave room for their size. */
const MARGIN = 3.4

/** One renderer for both sides: browsers limit how many a page has. */
let shared: WebGLRenderer | undefined

export class ParticleView implements View {
  private readonly scene = new Scene()
  private readonly camera = new PerspectiveCamera(45, 1, 0.01, 2000)
  private runtime: ParticleRuntime | undefined
  private readonly controls: OrbitControls
  private ground: Ground | undefined
  private sphere = new Sphere(new Vector3(), 1)

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly files: Files,
    private readonly look: CiParticleLook,
    size: Size,
    private dark: boolean
  ) {
    this.controls = new OrbitControls(this.camera, canvas)
    this.resize(size)
  }

  get reach() {
    return this.camera.position.distanceTo(this.controls.target)
  }

  resize({ width, height }: Size) {
    const ratio = Math.min(devicePixelRatio, 2)
    this.canvas.width = width * ratio
    this.canvas.height = height * ratio
    this.canvas.style.width = `${width}px`
    this.canvas.style.height = `${height}px`
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  follow(other: this) {
    this.camera.position.copy(other.camera.position)
    this.controls.target.copy(other.controls.target)
    this.controls.update()
  }

  onCamera(listener: () => void) {
    this.controls.addEventListener('change', listener)
    return () => this.controls.removeEventListener('change', listener)
  }

  setDark(dark: boolean) {
    this.dark = dark
    this.ground?.removeFromParent()
    this.ground?.geometry.dispose()
    this.ground?.material.dispose()
    this.ground = createGround({
      cell: 1,
      reach: Math.max(4, this.sphere.radius * 6),
      shadow: 0,
      dark
    })
    this.scene.add(this.ground)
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
    this.scene.add(runtime.renderRoot)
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
      if (this.runtime) bounds.expandByObject(this.runtime.renderRoot)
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
    this.camera.position
      .copy(center)
      .add(new Vector3(-0.5, 0.35, -0.8).normalize().multiplyScalar(distance))
    this.controls.target.copy(center)
    this.controls.update()
  }

  draw(seconds: number) {
    this.camera.updateMatrixWorld()
    this.runtime?.setCamera(this.camera)
    if (seconds > 0) this.runtime?.advance(seconds)
    const { width, height } = this.canvas
    shared ??= new WebGLRenderer({ alpha: true, antialias: true })
    shared.setClearColor(new Color(0), 0)
    shared.setSize(width, height, false)
    shared.render(this.scene, this.camera)
    const context = this.canvas.getContext('2d')!
    context.clearRect(0, 0, width, height)
    context.drawImage(shared.domElement, 0, 0)
  }

  stop() {
    this.runtime?.renderRoot.removeFromParent()
    this.runtime?.dispose()
    this.runtime = undefined
  }

  dispose() {
    this.stop()
    this.controls.dispose()
    this.ground?.geometry.dispose()
    this.ground?.material.dispose()
  }
}

/** Frame all views alike, from their largest effect. */
export async function frameParticles(views: readonly ParticleView[]) {
  const spheres = await Promise.all(views.map(view => view.measure()))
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
