import { untrack } from '@solidjs/signals'
import type { EntityState } from '@salplabs/model-viewer/core'
import {
  geometryEntryFromValue,
  geometryFormatVersion,
  hasPreviewableGeometry,
  locatorOnlyWarning,
  type GeometryEntry
} from '@salplabs/editor-model'
import {
  BUILTIN_BLOCK_GEOMETRY_FORMAT,
  isBuiltinBlockGeometryId
} from '~/features/shared/vanillaModelCatalog'
import { whenSettled } from '~/shared/settled'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { resolveBedrockFileType } from '~/files/bedrockFileTypes'
import { restingTexturePath } from '../../entityStateSources'
import { loadGeometryParents } from '../../geometryParents'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { resolveBuiltinBlockPreviewAssets, resolveGroupedPreviewAssets } from '../../previewAssets'
import type { PreviewBlock } from './block'
import type { PreviewEffects } from './effects'
import type { PreviewLayers } from './layers'
import type { PreviewLookups } from './lookups'
import type { PreviewOwner } from './owner'
import type { PreviewPlayback } from './playback'
import { readJson } from './projectFiles'
import type { PreviewScene } from './scene'
import { EMPTY_GEOMETRY, type PreviewSubject } from './subject'
import type { PreviewHost } from './types'
import type { PreviewViewer } from './viewer'

