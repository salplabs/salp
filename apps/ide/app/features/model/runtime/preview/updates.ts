import { createEffect, createMemo, onCleanup, onSettled, untrack } from '@solidjs/signals'
import {
  geometryEntryFromValue,
  hasPreviewableGeometry,
  type GeometryEntry
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import { viewAssetListener } from '~/workbench/preview/assetListener'
import { assetPathsMatch } from '~/workbench/preview/assetStore'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { shallowEqual } from '~/shared/shallowEqual'
import { loadGeometryParents } from '../../geometryParents'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { geometryChanges } from '../geometryChanges'
import type { PreviewBlock } from './block'
import type { PreviewLoading } from './loading'
import type { PreviewLookups } from './lookups'
import type { PreviewOwner } from './owner'
import type { PreviewPlayback } from './playback'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewHost } from './types'

/** Loads or redraws the model when the file, the project index or the edited geometry changes. */
export function createPreviewUpdates(
  { props, viewerSession }: PreviewHost,
  {
    subject,
    lookups,
    owner,
    scene,
    playback,
    block,
    loading
  }: {
    subject: PreviewSubject
    lookups: PreviewLookups
    owner: PreviewOwner
    scene: PreviewScene
    playback: PreviewPlayback
    block: PreviewBlock
    loading: PreviewLoading
  }
) {
  const {
    drawnGeometryNow,
    setDrawnGeometry,
    setGeometry,
    groupedGeometries,
    selectedGeometry,
    setConnectedTextures,
    setSelectedTexture,
    setBlockDrawsOther
  } = subject
  let lastIncrementalGeometry: GeometryEntry | null = null

  onSettled(() => untrack(() => void loading.mountViewer()))

  /**
   * Look again for what owns a model that is being edited, while no entity or
   * attachable is known: the index may have been cold when it opened, an owner
   * may be new, or the block that showed it may no longer do.
   */
  async function findMissingOwner() {
    const context = props.context
    if (!context) return
    const kind = modelPreviewSeedKindForPath(props.path)
    if (kind === 'block' && !subject.blockContext()) return block.openBlock(true)
    if (kind !== 'geometry' || owner.entityOwnerPath()) return
    const generation = viewerSession.generation()
    // Setting up an entity names its owner before the index knows it: keep that one.
    const state = await owner.restingState(
      context,
      () => viewerSession.isCurrent(generation) && !owner.entityOwnerPath()
    )
    if (!state || !viewerSession.isCurrent(generation)) return
    owner.writeEntityState(state)
    playback.applyEntity(state)
  }

  // All props update at once. Compare these values, so that only a new source replaces the canvas.
  const previewContext = createMemo(() => props.context)
  const viewerSource = createMemo(
    () => [props.path, props.seedIdentifier ?? null, previewContext()] as const,
    { equals: shallowEqual }
  )
  const indexState = createMemo(
    () => [previewContext()?.revision?.(), previewContext()?.indexError?.()] as const,
    { equals: shallowEqual }
  )

  // The viewed entity may reference geometry being edited in another pane.
  // Read the event's draft directly. Waiting for the project index here loses
  // both the frame and the opportunity to patch a single cube in place.
  let serial = 0
  const onGeometryChange = viewAssetListener(change =>
    untrack(() => {
      const ctx = previewContext()
      const previous = drawnGeometryNow()
      if (!ctx || props.geometryOverride || !previous) return
      const id = selectedGeometry()
      const entry = groupedGeometries().find(item => item.geometryId === id)
      if (!entry || !assetPathsMatch(entry.geometryPath, change.path)) return
      const request = ++serial
      if (!change.parseDraft && typeof change.content !== 'string') return
      const instance = viewerSession.snapshot()
      const generation = viewerSession.generation()
      if (!instance || previous.description?.identifier !== id) return
      void applyDraft(ctx)
      async function applyDraft(ctx: ModelPreviewContext) {
        try {
          const document = await (change.parseDraft?.() ?? ctx.parseJsonc(change.content as string))
          if (request !== serial) return
          const parent = await loadGeometryParents(ctx, document)
          if (
            request !== serial ||
            !viewerSession.isCurrent(generation) ||
            viewerSession.snapshot() !== instance ||
            props.geometryOverride ||
            drawnGeometryNow() !== previous ||
            selectedGeometry() !== id
          )
            return
          const next = geometryEntryFromValue(document, entry!.geometryId, { parent })
          if (!next || !hasPreviewableGeometry(next)) return
          const changes = geometryChanges(previous!, next)
          if (changes.length && instance!.updateGeometry(next, changes)) {
            setDrawnGeometry(next)
            setGeometry(next)
          }
        } catch {
          // JSON is often incomplete while the user types. Keep the last valid geometry.
        }
      }
    })
  )
  createEffect(previewContext, ctx => {
    const unsubscribe = ctx?.subscribeAssetChanges?.(onGeometryChange)
    return () => {
      serial++
      unsubscribe?.()
    }
  })

  let indexReloadTimer: ReturnType<typeof setTimeout> | null = null
  onCleanup(() => {
    if (indexReloadTimer) clearTimeout(indexReloadTimer)
  })

  createEffect(
    viewerSource,
    () =>
      untrack(() => {
        void loading.mountViewer()
      }),
    { defer: true }
  )

  createEffect(
    indexState,
    () =>
      untrack(() => {
        // The visual editor owns its live geometry through `geometryOverride`.
        // Its overlays also advance the shared index revision, but rebuilding the
        // viewer here would discard its camera, selection, and animation state.
        // Text changes flow through the shared source resource instead.
        if (indexReloadTimer) clearTimeout(indexReloadTimer)
        indexReloadTimer = setTimeout(() => {
          indexReloadTimer = null
          // An edit pane can acquire a live override during the debounce window.
          if (props.geometryOverride) {
            void findMissingOwner()
            // What was missing may be there now, such as in a vanilla release just installed.
            if (lookups.shouldLookAgain()) {
              void scene.refreshTextureFromDocument(props.textureOverride ?? null)
              playback.applyEntity()
            }
          } else void loading.mountViewer(selectedGeometry())
        }, 200)
      }),
    { defer: true }
  )

  /** Live editor changes keep this canvas/context and rebuild only the model meshes. */
  createEffect(
    () => props.geometryOverride,
    (next, previous) =>
      untrack(() => {
        if (next === previous) return
        if (!next) return
        // An edit draws the open geometry again, whatever the block's states chose.
        setBlockDrawsOther(false)
        // Geometry edits happen in the bind pose.
        viewerSession.snapshot()?.setEntityState?.(null)
        if (next === lastIncrementalGeometry) {
          lastIncrementalGeometry = null
          return
        }
        if (!viewerSession.snapshot()) {
          void loading.mountViewer()
          return
        }
        const generation = viewerSession.generation()
        void scene.applyGeometry(next, props.textureOverride ?? null, generation)
      }),
    { defer: true }
  )

  createEffect(
    () => props.attachableContext,
    () =>
      untrack(() => {
        // Attachable descriptions can resolve after the geometry seed. Rebind the
        // existing scene so material_instance faces do not remain on the fallback
        // albedo just because the context arrived asynchronously.
        if (!props.geometryOverride) return
        if (!viewerSession.snapshot()) {
          scene.updateLater('material')
          return
        }
        void scene.applyGeometry(
          props.geometryOverride,
          props.textureOverride ?? null,
          viewerSession.generation()
        )
      }),
    { defer: true }
  )

  createEffect(
    () => props.textureOverride,
    next =>
      untrack(() => {
        if (!props.geometryOverride) return
        setConnectedTextures(next ? [next] : [])
        setSelectedTexture(next ?? null)
        if (!viewerSession.snapshot()) {
          scene.updateLater('texture')
          return
        }
        void scene.applyTexture(next ?? null, viewerSession.generation())
      }),
    { defer: true }
  )

  return {
    exposed: {
      reload: () =>
        props.geometryOverride
          ? scene.applyGeometry(
              props.geometryOverride,
              props.textureOverride ?? null,
              viewerSession.generation()
            )
          : loading.mountViewer(),
      updateGeometry: async (next: GeometryEntry, changes: readonly GeometryChange[]) => {
        lastIncrementalGeometry = next
        const instance = viewerSession.snapshot()
        if (instance?.updateGeometry(next, changes)) {
          setDrawnGeometry(next)
          return true
        }
        // Structural edits and external source changes may not have a local target.
        // Rebuild only as a guarded fallback, never as the normal edit path.
        await scene.applyGeometry(next, props.textureOverride ?? null, viewerSession.generation())
        return false
      }
    }
  }
}
