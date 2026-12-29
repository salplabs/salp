import type { EntityImage, PixelRect } from './entity'
import { connectGpu } from '@salpland/gpu'

// Catena, Pegea and Pyrosome share the adapter and device. Fan out loss once
// per device so disposed previews don't stay attached to its pending promise.
// A lost device has no entry.
const subscribers = new WeakMap<GPUDevice, Set<() => void>>()
async function acquireDevice() {
  const connection = await connectGpu()
  if (!connection) return null
  const { device, format } = connection
  let listeners = subscribers.get(device)
  if (!listeners) {
    const active = new Set<() => void>()
    subscribers.set(device, (listeners = active))
    void device.lost.then(() => {
      subscribers.delete(device)
      for (const listener of active) listener()
      active.clear()
    })
  }
  return { device, format }
}

/** Compiles what all canvases on one device share once, for every variant they ask for. */
export function perDevice<T, V>(
  compile: (device: GPUDevice, format: GPUTextureFormat, variant: V) => Promise<T>
) {
  const devices = new WeakMap<GPUDevice, Map<V, Promise<T>>>()
  return async (variant: V) => {
    const connection = await acquireDevice()
    if (!connection) return null
    const { device, format } = connection
    let programs = devices.get(device)
    if (!programs) devices.set(device, (programs = new Map()))
    let pending = programs.get(variant)
    if (!pending) programs.set(variant, (pending = compile(device, format, variant)))
    return { ...connection, programs: await pending }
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
export function paintTexture(device: GPUDevice, img: EntityImage, t: GPUTexture, rect?: PixelRect) {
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
    { offset: (y * img.width + x) * 4, bytesPerRow: img.width * 4 },
    [(rect?.right ?? img.width) - x, (rect?.bottom ?? img.height) - y]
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
