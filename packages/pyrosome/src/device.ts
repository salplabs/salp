import type { Pixels } from './material'
import type { EntityImage, PixelRect } from './entity'
import { connectGpu } from '@salpland/gpu'

// Catena, Pegea and Pyrosome share the adapter and device. Fan out loss once
// per device so disposed previews don't stay attached to its pending promise.
// A lost device has no entry.
const subscribers = new WeakMap<GPUDevice, Set<() => void>>()
function observe(device: GPUDevice) {
  if (subscribers.has(device)) return
  const active = new Set<() => void>()
  subscribers.set(device, active)
  void device.lost.then(() => {
    subscribers.delete(device)
    // A broken view must not prevent the others from recovering.
    for (const listener of active) {
      try {
        listener()
      } catch (error) {
        console.error(error)
      }
    }
    active.clear()
  })
}

/** Compiles what all canvases on one device share once, for every variant they ask for. */
export function perDevice<T, V>(
  compile: (device: GPUDevice, format: GPUTextureFormat, variant: V) => Promise<T>
) {
  const devices = new WeakMap<GPUDevice, Map<V, Promise<T>>>()
  return async (variant: V) => {
    const connection = await connectGpu()
    if (!connection) return null
    const { device, format } = connection
    observe(device)
    let programs = devices.get(device)
    if (!programs) devices.set(device, (programs = new Map()))
    let pending = programs.get(variant)
    if (!pending) programs.set(variant, (pending = compile(device, format, variant)))
    return { device, format, programs: await pending }
  }
}

/** Calls `lost` when the device goes away, until the returned function is called. Fails if it
 * already did, so that nothing opens on a device whose loss was announced before. */
export function onLoss(device: GPUDevice, lost: () => void) {
  const listeners = subscribers.get(device)
  if (!listeners) throw new Error('The GPU was lost.')
  listeners.add(lost)
  return () => listeners.delete(lost)
}
export function paintTexture(
  device: GPUDevice,
  img: EntityImage | Pixels,
  t: GPUTexture,
  rect?: PixelRect,
  frame = -1
) {
  if (!('data' in img)) {
    device.queue.copyExternalImageToTexture({ source: img }, { texture: t }, [
      img.width,
      img.height
    ])
    return
  }
  const x = rect?.left ?? 0,
    y = rect?.top ?? 0
  device.queue.writeTexture(
    { texture: t, origin: { x, y } },
    img.data as Uint8Array<ArrayBuffer>,
    {
      offset: ((y + (frame < 0 ? 0 : frame * img.width)) * img.width + x) * 4,
      bytesPerRow: img.width * 4
    },
    [(rect?.right ?? img.width) - x, (rect?.bottom ?? (frame < 0 ? img.height : img.width)) - y]
  )
}

export function spriteTexture(device: GPUDevice, img: EntityImage) {
  const size = [img.width, img.height]
  const t = device.createTexture({
    size,
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
  })
  paintTexture(device, img, t)
  return t
}
