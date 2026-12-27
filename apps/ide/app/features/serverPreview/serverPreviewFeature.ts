import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import { serverPreviewFileOpeners } from './serverPreviewFileOpeners'
import { serverPreviewSettingsActions } from './serverPreviewActions'

/** Coordinate overlays keep their implementation behind their own demand boundary. */
export const serverPreviewFeature: LazyIdeFeatureContribution = {
  id: 'server-preview',
  editorKinds: ['server-entity-preview', 'server-block-preview'],
  openers: serverPreviewFileOpeners,
  actionMetadata: () => [
    ...serverPreviewSettingsActions('server-entity-preview'),
    ...serverPreviewSettingsActions('server-block-preview')
  ],
  load: async () =>
    (await import('./serverPreviewFeatureContribution')).serverPreviewFeatureContribution
}
