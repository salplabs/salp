import type { EntityImage, PixelRect } from './entity'
import { connectGpu } from '@salpland/gpu'

// Catena, Pegea and Pyrosome share the adapter and device. Fan out loss once
// per device so disposed previews don't stay attached to its pending promise.
const subscribers = new WeakMap<GPUDevice, Set<() => void>>()
export async function acquireDevice() {
  const connection = await connectGpu()
  if (!connection) return null
  const { device, format } = connection
  let listeners = subscribers.get(device)
  if (!listeners) {
    const active = new Set<() => void>()
    subscribers.set(device, (listeners = active))
    void device.lost.then(() => {
      for (const listener of active) listener()
      active.clear()
    })
  }
  return { device, format, listeners }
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
