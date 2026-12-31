import type { UiExtensionActivate } from '@salplabs/ide-extension-api'
import type { ExtensionManifest } from '@salplabs/ide-runtime/protocol'
import blockbenchManifest from '@salplabs/extension-blockbench/manifest.json'
import { activate as blockbench } from '@salplabs/extension-blockbench'
import featureDependenciesManifest from '@salplabs/extension-feature-dependencies/manifest.json'
import { activate as featureDependencies } from '@salplabs/extension-feature-dependencies'
import vanillaPacksManifest from '@salplabs/extension-salp-vanilla-packs/manifest.json'
import { activate as vanillaPacks } from '@salplabs/extension-salp-vanilla-packs'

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
