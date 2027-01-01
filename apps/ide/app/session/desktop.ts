import { onCleanup, onSettled } from '@solidjs/signals'
import { isPageUnloading } from '@salplabs/ide-runtime/lifecycle'
import type { useDirtyWorkspaceGuard } from '~/composables/useDirtyWorkspaceGuard'
import type { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import {
  createNativeUpdater,
  provideNativeUpdater,
  type NativeUpdaterOptions
} from '~/composables/useNativeUpdate'
import { taskProgress } from '~/shared/taskProgress'
import { preferenceSnapshot, subscribePreferences } from '~/utils/idePreferences'
import { createNativeCloseHandler } from '~/utils/nativeClose'
import type { NotificationSink } from '~/utils/notifications'
import type { createProjectGuard, Project } from './project'
import type { createShortcuts } from './shortcuts'

type CloseOptions = {
  documents: {
    tabs(): readonly { id: string }[]
    controller: { flush(): Promise<void> }
  }
  flushTab(id: string): void | Promise<void>
  confirmLeave: ReturnType<typeof useDirtyWorkspaceGuard>['confirmLeave']
  saveAllDirty(): Promise<void>
  clear(): Promise<void>
  disconnect(): Promise<void>
  toast: NotificationSink
}

export function createDesktopClose(
  options: CloseOptions,
  host: Pick<
    typeof import('@salplabs/ide-runtime/desktop'),
    'setNativeWindowVisible' | 'resolveNativeClose'
  >
) {
  const { documents, saveAllDirty, toast } = options
  const { setNativeWindowVisible, resolveNativeClose } = host
  const requestClose = createNativeCloseHandler({
    async flush() {
      await Promise.all(documents.tabs().map(tab => options.flushTab(tab.id)))
      await documents.controller.flush()
    },
    confirm: () =>
      options.confirmLeave('Quit Salp IDE', 'Save your changes before quitting?', saveAllDirty),
    setVisible: setNativeWindowVisible,
    async close() {
      await options.clear()
      await options.disconnect()
    },
    reply: resolveNativeClose,
    reportError: cause =>
      toast.add({
        title: 'Could not close Salp IDE',
        description: String(cause),
        color: 'error'
      })
  })

  // Unlike quitting, installing an update asks before flushing the panes.
  async function prepareRestart() {
    const approved = await options.confirmLeave(
      'Update Salp IDE',
      'Save your changes before restarting?',
      saveAllDirty
    )
    if (!approved) return false
    await Promise.all(documents.tabs().map(tab => options.flushTab(tab.id)))
    await documents.controller.flush()
    return true
  }
  return { requestClose, prepareRestart }
}

export function connectDesktop(options: {
  project: Project
  guard: ReturnType<typeof createProjectGuard>
  git: ReturnType<typeof useIdeGitStatus>
  flushTab: CloseOptions['flushTab']
  disconnect: CloseOptions['disconnect']
  toast: NativeUpdaterOptions['toast']
  shortcuts: ReturnType<typeof createShortcuts>
  refreshWorlds(): void
  updateMobileViewport(): void
}) {
  const {
    project: { workspace, documents },
    guard: { confirmLeave, saveAllDirty },
    git: {
      refreshGitStatusOnWindowFocus,
      refreshGitStatusOnVisibilityChange,
      stopGitStatusPolling
    },
    flushTab,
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
    if (preferenceSnapshot().autoSave === 'focusChange') void saveAllDirty()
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
            {
              documents,
              flushTab,
              confirmLeave,
              saveAllDirty,
              clear: workspace.clear,
              disconnect,
              toast
            },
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
