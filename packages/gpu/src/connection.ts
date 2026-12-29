import type { Screen } from './screen'

/** What everything on the page that draws with WebGPU shares. Each engine has its own programs. */
export interface Gpu {
  readonly device: GPUDevice
  readonly format: GPUTextureFormat
  /** The last one that went out of use. */
  spareScreen?: Screen | undefined
}

let shared: Promise<Gpu | null> | undefined
let wasLost = false
/** What {@link connectGpu} returned, for whoever cannot wait. */
export let connected: Gpu | null = null

/** Connects to the GPU, or returns the connection there is. Null without WebGPU. */
export function connectGpu(): Promise<Gpu | null> {
  return (shared ??= connect()
    .catch(error => {
      console.warn('The DOM draws instead, because the GPU did not start.', error)
      return null
    })
    .then(gpu => {
      // A graphics driver that restarts can take a while, so whoever asks next tries again.
      if (!gpu && wasLost) shared = undefined
      return (connected = gpu)
    }))
}

async function connect(): Promise<Gpu | null> {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null
  const adapter = await navigator.gpu.requestAdapter()
  // Without a graphics card, the browser would compute every pixel in software.
  if (!adapter || adapter.info?.isFallbackAdapter) return null
  // Without asking for more, WebGPU allows less than WebGL2 does on the same graphics card.
  const { maxTextureArrayLayers, maxTextureDimension2D } = adapter.limits
  const device = await adapter.requestDevice({
    requiredLimits: { maxTextureArrayLayers, maxTextureDimension2D }
  })
  void device.lost.then(() => {
    wasLost = true
    shared = undefined
    connected = null
  })
  return { device, format: navigator.gpu.getPreferredCanvasFormat() }
}
