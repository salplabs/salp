import type { PreviewInputs } from '~/files/useIdePreviewServices'
import {
  noFeatureVisual,
  noModelAssets,
  type ModelPreviewContext
} from '~/workbench/preview/previewContext'

export function modelContext({ shared, project }: PreviewInputs): ModelPreviewContext {
  if (!project)
    return {
      ...shared,
      requestLightningCacheData: async () => ({}),
      requestLightningFind: async () => [],
      requestLightningFindMultiple: async () => [],
      requestModelAssets: async () => noModelAssets(),
      requestFeatureVisual: async () => noFeatureVisual()
    }
  return {
    ...shared,
    ...project.shared,
    ...project.preview,
    ...project.entities,
    ...project.blocks,
    ...project.files,
    ...project.model
  }
}
