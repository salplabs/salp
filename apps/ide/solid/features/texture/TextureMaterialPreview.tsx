import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { Alert, ToolbarButton, Slider } from '@salpland/ui'
import { advanceFlipbookPlayback } from '@salpland/editor-texture'
import {
  createTextureSetRenderer,
  type TextureSetRenderer
} from '../../../app/features/texture/model/textureSetRenderer'
import { textureMaterialPreview } from './materialPreview'
import { copyTextureRecord } from './snapshot'
import type { TextureMaterialSnapshot } from './contracts'

/** The renderer belongs to the mounted material canvas, independently of the resource. */
export function TextureMaterialPreview(props: { material: TextureMaterialSnapshot }) {
  const material = createMemo(() => copyTextureRecord(props.material))
  const [error, setError] = createSignal<string | null>(null)
  const [light, setLight] = createSignal(1.35)
  const [playing, setPlaying] = createSignal(false)
  let renderer: TextureSetRenderer | undefined
  let host!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let animation = 0
  let step = 0
  let time = 0
  let current = untrack(material)
  let currentPlaying = false
  const preview = createMemo(() => {
    const value = material()
    return value ? textureMaterialPreview(value) : null
  })
  /** The view is drawn when it changes, and each frame only while its frames play. */
  const requestFrame = () => {
    if (renderer) animation ||= requestAnimationFrame(drawFrame)
  }
  const update = () => {
    if (current) renderer?.update(textureMaterialPreview(current, step).input)
    requestFrame()
  }
  function drawFrame(now: number) {
    animation = 0
    if (current && currentPlaying) {
      const model = textureMaterialPreview(current, step)
      if (model.animated && model.sequence.length > 1) {
        if (!time) time = now
        const playback = advanceFlipbookPlayback(
          step,
          now - time,
          model.sequence.length,
          model.ticks
        )
        if (playback.advanced) {
          step = playback.step % model.sequence.length
          time = now - playback.remainingMs
          update()
        }
        requestFrame()
      }
    }
    // A camera still gliding reports a change, which asks for the next frame.
    renderer?.controls.update()
    renderer?.render()
  }
  createEffect(material, value => {
    current = value
    update()
  })
  createEffect(light, value => {
    renderer?.setLighting(value)
    requestFrame()
  })
  createEffect(playing, value => {
    currentPlaying = value
    time = 0
    requestFrame()
  })
  createEffect(
    () => {
      const value = material()
      const resolved = value?.animation?.resolved
      return resolved
        ? `${value?.animation?.sourcePath}:${resolved.jsonPath}:${resolved.entryIndex}:${resolved.layout.imageWidth}:${resolved.layout.imageHeight}:${resolved.layout.frameSize}:${resolved.layout.playbackSequence.join(',')}:${resolved.entry.ticks_per_frame}`
        : ''
    },
    () => {
      step = 0
      time = 0
      setPlaying(!!current && textureMaterialPreview(current).animated)
      update()
    }
  )
  onSettled(() => {
    if (!current) return
    try {
      renderer = createTextureSetRenderer(canvas, {
        maxSegments: 96,
        maxPixelRatio: 2,
        boxThickness: 0.04,
        lightIntensity: untrack(light),
        heightmapEnabled: textureMaterialPreview(current).heightmap
      })
      renderer.controls.addEventListener('change', requestFrame)
      canvas.addEventListener('webglcontextrestored', requestFrame)
      update()
      const observer = new ResizeObserver(() => {
        // Resizing clears the canvas, so draw before this frame is shown.
        renderer?.resize()
        renderer?.render()
      })
      observer.observe(host)
      return () => {
        cancelAnimationFrame(animation)
        observer.disconnect()
        renderer?.dispose()
        renderer = undefined
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  })
  return (
    <>
      <div class="flex shrink-0 flex-col overflow-hidden rounded border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)]">
        <header class="flex items-center gap-2 border-b border-[var(--salp-border)] px-2 py-1 text-3xs text-[var(--salp-text-muted)]">
          <span class="font-semibold">3D material</span>
          <span class="ms-auto">Orbit to inspect</span>
          <Show when={preview()?.animated}>
            <ToolbarButton
              icon={playing() ? 'pause' : 'play'}
              label={playing() ? 'Pause material animation' : 'Play material animation'}
              tooltip={playing() ? 'Pause' : 'Play'}
              size="xs"
              variant="ghost"
              onClick={() => setPlaying(!playing())}
            />
          </Show>
        </header>
        <div
          ref={element => {
            host = element
          }}
          class="h-64 min-h-48 shrink-0"
        >
          <canvas
            ref={element => {
              canvas = element
            }}
            class="block size-full"
            aria-label="Texture set 3D material preview"
          />
        </div>
        <div class="border-t border-[var(--salp-border)] p-2">
          <Slider
            label="Light"
            ariaLabel="Material preview light intensity"
            value={light()}
            min={0.35}
            max={2.5}
            step={0.05}
            onValueChange={setLight}
          />
        </div>
      </div>
      <Show when={error()}>
        <Alert tone="warning" description={error() ?? ''} />
      </Show>
      <Show when={preview()?.animationError}>
        <Alert
          tone="warning"
          title="Animated material preview unavailable"
          description={preview()?.animationError ?? ''}
        />
      </Show>
      <Show when={preview()?.heightmapError}>
        <Alert
          tone="warning"
          title="Heightmap preview unavailable"
          description={preview()?.heightmapError ?? ''}
        />
      </Show>
    </>
  )
}
