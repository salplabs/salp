import {
  DEFAULT_PARTICLE_PREVIEW_SETTINGS,
  applyParticleEffectEdit,
  inferParticleDuration
} from '@salpland/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK as BLOCK,
  parseParticleDocument
} from '@salpland/particle-renderer/core'
import type { ParticleRuntime } from '@salpland/particle-renderer'
import type { BillboardSurface } from '@salpland/pyrosome/billboards'
import { framePlan } from '@salpland/gpu'
import { openBillboardSurface } from '@salpland/pyrosome/billboards'
import { ParticleDrawList } from '@salpland/particle-renderer'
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
  const text = applyParticleEffectEdit(
    '{"particle_effect":{"description":{"identifier":"example:example"}}}',
    {
      kind: 'template',
      template,
      texture: template.sprite.value,
      mode: template.sprite.mode,
      layout: PARTICLE_SPRITE_LAYOUT
    }
  )
  return JSON.parse(text!) as Record<string, unknown>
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
  const layout = 1,
    animate = 2,
    paint = 4
  const frames = framePlan([paint, paint], frame, true)
  let grid: HTMLElement | undefined
  let surface: Awaited<ReturnType<typeof import('./gallerySurface').gallerySurface>>
  let timer: ReturnType<typeof setTimeout> | undefined
  const resize =
    typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule(layout)) : null
  let last = 0

  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(entries => {
          for (const entry of entries)
            for (const example of examples)
              if (example.canvas === entry.target) example.visible = entry.isIntersecting
          schedule(layout)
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
        import('~/shared/preview/scenePrimitives'),
        import('@salpland/particle-renderer')
      ])
      if (disposed || !examples.has(example)) return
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
          duration: Math.min(6, inferParticleDuration(config) + 1)
        })
      )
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
      schedule(surface?.renderer.canvas.hidden ? layout : paint)
    } catch {
      // The card keeps its icon.
      runtime?.dispose()
      example.state = 'failed'
    }
  }

  function draw(example: Example, playing: Playing) {
    if (surface) {
      if (surface.select(example)) {
        playing.list.render(surface.renderer, playing.runtime, playing.matrix)
        example.onDrawn()
      }
      return
    }
    const context = example.canvas.getContext('2d')
    if (!renderer || !context) return
    playing.list.render(renderer, playing.runtime, playing.matrix)
    const { width, height } = EXAMPLE_SIZE
    context.clearRect(0, 0, width, height)
    context.drawImage(renderer.canvas, 0, 0, width, height)
    example.onDrawn()
  }

  function wake() {
    timer = undefined
    frames.request(animate)
  }
  function frame(work: number, now: number) {
    if (work & layout) surface?.layout(examples)
    const advance = (work & animate) !== 0 && now - last >= FRAME_MS - 1
    if (advance || work & layout || !(work & animate)) {
      const delta = advance && last ? Math.min(0.1, (now - last) / 1000) : 0
      if (advance) last = now
      surface?.begin()
      try {
        for (const example of examples) {
          if (!example.visible) continue
          const { state } = example
          if (state === null) void load(example)
          else if (typeof state === 'object' && !options.still) {
            if (delta) {
              state.time += delta
              if (state.length !== null && state.time > state.length) {
                state.time = 0
                void state.runtime.reset()
              } else state.runtime.advance(delta)
            }
            if (work & paint) draw(example, state)
          }
        }
      } finally {
        surface?.end()
      }
    }
    if (plays() && timer === undefined)
      timer = setTimeout(wake, Math.max(0, last + FRAME_MS - performance.now() - 1000 / 120))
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

  function stop() {
    clearTimeout(timer)
    timer = undefined
    frames.rest()
  }
  function schedule(work = paint) {
    if (plays()) frames.request(work)
    else {
      stop()
      // A visibility change can leave only loading tiles. Hide the previous
      // image until the first of them has content, even if its size matched.
      if (surface && work & layout) {
        surface.layout(examples)
        surface.renderer.canvas.hidden = true
      }
    }
  }

  function lost() {
    if (disposed) return
    stop()
    surface?.dispose()
    surface = undefined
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
      if (
        grid &&
        !failures &&
        !options.still &&
        new URLSearchParams(location.search).has('gpuGallery', '1')
      ) {
        const root = grid
        surface = await import('./gallerySurface')
          .then(m => m.gallerySurface(root, lost))
          .catch(() => undefined)
      }
      renderer =
        surface?.renderer ??
        (await openBillboardSurface(width, height, lost, undefined, failures > 0))
      if (disposed) {
        surface?.dispose()
        renderer?.dispose()
        renderer = null
        return
      }
      if (options.still)
        for (const example of examples) {
          if (example.state && typeof example.state === 'object') draw(example, example.state)
        }
      schedule(layout)
    } catch {
      surface?.dispose()
      surface = undefined
      renderer?.dispose()
      renderer = null
    } finally {
      starting = false
    }
  }

  return {
    mount(root: HTMLElement) {
      grid = root
      resize?.observe(root)
    },
    /** Play a template on a canvas until the returned function is called. */
    show(template: ParticleStudioTemplate, canvas: HTMLCanvasElement, onDrawn: () => void) {
      canvas.width = EXAMPLE_SIZE.width
      canvas.height = EXAMPLE_SIZE.height
      const example: Example = { template, canvas, onDrawn, visible: !observer, state: null }
      examples.add(example)
      observer?.observe(canvas)
      resize?.observe(canvas)
      if (renderer) schedule(layout)
      else queueMicrotask(() => void start())
      return () => {
        examples.delete(example)
        observer?.unobserve(canvas)
        resize?.unobserve(canvas)
        if (!disposed) schedule(layout)
        if (example.state && typeof example.state === 'object') {
          example.state.list.dispose()
          example.state.runtime.dispose()
        }
      }
    },
    dispose() {
      disposed = true
      stop()
      frames.dispose()
      resize?.disconnect()
      surface?.dispose()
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
