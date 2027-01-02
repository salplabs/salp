import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import type { LiveReloadStatus, MinecraftSetup, ReloadPolicy } from '@salplabs/protocol'
import { SerialQueue } from '@salplabs/task-queue'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

/** What the footer asks for so that Minecraft gets new builds, and the action behind it. */
export type MinecraftAttention = {
  label: string
  action: 'work.connectMinecraft' | 'work.reloadMinecraft'
}

function attentionOf(status: LiveReloadStatus, setup: MinecraftSetup | null): string | null {
  switch (status.link) {
    case 'waiting':
      // Once Minecraft is set up, the next world connects by itself.
      if (setup === null || setup === 'done') return null
      return setup === 'running' ? 'Quit Minecraft to finish setup' : 'Connect Minecraft'
    case 'portInUse':
      return 'Minecraft port in use'
    case 'passcodeNeeded':
      return 'Enter Minecraft passcode'
    case 'passcodeWrong':
      return 'Wrong Minecraft passcode'
    case 'confirmWorld':
      return status.policy === 'manual' ? null : 'Reload this world?'
    case 'connected':
      return status.reloadWaits ? 'Return to Minecraft to reload' : null
    default:
      return null
  }
}

/**
 * Live reload, on the desktop: Minecraft on this computer connects to Salp over
 * its script debugger and reloads after builds. Salp waits for it whenever the
 * profile builds there; builds never wait. The service reloads as builds
 * commit, by the project's policy, like it does for the Dedicated Server; this
 * only starts it, shows its state and reloads on demand.
 */
