import {
  inferredAnimationLength,
  toViewerAnimationClips,
  type AnimationDocument
} from '@salplabs/editor-model'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { documentEffects, resolveParticleOwnerPaths } from '../../animationEffects'
import type {
  ModelAnimationBindingOptions,
  ModelAnimationPreviewViewer
} from '../../modelAnimationBindingTypes'
import type { AnimationClock } from './clock'
import type { OnionSkin } from './onionSkin'
import type { AnimationRequests } from './requests'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'

/** Loads the clips of the document into the viewer, with their particles and sounds. */
export function createViewerClips(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'selectedAnimation'
    | 'setSelectedAnimation'
    | 'setAnimateStatus'
    | 'emitState'
    | 'sidePanel'
    | 'getPreviewPanel'
    | 'activeGeometry'
    | 'animationDocument'
  >,
  {
    requests,
    viewer: timelineViewer,
    clock,
    onion,
    transport
  }: {
    requests: AnimationRequests
    viewer: TimelineViewer
    clock: AnimationClock
    onion: OnionSkin
    transport: AnimationTransport
  }
) {
  const { props, selectedAnimation, setSelectedAnimation, setAnimateStatus, emitState } = options

  function reportSoundError(message: string) {
    if (!requests.isDisposed() && options.sidePanel() === 'animate') setAnimateStatus(message)
  }

  async function attachEffects(
    viewer: ModelAnimationPreviewViewer,
    document: AnimationDocument,
    context: ModelPreviewContext,
    path: string,
    isCurrent: () => boolean
  ) {
    const effects = options.getPreviewPanel()?.getEffects?.()
    if (!effects) return
    // The entity's owner names the effects; without one, the document's owners do.
    if (!effects.hasEntityOwner()) {
      const paths = await resolveParticleOwnerPaths(
        context,
        path,
        Object.keys(document.animations),
        [options.activeGeometry()?.description.identifier, props.seedIdentifier].filter(
          (value): value is string => !!value
        )
      )
      if (!isCurrent()) return
      void effects.setOwners('document', { paths, seed: path })
    } else {
      // An earlier document's owners must not come back if the entity loses its owner.
      void effects.setOwners('document', null)
    }
    await effects.require('document', documentEffects(document))
    if (!isCurrent()) return
    // The player outlives this request, so its errors report only while Animate shows.
    effects.attach(viewer, 'editor', { onSoundError: reportSoundError })
  }

  // An alias edit can supersede an owner lookup while a reload restores the stack.
  async function refreshEffects(viewer: ModelAnimationPreviewViewer, document: AnimationDocument) {
    const source = requests.captureSource()
    const { context, path } = source
    if (!context) return
    const operation = requests.begin('effects', source)
    await requests.run(operation, () =>
      attachEffects(
        viewer,
        document,
        context,
        path,
        () => operation.isCurrent() && timelineViewer.current() === viewer
      )
    )
  }

  function reportMissing(id: string, playing: string[]) {
    setAnimateStatus(`Animation "${id}" is not available on the current model.`)
    clock.setPlayingAnimationIds(playing.filter(other => other !== id))
    transport.stopAnimateTransport()
    emitState()
  }

  async function reload({
    play,
    document = options.animationDocument()
  }: { play?: boolean; document?: AnimationDocument | null } = {}) {
    if (!document) return
    const source = requests.captureSource()
    const operation = requests.begin('viewer', source)
    const { isCurrent } = operation
    return requests.run(operation, async () => {
      const viewer = await timelineViewer.whenReady(undefined, operation.signal)
      if (!isCurrent()) return
      if (!viewer?.loadAnimations) {
        setAnimateStatus('3D preview is not ready yet — try Animate again in a moment.')
        return
      }
      const clips = toViewerAnimationClips(document)
      const clipIds = Object.keys(clips)
      try {
        // Reloads replace the editor clips. Stop the previous stack before any
        // async owner lookup so old emitters disappear immediately.
        transport.stopViewerAnimation(viewer)
        viewer.loadAnimations(clips)
        viewer.setAnimationPlaybackSpeed?.(clock.playbackSpeed())
      } catch (cause) {
        setAnimateStatus(cause instanceof Error ? cause.message : String(cause))
        return
      }
      if (!isCurrent()) return
      setAnimateStatus(null)
      await refreshEffects(viewer, document)
      if (!isCurrent()) return

      let id = selectedAnimation()
      if (!id || !clipIds.includes(id)) {
        id = clipIds[0] ?? null
        setSelectedAnimation(id)
      }
      if (!id) return
      const loadedIds = viewer.listAnimationIds?.() ?? clipIds
      const playingBefore = clock.playingAnimationIds()
      if (!loadedIds.includes(id)) return reportMissing(id, playingBefore)

      const clip = document.animations[id]
      viewer.selectAnimation?.(id)
      const viewerLength = viewer.getAnimationState?.()?.length ?? 0
      const length = viewerLength > 0 ? viewerLength : clip ? inferredAnimationLength(clip) : 0
      if (length > 0) clock.setAnimateLength(length)
      const time = transport.clampAnimateTime(clock.animateTime(), length)
      clock.setAnimateTime(time)

      // Restore the playing set. `play: true` ensures the selected clip is included.
      const playing = playingBefore.filter(other => loadedIds.includes(other))
      if (play && !playing.includes(id)) playing.push(id)
      const paused = clock.pausedAnimationIds().filter(other => playing.includes(other))
      clock.setPlayingAnimationIds(playing)
      clock.setPausedAnimationIds(paused)
      for (const other of playing) viewer.setClipPlaying?.(other, true)
      viewer.seekAnimation?.(id, time)
      for (const other of paused) viewer.pauseAnimation?.(other)
      if (playing.includes(id) && !paused.includes(id)) {
        if (viewer.playAnimation?.(id, { exclusive: false }) === false)
          return reportMissing(id, playing)
      }
      if (playing.length > paused.length) transport.startAnimateTransport()
      else transport.stopAnimateTransport()
      onion.refresh()
    })
  }

  return { reload, refreshEffects }
}
export type ViewerClips = ReturnType<typeof createViewerClips>
