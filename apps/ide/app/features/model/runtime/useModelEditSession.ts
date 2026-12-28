import type { Accessor, Signal } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
import { onCleanup as onScopeDispose, createSignal as ref, createEffect } from '@solidjs/signals'
import {
  animationEditorDataPath,
  cloneAnimationDocument,
  cloneGeometryDocument,
  parseAnimationDocument,
  parseGeometryDocument,
  serializeAnimationEditorData,
  serializeGeometryDocument,
  type AnimationDocument,
  type GeometryDocument
} from '@salpland/editor-model'
import type { GeometryChange } from '@salpland/model-viewer/editor'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { readAnimationEditorData } from '../animationEditorData'
import {
  commitModelResourceTransition,
  type ModelResource,
  type ModelResourceState,
  type ModelSelectionSnapshot
} from '../modelEditorResource'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import { canonicalModelSource as canonicalResourceSource } from '../modelResourceSources'
import { resolveGroupedPreviewAssets, resolvePreviewAssetsFromCache } from '../previewAssets'
import type { AttachablePreviewContext, GroupedGeometryEntry } from '../types'
import { useModelResourceCapture } from './useModelResourceCapture'
import type { ModelSidePanel } from './useModelSelectionState'
import { assertPhase } from '@salpland/task-queue'

type ModelEditSessionPhase = 'active' | 'closing' | 'disposed'

function assertModelEditPhase(
  current: ModelEditSessionPhase,
  next: ModelEditSessionPhase,
  event: string
): ModelEditSessionPhase {
  switch (next) {
    case 'closing':
      assertPhase(current, ['active', 'closing'] as const, event)
      break
    case 'disposed':
      assertPhase(current, ['active', 'closing', 'disposed'] as const, event)
      break
    case 'active':
      assertPhase(current, ['active'] as const, event)
      break
  }
  return next
}

export type ModelEditSessionProps = {
  path: string
  seedIdentifier?: string | null
  context?: ModelPreviewContext | null
  animationPath?: string | null
}

export type ModelEditSessionOptions = {
  props: ModelEditSessionProps
  document: Signal<GeometryDocument | null>
  loading: Signal<boolean>
  connectedAnimationPaths: Signal<string[]>
  modelResource: Accessor<ModelResource | null | undefined>
  /** Shared with useModelResourceCapture so captures see the resolved path. */
  activeGeometryPath: Signal<string | null>
  selectedAnimation: Signal<string | null>
  animationDocument: Signal<AnimationDocument | null>
  activeAnimationPath: Signal<string | null>
  animationIds: Signal<string[]>
  animateStatus: Signal<string | null>
  texturePath: Signal<string | null>
  texturePaths: Signal<string[]>
  sidePanel: Accessor<ModelSidePanel>
  captureSelection: () => ModelSelectionSnapshot
  restoreSelection: (selection: ModelSelectionSnapshot) => void
  seedSelectionFromGeometry: (geometryIndex?: number, geometryCount?: number) => void
  clearOutlinerVisibility: () => void
  lockedElements: Signal<Record<string, boolean>>
  stopAnimateTransport: () => void
  syncPreviewGeometry: () => void
  reloadPreview: () => void
  reloadViewerAnimations: (options?: { play?: boolean }) => Promise<void>
  emitState: () => void
  emitError: (message: string) => void
  maybeApplyInitialAnimateMode: () => void
  preloadAnimationData: (acceptedPaths?: readonly string[]) => Promise<void>
  applyPreviewChange: (change: GeometryChange | null) => void
  persistViewState: () => void
  invalidateAnimationRequests: () => void
  getAnimatePlaying: () => boolean
  getActiveGeometryIdentifier: () => string | null | undefined
}

/**
 * Where a file's geometry `identifier` is (a legacy `child:parent` by its
 * own name), so an entity or block opens on the geometry it draws rather
 * than the file's first; the first when the file does not have it.
 */
export function geometryIndexOf(
  document: { geometries: readonly { description: { identifier?: string } }[] },
  identifier: string | null | undefined
): number {
  if (!identifier) return 0
  const index = document.geometries.findIndex(
    geometry => geometry.description.identifier?.split(':')[0] === identifier.split(':')[0]
  )
  return Math.max(0, index)
}

