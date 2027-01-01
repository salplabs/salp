import type { PreviewInputs } from '~/files/useIdePreviewServices'
import { requestInstalledVanillaCatalog } from '@salplabs/ide-runtime/browser'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { releaseFor } from '~/workbench/preview/layeredFiles'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'

export function particleContext({ shared, project }: PreviewInputs): ParticlePreviewContext {
  if (!project) return { ...shared, requestLightningCacheData: async () => ({}) }
  return {
    ...shared,
    ...project.shared,
    ...project.preview,
    listVanilla: folder =>
      project.run(async () => {
        const version = await releaseFor(undefined)
        if (!version) return []
        const { files } = await requestInstalledVanillaCatalog(version)
        return files
          .filter(file => file.path.startsWith(`${folder}/`))
          .map(file => vanillaResourcePath(version, file.path))
      }),
    entities: project.entities
  }
}