export function useLiveReload(options: {
  /** The open project's folder; null where Minecraft can't be reached. */
  projectPath: Accessor<string | null>
  /** Whether builds go into Minecraft on this computer. */
  reaches: Accessor<boolean>
  /** A debugger that is attached to a game, maybe one that builds don't reach. */
  debugger?: { connected(): boolean; peerTrusted(): boolean; reloadWorld(): unknown }
  /** Say what a reload the user asked for did. */
  notify?(title: string, description?: string): void
}) {
  const [status, setStatus] = createSignal<LiveReloadStatus | null>(null)
  const [open, setOpen] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [setup, setSetup] = createSignal<MinecraftSetup | null>(null)
  const runtime = () => import('@salplabs/ide-runtime/desktop')

  /**
   * Calls run in order, and only the open project's answer is shown. A choice
   * is saved even if another project opened while it waited.
   */
  const queue = new SerialQueue({ defer: true })
  const update = (
    path: string,
    call: (module: Awaited<ReturnType<typeof runtime>>) => Promise<LiveReloadStatus>
  ) =>
    queue.enqueue(async () => {
      try {
        const next = await call(await runtime())
        if (untrack(options.projectPath) !== path) return
        setStatus(next)
        setError(null)
      } catch (cause) {
        if (untrack(options.projectPath) !== path) return
        // Shown in the window and settings; builds work without live reload.
        setError(hostErrorFromUnknown(cause).message)
        // The project's policy applies either way, such as to its server.
        const saved = await runtime()
          .then(module => module.liveReloadStatus(path))
          .catch(() => null)
        if (saved && untrack(options.projectPath) === path) setStatus(saved)
      }
    })
  const start = (path: string) =>
    update(path, module =>
      untrack(options.projectPath) === path && untrack(options.reaches)
        ? module.startLiveReload(path)
        : module.liveReloadStatus(path)
    )

  const announce = (next: MinecraftSetup | null) => {
    if (next === 'done')
      options.notify?.('Minecraft is set up', 'Worlds you open now connect to Salp by themselves.')
    else if (next === 'running')
      options.notify?.(
        'Quit Minecraft once to finish the setup',
        'Salp changes the setting as soon as Minecraft closes. Your builds go ahead meanwhile.'
      )
    else
      options.notify?.(
        'Couldn’t set up Minecraft',
        'Click Connect Minecraft in the footer instead.'
      )
  }
  const readSetup = async (apply = false) => {
    const waited = untrack(setup) === 'running'
    try {
      const next = await (await runtime()).minecraftSetup(apply)
      setSetup(next)
      if (apply) setError(null)
      // Minecraft quit, wherever the user is by now.
      if (waited && next !== 'running') announce(next)
      return next
    } catch (cause) {
      if (apply) setError(hostErrorFromUnknown(cause).message)
      if (!untrack(setup)) setSetup('unknown')
      return null
    }
  }

  // Another project or profile leaves Minecraft connected, but one that builds
  // elsewhere frees the port for other apps.
  createEffect(
    () => ({ path: options.projectPath(), reaches: options.reaches() }),
    ({ path, reaches }, previous) => {
      if (path !== previous?.path) {
        setStatus(null)
        setError(null)
      }
      if (previous?.path && previous.reaches && !(path && reaches))
        void queue.enqueue(async () => (await runtime()).stopLiveReload()).catch(() => {})
      if (!path) return
      // Debugging and performance need Minecraft whatever the profile builds.
      void readSetup()
      void (reaches ? start(path) : update(path, module => module.liveReloadStatus(path)))
    }
  )

  const connected = () => {
    const link = status()?.link
    return link === 'connected' || link === 'confirmWorld'
  }

  /**
   * Builds don't reload the game someone debugs, such as one on another device,
   * so that's left to the user.
   */
  const debugsElsewhere = () =>
    options.debugger?.connected() === true &&
    !(options.debugger.peerTrusted() && options.reaches() && connected())

  const native = createMemo(() => options.projectPath() !== null)
  createEffect(
    () => native(),
    available => {
      if (!available) return
      let stop: (() => void) | undefined
      let disposed = false
      void runtime()
        .then(module =>
          module.listenLiveReload(() => {
            const path = untrack(options.projectPath)
            if (path) void update(path, current => current.liveReloadStatus(path))
            // The user may also have changed it in the game.
            if (path || untrack(setup) === 'running') void readSetup()
          })
        )
        .then(unlisten => {
          if (disposed) unlisten()
          else stop = unlisten
        })
        .catch(() => {
          // Without events the connection shown may lag; reloads still work.
        })
      return () => {
        disposed = true
        stop?.()
      }
    }
  )
  return {
    available: native,
    reaches: options.reaches,
    status,
    open,
    error,
    /** Whether Minecraft connects its worlds to Salp by itself; null until known. */
    setup,
    checkSetup: () => void readSetup(),
    /**
     * Turn that on in Minecraft's settings, now or once it quits. `announce`
     * says how it went where the window doesn't show it.
     */
    async setUp(settings: { announce?: boolean } = {}) {
      const waited = untrack(setup) === 'running'
      const next = await readSetup(true)
      if (settings.announce && !(waited && next !== 'running')) announce(next)
    },
    /** Whether Minecraft is connected, for this project or any other. */
    connected,
    /** What the user should do so that Minecraft gets new builds; null when all is well. */
    attention: (): MinecraftAttention | null => {
      if (debugsElsewhere()) return { label: 'Reload World', action: 'work.reloadMinecraft' }
      const current = status()
      if (!options.reaches() || !current) return null
      const label = attentionOf(current, setup())
      if (label) return { label, action: 'work.connectMinecraft' }
      return current.needsReload ? { label: 'Reload World', action: 'work.reloadMinecraft' } : null
    },
    /**
     * Reload Minecraft now, the way `policy` or else the project's says, and with
     * builds of this project from then on; without a connected game, show how to
     * connect.
     */
    async reload(policy?: ReloadPolicy) {
      if (untrack(debugsElsewhere)) {
        await options.debugger?.reloadWorld()
        return
      }
      const path = untrack(options.projectPath)
      if (!path) return
      let failed: string | null = null
      try {
        const asked = await (await runtime()).reloadMinecraft(path, policy)
        if (path !== untrack(options.projectPath)) return
        if (asked) {
          if (asked.held)
            options.notify?.(
              'Minecraft reloads once you continue',
              'Scripts are paused at a breakpoint.'
            )
          else if (asked.reload === 'packs')
            options.notify?.(
              'Reloading the world',
              'If Minecraft is paused in the background, that happens once you return to it.'
            )
          else options.notify?.('Sent /reload to Minecraft')
          return
        }
      } catch (cause) {
        failed = hostErrorFromUnknown(cause).message
      }
      if (path !== untrack(options.projectPath)) return
      this.show()
      if (failed) setError(failed)
    },
    /** Whether Minecraft has a world open that Salp can close. */
    canLeaveWorld: () => options.reaches() && status()?.canLeave === true,
    /** Take Minecraft back to its menu, such as to free the computer for other work. */
    async leaveWorld() {
      const left = await runtime()
        .then(module => module.leaveMinecraftWorld())
        .catch(() => false)
      if (!left) options.notify?.('Minecraft stayed in the world', 'Leave it in the game instead.')
    },
    /** Answer the debugger passcode Minecraft asks for. Salp forgets it when it quits. */
    unlock(passcode: string) {
      const path = untrack(options.projectPath)
      if (!path) return
      void update(path, async module => {
        await module.unlockMinecraft(passcode)
        return module.liveReloadStatus(path)
      })
    },
    /** Remember what builds of the open project do in Minecraft. */
    setPolicy(policy: ReloadPolicy) {
      const path = untrack(options.projectPath)
      if (!path) return
      void update(path, module => module.setLiveReloadPolicy(path, policy))
    },
    /** Show the window, trying again if live reload couldn't start before. */
    show() {
      const path = untrack(options.projectPath)
      if (!path) return
      setOpen(true)
      void readSetup()
      if (untrack(options.reaches)) void start(path)
    },
    /** Hide the window; Minecraft stays connected. */
    close: () => void setOpen(false)
  }
}
