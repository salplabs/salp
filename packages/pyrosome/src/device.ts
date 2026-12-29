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
