import { Jsonc } from '@salplabs/json-source'
import {
  DEFAULT_PARTICLE_PREVIEW_SETTINGS,
  applyParticleEffectEdit,
  inferParticleDuration
} from '@salplabs/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK as BLOCK,
  parseParticleDocument
} from '@salplabs/particle-renderer/core'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import type { BillboardSurface } from '@salplabs/pyrosome/billboards'
import { frameLoop } from '@salplabs/pyrosome/orbit'
import { openBillboardSurface } from '@salplabs/pyrosome/billboardSurface'
import { ParticleDrawList } from '@salplabs/particle-renderer'
import { spriteTextureBytes } from '../particleSpriteTexture'
import {
  PARTICLE_SPRITE_LAYOUT,
  type ParticleStudioSprite,
  type ParticleStudioTemplate
} from '../particleStudioData'
import { createParticleStageRun } from './particleStageScene'
import { particleTraceInput } from './particleTraces'

const FRAME_MS = 1000 / 30
/** Pixels of one example, twice the size it is shown at. */
const EXAMPLE_SIZE = { width: 320, height: 200 }
/** Seconds a looping example is in when it first shows, so it never starts empty. */
const LEAD_SECONDS = 1.5
/** The most an example shows at once, in model units. */
const WIDEST = 3.5 * BLOCK
/** Seconds of rest before a one-shot example plays again. */
const REST_SECONDS = 0.5

type Playing = {
  runtime: ParticleRuntime
  matrix: Float32Array<ArrayBuffer>
  list: ParticleDrawList
  /** Seconds one run takes, or `null` when it goes on by itself. */
  length: number | null
  time: number
}
type Example = {
  template: ParticleStudioTemplate
  canvas: HTMLCanvasElement
  onDrawn: () => void
  visible: boolean
  state: Playing | 'loading' | 'failed' | null
}

/** What applying the template would put into a new file. */
function templateSource(template: ParticleStudioTemplate): Record<string, unknown> {
  const effect = applyParticleEffectEdit(
    new Jsonc('{"particle_effect":{"description":{"identifier":"example:example"}}}'),
    {
      kind: 'template',
      template,
      texture: template.sprite.value,
      mode: template.sprite.mode,
      layout: PARTICLE_SPRITE_LAYOUT
    }
  )
  return JSON.parse(effect!.source) as Record<string, unknown>
}

/**
 * Plays the start gallery's examples. All share one renderer that draws them
 * in turn, since a browser allows only a few WebGL contexts; only examples on
 * screen run. `still` shows one frame of each instead.
 */
