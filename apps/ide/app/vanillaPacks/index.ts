import {
  detectRuntimeKind,
  downloadVanillaRelease,
  requestInstalledVanillaCatalog,
  requestVanillaInstallArchive,
  requestVanillaReleases,
  requestVanillaStatus
} from '@salplabs/ide-runtime/browser'
import { subscribePreferences, updatePreference } from '~/settings/idePreferences'
import { previewReleaseChanged } from '~/workbench/preview/previewReleaseRevision'
import { taskProgress } from '~/shell/taskProgress'
import { forgetVanillaCatalogs, vanillaSourceOptions } from './vanillaSource'
import { createVanillaPacks, type VanillaPacksSettings } from './vanillaPacks'

export * from './vanillaPacks'

/**
 * Edition and version from the preferences. One listener call per tick: the
 * edition and version often change together.
 */
const preferenceVanillaSettings: VanillaPacksSettings = {
  read: vanillaSourceOptions,
  write(choice) {
    updatePreference('vanillaEdition', choice.edition)
    updatePreference('vanillaVersion', choice.version ?? '')
  },
  subscribe(listener) {
    let scheduled = false
    return subscribePreferences((_values, changed) => {
      if ((changed !== 'vanillaEdition' && changed !== 'vanillaVersion') || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        listener()
      })
    })
  }
}

/** The application's one vanilla packs status and install task. */
export const vanillaPacks = createVanillaPacks({
  // Read on call, not on import: modules that only render the notice (world
  // and structure studios) import this singleton without using the service.
  source: {
    status: options => requestVanillaStatus(options),
    releases: () => requestVanillaReleases(),
    catalog: version => requestInstalledVanillaCatalog(version),
    download: (edition, version, onProgress) =>
      downloadVanillaRelease(edition, version, onProgress),
    installArchive: (fileName, bytes, onProgress) =>
      requestVanillaInstallArchive(fileName, bytes, onProgress)
  },
  settings: preferenceVanillaSettings,
  canDownload: () => detectRuntimeKind() === 'tauri',
  task: icon => {
    const task = taskProgress.start({ label: 'Install vanilla packs', icon })
    return {
      update: patch => task.update(patch),
      fail: cause => task.fail(cause),
      finish: () => task.finish()
    }
  },
  installed: forgetVanillaCatalogs,
  releaseChanged: previewReleaseChanged
})
