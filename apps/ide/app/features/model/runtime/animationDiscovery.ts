import {
  captureOwnedOperation,
  isOperationRetired,
  type CapturedOperation
} from '@salplabs/ide-core/workspace'
import {
  createEffect,
  createMemo,
  getOwner,
  onCleanup,
  runWithOwner,
  until,
  type Setter
} from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import {
  type GeometryDocument,
  inferredAnimationLength,
  parseAnimationDocument,
  toViewerAnimationClips,
  type AnimationDocument
} from '@salplabs/editor-model'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { readAnimationEditorData } from '../animationEditorData'
import { collectParticleEffectNames, resolveParticleOwnerPaths } from '../animationEffects'
import { collectSoundEffectNames } from '../animationSounds'
import type { EntityEffectSet } from '../entityEffectSet'
import type {
  ModelAnimationBindingProps,
  ModelAnimationPreviewViewer
} from '../modelAnimationBindingTypes'
import type { ModelResource } from '../modelEditorResource'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import type { AnimationTransportViewer } from './useAnimationTransport'
import type { ModelSidePanel } from './useModelSelectionState'

type Context = {
  /** The open entity's effect set, shared with Play. */
  effects: () => EntityEffectSet | null
  modelReadyReloadTimer: ReturnType<typeof setTimeout> | null
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>

  animationDocument: Accessor<AnimationDocument | null>
  setAnimationDocument: Setter<AnimationDocument | null>
  props: ModelAnimationBindingProps
  setAnimateStatus: Setter<string | null>
  stopViewerAnimation: (viewer: AnimationTransportViewer | null, id?: string) => void
  animatePlaybackSpeed: Accessor<number>
  activeGeometry: Accessor<{ description: { identifier?: string } } | null>
  sidePanel: Accessor<ModelSidePanel>
  animatePlaying: Accessor<boolean>
  selectedAnimation: Accessor<string | null>
  setSelectedAnimation: Setter<string | null>
  playingAnimationIds: Accessor<string[]>
  setPlayingAnimationIds: Setter<string[]>
  stopAnimateTransport: () => void
  emitState: () => void
  setAnimateLength: Setter<number>
  clampAnimateTime: (time: number, length?: number) => number
  animateTime: Accessor<number>
  setAnimateTime: Setter<number>
  pausedAnimationIds: Accessor<string[]>
  setPausedAnimationIds: Setter<string[]>
  startAnimateTransport: () => void
  refreshAnimateOverlays: () => void
  animateLoadRequest: number
  captureAnimationSource: () => {
    context: ModelPreviewContext | null | undefined
    path: string
    preferredGeometryId: string | null | undefined
    extraPaths: (string | null | undefined)[]
    existingPaths: string[]
    isCurrent: () => boolean
  }
  activeAnimationPath: Accessor<string | null>
  connectedAnimationPaths: Accessor<string[]>
  resolveConnectedAnimationPathsWithRetry: (isCurrent?: () => boolean) => Promise<string[]>
  resolveConnectedAnimationPaths: (
    resolveOptions?: { force?: boolean },
    isCurrent?: () => boolean
  ) => Promise<string[]>
  animationIds: Accessor<string[]>
  setAnimationIds: Setter<string[]>
  readAnimationSource: (path: string, isCurrent: () => boolean) => Promise<string | null>
  modelResource: Accessor<ModelResource | null | undefined>
  setPosedBoneNames: Setter<string[]>
  bindAnimationSource: (next: AnimationDocument, path: string, source: string) => Promise<void>
  setSelectedKeyframeTime: Setter<number | null>
  document: Accessor<GeometryDocument | null>
}
export function createAnimationDiscovery(bindings: Context) {
  const owner = getOwner()
  let disposed = false
  const operations = new Map<'viewer' | 'load' | 'preload', CapturedOperation>()
  type Source = ReturnType<Context['captureAnimationSource']>
  function invalidate(kind?: 'viewer' | 'load' | 'preload') {
    for (const [key, operation] of operations) {
      if (kind && kind !== key) continue
      operation.cancel('superseded')
      operations.delete(key)
    }
  }
  function begin(
    kind: 'viewer' | 'load' | 'preload',
    source: Source,
    ownsRequest: () => boolean = () => true
  ) {
    invalidate(kind)
    const isCurrent = () => !disposed && source.isCurrent() && ownsRequest()
    const operation =
      source.context?.captureOperation?.(isCurrent) ??
      captureOwnedOperation({
        owner: source.context ?? bindings,
        generation: 0,
        isCurrent
      })
    operations.set(kind, operation)
    return operation
  }
  async function discover(operation: CapturedOperation, read: () => Promise<void>) {
    try {
      await operation.run(read)
    } catch (cause) {
      if (isOperationRetired(cause) || !operation.isCurrent()) return
      bindings.setAnimateStatus(cause instanceof Error ? cause.message : String(cause))
      bindings.emitState()
    }
  }
  const identity = createMemo(
    () =>
      [
        bindings.props.context,
        bindings.props.path,
        bindings.modelResource(),
        bindings.activeGeometry()?.description.identifier
      ] as const,
    {
      equals: (before, next) => before.every((value, index) => value === next[index])
    }
  )
  createEffect(identity, () => invalidate(), { defer: true })
  function reportSoundError(message: string) {
    if (!disposed && bindings.sidePanel() === 'animate') bindings.setAnimateStatus(message)
  }

  onCleanup(() => {
    disposed = true
    for (const operation of operations.values()) operation.dispose()
    operations.clear()
  })
  async function waitForPreviewViewer(
    timeoutMs = 8000,
    signal?: AbortSignal
  ): Promise<ModelAnimationPreviewViewer | null> {
    try {
      return await runWithOwner(owner, () =>
        until(
          () => {
            const panel = bindings.previewRef()
            const viewer = panel?.getViewer?.() ?? null
            return viewer?.loadAnimations && (panel?.isReady?.() ?? true) ? viewer : null
          },
          { timeout: timeoutMs, signal }
        )
      )
    } catch (cause) {
      if (signal?.aborted) throw cause
      return bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    }
  }

  async function reloadViewerAnimations(options?: {
    play?: boolean
    document?: AnimationDocument
  }) {
    const doc = options?.document ?? bindings.animationDocument()
    if (!doc) return
    const source = bindings.captureAnimationSource()
    const operation = begin('viewer', source)
    const context = source.context,
      seedPath = source.path
    const isCurrent = operation.isCurrent
    return discover(operation, async () => {
      const viewer = await waitForPreviewViewer(8000, operation.signal)
      if (!isCurrent()) return
      if (!viewer?.loadAnimations) {
        bindings.setAnimateStatus('3D preview is not ready yet — try Animate again in a moment.')
        return
      }
      const clips = toViewerAnimationClips(doc)
      const clipIds = Object.keys(clips)
      try {
        // Reloads replace the editor clips. Stop the previous stack before any
        // async owner lookup so old emitters disappear immediately.
        bindings.stopViewerAnimation(viewer)
        viewer.loadAnimations(clips)
        viewer.setAnimationPlaybackSpeed?.(bindings.animatePlaybackSpeed())
      } catch (err) {
        bindings.setAnimateStatus(err instanceof Error ? err.message : String(err))
        return
      }
      if (!isCurrent()) return
      const effects = context ? bindings.effects() : null
      if (context && effects) {
        // The entity's owner names the effects; without one, the document's owners do.
        if (!effects.hasEntityOwner()) {
          const ownerPaths = await resolveParticleOwnerPaths(
            context,
            seedPath,
            Object.keys(doc.animations),
            [
              bindings.activeGeometry()?.description.identifier,
              bindings.props.seedIdentifier
            ].filter((value): value is string => !!value)
          )
          if (!isCurrent()) return
          void effects.setOwners('document', { paths: ownerPaths, seed: seedPath })
        } else {
          // An earlier document's owners must not come back if the entity loses its owner.
          void effects.setOwners('document', null)
        }
        await effects.require('document', {
          particles: collectParticleEffectNames(doc),
          sounds: collectSoundEffectNames(doc)
        })
        if (!isCurrent()) return
        // The player outlives this request, so its errors report only while Animate shows.
        effects.attach(viewer, 'editor', { onSoundError: reportSoundError })
      }

      let id = bindings.selectedAnimation()
      if (!id || !clipIds.includes(id)) {
        id = clipIds[0] ?? null
        bindings.setSelectedAnimation(id)
      }
      if (!id) return

      const loadedIds = viewer.listAnimationIds?.() ?? clipIds
      const playingAnimationIdsValue2 = bindings.playingAnimationIds()
      if (!loadedIds.includes(id)) {
        bindings.setAnimateStatus(`Animation "${id}" is not available on the current model.`)
        bindings.setPlayingAnimationIds(playingAnimationIdsValue2.filter(pid => pid !== id))
        bindings.stopAnimateTransport()
        bindings.emitState()
        return
      }

      bindings.setAnimateStatus(null)
      const clip = doc.animations[id]
      const inferred = clip ? inferredAnimationLength(clip) : 0
      const viewerLength = viewer.getAnimationState?.()?.length ?? 0
      const length = viewerLength > 0 ? viewerLength : inferred
      if (length > 0) bindings.setAnimateLength(length)
      const seekTime = bindings.clampAnimateTime(bindings.animateTime(), length)
      bindings.setAnimateTime(seekTime)

      // Restore the playing set. `play: true` ensures the selected clip is included.
      let playing = playingAnimationIdsValue2.filter(pid => loadedIds.includes(pid))
      if (options?.play && !playing.includes(id)) {
        playing = [...playing, id]
      }
      bindings.setPlayingAnimationIds(playing)
      const paused = bindings.pausedAnimationIds().filter(pid => playing.includes(pid))
      bindings.setPausedAnimationIds(paused)
      viewer.selectAnimation?.(id)

      for (const pid of playing) {
        viewer.setClipPlaying?.(pid, true)
      }
      viewer.seekAnimation?.(id, seekTime)

      for (const pid of paused) {
        viewer.pauseAnimation?.(pid)
      }

      if (playing.includes(id) && !paused.includes(id)) {
        const played = viewer.playAnimation?.(id, { exclusive: false })
        if (played === false) {
          bindings.setAnimateStatus(`Animation "${id}" is not available on the current model.`)
          bindings.setPlayingAnimationIds(playing.filter(pid => pid !== id))
          bindings.stopAnimateTransport()
          bindings.emitState()
          return
        }
      }

      if (playing.some(pid => !paused.includes(pid))) {
        bindings.startAnimateTransport()
      } else {
        bindings.stopAnimateTransport()
      }
      bindings.refreshAnimateOverlays()
    })
  }

  function onPreviewModelReady() {
    if (bindings.sidePanel() !== 'animate') return
    // setModel remounts clear the animator; re-apply after every ready signal.
    // First open often races ahead of animationDocument — load clips if needed.
    if (bindings.modelReadyReloadTimer) clearTimeout(bindings.modelReadyReloadTimer)
    bindings.modelReadyReloadTimer = setTimeout(() => {
      bindings.modelReadyReloadTimer = null
      if (bindings.sidePanel() !== 'animate') return
      if (bindings.animationDocument()) {
        void reloadViewerAnimations({ play: bindings.animatePlaying() }).then(() =>
          bindings.refreshAnimateOverlays()
        )
        return
      }
      void loadAnimateClips({ force: true, play: false }).then(() =>
        bindings.refreshAnimateOverlays()
      )
    }, 60)
  }

  async function loadAnimateClips(options?: {
    force?: boolean
    play?: boolean
    reloadSource?: boolean
    /** Parse and own the animation data without depending on preview UI state. */
    bindViewer?: boolean
    paths?: readonly string[]
  }) {
    const ctx = bindings.props.context
    if (!ctx) return
    const request = ++bindings.animateLoadRequest
    const source = bindings.captureAnimationSource()
    const activeAnimationPathValue3 = bindings.activeAnimationPath()
    let expectedPath = activeAnimationPathValue3
    const ownsRequest = () => request === bindings.animateLoadRequest && source.isCurrent()
    const operation = begin(
      'load',
      source,
      () => ownsRequest() && bindings.activeAnimationPath() === expectedPath
    )
    const isCurrent = operation.isCurrent
    return discover(operation, async () => {
      bindings.setAnimateStatus(null)
      const shouldPlay = options?.play === true

      const paths =
        options?.paths ??
        (options?.force || bindings.connectedAnimationPaths().length === 0
          ? await bindings.resolveConnectedAnimationPathsWithRetry(isCurrent)
          : await bindings.resolveConnectedAnimationPaths(undefined, isCurrent))
      if (!isCurrent()) return

      // Prefer the user's file selection; fall back to the tab seed path.
      let resolvedPath = activeAnimationPathValue3 ?? bindings.props.animationPath ?? null
      if (
        resolvedPath &&
        paths.length > 0 &&
        !paths.some(path => sameDocumentPath(path, resolvedPath))
      ) {
        resolvedPath = paths[0] ?? resolvedPath
      }
      if (!resolvedPath) {
        resolvedPath = paths[0] ?? null
      }
      if (!resolvedPath) {
        bindings.setAnimationDocument(null)
        bindings.setAnimationIds([])
        bindings.setSelectedAnimation(null)
        bindings.setAnimateStatus(null)
        bindings.emitState()
        return
      }

      const pathChanged = !sameDocumentPath(activeAnimationPathValue3, resolvedPath)
      expectedPath = resolvedPath
      const liveAnimationText = await bindings.readAnimationSource(resolvedPath, ownsRequest)
      if (!isCurrent()) return
      const useLive = liveAnimationText !== null
      const resourceState = bindings.modelResource()?.value.value
      const liveSourceChanged =
        useLive &&
        (liveAnimationText !== resourceState?.animationSourceSnapshot ||
          !sameDocumentPath(resourceState?.animationPath, resolvedPath))

      // Re-entering Animate with an in-memory document: sync the viewer, keep dirty/undo.
      // `force` only refreshes path resolution (lightning cache), not the open source
      // unless the shared source changed or the caller explicitly requests it.
      const animationIdsValue6 = bindings.animationIds()
      const selectedAnimationValue5 = bindings.selectedAnimation()
      const animationDocumentValue4 = bindings.animationDocument()
      if (animationDocumentValue4 && !pathChanged && !options?.reloadSource && !liveSourceChanged) {
        bindings.setAnimationIds(Object.keys(animationDocumentValue4.animations))
        if (!selectedAnimationValue5 || !animationIdsValue6.includes(selectedAnimationValue5)) {
          bindings.setSelectedAnimation(animationIdsValue6[0] ?? null)
        }
        if (options?.bindViewer !== false) await reloadViewerAnimations({ play: shouldPlay })
        bindings.setPosedBoneNames([])
        bindings.emitState()
        return
      }

      try {
        const text =
          useLive && liveAnimationText
            ? liveAnimationText
            : ctx.assetStore
              ? await ctx.assetStore.readAssetText(resolvedPath)
              : await ctx.readText(resolvedPath)
        if (!isCurrent()) return
        const native = await parseAnimationDocument(text, ctx.parseJsonc)
        if (!isCurrent()) return
        const parsed = await readAnimationEditorData(native, resolvedPath, path =>
          ctx.readText(path)
        )
        if (!isCurrent()) return
        expectedPath = resolvedPath
        await bindings.bindAnimationSource(parsed, resolvedPath, text)
        if (!isCurrent()) return
        const parsedIds = Object.keys(parsed.animations)
        bindings.setAnimationIds(parsedIds)
        bindings.setSelectedAnimation(
          parsedIds.includes(selectedAnimationValue5 ?? '')
            ? selectedAnimationValue5
            : (parsedIds[0] ?? null)
        )
        bindings.setAnimateTime(0)
        bindings.setSelectedKeyframeTime(null)
        bindings.setPosedBoneNames([])
        // Fresh source: don't carry playing toggles from a previous file.
        if (pathChanged) {
          bindings.setPlayingAnimationIds([])
          bindings.setPausedAnimationIds([])
        }
        if (parsedIds.length === 0) {
          bindings.setAnimateStatus(`No clips found in ${resolvedPath.split('/').pop()}.`)
        }
        if (options?.bindViewer !== false) await reloadViewerAnimations({ play: shouldPlay })
      } catch (err) {
        if (!isCurrent()) return
        bindings.setAnimateStatus(err instanceof Error ? err.message : String(err))
        bindings.setAnimationDocument(null)
        bindings.setAnimationIds([])
        bindings.setSelectedAnimation(null)
      }
      bindings.emitState()
    })
  }

  async function preloadAnimationData(acceptedPaths?: readonly string[]) {
    const source = bindings.captureAnimationSource()
    const operation = begin('preload', source)
    const isCurrent = operation.isCurrent
    return discover(operation, async () => {
      const animationDocumentValue7 = bindings.animationDocument()
      if (!bindings.props.context || !bindings.document() || animationDocumentValue7) return
      let paths = [...(acceptedPaths ?? bindings.connectedAnimationPaths())]
      if (paths.length === 0 && bindings.props.animationPath) paths = [bindings.props.animationPath]
      if (paths.length === 0) {
        const seedKind = modelPreviewSeedKindForPath(bindings.props.path)
        if (seedKind && seedKind !== 'geometry') {
          paths = await bindings.resolveConnectedAnimationPathsWithRetry(isCurrent)
        }
      }
      if (
        !isCurrent() ||
        paths.length === 0 ||
        animationDocumentValue7 ||
        bindings.sidePanel() === 'animate'
      )
        return
      await loadAnimateClips({ play: false, bindViewer: false, paths })
    })
  }

  return {
    invalidate,
    waitForPreviewViewer,
    reloadViewerAnimations,
    loadAnimateClips,
    onPreviewModelReady,
    preloadAnimationData
  }
}