async function settle<T>(promise: Promise<T>, fallback: T, timeoutMs = 2500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Owns editable projections and their lifecycle over the canonical ModelResource/history. */
export function useModelEditSession(options: ModelEditSessionOptions) {
  const document = options.document
  const loading = options.loading
  const error = ref<string | null>(null)
  const status = ref<string | null>(null)
  const assetError = ref<string | null>(null)
  const waitingForIndex = ref(false)
  /** Resolved `.geo.json` path — overlay saves target this, not the seed tab path. */
  const activeGeometryPath = options.activeGeometryPath
  const seedGroupedGeometries = ref<GroupedGeometryEntry[]>([])
  /** The entity or attachable draws no geometry yet: the studio offers to set one up. */
  const missingGeometry = ref(false)
  /** A geometry the studio just made or linked for the file at `path`, before the index knows it. */
  let geometryHint: { path: string; entry: GroupedGeometryEntry } | null = null
  const attachableContext = ref<AttachablePreviewContext | null>(null)
  const selectedSeedGeometryId = ref<string | null>(null)
  const connectedAnimationPaths = options.connectedAnimationPaths

  let documentLoadRequest = 0
  let geometryAssetRequest = 0
  let phase: ModelEditSessionPhase = 'active'
  let publishTimer: ReturnType<typeof setTimeout> | null = null
  let gesture: {
    before: ModelResourceState
    source: string
    label: string
    published: boolean
  } | null = null
  // Only in-flight snapshots are retained here. The resource owns document
  // state and history; this prevents an earlier queued commit restoring over
  // a newer local edit while source publication is still in progress.
  const pendingStates = new Set<ModelResourceState>()
  const pendingTasks = new Set<Promise<unknown>>()
  let acceptedState: ModelResourceState | null = null
  let publicationSequence = 0
  let publicationOutcome = 0
  let publicationFailure: { cause: unknown } | null = null
  const capture = useModelResourceCapture(options)

  function captureResourceState(
    captureOptions: Parameters<typeof capture.captureResourceState>[0] = {}
  ) {
    return capture.captureResourceState({
      ...(acceptedState?.geometrySourceSnapshot != null
        ? {
            geometrySourceSnapshot: acceptedState.geometrySourceSnapshot,
            animationDirty: acceptedState.animationDirty
          }
        : {}),
      ...captureOptions
    })
  }

  function cancelDeferredPublish() {
    if (publishTimer) clearTimeout(publishTimer)
    publishTimer = null
  }

  function invalidateRequests() {
    documentLoadRequest++
    geometryAssetRequest++
    options.invalidateAnimationRequests()
  }

  function submit(
    state: ModelResourceState,
    operation: (resource: ModelResource) => Promise<unknown>
  ): Promise<unknown> {
    const resource = options.modelResource()
    if (phase !== 'active' || !resource) return Promise.resolve()
    acceptedState = state
    pendingStates.add(state)
    const sequence = ++publicationSequence
    const request = documentLoadRequest
    const task = operation(resource)
    pendingTasks.add(task)
    const settled = () => {
      pendingStates.delete(state)
      pendingTasks.delete(task)
      if (acceptedState === state) acceptedState = null
    }
    void task.then(
      accepted => {
        settled()
        if (accepted === false) restoreUnacceptedState(false)
        settlePublication(sequence, resource, null)
      },
      cause => {
        settled()
        restoreUnacceptedState(true)
        if (settlePublication(sequence, resource, { cause })) {
          options.emitError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    )
    function restoreUnacceptedState(mayHavePublished: boolean) {
      if (
        phase !== 'active' ||
        !resource ||
        resource !== options.modelResource() ||
        request !== documentLoadRequest ||
        sequence !== publicationSequence ||
        pendingStates.size
      )
        return
      const current = resource.snapshot().value
      if (!current) return
      // Publication can fail after the document transaction has accepted its
      // source and history. Keep that edit; only an unadmitted command returns
      // to the current canonical model, even when its value never republished.
      const acceptedSource =
        mayHavePublished &&
        (
          [
            [state.geometryPath, state.geometrySourceSnapshot, current.geometrySourceSnapshot],
            [state.animationPath, state.animationSourceSnapshot, current.animationSourceSnapshot],
            [
              state.animationPath ? animationEditorDataPath(state.animationPath) : null,
              serializeAnimationEditorData(state.animation) ?? '',
              serializeAnimationEditorData(current.animation) ?? ''
            ]
          ] as const
        ).some(
          ([path, source, previous]) =>
            path &&
            source !== null &&
            source !== previous &&
            resource.sourceDocument(path)?.snapshot().source === source
        )
      if (!acceptedSource) restoreResourceState(current)
    }
    return task
  }

  function settlePublication(
    sequence: number,
    resource: ModelResource,
    failure: { cause: unknown } | null
  ) {
    if (phase !== 'active' || resource !== options.modelResource() || sequence < publicationOutcome)
      return false
    // Content-equal metadata commits can complete without publishing. Only a
    // successful source acknowledgement clears the resource's publication error.
    if (failure === null && resource.error.value !== null) return false
    // A later acknowledgement supersedes an earlier failure. An old outcome
    // (including one from a revoked source owner) cannot erase a newer result.
    publicationOutcome = sequence
    publicationFailure = failure
    return true
  }

  function commitTransition(before: ModelResourceState, after: ModelResourceState, label: string) {
    return submit(after, resource => commitModelResourceTransition(resource, before, after, label))
  }

  function beginGesture(label = 'Edit model') {
    const documentValue1 = document[0]()
    if (phase !== 'active' || gesture || !documentValue1) return
    const before = captureResourceState()
    if (before)
      gesture = {
        before,
        source: serializeGeometryDocument(documentValue1),
        label,
        published: false
      }
  }

  function finishGesture(label?: string) {
    const current = gesture
    gesture = null
    const documentValue2 = document[0]()
    if (!current || !documentValue2) return
    if (current.source === serializeGeometryDocument(documentValue2)) {
      if (current.published)
        trackPreviewPublication(current.before, options.modelResource()?.dirty.value ?? false)
      return
    }
    const after = captureResourceState({
      geometrySourceSnapshot: serializeGeometryDocument(documentValue2)
    })
    if (after) void commitTransition(current.before, after, label ?? current.label)
  }

  function hasPendingEdits() {
    const documentValue3 = document[0]()
    return Boolean(
      gesture && documentValue3 && gesture.source !== serializeGeometryDocument(documentValue3)
    )
  }

  function publishPreview() {
    cancelDeferredPublish()
    const documentValue4 = document[0]()
    if (phase !== 'active' || !hasPendingEdits() || !documentValue4) return
    const state = captureResourceState({
      geometrySourceSnapshot: serializeGeometryDocument(documentValue4)
    })
    // Source overlays are live during a held gesture; its single history entry
    // is accepted on pointer-up or at an explicit save/undo boundary.
    if (state) {
      gesture!.published = true
      trackPreviewPublication(state, true)
    }
    status[1]('Unsaved model changes')
  }

  function trackPreviewPublication(state: ModelResourceState, dirty: boolean) {
    const resource = options.modelResource()
    if (!resource) return
    const sequence = ++publicationSequence
    const task = resource.publish(state, dirty)
    pendingTasks.add(task)
    void task.then(
      () => {
        pendingTasks.delete(task)
        settlePublication(sequence, resource, null)
      },
      cause => {
        pendingTasks.delete(task)
        settlePublication(sequence, resource, { cause })
      }
    )
  }

  function publish(deferred = false) {
    cancelDeferredPublish()
    if (phase !== 'active') return
    if (deferred) publishTimer = setTimeout(publishPreview, 700)
    else publishPreview()
  }

  function endGesture(label?: string) {
    if (phase !== 'active') return
    cancelDeferredPublish()
    finishGesture(label)
    status[1](options.modelResource()?.dirty.value ? 'Unsaved model changes' : null)
  }

  function mutate(action: () => void, label = 'Edit model', change?: () => GeometryChange | null) {
    const documentValue5 = document[0]()
    if (phase !== 'active' || !documentValue5) return
    if (gesture) {
      action()
      document[1](documentValue5)
      options.applyPreviewChange(change?.() ?? null)
      return
    }
    const beforeSource = serializeGeometryDocument(documentValue5)
    const before = captureResourceState()
    action()
    const afterSource = serializeGeometryDocument(documentValue5)
    if (beforeSource === afterSource) return
    document[1](documentValue5)
    options.applyPreviewChange(change?.() ?? null)
    const after = captureResourceState({ geometrySourceSnapshot: afterSource })
    if (before && after) void commitTransition(before, after, label)
    status[1]('Unsaved model changes')
  }

  function mutateMetadata(action: () => void, label: string) {
    if (phase !== 'active') return
    endGesture()
    const before = captureResourceState()
    action()
    const after = captureResourceState()
    if (before && after) void commitTransition(before, after, label)
  }

  async function bindAnimationSource(next: AnimationDocument, path: string, source: string) {
    if (phase !== 'active') return
    const modelResourceValue6 = options.modelResource()
    const resource = modelResourceValue6
    const request = documentLoadRequest
    endGesture()
    await flush()
    if (phase !== 'active' || resource !== modelResourceValue6 || request !== documentLoadRequest)
      return
    options.animationDocument[1](next)
    options.activeAnimationPath[1](path)
    const state = captureResourceState({
      animationSourceSnapshot: source,
      animationDirty: false,
      animationDocument: next,
      animationPath: path
    })
    if (state)
      await submit(state, resource =>
        resource.commit(state, { addHistory: false, label: 'Bind animation source' })
      )
  }

  async function readAnimationSource(path: string, isCurrent: () => boolean) {
    const resource = options.modelResource()
    const request = documentLoadRequest
    const ownsSource = () =>
      phase === 'active' &&
      resource === options.modelResource() &&
      request === documentLoadRequest &&
      isCurrent()
    endGesture()
    await flush()
    if (!ownsSource()) return null
    options.activeAnimationPath[1](path)
    // Rebind canonical child ownership before reading, so an already-open text
    // editor's unsaved animation source wins over a storage/cache snapshot.
    await nextTick()
    if (!ownsSource()) return null
    return canonicalResourceSource(resource, path)
  }

  function applyAnimationEdit(next: AnimationDocument) {
    if (phase !== 'active') return
    endGesture()
    const before = captureResourceState()
    options.animationDocument[1](next)
    const after = captureResourceState({ animationDirty: true, animationDocument: next })
    if (before && after) void commitTransition(before, after, 'Edit animation')
  }

  /** The workbench awaits this before saving the canonical resource. */
  async function flush() {
    if (phase !== 'active') return
    const ongoingGesture = gesture?.label
    endGesture()
    // Saving accepts the current segment, while the pointer/inspector keeps
    // ownership of the open interaction until its actual end event arrives.
    if (ongoingGesture) beginGesture(ongoingGesture)
    const resource = options.modelResource()
    await Promise.allSettled([...pendingTasks])
    await resource?.flush()
    if (publicationFailure) throw publicationFailure.cause
  }

  async function moveHistory(direction: 'undo' | 'redo') {
    const modelResourceValue7 = options.modelResource()
    const resource = modelResourceValue7
    endGesture()
    await flush()
    if (phase !== 'active' || !resource || resource !== modelResourceValue7) return
    if (!(await resource[direction]())) return
    if (phase !== 'active' || resource !== modelResourceValue7) return
    const state = resource.value.value
    if (state) restoreResourceState(state)
    options.persistViewState()
    options.emitState()
  }

  function beforeClose() {
    if (phase !== 'active') return
    // The workbench has already saved or discarded. Stop deferred publication
    // before teardown so the discarded local projection cannot be revived.
    options.persistViewState()
    phase = assertModelEditPhase(phase, 'closing', 'before-close')
    cancelDeferredPublish()
    gesture = null
    invalidateRequests()
  }

  function dispose() {
    if (phase === 'disposed') return
    if (phase === 'active') {
      options.persistViewState()
      endGesture()
    }
    phase = assertModelEditPhase(phase, 'disposed', 'dispose')
    cancelDeferredPublish()
    gesture = null
    invalidateRequests()
  }

  onScopeDispose(dispose)
  createEffect(
    () => [options.modelResource(), options.props.path, options.props.context] as const,
    () =>
      untrack(() => {
        cancelDeferredPublish()
        gesture = null
        acceptedState = null
        publicationOutcome = ++publicationSequence
        publicationFailure = null
        invalidateRequests()
      }),
    { defer: true }
  )

  function bindModelDocumentSources() {
    const resource = options.modelResource()
    if (!resource) return
    const context = options.props.context
    const activeAnimationPathValue8 = options.activeAnimationPath[0]()
    const animationPath = activeAnimationPathValue8
    resource.bindSources({
      geometryPath: activeGeometryPath[0](),
      animationPath: activeAnimationPathValue8,
      parseGeometry: async source => {
        try {
          const parsed = context ? await context.parseJsonc(source) : JSON.parse(source)
          return parseGeometryDocument(parsed)
        } catch {
          return null
        }
      },
      parseAnimation: async source => {
        try {
          const native = await parseAnimationDocument(source, context?.parseJsonc)
          return animationPath && context
            ? await (() =>
                readAnimationEditorData(native, animationPath, path => context.readText(path)))()
            : native
        } catch {
          return null
        }
      }
    })
  }

  async function canonicalModelSource(path: string | null | undefined): Promise<string | null> {
    return canonicalResourceSource(options.modelResource(), path)
  }

  createEffect(
    () =>
      [
        options.modelResource()?.identity,
        options.props.context,
        activeGeometryPath[0](),
        options.activeAnimationPath[0]()
      ] as const,
    () => untrack(bindModelDocumentSources),
    { defer: false }
  )

  function restoreResourceState(state: ModelResourceState) {
    document[1](state.geometry ? cloneGeometryDocument(state.geometry) : null)
    activeGeometryPath[1](state.geometryPath)
    options.lockedElements[1]({ ...state.locks })
    options.restoreSelection(state.selection)
    const animation = state.animation ? cloneAnimationDocument(state.animation) : null
    options.animationDocument[1](animation)
    options.activeAnimationPath[1](state.animationPath)
    const animationIds = animation ? Object.keys(animation.animations) : []
    options.animationIds[1](animationIds)
    const selected = options.selectedAnimation[0]()
    options.selectedAnimation[1](
      selected && animationIds.includes(selected) ? selected : (animationIds[0] ?? null)
    )
    options.syncPreviewGeometry()
    options.reloadPreview()
    if (animation) {
      void options.reloadViewerAnimations({ play: options.getAnimatePlaying() })
    }
  }

  // ModelResource is authoritative across pane mounts and related tabs. This
  // reactive projection keeps the viewer/controller synchronized when a shared
  // geometry or animation transition is committed elsewhere.
  createEffect(
    () => [options.modelResource()?.identity, options.modelResource()?.value.value] as const,
    () =>
      untrack(() => {
        const state = options.modelResource()?.value.value
        if (!state?.geometry) return
        // The command owns its local presentation until its accepted source publication
        // settles. An older native publication can arrive first; restoring it would
        // overwrite the queued local edit before the matching acknowledgement.
        if (pendingStates.size) return
        const documentValue12 = document[0]()
        const geometrySourceMatches = documentValue12
          ? jsonEquals(documentValue12, state.geometry)
          : false
        const animationDocumentValue13 = options.animationDocument[0]()
        const animationSourceMatches = animationDocumentValue13
          ? jsonEquals(animationDocumentValue13, state.animation)
          : state.animation === null
        const lockKeys = new Set([
          ...Object.keys(options.lockedElements[0]()),
          ...Object.keys(state.locks)
        ])
        const locksMatch = [...lockKeys].every(
          key => options.lockedElements[0]()[key] === state.locks[key]
        )
        if (
          documentValue12 &&
          geometrySourceMatches &&
          activeGeometryPath[0]() === state.geometryPath &&
          animationSourceMatches &&
          options.activeAnimationPath[0]() === state.animationPath &&
          locksMatch
        )
          return
        gesture = null
        cancelDeferredPublish()
        // Selection alone never forces a restore: history snapshots record the
        // selection at commit time, and commands that select their result after
        // committing (paste, duplicate, group) would otherwise be reverted along
        // with a full preview reload. Undo/redo restore selection explicitly.
        restoreResourceState(state)
      }),
    { defer: false }
  )

  async function loadDocumentRequest() {
    if (phase !== 'active') return
    endGesture()
    await flush()
    if (phase !== 'active') return
    const request = ++documentLoadRequest
    options.invalidateAnimationRequests()
    geometryAssetRequest++
    await resolveBedrockFileType(options.props.path)
    if (request !== documentLoadRequest) return
    loading[1](true)
    waitingForIndex[1](false)
    let awaitingIndex = false
    assetError[1](null)
    error[1](null)
    status[1](null)
    options.clearOutlinerVisibility()
    attachableContext[1](null)
    options.texturePaths[1]([])
    options.texturePath[1](null)
    activeGeometryPath[1](null)
    options.animationDocument[1](null)
    options.activeAnimationPath[1](null)
    connectedAnimationPaths[1]([])
    options.animationIds[1]([])
    options.selectedAnimation[1](null)
    options.animateStatus[1](null)
    options.stopAnimateTransport()
    missingGeometry[1](false)
    let loadError: string | null = null
    let acceptedAnimationPaths: string[] = []
    let discoveredTexturePaths: string[] = []
    const modelResourceValue14 = options.modelResource()
    try {
      const seedKind = modelPreviewSeedKindForPath(options.props.path)
      let geometryFilePath = options.props.path
      let geometryText: string | null = null

      if (seedKind && seedKind !== 'geometry' && options.props.context) {
        const context = options.props.context
        if (context.indexReady?.() === false) {
          loadError = context.indexError?.() ?? null
          awaitingIndex = !loadError
          waitingForIndex[1](awaitingIndex)
          status[1](awaitingIndex ? 'Waiting for project indexing…' : null)
          error[1](loadError)
          return
        }
        const [grouped, featureGroup] = await Promise.all([
          resolveGroupedPreviewAssets(context, options.props.path, seedKind),
          !options.props.seedIdentifier && context.requestFeatureGroup
            ? context.requestFeatureGroup(options.props.path).catch(() => null)
            : Promise.resolve(null)
        ])
        if (request !== documentLoadRequest) return
        // The hint stands in only for its own file, and only while its geometry exists (undo removes it).
        const hint =
          !grouped?.geometries.length &&
          geometryHint?.path === options.props.path &&
          (await settle(
            context.readText(geometryHint.entry.geometryPath).then(() => true),
            false
          ))
            ? geometryHint.entry
            : null
        if (request !== documentLoadRequest) return
        const geometries = grouped?.geometries.length ? grouped.geometries : hint ? [hint] : []
        if (!geometries.length) {
          // An entity, attachable or project block that draws no geometry of its own is set up, not an error.
          const settable =
            seedKind === 'clientEntity' ||
            seedKind === 'attachable' ||
            (seedKind === 'block' && !options.props.path.startsWith('__vanilla__/'))
          if (!settable) throw new Error('No editable geometry found for this file.')
          missingGeometry[1](true)
          return
        }
        missingGeometry[1](false)
        if (grouped?.geometries.length || !hint) geometryHint = null
        seedGroupedGeometries[1](geometries)
        attachableContext[1](
          grouped?.attachableContext ??
            geometries.find(entry => entry.attachableContext)?.attachableContext ??
            null
        )
        const preferredIdentifier = options.props.seedIdentifier ?? featureGroup?.seedIdentifier
        const preferred =
          preferredIdentifier && geometries.some(entry => entry.geometryId === preferredIdentifier)
            ? preferredIdentifier
            : geometries[0]!.geometryId
        selectedSeedGeometryId[1](preferred)
        const entry = geometries.find(geo => geo.geometryId === preferred)!
        geometryFilePath = entry.geometryPath
        activeGeometryPath[1](entry.geometryPath)
        discoveredTexturePaths = [...entry.texturePaths]
        options.texturePaths[1](discoveredTexturePaths)
        options.texturePath[1](discoveredTexturePaths[0] ?? null)
        // A geometry file may also be open in the code editor. Only use its resource
        // when it belongs to the resolved geometry, never the client-entity or
        // block seed that opened this editor.
        geometryText = await canonicalModelSource(geometryFilePath)
        geometryText ??= await settle(
          options.props.context.assetStore
            ? options.props.context.assetStore.readAssetText(geometryFilePath)
            : options.props.context.readText(geometryFilePath),
          null
        )
        if (request !== documentLoadRequest) return
      } else {
        seedGroupedGeometries[1]([])
        attachableContext[1](null)
        selectedSeedGeometryId[1](null)
        activeGeometryPath[1](options.props.path)
        geometryText = await canonicalModelSource(options.props.path)
        geometryText ??= options.props.context
          ? await settle(
              options.props.context.assetStore
                ? options.props.context.assetStore.readAssetText(options.props.path)
                : options.props.context.readText(options.props.path),
              null
            )
          : null
      }

      if (geometryText === null) throw new Error('The geometry source is not available.')
      // A new, empty file (New file) starts as a blank geometry named after it.
      const blank =
        !geometryText.trim() || /^\s*\{\s*\}\s*$/.test(geometryText)
          ? blankGeometrySource(geometryFilePath)
          : null
      // The file's own text stays the saved baseline; only the document starts blank.
      const diskText = geometryText
      if (blank) geometryText = blank
      const parsed = options.props.context
        ? await options.props.context.parseJsonc(geometryText)
        : JSON.parse(geometryText)
      if (request !== documentLoadRequest) return
      const next =
        parseGeometryDocument(parsed) ??
        (() => {
          try {
            return parseGeometryDocument(JSON.parse(geometryText!))
          } catch {
            return null
          }
        })()
      if (!next)
        throw new Error(
          'No editable minecraft:geometry entries were found. Files under models/ are opened as geometry; move particle or other files to their own folder.'
        )
      const existingState = modelResourceValue14?.value.value
      const canReuseResource = Boolean(
        existingState?.geometry &&
        existingState.geometryPath &&
        sameDocumentPath(existingState.geometryPath, geometryFilePath)
      )
      if (canReuseResource && existingState) {
        // The composite resource survives pane remounts and owns history,
        // conflicts, selection, locks, and both source documents. Reconstructing
        // a local state here would reset its clean pointer and lose edits made
        // before switching tabs.
        restoreResourceState(existingState)
      } else {
        document[1](next)
        options.seedSelectionFromGeometry(
          geometryIndexOf(next, untrack(selectedSeedGeometryId[0])),
          next.geometries.length
        )
        const initialState = captureResourceState({
          geometrySourceSnapshot: diskText,
          geometryDocument: next,
          geometryPath: geometryFilePath
        })
        if (initialState) await modelResourceValue14?.load(initialState, { publish: false })
      }
      options.syncPreviewGeometry()
      // Geometry ownership is enough to edit and render. Connected textures
      // and animations are optional enrichment, even when the index is warm.
      loading[1](false)
      options.emitState()
      if (options.props.context) {
        const textureAtDiscovery = untrack(options.texturePath[0])
        const assets = await resolvePreviewAssetsFromCache(
          options.props.context,
          options.props.path,
          seedKind ?? 'geometry',
          options.getActiveGeometryIdentifier() ?? options.props.seedIdentifier
        ).catch(cause => {
          if (request === documentLoadRequest) {
            assetError[1](
              `Could not load linked assets: ${cause instanceof Error ? cause.message : String(cause)}`
            )
          }
          return null
        })
        if (request !== documentLoadRequest) return
        if (seedKind === 'geometry' || discoveredTexturePaths.length === 0) {
          const nextTexturePaths =
            assets?.texturePaths ?? (assets?.texturePath ? [assets.texturePath] : [])
          options.texturePaths[1](nextTexturePaths)
          if (untrack(options.texturePath[0]) === textureAtDiscovery) {
            options.texturePath[1](
              textureAtDiscovery && nextTexturePaths.includes(textureAtDiscovery)
                ? textureAtDiscovery
                : (nextTexturePaths[0] ?? null)
            )
          }
        }
        if (assets?.attachableContext) attachableContext[1](assets.attachableContext)
        acceptedAnimationPaths = [...(assets?.animationPaths ?? [])]
        connectedAnimationPaths[1](acceptedAnimationPaths)
        if (options.props.animationPath) {
          options.activeAnimationPath[1](options.props.animationPath)
          if (
            !acceptedAnimationPaths.some(path =>
              sameDocumentPath(path, options.props.animationPath)
            )
          ) {
            acceptedAnimationPaths = [options.props.animationPath, ...acceptedAnimationPaths]
            connectedAnimationPaths[1](acceptedAnimationPaths)
          }
        }
        // Animation JSON is preloaded by initDocument after geometry ownership
        // has settled. Keep a single request owner so index retries cannot race.
      }
    } catch (err) {
      if (request !== documentLoadRequest) return
      const message = err instanceof Error ? err.message : String(err)
      loadError = message
      error[1](message)
      options.emitError(message)
    } finally {
      if (request === documentLoadRequest) {
        loading[1](awaitingIndex && !loadError)
        options.emitState()
        options.maybeApplyInitialAnimateMode()
      }
    }
    return { request, animationPaths: acceptedAnimationPaths }
  }

  async function loadDocument() {
    await loadDocumentRequest()
  }

  /** Edit a geometry the studio just gave the entity, even before the index lists it. */
  async function useGeometry(geometryPath: string, geometryId: string) {
    geometryHint = {
      path: options.props.path,
      entry: { geometryId, geometryPath, texturePaths: [...options.texturePaths[0]()] }
    }
    await loadDocumentRequest()
  }

  async function initDocument() {
    if (phase !== 'active') return
    const request = documentLoadRequest
    const path = options.props.path
    const context = options.props.context
    const modelResourceValue19 = options.modelResource()
    const resource = modelResourceValue19
    const ownsSource = () =>
      phase === 'active' &&
      path === options.props.path &&
      context === options.props.context &&
      resource === options.modelResource()
    options.invalidateAnimationRequests()
    await resolveBedrockFileType(options.props.path)
    if (!ownsSource() || request !== documentLoadRequest) return
    const existing = modelResourceValue19?.value.value
    if (existing?.geometry) {
      restoreResourceState(existing)
      if (!existing.selection.bone) options.seedSelectionFromGeometry(existing.selection.geometry)
      loading[1](false)
      options.emitState()
      void options.preloadAnimationData()
      options.maybeApplyInitialAnimateMode()
      return
    }
    const loadedRequest = await loadDocumentRequest()
    if (
      !ownsSource() ||
      loadedRequest === undefined ||
      loadedRequest.request !== documentLoadRequest
    )
      return
    void options.preloadAnimationData(loadedRequest.animationPaths)
  }

  async function switchSeedGeometry(geometryId: string) {
    const entry = seedGroupedGeometries[0]().find(geo => geo.geometryId === geometryId)
    const context = options.props.context
    const resource = options.modelResource()
    if (phase !== 'active' || !entry || !context) return
    const request = ++documentLoadRequest
    const isCurrent = () =>
      phase === 'active' &&
      request === documentLoadRequest &&
      context === options.props.context &&
      resource === options.modelResource()
    endGesture()
    await flush()
    if (!isCurrent()) return
    options.invalidateAnimationRequests()
    try {
      const text = context.assetStore
        ? await context.assetStore.readAssetText(entry.geometryPath)
        : await context.readText(entry.geometryPath)
      if (!isCurrent()) return
      const parsed = await context.parseJsonc(text)
      if (!isCurrent()) return
      const next = parseGeometryDocument(parsed) ?? parseGeometryDocument(JSON.parse(text))
      if (!next) throw new Error('Could not parse geometry.')
      selectedSeedGeometryId[1](geometryId)
      attachableContext[1](entry.attachableContext ?? attachableContext[0]())
      activeGeometryPath[1](entry.geometryPath)
      options.texturePaths[1]([...entry.texturePaths])
      options.texturePath[1](entry.texturePaths[0] ?? null)
      document[1](next)
      options.seedSelectionFromGeometry(geometryIndexOf(next, geometryId), next.geometries.length)
      const nextState = captureResourceState({
        geometrySourceSnapshot: text,
        geometryDocument: next,
        geometryPath: entry.geometryPath
      })
      if (nextState) await resource?.load(nextState)
      if (!isCurrent()) return
      options.syncPreviewGeometry()
      options.reloadPreview()
      if (options.sidePanel() === 'animate' && options.animationDocument[0]()) {
        // Model remount clears clips; re-bind after preview rebuilds.
        void options.reloadViewerAnimations({ play: options.getAnimatePlaying() })
      }
    } catch (err) {
      if (!isCurrent()) return
      error[1](err instanceof Error ? err.message : String(err))
    }
    options.emitState()
  }

  async function resolveTexturesForActiveGeometry() {
    if (!options.props.context || !options.getActiveGeometryIdentifier()) return
    const request = ++geometryAssetRequest
    const path = options.props.path
    const geometryId = options.getActiveGeometryIdentifier()!
    const textureAtRequest = untrack(options.texturePath[0])
    const seedKind = modelPreviewSeedKindForPath(path)
    const assets = await resolvePreviewAssetsFromCache(
      options.props.context,
      options.props.path,
      seedKind ?? 'geometry',
      geometryId
    ).catch(cause => {
      if (request === geometryAssetRequest && path === options.props.path) {
        assetError[1](
          `Could not load linked assets: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
      return undefined
    })
    if (
      request !== geometryAssetRequest ||
      path !== options.props.path ||
      geometryId !== options.getActiveGeometryIdentifier()
    )
      return
    if (assets === undefined) return
    assetError[1](null)
    if (!assets) return
    const nextTexturePaths = assets.texturePaths ?? (assets.texturePath ? [assets.texturePath] : [])
    options.texturePaths[1](nextTexturePaths)
    if (untrack(options.texturePath[0]) === textureAtRequest) {
      options.texturePath[1](
        textureAtRequest && nextTexturePaths.includes(textureAtRequest)
          ? textureAtRequest
          : (nextTexturePaths[0] ?? null)
      )
    }
    if (assets?.animationPaths?.length) {
      connectedAnimationPaths[1](assets.animationPaths)
    }
  }

  createEffect(
    () => [options.props.context?.indexReady?.(), options.props.context?.indexError?.()] as const,
    ([ready, failure]) =>
      untrack(() => {
        if (!waitingForIndex[0]()) return
        if (ready) {
          void loadDocument()
        } else if (failure) {
          error[1](failure)
          loading[1](false)
          status[1](null)
          options.emitState()
        }
      }),
    { defer: true }
  )

  return {
    document,
    loading,
    error,
    status,
    assetError,
    activeGeometryPath,
    seedGroupedGeometries,
    missingGeometry,
    useGeometry,
    attachableContext,
    selectedSeedGeometryId,
    connectedAnimationPaths,
    restoreResourceState,
    beginGesture,
    endGesture,
    mutate,
    mutateMetadata,
    publish,
    flush,
    undo: () => moveHistory('undo'),
    redo: () => moveHistory('redo'),
    hasPendingEdits,
    bindAnimationSource,
    readAnimationSource,
    applyAnimationEdit,
    beforeClose,
    dispose,
    loadDocument,
    initDocument,
    switchSeedGeometry,
    resolveTexturesForActiveGeometry
  }
}

/** A geometry with no bones, named after its file (`dragon.geo.json` → `geometry.dragon`). */
export function blankGeometrySource(path: string): string {
  const name =
    (path.split('/').pop() ?? 'model')
      .replace(/\.geo\.json$|\.json$/i, '')
      .replace(/[^a-z0-9_.]/gi, '_')
      .toLowerCase() || 'model'
  return `${JSON.stringify(
    {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: `geometry.${name}`,
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 2,
            visible_bounds_height: 2,
            visible_bounds_offset: [0, 1, 0]
          },
          bones: []
        }
      ]
    },
    null,
    2
  )}\n`
}
