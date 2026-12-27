import type { NativeMenuGroup } from '@salpland/ide-runtime/protocol'

type MenuSender = (groups: NativeMenuGroup[]) => Promise<void>

/** Keep the native menu current without rebuilding it for equal render snapshots. */
export function createNativeMenuSync(options: {
  load: () => Promise<MenuSender>
  onError: (error: unknown) => void
}) {
  let sender: MenuSender | undefined
  let applied: string | undefined
  let pending: string | undefined
  let running = false
  let disposed = false

  async function drain() {
    running = true
    try {
      sender ??= await options.load()
      while (!disposed && pending !== undefined) {
        const snapshot = pending
        pending = undefined
        if (snapshot === applied) continue
        try {
          await sender(JSON.parse(snapshot) as NativeMenuGroup[])
          applied = snapshot
        } catch (error) {
          // In-place native setters may have changed some leaves before failing.
          // No earlier snapshot is certified until another delivery succeeds.
          applied = undefined
          options.onError(error)
        }
      }
    } catch (error) {
      pending = undefined
      options.onError(error)
    } finally {
      running = false
    }
  }

  return {
    request(groups: NativeMenuGroup[]) {
      if (disposed) return
      // The menu DTO has deterministic field order. Retain an immutable snapshot
      // of every label, accelerator, enabled/checked state and nested entry.
      const snapshot = JSON.stringify(groups)
      if (!running && snapshot === applied) return
      pending = snapshot
      if (!running) void drain()
    },
    dispose() {
      disposed = true
      pending = undefined
    }
  }
}
