import { invoke } from '@tauri-apps/api/core'
import { prebootNativeWorkspace } from '@salpland/ide-runtime/desktop/startup'
import { browserStorage, readStored } from '~/utils/persistentStorage'

export const kind = 'tauri'
export function startHost() {
  prebootNativeWorkspace(readStored(browserStorage(), 'salp-last-workspace-id'))
  if (!(window as Window & { __SALP_STARTUP_PROBE__?: boolean }).__SALP_STARTUP_PROBE__) return
  ;(
    window as Window & {
      __salpReportStartupMark?: (mark: string, atMs: number, fromOriginMs: number | null) => void
    }
  ).__salpReportStartupMark = (name, navMs, fromOriginMs) => {
    void invoke('report_startup_mark', { name, navMs, fromOriginMs }).catch(() => undefined)
  }
}
