import { createEffect, onCleanup, untrack } from '@solidjs/signals'
import { MaterialCatalog, type MaterialTraits } from '@salplabs/model-viewer/core'
import type { PreviewCameraView } from '~/workbench/preview/previewContracts'
import { restingTexturePath } from '../entityStateSources'
import { createItemDisplayPreview } from './itemDisplayPreview'
import { createPreviewBlock } from './preview/block'
import { createEditorControls } from './preview/editorControls'
import { createPreviewEffects } from './preview/effects'
import { createEntityNames } from './preview/entityNames'
import { createFileEdits } from './preview/fileEdits'
import { createPreviewLayers } from './preview/layers'
import { createPreviewLoading } from './preview/loading'
import { createPreviewLookups } from './preview/lookups'
import { createPreviewMaterials } from './preview/materials'
import { createPreviewOwner } from './preview/owner'
import { createPreviewPasses } from './preview/passes'
import { createPreviewPlayback } from './preview/playback'
import { createPreviewPointer } from './preview/pointer'
import { ownFileExists, readOwnText } from './preview/projectFiles'
import { createRenderControllerEdits } from './preview/renderControllerEdits'
import { createPreviewScene } from './preview/scene'
import { createPreviewSubject } from './preview/subject'
import { createPreviewTextures } from './preview/textures'
import { createPreviewTint } from './preview/tint'
import type {
  ModelPreviewPanelCallbacks,
  ModelPreviewPanelProps,
  PreviewHost
} from './preview/types'
import { createPreviewUpdates } from './preview/updates'
import { createVariantCapture } from './preview/variants'
import { createPreviewViewer } from './preview/viewer'
import type { ModelRuntime } from './runtime'
import { createSetupCommands } from './setupCommands'
import { createSoundPreview } from './soundPreview'

/** The schema location of a material an entity names. */
const MATERIAL_REFERENCE = 'bedrock/schema/general/reference/material.json'

/**
 * The model preview. Each part is created after the parts it uses, and its effects run before
 * those of later parts.
 */