/** Opens the file in the viewer, and remembers the choice and the camera for the next time. */
export function createPreviewLoading(
  { props, runtime, viewerSession }: PreviewHost,
  {
    subject,
    lookups,
    owner,
    stage,
    scene,
    effects,
    layers,
    playback,
    block
  }: {
    subject: PreviewSubject
    lookups: PreviewLookups
    owner: PreviewOwner
    stage: PreviewViewer
    scene: PreviewScene
    effects: PreviewEffects
    layers: PreviewLayers
    playback: PreviewPlayback
    block: PreviewBlock
  }
) {
  const {
    setLoading,
    setError,
    setStatus,
    setUndrawnReason,
    setGeometry,
    drawnGeometryNow,
    setDrawnGeometry,
    setGroupedGeometries,
    connectedGeometries,
    setConnectedGeometries,
    selectedGeometry,
    setSelectedGeometry,
    connectedTextures,
    setConnectedTextures,
    selectedTexture,
    setSelectedTexture,
    setLoadedFormat
  } = subject
  /** Runs before the pane goes, while its tab still accepts what it leaves behind. */
  function persistSession() {
    const camera = stage.cameraToKeep()
    const session = props.path &&
      !props.geometryOverride && {
        path: props.path,
        selectedGeometry: selectedGeometry(),
        selectedTexture: selectedTexture()
      }
    if ((!camera && !session) || !untrack(runtime.viewState)) return
    // Every update copies the state of the tab, so this is a single one.
    runtime.updateViewState(draft => {
      if (camera) draft.modelCamera = camera
      if (session) draft.modelPreviewSession = session
    })
  }

  function disposeViewerOnly(options?: { replaceCanvas?: boolean }) {
    effects.detachViewer()
    layers.releaseLayerAssets()
    scene.releaseTextureAssets()
    stage.discardPending()
    viewerSession.reset()
    if (options?.replaceCanvas) stage.replaceCanvas()
  }

  function disposeAll() {
    scene.unwatchTextures()
    disposeViewerOnly()
    setGeometry(null)
    subject.forgetChoice()
  }

  /**
   * Open the file. The viewer stays if only another geometry of the same file is chosen. Each load
   * starts a generation, and one that was replaced changes nothing anymore.
   */
  async function mountViewer(preferredGeometryId?: string | null) {
    const seedIdentifier = props.seedIdentifier ?? null
    const sameSource =
      stage.mountedNow()?.path === props.path &&
      stage.mountedNow()?.seed === seedIdentifier &&
      stage.mountedNow()?.context === props.context
    // Keep the WebGL context across geometry/texture switches within this tab,
    // but never carry a viewer across source paths or project contexts.
    const keepSelection = sameSource && preferredGeometryId != null
    const keepViewer = keepSelection && viewerSession.snapshot() != null
    // An update from the old texture must not supersede the incoming model.
    scene.unwatchTextures()
    if (!keepViewer) {
      const camera = stage.cameraToKeep()
      if (camera)
        runtime.updateViewState(draft => {
          draft.modelCamera = camera
        })
      disposeViewerOnly({ replaceCanvas: true })
    }
    if (!sameSource) {
      block.forgetBlock()
      owner.setGeometryBlock(null)
    }
    stage.setMounted({ path: props.path, seed: seedIdentifier, context: props.context })
    const generation = viewerSession.begin()
    const isCurrent = () => viewerSession.isCurrent(generation)
    scene.forgetUpdate()
    await resolveBedrockFileType(props.path)
    if (!isCurrent()) return
    setGeometry(null)
    setDrawnGeometry(null)
    if (!keepSelection) subject.forgetChoice()
    setLoading(true)
    setError(null)
    setStatus(null)
    setUndrawnReason(null)
    lookups.forgetMissing()
    const early = lookups.awaitsIndex()
    // Wait a frame so the host has layout; never put <canvas> in the template
    // (replacing it would discard the imperative WebGL context).
    await whenSettled()
    if (!isCurrent()) return
    let canvas = stage.canvasRef()
    if (!canvas || (!keepViewer && !canvas.isConnected)) canvas = stage.replaceCanvas()
    const ctx = props.context
    if (!canvas) {
      setLoading(false)
      setError('Preview is not available.')
      return
    }
    if (!ctx && !props.allowEmptyModel) return

    // Loads beside the geometry: the texture it picks is the default skin.
    // Parts waits for this file's own entity lookup before offering a setup.
    owner.setEntityResolved(false)
    const resting = ctx ? owner.restingState(ctx, isCurrent) : Promise.resolve(null)
    void block.openBlock()

    try {
      if (!ctx) await scene.showOverlayOnly(generation, null)
      else if (props.geometryOverride) await drawEdited(props.geometryOverride, generation, resting)
      else
        await drawFound(ctx, generation, resting, {
          preferredId: preferredGeometryId ?? seedIdentifier,
          keepSelection
        })
    } catch (err) {
      if (isCurrent()) {
        const reason = err instanceof Error ? err.message : String(err)
        if (props.allowEmptyModel) {
          await scene.showOverlayOnly(generation, reason)
        } else {
          setDrawnGeometry(null)
          setError(reason)
        }
      }
    } finally {
      if (isCurrent()) {
        const isEmpty = !drawnGeometryNow() || drawnGeometryNow() === EMPTY_GEOMETRY
        if (early && isEmpty && !props.geometryOverride) {
          // The new context or index revision loads it again.
          setError(null)
          setStatus(null)
        } else setLoading(false)
        if (!drawnGeometryNow() && viewerSession.snapshot()) disposeAll()
      }
    }
  }

  /** The editor's own geometry. An empty one (a new file) is a model to start building. */
  async function drawEdited(
    geometry: GeometryEntry,
    generation: number,
    resting: Promise<EntityState | null>
  ) {
    const id = geometry.description?.identifier
    const texture = props.textureOverride ?? null
    subject.choose([id ?? 'geometry.unknown'], id ?? null, texture ? [texture] : [], texture)
    await scene.applyGeometry(
      geometry,
      texture,
      generation,
      scene.refreshBiomeTints(texture ?? props.path, generation)
    )
    if (!viewerSession.isCurrent(generation)) return
    // The visual editor saves as 1.12.0, so its geometry reads as modern.
    viewerSession.snapshot()?.setGeometryFormat?.(null)
    setStatus(locatorOnlyWarning(geometry))
    void resting.then(state => {
      if (!viewerSession.isCurrent(generation)) return
      owner.writeEntityState(state)
      playback.applyEntity(state)
    })
  }

  /** The geometry the index finds for the file, as it rests in the game. */
  async function drawFound(
    context: ModelPreviewContext,
    generation: number,
    resting: Promise<EntityState | null>,
    { preferredId, keepSelection }: { preferredId: string | null; keepSelection: boolean }
  ) {
    const isCurrent = () => viewerSession.isCurrent(generation)
    const showNoModel = async (reason: string) => {
      if (props.allowEmptyModel) await scene.showOverlayOnly(generation, reason)
      else setError(reason)
    }

    setStatus('Resolving connected assets…')
    const seedKind = modelPreviewSeedKindForPath(props.path)
    const found = await resolveGroupedPreviewAssets(context, props.path, seedKind)
    if (!isCurrent()) return
    lookups.reportMissing('model', found?.missing ?? [])
    if (!found?.geometries.length) {
      if (await drawBuiltinBlock(context, generation)) return
      // An entity that draws nothing yet still names itself in Parts while it is set up.
      void resting.then(state => {
        if (isCurrent()) owner.writeEntityState(state)
      })
      if (!found?.missing.length) await showNoModel('No geometry found for this file.')
      // `missing` says why; only the overlays are left to draw.
      else if (props.allowEmptyModel) await scene.showOverlayOnly(generation, null)
      return
    }

    const { geometries } = found
    const last = runtime.viewState()?.modelPreviewSession as
      | { path?: string; selectedGeometry?: string | null; selectedTexture?: string | null }
      | undefined
    const remembered = !keepSelection && last?.path === props.path ? last : undefined
    const entry =
      geometries.find(({ geometryId }) => geometryId === remembered?.selectedGeometry) ??
      geometries.find(({ geometryId }) => geometryId === preferredId) ??
      geometries[0]!
    const { geometryId, geometryPath, texturePaths } = entry
    setGroupedGeometries(geometries)
    setConnectedGeometries(geometries.map(geometry => geometry.geometryId))
    setSelectedGeometry(geometryId)

    setStatus('Loading geometry…')
    const document = await readJson(context, geometryPath)
    if (!isCurrent()) return
    // A legacy child may inherit from a parent in another file.
    const parent = document ? await loadGeometryParents(context, document) : undefined
    if (!isCurrent()) return
    const geometry = document ? geometryEntryFromValue(document, geometryId, { parent }) : null
    if (!geometry || !hasPreviewableGeometry(geometry)) {
      const mayBeBuiltin =
        isBuiltinBlockGeometryId(geometryId) && (!geometry || props.allowEmptyModel)
      if (mayBeBuiltin && (await drawBuiltinBlock(context, generation))) return
      await showNoModel(
        geometry
          ? `Geometry "${geometryId}" has no renderable cubes or meshes.`
          : `Geometry "${geometryId}" not found in ${geometryPath}`
      )
      return
    }

    setConnectedTextures([...texturePaths])
    const state = await resting
    if (!isCurrent()) return
    const texture =
      [remembered?.selectedTexture, selectedTexture()].find(
        path => path && texturePaths.includes(path)
      ) ??
      restingTexturePath(texturePaths, state?.texture) ??
      texturePaths[0] ??
      null
    setSelectedTexture(texture)
    setStatus('Loading texture…')
    await scene.applyGeometry(
      geometry,
      texture,
      generation,
      scene.refreshBiomeTints(texture ?? props.path, generation)
    )
    if (!isCurrent()) return
    // The format first: rest clips read bind poses through it.
    const format = geometryFormatVersion(document)
    viewerSession.snapshot()?.setGeometryFormat?.(format)
    setLoadedFormat(format)
    owner.writeEntityState(state)
    playback.applyEntity(state)
    setStatus(locatorOnlyWarning(geometry))
  }

  /** A block whose geometry is part of the game. False if the file is no such block. */
  async function drawBuiltinBlock(context: ModelPreviewContext, generation: number) {
    if (modelPreviewSeedKindForPath(props.path) !== 'block') return false
    const builtin = await resolveBuiltinBlockPreviewAssets(context, props.path).catch(() => null)
    if (!viewerSession.isCurrent(generation) || !builtin) return false
    const { geometry, texturePaths } = builtin
    const id = geometry.description?.identifier
    const chosen = selectedTexture()
    const texture = chosen && texturePaths.includes(chosen) ? chosen : (texturePaths[0] ?? null)
    subject.choose([id ?? 'geometry.unknown'], id ?? null, [...texturePaths], texture)
    setStatus('Loading texture…')
    setLoadedFormat(BUILTIN_BLOCK_GEOMETRY_FORMAT)
    await scene.applyGeometry(
      geometry,
      texture,
      generation,
      scene.refreshBiomeTints(texture ?? props.path, generation)
    )
    return true
  }

  return {
    mountViewer,
    persistSession,
    disposeAll,
    exposed: {
      selectGeometry: async (id: string) => {
        if (!connectedGeometries().includes(id) || selectedGeometry() === id) return
        // A revision can start another lookup before this one returns.
        setSelectedGeometry(id)
        const state = untrack(runtime.viewState)
        if (state)
          runtime.updateViewState(draft => {
            draft.modelPreviewSession = {
              path: props.path,
              selectedGeometry: id,
              selectedTexture: selectedTexture()
            }
          })
        await mountViewer(id)
      },
      selectTexture: (path: string) => {
        if (connectedTextures().includes(path)) setSelectedTexture(path)
      }
    }
  }
}
export type PreviewLoading = ReturnType<typeof createPreviewLoading>
