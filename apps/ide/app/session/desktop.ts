import { onSettled } from '@solidjs/signals'
import { isPageUnloading } from '@salplabs/ide-runtime/lifecycle'
import type { Closing } from '~/files/closing'
import {
  createNativeUpdater,
  provideNativeUpdater,
  type NativeUpdaterOptions
} from '~/shell/useNativeUpdate'
import { taskProgress } from '~/shell/taskProgress'
import { preferenceSnapshot, subscribePreferences } from '~/settings/preferences'
import { createNativeCloseHandler } from '~/shell/nativeClose'
import type { NotificationSink } from '~/shell/notifications/notifications'

type DesktopClose = {
  closing: Pick<Closing, 'confirmLeave' | 'flushEdits'>
  clear(): Promise<void>
  disconnect(): Promise<void>
  toast: NotificationSink
}

export function createDesktopClose(
  options: DesktopClose,
  host: Pick<
    typeof import('@salplabs/ide-runtime/desktop'),
    'setNativeWindowVisible' | 'resolveNativeClose'
  >
) {
  const { closing, toast } = options
  const requestClose = createNativeCloseHandler({
    flush: closing.flushEdits,
    confirm: quit =>
      closing.confirmLeave('Quit Salp IDE', 'Save your changes before quitting?', quit),
    setVisible: host.setNativeWindowVisible,
    async close() {
      await options.clear()
      await options.disconnect()
    },
    reply: host.resolveNativeClose,
    reportError: cause =>
      toast.add({
        title: 'Could not close Salp IDE',
        description: String(cause),
        color: 'error'
      })
  })
  // Unlike quitting, installing an update asks before flushing the panes.
  const prepareRestart: NativeUpdaterOptions['prepareRestart'] = install =>
    closing.confirmLeave('Update Salp IDE', 'Save your changes before restarting?', install, true)
  return { requestClose, prepareRestart }
}

type DesktopOptions = DesktopClose & {
  toast: NativeUpdaterOptions['toast']
  runMenuAction(id: string): void
}

export function connectDesktop(options: DesktopOptions) {
  onSettled(() => {
    const connection = new AbortController()
    void subscribeDesktop(options, connection.signal).catch(cause => {
      connection.abort()
      console.error('[salp] Failed to connect desktop events.', cause)
    })
    return () => connection.abort()
  })
}

async function subscribeDesktop(options: DesktopOptions, signal: AbortSignal) {
  const { toast, runMenuAction } = options
  const [{ listen }, host] = await Promise.all([
    import('@tauri-apps/api/event'),
    import('@salplabs/ide-runtime/desktop')
  ])
  if (signal.aborted) return
  await host.ensureNativeProtocol([])
  if (signal.aborted) return
  const { requestClose, prepareRestart } = createDesktopClose(options, host)

  // Each listener can finish registering after disposal or after its sibling fails.
  async function register(pending: Promise<() => void>) {
    const stop = await pending
    const release = () => {
      if (!isPageUnloading()) stop()
    }
    if (signal.aborted) release()
    else signal.addEventListener('abort', release, { once: true })
  }
  void register(
    listen<string>(host.NATIVE_MENU_ACTION_EVENT, ({ payload }) => {
      if (!signal.aborted) runMenuAction(payload)
    })
  ).catch(cause => console.error('[salp] Failed to connect desktop menu.', cause))
  await register(
    listen(host.NATIVE_CLOSE_REQUESTED_EVENT, () => {
      if (!signal.aborted) void requestClose()
    })
  )
  if (signal.aborted) return
  await host.setNativeCloseReady(true)
  const reset = () => {
    if (!isPageUnloading()) void host.setNativeCloseReady(false).catch(() => undefined)
  }
  if (signal.aborted) return reset()
  signal.addEventListener('abort', reset, { once: true })

  const updater = createNativeUpdater({
    check: host.checkNativeUpdate,
    checkVersion: host.checkNativeVersion,
    download: host.downloadNativeUpdate,
    install: host.installNativeUpdate,
    prepareRestart,
    toast,
    tasks: taskProgress
  })
  const unprovide = provideNativeUpdater(updater)
  const unsubscribe = subscribePreferences((values, changed) => {
    if (changed === 'updateChannel') void updater.check(values.updateChannel)
  })
  const timer = setTimeout(() => void updater.check(preferenceSnapshot().updateChannel), 5000)
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer)
      unsubscribe()
      unprovide()
    },
    { once: true }
  )
}
