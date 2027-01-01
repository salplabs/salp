import { onCleanup, onSettled } from '@solidjs/signals'
import { isPageUnloading } from '@salplabs/ide-runtime/lifecycle'
import type { Closing } from '~/files/closing'
import type { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import {
  createNativeUpdater,
  provideNativeUpdater,
  type NativeUpdaterOptions
} from '~/shell/useNativeUpdate'
import { taskProgress } from '~/shell/taskProgress'
import { preferenceSnapshot, subscribePreferences } from '~/settings/idePreferences'
import { createNativeCloseHandler } from '~/shell/nativeClose'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectServices } from './project'
import type { createShortcuts } from './shortcuts'

export function createDesktopClose(
  options: {
    closing: Pick<Closing, 'confirmLeave' | 'flushEdits'>
    clear(): Promise<void>
    disconnect(): Promise<void>
    toast: NotificationSink
  },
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

export function connectDesktop(options: {
  workspace: Pick<ProjectServices['workspace'], 'runtimeKind' | 'clear'>
  closing: Closing
  git: ReturnType<typeof useIdeGitStatus>
  disconnect(): Promise<void>
  toast: NativeUpdaterOptions['toast']
  shortcuts: ReturnType<typeof createShortcuts>
  refreshWorlds(): void
  updateMobileViewport(): void
}) {
  const {
    workspace,
    closing,
    git: {
      refreshGitStatusOnWindowFocus,
      refreshGitStatusOnVisibilityChange,
      stopGitStatusPolling
    },
    disconnect,
    toast,
    shortcuts,
    refreshWorlds,
    updateMobileViewport
  } = options
  const isNative = () => workspace.runtimeKind() === 'tauri'
  let stopNativeMenu: (() => void) | null = null
  let stopNativeClose: (() => void) | null = null
  let stopUpdateChannel: (() => void) | null = null
  let nativeListenersDisposed = false
  /**
   * Saves when the whole app loses focus. Moving focus inside the app doesn't save, because
   * formatting would interrupt typing.
   */
  const autoSaveOnBlur = () => {
    if (preferenceSnapshot().autoSave === 'focusChange') void closing.saveAllDirty()
  }
  onSettled(() => {
    shortcuts.listen()
    window.addEventListener('focus', refreshWorlds)
    window.addEventListener('blur', autoSaveOnBlur)
    window.addEventListener('focus', refreshGitStatusOnWindowFocus)
    window.addEventListener('resize', updateMobileViewport)
    document.addEventListener('visibilitychange', refreshGitStatusOnVisibilityChange)
    if (isNative()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          const {
            ensureNativeProtocol,
            setNativeCloseReady,
            setNativeWindowVisible,
            resolveNativeClose,
            checkNativeUpdate,
            checkNativeVersion,
            downloadNativeUpdate,
            installNativeUpdate,
            NATIVE_MENU_ACTION_EVENT,
            NATIVE_CLOSE_REQUESTED_EVENT
          } = await import('@salplabs/ide-runtime/desktop')
          await ensureNativeProtocol([])
          const { requestClose, prepareRestart } = createDesktopClose(
            { closing, clear: workspace.clear, disconnect, toast },
            { setNativeWindowVisible, resolveNativeClose }
          )
          const stopMenu = await listen<string>(NATIVE_MENU_ACTION_EVENT, ({ payload }) => {
            shortcuts.runMenuAction(payload)
          })
          const stopClose = await listen(NATIVE_CLOSE_REQUESTED_EVENT, () => {
            void requestClose()
          }).catch(cause => {
            stopMenu()
            throw cause
          })
          if (nativeListenersDisposed) {
            stopMenu()
            stopClose()
            return
          }
          stopNativeMenu = stopMenu
          stopNativeClose = stopClose
          await setNativeCloseReady(true)
          if (nativeListenersDisposed) await setNativeCloseReady(false)
          else {
            const updater = createNativeUpdater({
              check: checkNativeUpdate,
              checkVersion: checkNativeVersion,
              download: downloadNativeUpdate,
              install: installNativeUpdate,
              prepareRestart,
              toast,
              tasks: taskProgress
            })
            const unprovide = provideNativeUpdater(updater)
            const unsubscribe = subscribePreferences((values, changed) => {
              if (changed === 'updateChannel') void updater.check(values.updateChannel)
            })
            let updateCheckTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
              updateCheckTimer = undefined
              if (!nativeListenersDisposed) void updater.check(preferenceSnapshot().updateChannel)
            }, 5000)
            stopUpdateChannel = () => {
              if (updateCheckTimer !== undefined) {
                clearTimeout(updateCheckTimer)
                updateCheckTimer = undefined
              }
              unsubscribe()
              unprovide()
            }
          }
        })
        .catch(cause => {
          console.error('[salp] Failed to subscribe to native menu actions.', cause)
        })
    }
  })
  onCleanup(() => {
    nativeListenersDisposed = true
    shortcuts.dispose()
    window.removeEventListener('focus', refreshWorlds)
    window.removeEventListener('blur', autoSaveOnBlur)
    window.removeEventListener('focus', refreshGitStatusOnWindowFocus)
    window.removeEventListener('resize', updateMobileViewport)
    document.removeEventListener('visibilitychange', refreshGitStatusOnVisibilityChange)
    stopGitStatusPolling()
    stopUpdateChannel?.()
    // Native calls are cancelled while the page unloads, so these would only log errors.
    const unloading = isPageUnloading()
    if (!unloading) {
      stopNativeMenu?.()
      stopNativeClose?.()
    }
    if (isNative() && !unloading) {
      void import('@salplabs/ide-runtime/desktop')
        .then(({ setNativeCloseReady }) => setNativeCloseReady(false))
        .catch(() => undefined)
    }
    if (!unloading)
      void disconnect().catch(cause => console.error('[salp-lsp] disposal failed', cause))
  })
}
