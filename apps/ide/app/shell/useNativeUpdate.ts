import type { NativeUpdate, NativeUpdateProgress, UpdateChannel } from '@salplabs/protocol'
import { createSignal } from '@solidjs/signals'
import { formatFileSize } from '@salplabs/ui'
import type { createTaskProgress } from './taskProgress'
import type { createToastQueue } from './notifications/useToast'

const TOAST_ID = 'native-update'

export type NativeUpdaterOptions = {
  check(channel: UpdateChannel): Promise<NativeUpdate | null>
  /** Prepares one exact release; rejects when it is missing or already running. */
  checkVersion(version: string): Promise<NativeUpdate>
  download(onProgress: (progress: NativeUpdateProgress) => void): Promise<void>
  install(): Promise<void>
  /** A failed or skipped installation lets the editor resume recovery. */
  prepareRestart(install: () => Promise<boolean>): Promise<boolean>
  toast: Pick<ReturnType<typeof createToastQueue>, 'add' | 'update' | 'remove'>
  tasks: Pick<ReturnType<typeof createTaskProgress>, 'start'>
}

type NativeUpdateState = {
  phase: 'idle' | 'available' | 'downloading' | 'ready' | 'installing'
  checking: boolean
  /** The release offered by the last check; a downgrade waits for an explicit download. */
  update: NativeUpdate | null
  progress: NativeUpdateProgress | null
  error: string | null
}

export type NativeUpdater = ReturnType<typeof createNativeUpdater>

/**
 * One desktop update flow: offer a checked release, download it as a
 * background task while the user works, then offer a restart to apply it.
 * Upgrades are announced with a notification; downgrades back to a more
 * stable channel are only offered in Settings. Failed checks stay silent.
 */
export function createNativeUpdater(options: NativeUpdaterOptions) {
  let current: NativeUpdateState = {
    phase: 'idle',
    checking: false,
    update: null,
    progress: null,
    error: null
  }
  const [state, publish] = createSignal<Readonly<NativeUpdateState>>(current)
  const set = (patch: Partial<NativeUpdateState>) => publish((current = { ...current, ...patch }))
  let request = 0
  const busy = () => current.phase === 'downloading' || current.phase === 'installing'

  async function check(channel: UpdateChannel) {
    // A running download or install finishes first; the next launch rechecks.
    if (busy()) return
    const id = ++request
    set({ checking: true })
    let update: NativeUpdate | null = null
    let error: string | null = null
    try {
      update = await options.check(channel)
    } catch (cause) {
      console.warn('[salp] Update check failed.', cause)
      error = String(cause)
    }
    if (id !== request) return
    if (busy()) {
      set({ checking: false })
      return
    }
    // The host keeps downloaded bytes while the same release is still offered.
    if (current.phase === 'ready' && !error && update?.version === current.update?.version) {
      set({ checking: false, update })
      return
    }
    set({
      checking: false,
      phase: update ? 'available' : 'idle',
      update,
      progress: null,
      error
    })
    if (!update || update.downgrade) {
      options.toast.remove(TOAST_ID)
      return
    }
    options.toast.add({
      id: TOAST_ID,
      title: `Salp IDE ${update.version} is available`,
      description: `You have ${update.currentVersion}${update.channel === 'stable' ? '' : ` · ${update.channel} channel`}. The update downloads in the background while you work.`,
      icon: 'i-lucide-download',
      duration: 0,
      actions: [{ label: 'Download', onClick: download }]
    })
  }

  /**
   * Downloads one exact release, typically older, after the user confirmed
   * the warning in Settings. The next channel check may offer newer releases again.
   */
  async function installVersion(version: string) {
    if (busy()) return
    const id = ++request
    set({ checking: true, error: null })
    let update: NativeUpdate
    try {
      update = await options.checkVersion(version)
    } catch (cause) {
      if (id === request) set({ checking: false, error: String(cause) })
      return
    }
    if (id !== request || busy()) return
    set({ checking: false, phase: 'available', update, progress: null })
    await download()
  }

  async function download() {
    const update = current.update
    // Until the check settles, the host may already have selected another release.
    if (current.checking || current.phase !== 'available' || !update) return
    set({ phase: 'downloading', progress: null, error: null })
    options.toast.remove(TOAST_ID)
    const task = options.tasks.start({
      label: `Download Salp IDE ${update.version}`,
      icon: 'download'
    })
    try {
      await options.download(progress => {
        set({ progress })
        const { downloaded, total } = progress
        task.update(
          total
            ? {
                detail: `${formatFileSize(downloaded)} of ${formatFileSize(total)}`,
                completed: Math.round((downloaded / total) * 100),
                total: 100
              }
            : { detail: formatFileSize(downloaded) }
        )
      })
    } catch (cause) {
      task.fail(cause)
      set({ phase: 'available', progress: null, error: String(cause) })
      options.toast.add({
        id: TOAST_ID,
        title: 'Could not download the update',
        description: String(cause),
        color: 'error',
        duration: 0,
        actions: [{ label: 'Retry', onClick: download }]
      })
      return
    }
    task.finish()
    set({ phase: 'ready', progress: null })
    options.toast.add({
      id: TOAST_ID,
      title: `Salp IDE ${update.version} is ready`,
      description: 'Restart to apply the update.',
      icon: 'i-lucide-refresh-cw',
      color: 'success',
      duration: 0,
      actions: [{ label: 'Restart', onClick: restartFromToast }]
    })
  }

  function restartFromToast(event: MouseEvent) {
    // The same notification reports installation progress and offers a retry.
    event.preventDefault()
    return restart()
  }

  let preparingRestart = false
  async function restart() {
    const version = current.update?.version
    if (current.checking || current.phase !== 'ready' || preparingRestart) return
    preparingRestart = true
    try {
      await options.prepareRestart(() => install(version))
    } finally {
      preparingRestart = false
    }
  }

  async function install(version: string | undefined) {
    if (current.checking || current.phase !== 'ready' || current.update?.version !== version)
      return false
    set({ phase: 'installing', error: null })
    options.toast.update(TOAST_ID, { actions: [{ label: 'Restart', loading: true }] })
    try {
      await options.install()
      return true
    } catch (cause) {
      set({ phase: 'ready', error: String(cause) })
      options.toast.update(TOAST_ID, {
        title: 'Could not install the update',
        description: String(cause),
        color: 'error',
        actions: [{ label: 'Retry', onClick: restartFromToast }]
      })
      return false
    }
  }

  return { state, check, installVersion, download, restart }
}

/** The running desktop updater, shared with Settings; `null` in the browser. */
const [activeUpdater, setActiveUpdater] = createSignal<NativeUpdater | null>(null)
export const nativeUpdater = activeUpdater

export function provideNativeUpdater(updater: NativeUpdater) {
  setActiveUpdater(() => updater)
  return () => {
    if (activeUpdater() === updater) setActiveUpdater(null)
  }
}
