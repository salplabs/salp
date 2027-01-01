/**
 * The thumbnail drawers the model, block and structure features contribute
 * to `createFeatureThumbnails`. Each loads its feature's renderer on first
 * use, so showing thumbnails never loads a studio session.
 */
import type { VanillaVersion } from '@salplabs/ide-runtime/protocol'
import { decodeImageBytes } from '~/shared/image/imageCodec'
import {
  baseThumbnailContext,
  recordThumbnailReads,
  type ThumbnailContext,
  type ThumbnailDrawers
} from '~/workbench/preview/featureThumbnails'
import type { BlockIconContext, BlockIconSources } from '~/features/structure/featureBlockIcon'

/**
 * One block icon context per preview context, index revision and release:
 * its block library (the layered index's) loads once per revision, so an
 * edited project block or terrain atlas draws again. The library is not
 * counted as read by every icon; each icon records only the files it came
 * from.
 */
const blockContexts = new WeakMap<
  ThumbnailContext,
  { revision: number | undefined; byRelease: Map<string, BlockIconContext> }
>()
export function blockContext(
  context: ThumbnailContext,
  release: VanillaVersion | null
): BlockIconContext {
  const base = baseThumbnailContext(context)
  const revision = base.revision?.()
  let state = blockContexts.get(base)
  if (!state || state.revision !== revision)
    blockContexts.set(base, (state = { revision, byRelease: new Map() }))
  const key = release?.revision ?? ''
  let value = state.byRelease.get(key)
  if (!value) {
    state.byRelease.set(
      key,
      (value = {
        ...(release ? { vanillaVersion: release } : {}),
        readBytes: path => base.readBytes(path),
        ...(base.requestBlockTextures
          ? { requestBlockTextures: batch => base.requestBlockTextures!(batch) }
          : {}),
        ...(base.requestWorldBlocks ? { requestWorldBlocks: () => base.requestWorldBlocks!() } : {})
      })
    )
  }
  return value
}

/**
 * Count what one block icon came from as read by its drawing: the project
 * files naming it, and the lookups whose answers a project override would
 * change (its identifier, terrain keys, geometry and texture files), which a
 * stored vanilla icon checks before it is reused.
 */
export async function recordBlockSources(
  context: ThumbnailContext,
  identifier: string,
  sources: BlockIconSources
) {
  recordThumbnailReads(context, sources.files)
  const shortName = identifier.slice(identifier.indexOf(':') + 1)
  const finds: Array<Parameters<ThumbnailContext['requestLightningFind']>[0]> = [
    { fileType: 'block', cacheKey: 'identifier', matches: [identifier], fetchAll: true },
    {
      fileType: 'clientBlock',
      cacheKey: 'identifier',
      matches: [...new Set([identifier, shortName])],
      fetchAll: true
    },
    ...(sources.terrainKeys.length
      ? [
          {
            fileType: 'terrainTexture',
            cacheKey: 'texture',
            matches: sources.terrainKeys,
            fetchAll: true
          }
        ]
      : []),
    ...(sources.geometry
      ? [
          {
            fileType: 'geometry',
            cacheKey: 'identifier',
            matches: [sources.geometry],
            fetchAll: true
          }
        ]
      : [])
  ]
  await Promise.all([
    ...finds.map(params => context.requestLightningFind(params).catch(() => [])),
    sources.textures.length && context.requestTextureFiles
      ? context.requestTextureFiles(sources.textures).catch(() => [])
      : null
  ])
}

export const featureThumbnailDrawers: ThumbnailDrawers = {
  async model({ context, owner, size }) {
    const { renderFeatureModelPreview } = await import('~/features/model/featureModelPreview')
    return renderFeatureModelPreview({ context, owner, decode: decodeImageBytes, size })
  },
  async modelView({ canvas, context, owner }) {
    const { mountFeatureModelView } = await import('~/features/model/featureModelPreview')
    return mountFeatureModelView({ canvas, context, owner, decode: decodeImageBytes })
  },
  async block({ context, release, identifier, size }) {
    const { renderFeatureBlockIcon } = await import('~/features/structure/featureBlockIcon')
    const { png, sources } = await renderFeatureBlockIcon({
      identifier,
      context: blockContext(context, release),
      size
    })
    await recordBlockSources(context, identifier, sources)
    return png
  },
  async structure({ bytes }) {
    const [{ structureAgentToolkit }, { renderStructureViews }] = await Promise.all([
      import('~/features/structure/agentStructureToolkit'),
      import('~/features/structure/agentStructureRender')
    ])
    const [frame] = await renderStructureViews(await structureAgentToolkit.read(bytes), {
      views: ['isometric']
    })
    return frame?.image ?? null
  }
}
