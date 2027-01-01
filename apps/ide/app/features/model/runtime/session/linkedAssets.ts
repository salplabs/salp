import { createSignal, untrack } from '@solidjs/signals'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { resolvePreviewAssetsFromCache } from '../../previewAssets'
import type { AttachablePreviewContext } from '../../types'
import type { ModelEditSessionOptions } from './types'

type Assets = Awaited<ReturnType<typeof resolvePreviewAssetsFromCache>>

/** The textures, animations and wearer that the project connects to the geometry. */
export function createLinkedAssets(options: ModelEditSessionOptions) {
  const { props } = options
  const [assetError, setAssetError] = createSignal<string | null>(null)
  const [attachableContext, setAttachableContext] = createSignal<AttachablePreviewContext | null>(
    null
  )
  let request = 0

  /** Null if the project connects nothing, and undefined if it couldn't be asked. */
  function find(
    context: ModelPreviewContext,
    geometryId: string | null | undefined,
    isCurrent: () => boolean
  ): Promise<Assets | undefined> {
    const seedKind = modelPreviewSeedKindForPath(props.path) ?? 'geometry'
    return resolvePreviewAssetsFromCache(context, props.path, seedKind, geometryId).catch(cause => {
      if (isCurrent())
        setAssetError(
          `Could not load linked assets: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      return undefined
    })
  }

  /** Offers the textures. One that the user picked since `before` stays. */
  function offerTextures(assets: Assets | undefined, before: string | null) {
    const paths = assets?.texturePaths ?? (assets?.texturePath ? [assets.texturePath] : [])
    options.setTexturePaths(paths)
    if (untrack(options.texturePath) !== before) return
    options.setTexturePath(before && paths.includes(before) ? before : (paths[0] ?? null))
  }

  /** Completes a geometry that was just opened, and returns its animation files. */
  async function discover(needsTextures: boolean, isCurrent: () => boolean): Promise<string[]> {
    const { context, animationPath } = props
    if (!context) return []
    const textureBefore = untrack(options.texturePath)
    const geometryId = options.getActiveGeometryIdentifier() ?? props.seedIdentifier
    const assets = await find(context, geometryId, isCurrent)
    if (!isCurrent()) return []
    if (needsTextures) offerTextures(assets, textureBefore)
    if (assets?.attachableContext) setAttachableContext(assets.attachableContext)
    const animationPaths = [...(assets?.animationPaths ?? [])]
    if (animationPath) {
      options.setActiveAnimationPath(animationPath)
      if (!animationPaths.some(path => sameDocumentPath(path, animationPath)))
        animationPaths.unshift(animationPath)
    }
    options.setConnectedAnimationPaths(animationPaths)
    return animationPaths
  }

  /** Looks again after the selected geometry or the project's index changed. */
  async function resolveTexturesForActiveGeometry() {
    const { context, path } = props
    const geometryId = options.getActiveGeometryIdentifier()
    if (!context || !geometryId) return
    const current = ++request
    const isCurrent = () => current === request && path === props.path
    const textureBefore = untrack(options.texturePath)
    const assets = await find(context, geometryId, isCurrent)
    if (!isCurrent() || geometryId !== options.getActiveGeometryIdentifier()) return
    if (assets === undefined) return
    setAssetError(null)
    if (!assets) return
    offerTextures(assets, textureBefore)
    if (assets.animationPaths?.length) options.setConnectedAnimationPaths(assets.animationPaths)
  }

  return {
    assetError,
    setAssetError,
    attachableContext,
    setAttachableContext,
    discover,
    resolveTexturesForActiveGeometry,
    /** Drops the answer to a request that is still running. */
    invalidate: () => void request++
  }
}
export type LinkedAssets = ReturnType<typeof createLinkedAssets>
