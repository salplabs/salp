import type { ExtensionManifest } from '@salpland/ide-runtime/protocol'

const bundledManifests = import.meta.glob<ExtensionManifest>(
  '../../../../extensions/*/manifest.json',
  {
    eager: true,
    import: 'default'
  }
)

export const bundledExtensions = Object.values(bundledManifests)
