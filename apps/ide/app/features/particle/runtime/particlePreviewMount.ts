import type { ParticlePreviewPlayback } from './particlePreviewPlayback'
import { frameLoop } from '@salplabs/pyrosome/orbit'
import { openParticleViewport } from './particleViewport'
import { createSignal, type Accessor, type Setter } from '@solidjs/signals'
import type { ParticlePreviewSource } from './particlePreviewSource'
import { inferParticleDuration } from '@salplabs/editor-particle'
import { parseParticleDocument } from '@salplabs/particle-renderer/core'
import { ParticleRuntime } from '@salplabs/particle-renderer'
import type { ParticlePreviewCamera } from './particlePreviewCamera'
import type { PreviewBinding } from '~/workbench/studio/runtime/featureRuntime'
import { resolveParticleDocument } from '~/features/shared/particleDocuments'
import { resolveParticleAssets } from '../previewAssets'
import type { ParticlePreviewSettings } from '../types'
import { createParticleStageRun } from './particleStageScene'
import type { ParticlePreviewPanelInput } from './particlePreviewContracts'

export function createParticlePreviewMount({
  props,
  playback,
  viewport,
  previewSettings,
  runtimeSession,
  source,
  setError,
  publishFrame
}: {
  playback: ParticlePreviewPlayback
  viewport: ParticlePreviewCamera
  props: Readonly<ParticlePreviewPanelInput>
  source: ParticlePreviewSource
  setError: Setter<string | null>
  runtimeSession: PreviewBinding<ParticleRuntime>
  previewSettings: Accessor<ParticlePreviewSettings>
  publishFrame(active: ParticleRuntime | null): void
}) {
  const [loading, setLoading] = createSignal(true)

  function disposeRuntime(releaseViewport = true) {
    viewport.stopFrames()
    source.detach()
    runtimeSession.reset()
    if (releaseViewport) viewport.release()
    playback.detach()
    publishFrame(null)
  }

  async function mountPreview(preservePlayback = false) {
    const restorePlayback = preservePlayback ? playback.preserve() : null
    viewport.getCamera()
    const reuseViewport = preservePlayback && !!viewport.current
    disposeRuntime(!reuseViewport)
    setLoading(true)
    setError(null)
    source.setStatus(null)
    const generation = runtimeSession.begin()
    const context = props.context
    if (!context) {
      setLoading(false)
      setError('Preview is not available.')
      return
    }
    const canvas = reuseViewport ? viewport.canvasRef() : viewport.replaceCanvas()
    if (!canvas) {
      setLoading(false)
      setError('Canvas is not ready.')
      return
    }

    let loadingRuntime: ParticleRuntime | undefined
    try {
      source.setStatus('Resolving texture…')
      // Subscribe before any async resolution so source/texture edits during a
      // remount are queued instead of being lost while runtime.value is null.
      source.bindTexturePath(null)
      // A draft may change while decoding. Only acknowledge the revision
      // actually read, leaving later queued edits eligible for replay.
      const sourceText = source.currentSourceText()
      const sourceRevision = context.revision?.()
      const [assets, three, controlsModule, document] = await Promise.all([
        resolveParticleAssets(context, props.path),
        import('~/workbench/preview/scenePrimitives'),
        import('@salplabs/model-viewer/orbit'),
        source.readParticleDocument(context)
      ])
      if (!runtimeSession.isCurrent(generation)) return
      source.bindTexturePath(assets.texturePath)
      if (!reuseViewport) {
        const size = viewport.canvasSize()
        const renderer = await openParticleViewport(canvas, () => {
          if (viewport.current?.renderer !== renderer) return
          disposeRuntime()
          setError('Particle preview device lost.')
        })
        if (!runtimeSession.isCurrent(generation)) {
          renderer.dispose()
          return
        }
        viewport.attach(renderer, canvas, three, controlsModule, size)
      }
      const view = viewport.current
      if (!view) throw new Error('Viewport is not ready.')

      const stageRun = createParticleStageRun(previewSettings(), props.entity?.locator() ?? null)
      const parsed = parseParticleDocument(document)
      playback.setPreviewDuration(inferParticleDuration(parsed))
      const activeRuntime = new ParticleRuntime({
        ...stageRun.runtime,
        maxSubSteps: 8,
        assets: {
          resolveParticle: (reference, sourcePath) =>
            resolveParticleDocument({ ...context, ...context.entities }, reference, sourcePath),
          resolveTexture: (reference, sourcePath) =>
            source.resolveTexture(context, reference, sourcePath)
        }
      })
      loadingRuntime = activeRuntime
      const instance = await activeRuntime.loadEffect(
        document,
        stageRun.instance(parsed, view.attachmentGroup)
      )
      if (!runtimeSession.isCurrent(generation)) {
        activeRuntime.dispose()
        return
      }
      // The preview resolver is authoritative even while the language index is
      // still warming. Keep asset subscriptions and editor actions attached to
      // the PNG that was actually decoded rather than optional cache metadata.
      const linkedTexturePath = instance.textureStatus.resolvedPath ?? assets.texturePath
      source.bindTexturePath(linkedTexturePath)
      source.applied(sourceText, sourceRevision)
      loadingRuntime = undefined
      if (!runtimeSession.attach(activeRuntime, generation)) return
      viewport.syncEmitterGizmo()
      const playbackToRestore = playback.pending ?? restorePlayback
      if (playbackToRestore) {
        await activeRuntime.seek(playbackToRestore.time)
        if (!runtimeSession.isCurrent(generation) || runtimeSession.snapshot() !== activeRuntime)
          return
        if (!playbackToRestore.playing) activeRuntime.pause()
        playback.restored(playbackToRestore)
      }
      if (!playback.playing()) activeRuntime.pause()
      for (const change of source.takeChanges()) {
        if (!runtimeSession.isCurrent(generation) || runtimeSession.snapshot() !== activeRuntime) {
          activeRuntime.dispose()
          return
        }
        await source.onAssetChange(change)
      }
      if (!runtimeSession.isCurrent(generation) || runtimeSession.snapshot() !== activeRuntime) {
        activeRuntime.dispose()
        return
      }

      let disposed = false
      let published = -Infinity
      const frames = frameLoop((seconds, now, immediate) => {
        if (
          disposed ||
          props.isPanelShown?.() === false ||
          !runtimeSession.isCurrent(generation) ||
          runtimeSession.snapshot() !== activeRuntime ||
          viewport.current !== view
        )
          return false
        const gliding = view.controls.step(seconds)
        const q = view.controls.object.quaternion
        const previous = viewport.cameraQuaternion()
        if (
          Math.abs(q.x - previous[0]) > 0.00001 ||
          Math.abs(q.y - previous[1]) > 0.00001 ||
          Math.abs(q.z - previous[2]) > 0.00001 ||
          Math.abs(q.w - previous[3]) > 0.00001
        )
          viewport.setCameraQuaternion([q.x, q.y, q.z, q.w])
        const runtime = activeRuntime
        const hasStepped = runtime.advance(
          seconds * previewSettings().playbackSpeed,
          view.controls.object
        )
        const effect = runtime.effects.values().next().value
        if (effect && playback.playing()) {
          // A one-shot effect starts over once its last particle is gone.
          const over =
            effect.finished ||
            (props.replayAt != null && effect.elapsedTimeSeconds >= props.replayAt)
          const repeats = previewSettings().loop && effect.definition.lifetimeMode !== 'looping'
          // What it started plays on; only a looping part would never end.
          let waiting = false
          if (over && !effect.activeParticleCount)
            for (const other of runtime.effects) {
              if (other.activeParticleCount && other.definition.lifetimeMode !== 'looping') {
                waiting = true
                break
              }
            }
          if (over && repeats && !effect.activeParticleCount && !waiting)
            void playback.replayPlayback()
          else if (effect.finished && !waiting) playback.setPlaying(false)
        }
        const moving = gliding || playback.playing()
        // Particles move 60 times a second. A faster screen keeps the picture in between.
        if (hasStepped || gliding || immediate || !moving || viewport.requested) {
          viewport.follow(view.scene, effect?.elapsedTimeSeconds ?? 0)
          view.renderer.render(view.scene, view.controls.object, runtime)
        }
        // The readouts are text, which costs more to show than the frame and cannot be read faster.
        if (!moving || now - published >= 100) {
          published = now
          publishFrame(runtime)
        }
        return moving
      })
      const originalDispose = activeRuntime.dispose.bind(activeRuntime)
      activeRuntime.dispose = () => {
        disposed = true
        originalDispose()
      }
      viewport.startFrames(frames)
      setLoading(false)
      source.showTextureStatus(instance.textureStatus, linkedTexturePath)
      publishFrame(activeRuntime)
      viewport.requestFrame()
    } catch (err) {
      loadingRuntime?.dispose()
      if (!runtimeSession.isCurrent(generation)) return
      disposeRuntime()
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
      source.setStatus(null)
    }
  }

  return { mountPreview, loading, disposeRuntime }
}
