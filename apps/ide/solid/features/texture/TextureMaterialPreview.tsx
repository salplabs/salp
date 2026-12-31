import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
  untrack,
  useContext
} from 'solid-js'
import { Alert, ToolbarButton, Slider, ViewShown } from '@salplabs/ui'
import { advanceFlipbookPlayback, flipbookIntervalMs } from '@salplabs/editor-texture'
import {
  createTextureSetRenderer,
  type MaterialOrbit,
  type TextureSetRenderer
} from '../../../app/features/texture/model/textureSetRenderer'
import { textureMaterialPreview } from './materialPreview'
import { copyTextureRecord } from './snapshot'
import type { TextureMaterialSnapshot } from './contracts'

/** The renderer belongs to the mounted material canvas, independently of the resource. */
export function TextureMaterialPreview(props: {
  material: TextureMaterialSnapshot
  /** Where an earlier preview of this material was left. */
  orbit?: MaterialOrbit
  /** Follows the camera in place; read it to keep where it looks from. */
  orbitRef?(orbit: MaterialOrbit): void
}) {
  const material = createMemo(() => copyTextureRecord(props.material))
  const [error, setError] = createSignal<string | null>(null)
  const [light, setLight] = createSignal(1.35)
  const [playing, setPlaying] = createSignal(false)
  let renderer: TextureSetRenderer | undefined
  let host!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let animation: ReturnType<typeof setTimeout> | undefined
  let step = 0
  let time = 0
  let current = untrack(material)
  let currentPlaying = false
  const preview = createMemo(() => {
    const value = material()
    return value ? textureMaterialPreview(value) : null
  })
  const update = () => {
    const model = untrack(preview)
    if (!model || !renderer) return
    renderer.update(model.input)
    if (model.animated) renderer.setFrame(model.sequence[step % model.sequence.length] ?? 0)
  }
  createEffect(material, value => {
    current = value
    update()
    schedule()
  })
  createEffect(light, value => renderer?.setLighting(value))
  const isShown = useContext(ViewShown)
  createEffect(
    () => playing() && isShown(),
    value => {
      currentPlaying = value
      // The time that it stood still, paused or hidden, does not count.
      time = 0
      schedule()
    }
  )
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
      setPlaying(!!untrack(preview)?.animated)
      update()
      schedule()
    }
  )
  // Flipbook time advances at authored tick boundaries. Pointer movement
  // and lighting schedule their own render independently.
  function schedule() {
    clearTimeout(animation)
    if (!renderer || !currentPlaying) return
    const model = untrack(preview)
    if (!model?.animated || model.sequence.length < 2) return
    const now = performance.now()
    if (!time) time = now
    animation = setTimeout(tick, Math.max(1, time + flipbookIntervalMs(model.ticks) - now))
  }
  function tick() {
    const model = untrack(preview)
    if (!renderer || !currentPlaying || !model?.animated) return
    const now = performance.now()
    const playback = advanceFlipbookPlayback(step, now - time, model.sequence.length, model.ticks)
    if (playback.advanced) {
      step = playback.step
      time = now - playback.remainingMs
      renderer.setFrame(model.sequence[step] ?? 0)
    }
    schedule()
  }
  onSettled(() => {
    if (!current) return
    try {
      renderer = createTextureSetRenderer(canvas, {
        maxSegments: 96,
        maxPixelRatio: 2,
        boxThickness: 0.04,
        lightIntensity: untrack(light),
        onError: cause => setError(cause instanceof Error ? cause.message : String(cause)),
        heightmapEnabled: untrack(preview)?.heightmap,
        orbit: untrack(() => props.orbit)
      })
      untrack(() => props.orbitRef)?.(renderer.orbit)
      update()
      const observer = new ResizeObserver(() => renderer?.resize())
      observer.observe(host)
      schedule()
      return () => {
        clearTimeout(animation)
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
