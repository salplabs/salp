import { invoke } from '@tauri-apps/api/core'
import { prebootNativeWorkspace } from '@salplabs/ide-runtime/desktop/startup'
import { browserStorage, readStored } from '~/shared/persistentStorage'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'

export const kind = 'tauri'
export function startHost() {
  const snapshot = prebootNativeWorkspace(readStored(browserStorage(), 'salp-last-workspace-id'))
  // The restore waits for this module. Asked for only then, it queues behind every
  // file that loads after the first frame.
  import('@salplabs/ide-runtime/desktop').catch(() => undefined)
  if (!(window as Window & { __SALP_STARTUP_PROBE__?: boolean }).__SALP_STARTUP_PROBE__) return
  ;(
    window as Window & {
      __salpReportStartupMark?: (mark: string, atMs: number, fromOriginMs: number | null) => void
    }
  ).__salpReportStartupMark = (name, navMs, fromOriginMs) => {
    void invoke('report_startup_mark', { name, navMs, fromOriginMs }).catch(() => undefined)
    if (`salp-startup:${name}` === STARTUP_MARKS.workbenchMounted)
      requestAnimationFrame(() => setTimeout(() => markStartup(STARTUP_MARKS.firstFrame)))
  }
  void snapshot.then(received => {
    if (received) markStartup(STARTUP_MARKS.snapshotReceived)
  })
}
