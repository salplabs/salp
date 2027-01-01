import type { PreviewInputs } from '~/files/useIdePreviewServices'
import {
  requestFeatureGroup,
  requestFeatureVisual,
  requestMaterials,
  requestSchemaValues,
  requestTextureFiles
} from '@salplabs/ide-runtime/browser'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { releaseFor } from '~/workbench/preview/layeredFiles'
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
  const { query, unlessOpened, layered } = project
  return {
    ...shared,
    ...project.shared,
    ...project.preview,
    ...project.entities,
    ...project.blocks,
    ...project.files,
    requestSchemaValues: reference =>
      query('indexed', connection => requestSchemaValues(connection, reference)),
    requestMaterials: () => query('indexed', requestMaterials),
    requestFeatureGroup: unlessOpened<{ seedIdentifier?: string | null }>(
      () => ({}),
      (connection, path) =>
        requestFeatureGroup(connection, path, parseVanillaResourcePath(path)?.version)
    ),
    requestFeatureVisual: unlessOpened(noFeatureVisual, async (connection, path) =>
      requestFeatureVisual(connection, path, await releaseFor(path))
    ),
    requestTextureFiles: references =>
      layered(async connection =>
        requestTextureFiles(connection, references, await releaseFor(undefined))
      ),
    requestRenamePlan: (path, position, newName) =>
      query('index', async connection => {
        const reply = await connection.query({ type: 'renamePlan', path, position, newName })
        if (reply.type !== 'renamePlan') throw new Error('The language service cannot rename here.')
        if (reply.plan.resources.length) throw new Error('This rename moves files.')
        return reply.plan.changes
      })
  }
}
