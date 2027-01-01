import { MaterialCatalog } from '@salplabs/model-viewer/core'
import type { ModelMaterialContext } from '@salplabs/model-viewer/editor'
import type { BiomeTintCategory } from '~/features/biome/model/biomeTint'
import type { BiomeTintMethod, BiomeTintUsage } from '~/features/biome/model/biomeTintResolver'
import type { PreviewTextureAsset } from '~/workbench/preview/assetStore'
import { plainsTint } from '../../blockPreview'
import type { AttachablePreviewContext } from '../../types'
import type { PreviewTextures } from './textures'
import type { ModelPreviewPanelProps } from './types'

/** The materials a model is drawn with: their textures, and how the project's material files draw. */
export function createPreviewMaterials(
  props: ModelPreviewPanelProps,
  { loadTexture }: PreviewTextures
) {
  async function resolveMaterialContext(
    context: AttachablePreviewContext | null | undefined
  ): Promise<{ materialContext?: ModelMaterialContext; assets: PreviewTextureAsset[] }> {
    if (!context) return { assets: [] }
    const materials: Record<string, string> = {}
    for (const [key, value] of Object.entries(context.materials)) {
      if (typeof value === 'string') materials[key] = value
    }
    const tintMethods = context.materialTintMethods ?? {}
    const tints: Record<string, readonly [number, number, number]> = {}
    for (const [key, method] of Object.entries(tintMethods)) {
      const color = plainsTint(method)
      if (color) tints[key] = color
    }
    const resolvedEntries = await Promise.all(
      Object.entries(context.materialTexturePaths ?? {}).map(async ([key, path]) => {
        const asset = await loadTexture(path)
        return asset && { key, asset }
      })
    )
    const textures: Record<string, string> = {}
    const assets: PreviewTextureAsset[] = []
    for (const entry of resolvedEntries) {
      if (!entry) continue
      textures[entry.key] = entry.asset.url
      assets.push(entry.asset)
    }
    return {
      materialContext:
        Object.keys(materials).length || Object.keys(textures).length
          ? {
              materials,
              textures,
              ...(Object.keys(tintMethods).length ? { tintMethods, tints } : {}),
              ...(context.unshadedMaterials?.length ? { unshaded: context.unshadedMaterials } : {})
            }
          : undefined,
      assets
    }
  }

  /**
   * How vanilla's and the project's materials draw, read once per index
   * revision; null while the index cannot answer, so names decide until then.
   */
  let materialCatalogCache: { revision: number; catalog: Promise<MaterialCatalog | null> } | null =
    null
  function projectMaterialCatalog(): Promise<MaterialCatalog | null> {
    const context = props.context
    if (!context?.requestMaterials) return Promise.resolve(null)
    const revision = context.revision?.() ?? 0
    if (materialCatalogCache?.revision === revision) return materialCatalogCache.catalog
    const catalog = context.requestMaterials().then(
      materials => new MaterialCatalog(materials),
      () => {
        // Ask again next time: the index may answer without a new revision.
        if (materialCatalogCache?.catalog === catalog) materialCatalogCache = null
        return null
      }
    )
    materialCatalogCache = { revision, catalog }
    return catalog
  }
  return { resolveMaterialContext, projectMaterialCatalog }
}
export type PreviewMaterials = ReturnType<typeof createPreviewMaterials>

/** Adds how the textures are tinted by biome, and how the material files draw. */
export function withTints(
  context: ModelMaterialContext | undefined,
  usages: readonly BiomeTintUsage[],
  category: BiomeTintCategory | null,
  materialCatalog: MaterialCatalog | null
): ModelMaterialContext | undefined {
  // A block says how it tints; the index knows it only for the texture, and a write later.
  const declaredTints: Record<string, string> = context?.tintMethods
    ? { ...(context.tintMethods as Record<string, string>) }
    : {}
  const declaresTints = Object.keys(declaredTints).length > 0
  const tintMethods = declaresTints
    ? declaredTints
    : Object.fromEntries(usages.map(usage => [usage.materialInstance, usage.tintMethod]))
  const fallbackTintMethod: BiomeTintMethod | null =
    !declaresTints && usages.length === 0
      ? category === 'foliage'
        ? 'default_foliage'
        : category
      : null
  if (fallbackTintMethod) {
    for (const name of new Set([
      ...Object.keys(context?.materials ?? {}),
      ...Object.keys(context?.textures ?? {}),
      ...Object.keys(context?.tintMethods ?? {})
    ])) {
      tintMethods[name] = fallbackTintMethod
    }
  }
  const tinted: ModelMaterialContext | undefined =
    Object.keys(tintMethods).length > 0 || fallbackTintMethod
      ? {
          ...(context ?? {}),
          tintMethods,
          defaultTintMethod: tintMethods.default ?? tintMethods['*'] ?? fallbackTintMethod
        }
      : context
  return materialCatalog ? { ...(tinted ?? {}), materialCatalog } : tinted
}
