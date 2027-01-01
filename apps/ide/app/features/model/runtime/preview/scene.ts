import { createEffect, createSignal, untrack } from '@solidjs/signals'
import type { GeometryEntry } from '@salplabs/editor-model'
import type { BiomeTintCategory } from '~/features/biome/model/biomeTint'
import { viewAssetListener } from '~/workbench/preview/assetListener'
import type { PreviewTextureAsset } from '~/workbench/preview/assetStore'
import type { MissingAsset } from '~/workbench/preview/missingAssets'
import type { PreviewLookups } from './lookups'
import { withTints, type PreviewMaterials } from './materials'
import type { PreviewPasses } from './passes'
import { EMPTY_GEOMETRY, type PreviewSubject } from './subject'
import type { PreviewTextures } from './textures'
import type { PreviewTint } from './tint'
import type { PreviewHost } from './types'
import type { PreviewViewer } from './viewer'

/** Draws the model with its texture, materials and tint, again whenever one of them changes. */
export function createPreviewScene(
  { props, callbacks, viewerSession }: PreviewHost,
  {
    subject,
    lookups: { reportMissing },
    textures: { resolveTextureUrl },
    materials: { resolveMaterialContext, projectMaterialCatalog },
    passes,
    tint,
    stage: { ensureViewer, mountedNow }
  }: {
    subject: PreviewSubject
    lookups: PreviewLookups
    textures: PreviewTextures
    materials: PreviewMaterials
    passes: PreviewPasses
    tint: PreviewTint
    stage: PreviewViewer
  }
) {
  const {
    loading,
    setError,
    setStatus,
    setUndrawnReason,
    geometry,
    setGeometry,
    drawnGeometryNow,
    setDrawnGeometry,
    selectedTexture,
    tintedPath
  } = subject
  const {
    selectedBiomeTintId,
    biomeTintEnabled,
    biomeTintLayerSelection,
    biomeTintUsages,
    effectiveBiomeTintCategory,
    biomeTintOpen,
    showBiomeTintControls,
    applyViewerBiomeTint
  } = tint
  const [liveTextureAsset, setLiveTextureAsset] = createSignal<PreviewTextureAsset | null>(null)
  const [materialTextureAssets, setMaterialTextureAssets] = createSignal<PreviewTextureAsset[]>([])
  const [liveTexture, setLiveTexture] = createSignal<{ path: string; url: string } | null>(null)
  /** What to apply once the first viewer is there. */
  let pendingSceneUpdate: 'texture' | 'material' | null = null
  let textureDocumentUnsubscribe: (() => void) | null = null

  let assetRequestGeneration = 0

  let assetChanged = () => {}
  const onAssetChange = viewAssetListener(() => assetChanged())
  function unwatchTextures() {
    textureDocumentUnsubscribe?.()
    textureDocumentUnsubscribe = null
  }
  function bindAssetSubscription(
    texturePath: string | null,
    materialPaths = materialTextureAssets().map(asset => asset.resolvedPath),
    changed = () => void refreshTextureFromDocument(texturePath)
  ) {
    unwatchTextures()
    const store = props.context?.assetStore
    const paths = [...(texturePath ? [texturePath] : []), ...materialPaths]
    if (!store || !paths.length) return
    assetChanged = changed
    textureDocumentUnsubscribe = store.subscribeAsset(paths, onAssetChange)
  }

  function releaseTextureAssets() {
    liveTextureAsset()?.release()
    setLiveTextureAsset(null)
    for (const asset of materialTextureAssets()) asset.release()
    setMaterialTextureAssets([])
    setLiveTexture(null)
    passes.release()
  }

  async function refreshTextureFromDocument(path: string | null) {
    const drawn = drawnGeometryNow()
    if (!drawn || !viewerSession.snapshot()) return
    // Materials hold their own textures, which changing the base one leaves as they were.
    if (materialTextureAssets().length) {
      await applyGeometry(drawn, path, viewerSession.generation())
      // The model was built again, without the wearer or neighbours drawn beside it.
      passes.drawPasses()
    } else await applyTexture(path, viewerSession.generation())
  }

  async function refreshBiomeTints(
    texturePath = tintedPath(),
    generation = viewerSession.generation(),
    discoverProjectFiles = biomeTintOpen() || biomeTintEnabled[0]()
  ): Promise<boolean> {
    const context = props.context
    const isCurrent = () =>
      generation === viewerSession.generation() &&
      mountedNow()?.path === props.path &&
      mountedNow()?.context === context &&
      tintedPath() === texturePath
    return tint.refreshBiomeTints(context, texturePath, isCurrent, discoverProjectFiles)
  }

  function setBiomeTintCategoryOverride(category: BiomeTintCategory | null) {
    if (biomeTintUsages().length > 0) return
    tint.setBiomeTintCategoryOverride(category)
    const texturePath = selectedTexture() ?? props.textureOverride
    const drawn = drawnGeometryNow()
    if (drawn && texturePath) {
      void applyGeometry(drawn, texturePath, viewerSession.generation())
    } else {
      applyViewerBiomeTint()
    }
  }

  createEffect(
    () => [selectedBiomeTintId[0](), biomeTintEnabled[0](), biomeTintLayerSelection[0]()],
    () => untrack(() => applyViewerBiomeTint()),
    { defer: true }
  )
  createEffect(effectiveBiomeTintCategory, () => untrack(() => applyViewerBiomeTint()), {
    defer: true
  })
  createEffect(
    // Mount owns the initial texture and its failure handling. A choice made
    // during the load still needs applying once the geometry is ready.
    () => (loading() ? undefined : selectedTexture()),
    (texturePath, previousTexturePath) =>
      untrack(() => {
        if (!texturePath || texturePath === previousTexturePath || !geometry()) return
        if (previousTexturePath === undefined && liveTexture()?.path === texturePath) return
        const generation = viewerSession.generation()
        void refreshBiomeTints(texturePath, generation).then(applied => {
          const drawn = drawnGeometryNow()
          if (!applied || !viewerSession.snapshot() || !drawn || selectedTexture() !== texturePath)
            return
          void applyGeometry(drawn, texturePath, generation)
        })
      }),
    { defer: true }
  )
  createEffect(
    () => biomeTintOpen(),
    open =>
      untrack(() => {
        if (!open || !showBiomeTintControls()) return
        const texturePath = tintedPath()
        const generation = viewerSession.generation()
        void refreshBiomeTints(texturePath, generation, true).then(applied => {
          const drawn = drawnGeometryNow()
          if (!applied || !viewerSession.snapshot() || !drawn || selectedTexture() !== texturePath)
            return
          void applyGeometry(drawn, texturePath, generation).then(
            () => {
              if (viewerSession.isCurrent(generation)) passes.drawPasses()
            },
            cause => {
              if (viewerSession.isCurrent(generation))
                setError(cause instanceof Error ? cause.message : String(cause))
            }
          )
        })
      }),
    { defer: true }
  )

  async function applyTexture(
    texturePath: string | null,
    generation: number,
    request = ++assetRequestGeneration
  ) {
    const geo = geometry()
    if (!geo || !viewerSession.isCurrent(generation) || request !== assetRequestGeneration) {
      return
    }

    const previousAsset = liveTextureAsset()
    const absent: MissingAsset[] = []
    const { url, loadedPath, asset } = await resolveTextureUrl(texturePath, absent)
    if (!viewerSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }

    const hadViewer = viewerSession.snapshot() != null
    const instance = await ensureViewer(geo, url, generation)
    if (!instance || !viewerSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }

    // New viewers already load with `url`; only swap on an existing context.
    if (hadViewer) {
      await instance.setTexture(url)
    }
    if (!viewerSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }
    previousAsset?.release()
    setLiveTextureAsset(asset)
    setLiveTexture(loadedPath ? { path: loadedPath, url } : null)
    if (loadedPath) callbacks.onTextureLoaded?.({ path: loadedPath, url })
    setStatus(null)
    reportMissing('texture', absent)
    bindAssetSubscription(loadedPath ?? texturePath)
  }

  async function applyGeometry(
    geo: GeometryEntry,
    texturePath: string | null,
    generation: number,
    tints?: Promise<boolean>
  ) {
    const request = ++assetRequestGeneration
    setGeometry(geo)
    setDrawnGeometry(geo)
    const previousAsset = liveTextureAsset()
    const previousMaterialAssets = materialTextureAssets()
    const input = subject.materialsOf(geo.description?.identifier)
    // Watch the incoming textures while the catalog, tints and viewer catch up.
    let pixelsChanged = false
    bindAssetSubscription(texturePath, Object.values(input?.materialTexturePaths ?? {}), () => {
      pixelsChanged = true
    })
    let revision = props.context?.revision?.()
    let absent: MissingAsset[] = []
    let [texture] = await Promise.all([resolveTextureUrl(texturePath, absent), tints])
    const current = () => viewerSession.isCurrent(generation) && request === assetRequestGeneration
    if (!current()) {
      texture.asset?.release()
      return
    }
    let [material, materialCatalog] = await Promise.all([
      resolveMaterialContext(input),
      projectMaterialCatalog()
    ])
    let published = false
    try {
      while (current()) {
        if (pixelsChanged) {
          pixelsChanged = false
          texture.asset?.release()
          for (const entry of material.assets) entry.release()
          absent = []
          ;[texture, material] = await Promise.all([
            resolveTextureUrl(texturePath, absent),
            resolveMaterialContext(input)
          ])
          continue
        }
        if (tints && revision !== props.context?.revision?.()) {
          revision = props.context?.revision?.()
          ;[materialCatalog] = await Promise.all([
            projectMaterialCatalog(),
            refreshBiomeTints(texturePath ?? props.path, generation)
          ])
          continue
        }
        const materialContext = withTints(
          material.materialContext,
          biomeTintUsages(),
          effectiveBiomeTintCategory(),
          materialCatalog
        )
        const existing = viewerSession.snapshot()
        if (existing) await existing.setModel(geo, texture.url, materialContext)
        else await ensureViewer(geo, texture.url, generation, materialContext)
        if (!current()) break
        // The viewer may itself have taken long enough for either input to change.
        if (pixelsChanged || (tints && revision !== props.context?.revision?.())) continue
        if (existing) applyViewerBiomeTint(existing)
        previousAsset?.release()
        for (const entry of previousMaterialAssets) entry.release()
        const { url, loadedPath, asset } = texture
        published = true
        setLiveTextureAsset(asset)
        setMaterialTextureAssets(material.assets)
        setLiveTexture(loadedPath ? { path: loadedPath, url } : null)
        if (loadedPath) callbacks.onTextureLoaded?.({ path: loadedPath, url })
        setStatus(null)
        reportMissing('texture', absent)
        bindAssetSubscription(
          loadedPath ?? texturePath,
          material.assets.map(asset => asset.resolvedPath)
        )
        if (existing) callbacks.onModelReady?.()
        return
      }
    } finally {
      if (!published) {
        if (current()) bindAssetSubscription(texturePath)
        texture.asset?.release()
        for (const entry of material.assets) entry.release()
      }
    }
  }

  /** Draw nothing but the overlays, and say why. */
  async function showOverlayOnly(generation: number, reason: string | null) {
    if (!viewerSession.isCurrent(generation)) return
    subject.forgetChoice()
    setError(null)
    setUndrawnReason(reason)
    await applyGeometry(EMPTY_GEOMETRY, null, generation)
  }

  // Optional asset discovery can settle before the first WebGL model finishes
  // loading. Apply its latest inputs after admission instead of dropping them.
  createEffect(
    viewerSession.current,
    instance =>
      untrack(() => {
        const shown = props.geometryOverride ?? drawnGeometryNow()
        if (!instance || !pendingSceneUpdate || !shown) return
        const pending = pendingSceneUpdate
        pendingSceneUpdate = null
        if (pending === 'material')
          void applyGeometry(
            shown,
            props.textureOverride ?? selectedTexture() ?? null,
            viewerSession.generation()
          )
        else void applyTexture(props.textureOverride ?? null, viewerSession.generation())
      }),
    { defer: true }
  )
  return {
    liveTexture,
    applyTexture,
    applyGeometry,
    refreshBiomeTints,
    refreshTextureFromDocument,
    releaseTextureAssets,
    unwatchTextures,
    showOverlayOnly,
    setBiomeTintCategoryOverride,
    /** Apply a change of the texture or the materials as soon as there is a viewer. */
    updateLater(part: 'texture' | 'material') {
      if (part === 'material') pendingSceneUpdate = part
      else pendingSceneUpdate ??= part
    },
    forgetUpdate() {
      pendingSceneUpdate = null
    }
  }
}
export type PreviewScene = ReturnType<typeof createPreviewScene>