export function createParticleGallery(options: { still: boolean }) {
  const examples = new Set<Example>()
  const sprites: { sprite: ParticleStudioSprite; bytes: Promise<Uint8Array> }[] = []
  let renderer: BillboardSurface | null = null
  let starting = false
  let failures = 0
  let disposed = false
  const frames = frameLoop((_seconds, now) => frame(now))
  let last = 0

  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(entries => {
          for (const entry of entries)
            for (const example of examples)
              if (example.canvas === entry.target) example.visible = entry.isIntersecting
          schedule()
        })
      : null

  function spriteBytes(sprite: ParticleStudioSprite): Promise<Uint8Array> {
    let entry = sprites.find(candidate => candidate.sprite === sprite)
    if (!entry) sprites.push((entry = { sprite, bytes: spriteTextureBytes(sprite) }))
    return entry.bytes
  }

  async function load(example: Example) {
    example.state = 'loading'
    let runtime: ParticleRuntime | null = null
    try {
      const [three, particles] = await Promise.all([
        import('~/workbench/preview/scenePrimitives'),
        import('@salplabs/particle-renderer')
      ])
      const isCurrent = () => !disposed && examples.has(example)
      if (!isCurrent()) return
      const { template } = example
      const document = { path: template.value, source: templateSource(template) }
      const config = parseParticleDocument(document)
      const settings = { ...DEFAULT_PARTICLE_PREVIEW_SETTINGS, ...template.preview }
      const looping = config.lifetimeMode === 'looping'
      const trace = await particles.traceParticleEffect(
        particleTraceInput({
          document,
          config,
          run: createParticleStageRun(settings),
          anchor: new three.Group(),
          fired: null,
          duration: Math.min(6, inferParticleDuration(config) + 1),
          isCurrent
        })
      )
      if (!isCurrent()) return
      const ends = Math.max(0, ...trace.lives.map(life => life.diedAt ?? 0))
      const run = createParticleStageRun(settings)
      runtime = new particles.ParticleRuntime({
        ...run.runtime,
        assets: { resolveTexture: async () => ({ bytes: await spriteBytes(template.sprite) }) }
      })
      const anchor = new three.Group()
      const camera = new three.PerspectiveCamera(
        35,
        EXAMPLE_SIZE.width / EXAMPLE_SIZE.height,
        0.1,
        4000
      )
      const box = new three.Box3()
      if (trace.bounds)
        box.set(new three.Vector3(...trace.bounds.min), new three.Vector3(...trace.bounds.max))
      else box.setFromCenterAndSize(new three.Vector3(), new three.Vector3(BLOCK, BLOCK, BLOCK))
      const center = box.getCenter(new three.Vector3())
      const size = box.getSize(new three.Vector3())
      // Fit the height rather than the diagonal, and go into weather: its extent says little.
      const width = Math.min(Math.max(size.x, size.z), WIDEST)
      const reach = Math.max(Math.min(size.y, WIDEST), width / camera.aspect, BLOCK / 2)
      camera.position
        .copy(center)
        .addScaledVector(
          new three.Vector3(0.5, 0.35, 1).normalize(),
          reach / 2 / Math.tan((camera.fov * Math.PI) / 360) + width / 4
        )
      camera.lookAt(center)
      camera.updateMatrixWorld()
      runtime.setCamera(camera)
      await runtime.loadEffect(document, run.instance(config, anchor))
      const busiest = trace.alive.indexOf(trace.peak) * trace.step
      const time = options.still ? busiest || ends / 2 : looping ? LEAD_SECONDS : 0
      if (time) await runtime.seek(time)
      if (disposed || !examples.has(example)) return runtime.dispose()
      example.state = {
        runtime,
        matrix: new Float32Array(
          new three.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
            .elements
        ),
        list: new ParticleDrawList(),
        length: looping ? null : ends + REST_SECONDS,
        time
      }
      if (options.still) draw(example, example.state)
      schedule()
    } catch {
      // The card keeps its icon.
      runtime?.dispose()
      example.state = 'failed'
    }
  }

  function draw(example: Example, playing: Playing) {
    const context = example.canvas.getContext('2d')
    if (!renderer || !context) return
    playing.list.render(renderer, playing.runtime, playing.matrix)
    const { width, height } = EXAMPLE_SIZE
    context.clearRect(0, 0, width, height)
    context.drawImage(renderer.canvas, 0, 0, width, height)
    example.onDrawn()
  }

  function frame(now: number) {
    if (now - last >= FRAME_MS - 1) {
      const delta = Math.min(0.1, last ? (now - last) / 1000 : 0)
      last = now
      for (const example of examples) {
        if (!example.visible) continue
        const { state } = example
        if (state === null) void load(example)
        else if (typeof state === 'object' && !options.still) {
          state.time += delta
          if (state.length !== null && state.time > state.length) {
            state.time = 0
            void state.runtime.reset()
          } else state.runtime.advance(delta)
          draw(example, state)
        }
      }
    }
    return plays()
  }

  /** Whether an example on screen has to load or moves. */
  function plays() {
    if (renderer)
      for (const { visible, state } of examples)
        if (visible && (state === null || (typeof state === 'object' && !options.still)))
          return true
    last = 0
    return false
  }

  function schedule() {
    if (plays()) frames.request()
  }

  function lost() {
    if (disposed) return
    frames.rest()
    for (const { state } of examples) if (state && typeof state === 'object') state.list.dispose()
    renderer?.dispose()
    renderer = null
    if (++failures <= 2) void start()
  }

  async function start() {
    if (starting || disposed || renderer) return
    starting = true
    const { width, height } = EXAMPLE_SIZE
    try {
      renderer = await openBillboardSurface(width, height, lost, undefined, failures > 0)
      if (disposed) {
        renderer?.dispose()
        renderer = null
        return
      }
      if (options.still)
        for (const example of examples) {
          if (example.state && typeof example.state === 'object') draw(example, example.state)
        }
      schedule()
    } catch {
      renderer?.dispose()
      renderer = null
    } finally {
      starting = false
    }
  }

  return {
    /** Play a template on a canvas until the returned function is called. */
    show(template: ParticleStudioTemplate, canvas: HTMLCanvasElement, onDrawn: () => void) {
      if (!canvas.getContext('2d')) return () => {}
      canvas.width = EXAMPLE_SIZE.width
      canvas.height = EXAMPLE_SIZE.height
      const example: Example = { template, canvas, onDrawn, visible: !observer, state: null }
      examples.add(example)
      observer?.observe(canvas)
      if (renderer) schedule()
      else void start()
      return () => {
        examples.delete(example)
        observer?.unobserve(canvas)
        if (example.state && typeof example.state === 'object') {
          example.state.list.dispose()
          example.state.runtime.dispose()
        }
      }
    },
    dispose() {
      disposed = true
      frames.dispose()
      observer?.disconnect()
      for (const { state } of examples)
        if (state && typeof state === 'object') {
          state.list.dispose()
          state.runtime.dispose()
        }
      examples.clear()
      renderer?.dispose()
      renderer = null
    }
  }
}

export type ParticleGallery = ReturnType<typeof createParticleGallery>
