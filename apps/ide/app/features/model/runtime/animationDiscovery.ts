import {
  captureOwnedOperation,
  isOperationRetired,
  type CapturedOperation
} from '@salpland/ide-core/workspace'
import {
  createEffect,
  createMemo,
  getOwner,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import type { Accessor, Signal } from '@solidjs/signals'
import {
  type GeometryDocument,
  inferredAnimationLength,
  parseAnimationDocument,
  toViewerAnimationClips,
  type AnimationDocument
} from '@salpland/editor-model'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { readAnimationEditorData } from '../animationEditorData'
import { collectParticleEffectNames, resolveParticleOwnerPaths } from '../animationEffects'
import { collectSoundEffectNames } from '../animationSounds'
import type { EffectNames, EffectOwners, EntityEffectSet } from '../entityEffectSet'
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

  animationDocument: Signal<AnimationDocument | null>
  props: ModelAnimationBindingProps
  animateStatus: Signal<string | null>
  stopViewerAnimation: (viewer: AnimationTransportViewer | null, id?: string) => void
  animatePlaybackSpeed: Signal<number>
  activeGeometry: Accessor<{ description: { identifier?: string } } | null>
  sidePanel: Signal<ModelSidePanel> | Signal<ModelSidePanel>
  animatePlaying: Accessor<boolean>
  selectedAnimation: Signal<string | null>
  playingAnimationIds: Signal<string[]>
  stopAnimateTransport: () => void
  emitState: () => void
  animateLength: Signal<number>
  clampAnimateTime: (time: number, length?: number) => number
  animateTime: Signal<number>
  pausedAnimationIds: Signal<string[]>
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
  activeAnimationPath: Signal<string | null>
  connectedAnimationPaths: Signal<string[]>
  resolveConnectedAnimationPathsWithRetry: (isCurrent?: () => boolean) => Promise<string[]>
  resolveConnectedAnimationPaths: (
    resolveOptions?: { force?: boolean },
    isCurrent?: () => boolean
  ) => Promise<string[]>
  animationIds: Signal<string[]>
  readAnimationSource: (path: string, isCurrent: () => boolean) => Promise<string | null>
  modelResource: Accessor<ModelResource | null | undefined>
  posedBoneNames: Signal<string[]>
  bindAnimationSource: (next: AnimationDocument, path: string, source: string) => Promise<void>
  selectedKeyframeTime: Signal<number | null>
  document: Signal<GeometryDocument | null>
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
      bindings.animateStatus[1](cause instanceof Error ? cause.message : String(cause))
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
    if (!disposed && bindings.sidePanel[0]() === 'animate') bindings.animateStatus[1](message)
  }

  /**
   * The set resolves names again when an owner, particle or sound file
   * changes. Keep the status it last reported in step, unless something else
   * has written the status since.
   */
  let effectWatch: {
    set: EntityEffectSet
    names: EffectNames
    status: string | null
    off: () => void
  } | null = null
  function watchEffectStatus(set: EntityEffectSet, names: EffectNames, status: string | null) {
    if (effectWatch?.set !== set) {
      effectWatch?.off()
      const off = set.onResolved(() => {
        const watch = effectWatch
        if (!watch || disposed || bindings.animateStatus[0]() !== watch.status) return
        const unresolved = set.unresolved(watch.names)
        const next = effectStatus(unresolved, set.owners())
        if (next === watch.status) return
        watch.status = next
        bindings.animateStatus[1](next)
        bindings.emitState()
      })
      effectWatch = { set, names, status, off }
      return
    }
    effectWatch.names = names
    effectWatch.status = status
  }

  onCleanup(() => {
    disposed = true
    effectWatch?.off()
    effectWatch = null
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
    const doc = options?.document ?? bindings.animationDocument[0]()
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
        bindings.animateStatus[1]('3D preview is not ready yet — try Animate again in a moment.')
        return
      }
      const clips = toViewerAnimationClips(doc)
      const clipIds = Object.keys(clips)
      try {
        // Reloads replace the editor clips. Stop the previous stack before any
        // async owner lookup so old emitters disappear immediately.
        bindings.stopViewerAnimation(viewer)
        viewer.loadAnimations(clips)
        viewer.setAnimationPlaybackSpeed?.(bindings.animatePlaybackSpeed[0]())
      } catch (err) {
        bindings.animateStatus[1](err instanceof Error ? err.message : String(err))
        return
      }
      if (!isCurrent()) return
      let unresolvedParticleEffects: string[] = []
      let unresolvedSoundEffects: string[] = []
      let effectNames: EffectNames | null = null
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
        const names = {
          particles: collectParticleEffectNames(doc),
          sounds: collectSoundEffectNames(doc)
        }
        await effects.require('document', names)
        if (!isCurrent()) return
        // The player outlives this request, so its errors report only while Animate shows.
        effects.attach(viewer, 'editor', { onSoundError: reportSoundError })
        effectNames = names
        const unresolved = effects.unresolved(names)
        unresolvedParticleEffects = unresolved.particles
        unresolvedSoundEffects = unresolved.sounds
      }

      let id = bindings.selectedAnimation[0]()
      if (!id || !clipIds.includes(id)) {
        id = clipIds[0] ?? null
        bindings.selectedAnimation[1](id)
      }
      if (!id) return

      const loadedIds = viewer.listAnimationIds?.() ?? clipIds
      const playingAnimationIdsValue2 = bindings.playingAnimationIds[0]()
      if (!loadedIds.includes(id)) {
        bindings.animateStatus[1](`Animation "${id}" is not available on the current model.`)
        bindings.playingAnimationIds[1](playingAnimationIdsValue2.filter(pid => pid !== id))
        bindings.stopAnimateTransport()
        bindings.emitState()
        return
      }

      const status = effectStatus(
        { particles: unresolvedParticleEffects, sounds: unresolvedSoundEffects },
        effects?.owners() ?? { paths: [] }
      )
      bindings.animateStatus[1](status)
      if (effects && effectNames) watchEffectStatus(effects, effectNames, status)
      const clip = doc.animations[id]
      const inferred = clip ? inferredAnimationLength(clip) : 0
      const viewerLength = viewer.getAnimationState?.()?.length ?? 0
      const length = viewerLength > 0 ? viewerLength : inferred
      if (length > 0) bindings.animateLength[1](length)
      const seekTime = bindings.clampAnimateTime(bindings.animateTime[0](), length)
      bindings.animateTime[1](seekTime)

      // Restore the playing set. `play: true` ensures the selected clip is included.
      let playing = playingAnimationIdsValue2.filter(pid => loadedIds.includes(pid))
      if (options?.play && !playing.includes(id)) {
        playing = [...playing, id]
      }
      bindings.playingAnimationIds[1](playing)
      const paused = bindings.pausedAnimationIds[0]().filter(pid => playing.includes(pid))
      bindings.pausedAnimationIds[1](paused)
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
          bindings.animateStatus[1](`Animation "${id}" is not available on the current model.`)
          bindings.playingAnimationIds[1](playing.filter(pid => pid !== id))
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
    if (bindings.sidePanel[0]() !== 'animate') return
    // setModel remounts clear the animator; re-apply after every ready signal.
    // First open often races ahead of animationDocument — load clips if needed.
    if (bindings.modelReadyReloadTimer) clearTimeout(bindings.modelReadyReloadTimer)
    bindings.modelReadyReloadTimer = setTimeout(() => {
      bindings.modelReadyReloadTimer = null
      if (bindings.sidePanel[0]() !== 'animate') return
      if (bindings.animationDocument[0]()) {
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
    const activeAnimationPathValue3 = bindings.activeAnimationPath[0]()
    let expectedPath = activeAnimationPathValue3
    const ownsRequest = () => request === bindings.animateLoadRequest && source.isCurrent()
    const operation = begin(
      'load',
      source,
      () => ownsRequest() && bindings.activeAnimationPath[0]() === expectedPath
    )
    const isCurrent = operation.isCurrent
    return discover(operation, async () => {
      bindings.animateStatus[1](null)
      const shouldPlay = options?.play === true

      const paths =
        options?.paths ??
        (options?.force || bindings.connectedAnimationPaths[0]().length === 0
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
        bindings.animationDocument[1](null)
        bindings.animationIds[1]([])
        bindings.selectedAnimation[1](null)
        bindings.animateStatus[1](null)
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
      const animationIdsValue6 = bindings.animationIds[0]()
      const selectedAnimationValue5 = bindings.selectedAnimation[0]()
      const animationDocumentValue4 = bindings.animationDocument[0]()
      if (animationDocumentValue4 && !pathChanged && !options?.reloadSource && !liveSourceChanged) {
        bindings.animationIds[1](Object.keys(animationDocumentValue4.animations))
        if (!selectedAnimationValue5 || !animationIdsValue6.includes(selectedAnimationValue5)) {
          bindings.selectedAnimation[1](animationIdsValue6[0] ?? null)
        }
        if (options?.bindViewer !== false) await reloadViewerAnimations({ play: shouldPlay })
        bindings.posedBoneNames[1]([])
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
        bindings.animationIds[1](parsedIds)
        bindings.selectedAnimation[1](
          parsedIds.includes(selectedAnimationValue5 ?? '')
            ? selectedAnimationValue5
            : (parsedIds[0] ?? null)
        )
        bindings.animateTime[1](0)
        bindings.selectedKeyframeTime[1](null)
        bindings.posedBoneNames[1]([])
        // Fresh source: don't carry playing toggles from a previous file.
        if (pathChanged) {
          bindings.playingAnimationIds[1]([])
          bindings.pausedAnimationIds[1]([])
        }
        if (parsedIds.length === 0) {
          bindings.animateStatus[1](`No clips found in ${resolvedPath.split('/').pop()}.`)
        }
        if (options?.bindViewer !== false) await reloadViewerAnimations({ play: shouldPlay })
      } catch (err) {
        if (!isCurrent()) return
        bindings.animateStatus[1](err instanceof Error ? err.message : String(err))
        bindings.animationDocument[1](null)
        bindings.animationIds[1]([])
        bindings.selectedAnimation[1](null)
      }
      bindings.emitState()
    })
  }

  async function preloadAnimationData(acceptedPaths?: readonly string[]) {
    const source = bindings.captureAnimationSource()
    const operation = begin('preload', source)
    const isCurrent = operation.isCurrent
    return discover(operation, async () => {
      const animationDocumentValue7 = bindings.animationDocument[0]()
      if (!bindings.props.context || !bindings.document[0]() || animationDocumentValue7) return
      let paths = [...(acceptedPaths ?? bindings.connectedAnimationPaths[0]())]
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
        bindings.sidePanel[0]() === 'animate'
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

/**
 * The Animate status naming the effects that resolved to nothing, if any,
 * and the owner files their short names were looked up in.
 */
function effectStatus(
  unresolved: { particles: readonly string[]; sounds: readonly string[] },
  owners: EffectOwners
): string | null {
  // Sounds keep to the seed's own aliases when it is one of the owners.
  const soundOwners =
    owners.seed && owners.paths.includes(owners.seed) ? [owners.seed] : owners.paths
  return (
    [
      unresolved.particles.length
        ? `Particle preview unavailable for: ${unresolved.particles.join(', ')}${lookedUpIn(owners.paths)}`
        : '',
      unresolved.sounds.length
        ? `Sound preview unavailable for: ${unresolved.sounds.join(', ')}${lookedUpIn(soundOwners)}`
        : ''
    ]
      .filter(Boolean)
      .join(' · ') || null
  )
}

/** " (looked up in a.json and b.json)", naming at most two owner files. */
function lookedUpIn(paths: readonly string[]): string {
  const files = paths.map(path => path.slice(path.lastIndexOf('/') + 1))
  if (files.length === 0) return ''
  const named =
    files.length > 2
      ? `${files.slice(0, 2).join(', ')} and ${files.length - 2} more`
      : files.join(' and ')
  return ` (looked up in ${named})`
}
