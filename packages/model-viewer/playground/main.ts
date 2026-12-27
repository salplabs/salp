/**
 * Browser harness for the renderer budgets the Node benches cannot see
 * (see `bench/renderer.bench.ts`): open time, CPU and GPU time per playback
 * frame, and pick latency, for each fixture rig. Run with
 * `pnpm -C packages/model-viewer dev` and press Run; results print as JSON.
 */
import { ModelEditorViewport } from '../lib/main'
import { clipFixtures, RIG_SIZES, rigFixture } from '../bench/fixtures'

type TimerQueryExtension = { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number }

/** A viewport that times each frame it renders, on the CPU and the GPU. */
class TimedViewport extends ModelEditorViewport {
  // Set lazily: the base constructor may render before field initializers run.
  cpu: number[] = []
  gpu: number[] = []
  private pending: WebGLQuery[] = []
  private context?: WebGL2RenderingContext
  private timerExtension?: TimerQueryExtension | null

  private get gl() {
    return (this.context ??= this.renderer.gl.getContext() as WebGL2RenderingContext)
  }

  private get timer() {
    if (this.timerExtension === undefined)
      this.timerExtension = this.gl.getExtension(
        'EXT_disjoint_timer_query_webgl2'
      ) as TimerQueryExtension | null
    return this.timerExtension
  }

  protected render(checkShouldTick = true) {
    this.cpu ??= []
    this.gpu ??= []
    this.pending ??= []
    const query = this.timer ? this.gl.createQuery() : null
    if (query) this.gl.beginQuery(this.timer!.TIME_ELAPSED_EXT, query)
    const start = performance.now()
    super.render(checkShouldTick)
    this.cpu.push(performance.now() - start)
    if (query) {
      this.gl.endQuery(this.timer!.TIME_ELAPSED_EXT)
      this.pending.push(query)
    }
    this.collect()
  }

  get hasGpuTimer() {
    return !!this.timer
  }

  /** Read finished GPU timings; a disjoint frame (clock change) is dropped. */
  collect() {
    const disjoint = this.timer && this.gl.getParameter(this.timer.GPU_DISJOINT_EXT)
    while (this.pending.length) {
      const query = this.pending[0]!
      if (!this.gl.getQueryParameter(query, this.gl.QUERY_RESULT_AVAILABLE)) break
      const nanoseconds = this.gl.getQueryParameter(query, this.gl.QUERY_RESULT) as number
      if (!disjoint) this.gpu.push(nanoseconds / 1e6)
      this.gl.deleteQuery(query)
      this.pending.shift()
    }
  }

  reset() {
    this.cpu = []
    this.gpu = []
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#viewport')!
const results = document.querySelector<HTMLPreElement>('#results')!
const status = document.querySelector<HTMLSpanElement>('#status')!

function texture() {
  const source = document.createElement('canvas')
  source.width = source.height = 64
  const context = source.getContext('2d')!
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      context.fillStyle = `hsl(${(x * 5 + y * 3) % 360} 60% 55%)`
      context.fillRect(x, y, 1, 1)
    }
  return source.toDataURL()
}

const frames = () => new Promise(resolve => requestAnimationFrame(resolve))
const stats = (values: number[]) => {
  if (!values.length) return null
  const sorted = [...values].sort((left, right) => left - right)
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return {
    samples: values.length,
    mean: +mean.toFixed(3),
    p50: +at(0.5).toFixed(3),
    p95: +at(0.95).toFixed(3)
  }
}

async function measure(cubes: number) {
  const rig = rigFixture(cubes)
  const opened = performance.now()
  const viewer = new TimedViewport(canvas, structuredClone(rig.geometry), texture(), {
    width: 640,
    height: 480
  })
  await viewer.loadedModel
  await frames()
  const open = performance.now() - opened
  viewer.focusSelection()
  viewer.loadAnimations(clipFixtures(rig, 8))
  for (const id of Object.keys(clipFixtures(rig, 8))) viewer.setClipPlaying(id, true)
  await frames()
  viewer.reset()
  for (let frame = 0; frame < 240; frame++) await frames()
  // Let the last GPU queries finish.
  for (let frame = 0; frame < 4; frame++) {
    await frames()
    viewer.collect()
  }
  const rect = canvas.getBoundingClientRect()
  const pick: number[] = []
  for (let sample = 0; sample < 60; sample++) {
    const start = performance.now()
    viewer.pick(rect.left + rect.width / 2 + (sample % 7) - 3, rect.top + rect.height / 2)
    pick.push(performance.now() - start)
  }
  const result = {
    rig: rig.name,
    openMs: +open.toFixed(1),
    frameCpuMs: stats(viewer.cpu),
    frameGpuMs: viewer.hasGpuTimer ? stats(viewer.gpu) : 'no EXT_disjoint_timer_query_webgl2',
    pickMs: stats(pick)
  }
  viewer.dispose()
  return result
}

document.querySelector('#run')!.addEventListener('click', async () => {
  const report = { userAgent: navigator.userAgent, devicePixelRatio, rigs: [] as unknown[] }
  for (const [size, cubes] of Object.entries(RIG_SIZES)) {
    status.textContent = `Measuring ${size}…`
    report.rigs.push(await measure(cubes))
    results.textContent = JSON.stringify(report, null, 2)
  }
  status.textContent = 'Done'
})
