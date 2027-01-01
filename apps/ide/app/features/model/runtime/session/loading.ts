import { createEffect, createSignal, untrack } from '@solidjs/signals'
import type { MissingAsset } from '~/shared/preview/missingAssets'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { modelPreviewSeedKindForPath } from '../../modelKinds'
import { resolveGroupedPreviewAssets } from '../../previewAssets'
import type { GroupedGeometryEntry } from '../../types'
import type { EditedGeometry } from './editedGeometry'
import { geometryIndexOf, readGeometry, settle } from './geometrySource'
import type { Gestures } from './gestures'
import type { LinkedAssets } from './linkedAssets'
import type { SessionState } from './state'
import type { ModelEditSessionOptions } from './types'
import type { CaptureResourceState } from './useModelResourceCapture'

type SeedKind = NonNullable<ReturnType<typeof modelPreviewSeedKindForPath>>

/** Opens the geometry of the file, or the one that its entity, attachable or block draws. */
export function createModelLoading(
  options: ModelEditSessionOptions,
  {
    session,
    edited,
    capture,
    gestures,
    linked
  }: {
    session: SessionState
    edited: EditedGeometry
    capture: CaptureResourceState
    gestures: Gestures
    linked: LinkedAssets
  }
) {
  const { props } = options
  const [waitingForIndex, setWaitingForIndex] = createSignal(false)
  const [seedGroupedGeometries, setSeedGroupedGeometries] = createSignal<GroupedGeometryEntry[]>([])
  /** The entity or attachable draws no geometry yet: the studio offers to set one up. */
  const [missingGeometry, setMissingGeometry] = createSignal(false)
  /** Why it draws none although it names one. */
  const [missingAssets, setMissingAssets] = createSignal<readonly MissingAsset[]>([])
  const [selectedSeedGeometryId, setSelectedSeedGeometryId] = createSignal<string | null>(null)
  /** A geometry the studio just made or linked for the file at `path`, before the index knows it. */
  let geometryHint: { path: string; entry: GroupedGeometryEntry } | null = null

  /** Clears what the last file left. */
  function reset() {
    options.setLoading(true)
    setWaitingForIndex(false)
    linked.setAssetError(null)
    session.setError(null)
    session.setStatus(null)
    options.clearOutlinerVisibility()
    linked.setAttachableContext(null)
    options.setTexturePaths([])
    options.setTexturePath(null)
    options.setActiveGeometryPath(null)
    options.setAnimationDocument(null)
    options.setActiveAnimationPath(null)
    options.setConnectedAnimationPaths([])
    options.setAnimationIds([])
    options.setSelectedAnimation(null)
    options.setAnimateStatus(null)
    options.stopAnimateTransport()
    setMissingGeometry(false)
    setMissingAssets([])
  }

  /** The hint stands in only for its own file, and only while its geometry exists (undo removes it). */
  async function hintedGeometry(context: ModelPreviewContext) {
    if (geometryHint?.path !== props.path) return null
    const { entry } = geometryHint
    const exists = await settle(
      context.readText(entry.geometryPath).then(() => true),
      false
    )
    return exists ? entry : null
  }

  /**
   * The geometry that the entity, attachable or block draws. Null if it draws none, which the
   * studio offers to set up, or if another load has started.
   */
  async function findSeedGeometry(
    context: ModelPreviewContext,
    seedKind: SeedKind,
    isCurrent: () => boolean
  ): Promise<GroupedGeometryEntry | null> {
    const [grouped, featureGroup] = await Promise.all([
      resolveGroupedPreviewAssets(context, props.path, seedKind),
      !props.seedIdentifier && context.requestFeatureGroup
        ? context.requestFeatureGroup(props.path).catch(() => null)
        : null
    ])
    if (!isCurrent()) return null
    let geometries = grouped?.geometries ?? []
    if (geometries.length) geometryHint = null
    else {
      const hint = await hintedGeometry(context)
      if (!isCurrent()) return null
      if (hint) geometries = [hint]
    }
    if (!geometries.length) {
      const canSetUp =
        seedKind === 'clientEntity' ||
        seedKind === 'attachable' ||
        (seedKind === 'block' && !props.path.startsWith('__vanilla__/'))
      if (!canSetUp) throw new Error('No editable geometry found for this file.')
      setMissingGeometry(true)
      setMissingAssets(grouped?.missing ?? [])
      return null
    }
    const wanted = props.seedIdentifier ?? featureGroup?.seedIdentifier
    const entry = geometries.find(geometry => geometry.geometryId === wanted) ?? geometries[0]!
    setSeedGroupedGeometries(geometries)
    setSelectedSeedGeometryId(entry.geometryId)
    linked.setAttachableContext(
      grouped?.attachableContext ??
        geometries.find(geometry => geometry.attachableContext)?.attachableContext ??
        null
    )
    options.setTexturePaths([...entry.texturePaths])
    options.setTexturePath(entry.texturePaths[0] ?? null)
    return entry
  }

  /** Shows a geometry that was read from its file, and makes it the state of the resource. */
  async function show(
    path: string,
    geometryId: string | null,
    { document, text }: Awaited<ReturnType<typeof readGeometry>>,
    loadOptions?: { publish?: boolean }
  ) {
    edited.install(document)
    options.seedSelectionFromGeometry(
      geometryIndexOf(document, geometryId),
      document.geometries.length
    )
    const state = capture({
      geometrySourceSnapshot: text,
      geometryDocument: document,
      geometryPath: path
    })
    if (state) await options.modelResource()?.load(state, loadOptions)
  }

  /**
   * Opens the file. Undefined if there is nothing to edit (yet), otherwise the load and the
   * animation files it found.
   */
  async function load(): Promise<{ request: number; animationPaths: string[] } | undefined> {
    if (!session.isActive()) return
    gestures.endGesture()
    await gestures.flush()
    if (!session.isActive()) return
    const request = session.startLoad()
    const isCurrent = () => request === session.load()
    options.invalidateAnimationRequests()
    linked.invalidate()
    await resolveBedrockFileType(props.path)
    if (!isCurrent()) return
    reset()
    let isWaiting = false
    let animationPaths: string[] = []
    const resource = options.modelResource()
    try {
      const { context } = props
      const seedKind = modelPreviewSeedKindForPath(props.path)
      let path = props.path
      let hasTextures = false
      let geometryId: string | null = null
      if (seedKind && seedKind !== 'geometry' && context) {
        if (context.indexReady?.() === false) {
          const failure = context.indexError?.() ?? null
          isWaiting = !failure
          setWaitingForIndex(isWaiting)
          session.setStatus(isWaiting ? 'Waiting for project indexing…' : null)
          session.setError(failure)
          return
        }
        const entry = await findSeedGeometry(context, seedKind, isCurrent)
        if (!entry) return
        path = entry.geometryPath
        geometryId = entry.geometryId
        hasTextures = entry.texturePaths.length > 0
      } else {
        setSeedGroupedGeometries([])
        setSelectedSeedGeometryId(null)
      }
      options.setActiveGeometryPath(path)

      const source = await readGeometry(path, context, resource)
      if (!isCurrent()) return
      const existing = resource?.value.value
      // The composite resource survives pane remounts and owns history,
      // conflicts, selection, locks, and both source documents. Reconstructing
      // a local state here would reset its clean pointer and lose edits made
      // before switching tabs.
      if (existing?.geometry && sameDocumentPath(existing.geometryPath, path))
        edited.restore(existing)
      else await show(path, geometryId, source, { publish: false })
      options.syncPreviewGeometry()
      // Geometry ownership is enough to edit and render. Connected textures
      // and animations are optional enrichment, even when the index is warm.
      options.setLoading(false)
      options.emitState()
      // `initDocument` loads the animations once the geometry is there. With a single owner of
      // the request, retries after indexing can't race.
      animationPaths = await linked.discover(!hasTextures, isCurrent)
    } catch (cause) {
      if (!isCurrent()) return
      const message = cause instanceof Error ? cause.message : String(cause)
      session.setError(message)
      options.emitError(message)
    } finally {
      if (isCurrent()) {
        options.setLoading(isWaiting)
        options.emitState()
        options.maybeApplyInitialAnimateMode()
      }
    }
    return { request, animationPaths }
  }

  async function loadDocument() {
    await load()
  }

  /** Edit a geometry the studio just gave the entity, even before the index lists it. */
  async function useGeometry(geometryPath: string, geometryId: string) {
    geometryHint = {
      path: props.path,
      entry: { geometryId, geometryPath, texturePaths: [...options.texturePaths()] }
    }
    await load()
  }

  /** Shows the model that the resource already has, or opens the file. */
  async function initDocument() {
    if (!session.isActive()) return
    const request = session.load()
    const { path, context } = props
    const resource = options.modelResource()
    const ownsSource = () =>
      session.isActive() &&
      path === props.path &&
      context === props.context &&
      resource === options.modelResource()
    options.invalidateAnimationRequests()
    await resolveBedrockFileType(path)
    if (!ownsSource() || request !== session.load()) return
    const existing = resource?.value.value
    if (existing?.geometry) {
      edited.restore(existing)
      if (!existing.selection.bone) options.seedSelectionFromGeometry(existing.selection.geometry)
      options.setLoading(false)
      options.emitState()
      void options.preloadAnimationData()
      options.maybeApplyInitialAnimateMode()
      return
    }
    const loaded = await load()
    if (!ownsSource() || loaded?.request !== session.load()) return
    void options.preloadAnimationData(loaded.animationPaths)
  }

  /** Shows another geometry that the entity draws. Edits of the one before stay in its file. */
  async function switchSeedGeometry(geometryId: string) {
    const entry = seedGroupedGeometries().find(geometry => geometry.geometryId === geometryId)
    const { context } = props
    const resource = options.modelResource()
    if (!session.isActive() || !entry || !context) return
    const request = session.startLoad()
    const isCurrent = () =>
      session.isActive() &&
      request === session.load() &&
      context === props.context &&
      resource === options.modelResource()
    gestures.endGesture()
    await gestures.flush()
    if (!isCurrent()) return
    options.invalidateAnimationRequests()
    try {
      const source = await readGeometry(entry.geometryPath, context, resource)
      if (!isCurrent()) return
      setSelectedSeedGeometryId(geometryId)
      if (entry.attachableContext) linked.setAttachableContext(entry.attachableContext)
      options.setActiveGeometryPath(entry.geometryPath)
      options.setTexturePaths([...entry.texturePaths])
      options.setTexturePath(entry.texturePaths[0] ?? null)
      await show(entry.geometryPath, geometryId, source)
      if (!isCurrent()) return
      options.syncPreviewGeometry()
      options.reloadPreview()
      if (options.sidePanel() === 'animate' && options.animationDocument()) {
        // Model remount clears clips; re-bind after preview rebuilds.
        void options.reloadViewerAnimations({ play: options.getAnimatePlaying() })
      }
    } catch (cause) {
      if (!isCurrent()) return
      session.setError(cause instanceof Error ? cause.message : String(cause))
    }
    options.emitState()
  }

  createEffect(
    () => [props.context?.indexReady?.(), props.context?.indexError?.()] as const,
    ([ready, failure]) =>
      untrack(() => {
        if (!waitingForIndex()) return
        if (ready) {
          void load()
        } else if (failure) {
          session.setError(failure)
          options.setLoading(false)
          session.setStatus(null)
          options.emitState()
        }
      }),
    { defer: true }
  )

  return {
    seedGroupedGeometries,
    missingGeometry,
    missingAssets,
    selectedSeedGeometryId,
    useGeometry,
    loadDocument,
    initDocument,
    switchSeedGeometry
  }
}