export function useModelPreviewPanel(
  props: ModelPreviewPanelProps,
  callbacks: ModelPreviewPanelCallbacks,
  runtime: Omit<ModelRuntime, 'panels' | 'ownsKey'>
) {
  const viewerSession = runtime.preview(() => props.previewResource)
  const host: PreviewHost = { props, callbacks, runtime, viewerSession }

  // What the file shows
  const lookups = createPreviewLookups(() => props.context)
  const subject = createPreviewSubject(props)
  const owner = createPreviewOwner(props, subject)

  // Drawing it
  const textures = createPreviewTextures(props)
  const materials = createPreviewMaterials(props, textures)
  const passes = createPreviewPasses(host, { subject, owner, textures, lookups })
  const tint = createPreviewTint(host, { subject })
  const editedGeometry = () => (subject.blockDrawsOther() ? null : props.geometryOverride)
  const itemDisplay = createItemDisplayPreview({
    viewer: viewerSession.current,
    geometry: () => editedGeometry() ?? subject.geometry(),
    formatVersion: () =>
      editedGeometry() ? (props.geometryFormat ?? null) : subject.loadedFormat(),
    isBlock: () => subject.blockDefinition() !== null
  })
  const controls = createEditorControls(host, () => itemDisplay.itemDisplayContext() !== null)
  const stage = createPreviewViewer(host, { subject, tint, controls })
  const scene = createPreviewScene(host, {
    subject,
    lookups,
    textures,
    materials,
    passes,
    tint,
    stage
  })

  // Running the entity
  const effects = createPreviewEffects(host, { owner, lookups })
  const layers = createPreviewLayers(host, { subject, owner, textures, lookups, scene })
  const playback = createPreviewPlayback(host, { owner, passes, stage, effects, layers })
  const variants = createVariantCapture(host, {
    subject,
    owner,
    textures,
    scene,
    effects,
    playback
  })
  const sounds = createSoundPreview(() => props.context)

  // Loading the file, now and after it changed
  const block = createPreviewBlock(host, { subject, lookups, textures, passes, scene })
  const loading = createPreviewLoading(host, {
    subject,
    lookups,
    owner,
    stage,
    scene,
    effects,
    layers,
    playback,
    block
  })
  const updates = createPreviewUpdates(host, {
    subject,
    lookups,
    owner,
    scene,
    playback,
    block,
    loading
  })

  // Editing
  const files = createFileEdits(host, { subject, owner, scene, playback, block })
  const names = createEntityNames(host, { owner, files })
  const renderControllers = createRenderControllerEdits(host, { owner, files })
  const pointer = createPreviewPointer(host, { subject, stage, scene, files })
  const setup = createSetupCommands({
    path: () => props.path,
    context: () => props.context,
    geometryId: () => subject.geometry()?.description?.identifier,
    entityState: owner.entityState,
    entityOwnerPath: owner.entityOwnerPath,
    setEntityOwnerPath: owner.setEntityOwnerPath,
    ownerTextureFiles: owner.ownerTextureFiles,
    setOwnerTextureFiles: owner.setOwnerTextureFiles,
    fileHistory: files.fileHistory,
    readOwnText,
    ownFileExists,
    reloadEntity: files.reloadEntity,
    reloadBlock: files.reloadBlock,
    reloadOwner: files.reloadOwner,
    editEntity: files.exposed.editEntity,
    renderControllerToEdit: renderControllers.renderControllerToEdit
  })

  onCleanup(() => {
    loading.persistSession()
    loading.disposeAll()
    effects.dispose()
    sounds.dispose()
  })
  createEffect(
    runtime.isShown,
    shown => {
      if (shown) viewerSession.snapshot()?.requestRendering()
      else sounds.stop()
    },
    { defer: true }
  )
  const { connectedGeometries, selectedGeometry, connectedTextures, selectedTexture, error } =
    subject
  createEffect(
    () => [
      connectedGeometries(),
      selectedGeometry(),
      connectedTextures(),
      selectedTexture(),
      error()
    ],
    () =>
      untrack(() =>
        callbacks.onSelectionChange?.(
          error()
            ? null
            : {
                geometries: [...connectedGeometries()],
                textures: [...connectedTextures()],
                selectedGeometry: selectedGeometry(),
                selectedTexture: selectedTexture()
              }
        )
      ),
    { defer: true }
  )

  const exposed = {
    ...itemDisplay,
    ...passes.exposed,
    ...layers.exposed,
    ...playback.exposed,
    ...variants,
    ...block.exposed,
    ...loading.exposed,
    ...updates.exposed,
    ...files.exposed,
    ...names,
    ...renderControllers,
    ...pointer.exposed,
    ...setup,
    heldBytes: () => untrack(viewerSession.current)?.heldBytes() ?? 0,
    /** The block that shows the open geometry file, when no entity or attachable does. */
    geometryBlock: owner.geometryBlock,
    /** The entity the Play dock runs: its definition and clips, or null. */
    entity: owner.entityState,
    /** Whether the studio knows by now if an entity shows this model. */
    entityResolved: owner.entityResolved,
    /** The client entity or attachable file the entity is defined in, or null. */
    entityOwnerPath: owner.entityOwnerPath,
    /** Texture files the entity's owner binds, default first. */
    entityTextureFiles: owner.textureFiles,
    /** How a material draws (blend, sides, glow, layers), from the project's and vanilla's `.material` files. */
    materialTraits: async (name: string): Promise<MaterialTraits> =>
      ((await materials.projectMaterialCatalog()) ?? new MaterialCatalog()).traits(name),
    /**
     * Every material an entity may use, as the editor offers them: vanilla's
     * and the ones the project's `.material` files declare.
     */
    materialNames: async (): Promise<string[]> =>
      (await props.context?.requestSchemaValues?.(MATERIAL_REFERENCE)) ?? [],
    /** Whether the project index answers, so lists it backs (`identifiersOf`, `materialNames`) load again once it does. */
    projectIndexReady: (): boolean => props.context?.indexReady?.() ?? true,
    playSound: sounds.play,
    playingSound: sounds.playing,
    stopSound: sounds.stop,
    /** A texture file as an image URL, held until `release` runs. */
    textureThumbnail: async (
      path: string
    ): Promise<{ url: string; release: () => void } | null> => {
      // Render controllers and terrain textures name textures by reference (`textures/entity/pig`), not file.
      const file =
        restingTexturePath(owner.textureFiles(), path) ??
        (await Promise.resolve(props.context?.requestTextureFiles?.([path]))
          .then(files => files?.[0] ?? null)
          .catch(() => null)) ??
        path
      const resolved = await textures.resolveTextureUrl(file).catch(() => null)
      if (!resolved?.loadedPath) {
        resolved?.asset?.release()
        return null
      }
      return { url: resolved.url, release: () => resolved.asset?.release() }
    },
    focusSelection: () => viewerSession.snapshot()?.focusSelection(),
    setCameraView: (view: PreviewCameraView) => viewerSession.snapshot()?.setCameraView(view),
    getViewer: () => viewerSession.snapshot(),
    /** The open entity's effect set, shared by Play and the timeline. */
    getEffects: () => effects.entityEffects(),
    isReady: () => viewerSession.snapshot() != null && !subject.loading()
  }

  return {
    exposed,
    attachCanvasHost: stage.attachCanvasHost,
    persistSession: loading.persistSession,
    onViewportClick: pointer.onViewportClick,
    onViewportPointerDown: pointer.onViewportPointerDown,
    loading: subject.loading,
    error: subject.error,
    status: subject.status,
    undrawnReason: subject.undrawnReason,
    missingAssets: lookups.missingAssets,
    setBiomeTintCategoryOverride: scene.setBiomeTintCategoryOverride,
    selectedBiomeTintId: tint.selectedBiomeTintId,
    biomeTintEnabled: tint.biomeTintEnabled,
    biomeTintLayerSelection: tint.biomeTintLayerSelection,
    biomeTintLoading: tint.biomeTintLoading,
    biomeTintError: tint.biomeTintError,
    setBiomeTintOpen: tint.setBiomeTintOpen,
    biomeTintUsages: tint.biomeTintUsages,
    biomeTintCategoryOverride: tint.biomeTintCategoryOverride,
    inferredBiomeTintCategory: tint.inferredBiomeTintCategory,
    selectedBiomeTint: tint.selectedBiomeTint,
    showBiomeTintLayerControls: tint.showBiomeTintLayerControls,
    visibleBiomeTints: tint.visibleBiomeTints,
    showBiomeTintControls: tint.showBiomeTintControls
  }
}
