import type { UiExtensionActivate } from '@salpland/ide-extension-api'
import type { ExtensionManifest } from '@salpland/ide-runtime/protocol'
import blockbenchManifest from '@salpland/extension-blockbench/manifest.json'
import { activate as blockbench } from '@salpland/extension-blockbench'
import featureDependenciesManifest from '@salpland/extension-feature-dependencies/manifest.json'
import { activate as featureDependencies } from '@salpland/extension-feature-dependencies'
import vanillaPacksManifest from '@salpland/extension-salp-vanilla-packs/manifest.json'
import { activate as vanillaPacks } from '@salpland/extension-salp-vanilla-packs'

// UI extensions are packages the app depends on; only their compiled code supplies entry points.
const packages: Array<[ExtensionManifest, UiExtensionActivate]> = [
  [blockbenchManifest, blockbench],
  [featureDependenciesManifest, featureDependencies],
  [vanillaPacksManifest, vanillaPacks]
]

export const bundledUiExtensions = packages.map(([manifest, activate]) => {
  const ui = manifest.contributes?.ui
  if (!ui || typeof activate !== 'function') {
    throw new Error(`Invalid bundled UI extension: ${manifest.id}`)
  }
  return { manifest: { ...manifest, contributes: { ...manifest.contributes, ui } }, activate }
})
