import { createEffect, createSignal, onCleanup, For, Show, untrack } from 'solid-js'
import {
  Button,
  Checkbox,
  Input,
  InspectorSection,
  NumberField,
  Popover,
  Select,
  ToolbarButton,
  ToolbarToggleButton,
  TransportControls,
  Slider,
  classes
} from '@salplabs/ui'
import {
  BLEND_MODES,
  compositeFrame,
  compositeLayers,
  type BlendMode,
  type Layer
} from '@salplabs/editor-texture/sprite'
import type { TextureStudio } from '../../studio/createTextureStudio'

/** Layers, top first, with visibility, lock, opacity and blend mode. */
export function LayersPanel(props: { studio: TextureStudio }) {
  const studio = untrack(() => props.studio)
  const active = () => studio.activeLayer()
  const below = () => {
    const layers = studio.layers()
    const index = layers.findIndex(layer => layer.id === studio.layerId())
    return index < 0 ? undefined : layers[index + 1]
  }
  // The slider previews on the canvas and records one undo step on release.
  const [opacityDraft, setOpacityDraft] = createSignal<number | null>(null)
  const update = (
    layer: Layer,
    patch: Parameters<TextureStudio['commands']['edit']>[0] & { kind: 'updateLayer' }
  ) => studio.commands.edit(patch, `Layer ${layer.name}`)
  return (
    <InspectorSection
      density="dense"
      label="Layers"
      class="flex-1 border-b-0"
      actions={
        <>
          <ToolbarButton
            size="xs"
            variant="ghost"
            icon="plus"
            label="New layer"
            onClick={() => studio.commands.addLayer()}
          />
          <ToolbarButton
            size="xs"
            variant="ghost"
            icon="copy"
            label="Duplicate layer"
            tooltip="Duplicate"
            onClick={() =>
              studio.commands.edit(
                { kind: 'duplicateLayer', layerId: studio.layerId() },
                'Duplicate layer'
              )
            }
          />
          <ToolbarButton
            size="xs"
            variant="ghost"
            icon="merge"
            label={
              below()?.opacity === 0
                ? 'Merge down unavailable because the layer below has zero opacity'
                : 'Merge down'
            }
            disabled={!below() || below()?.opacity === 0}
            onClick={() =>
              studio.commands.edit({ kind: 'mergeDown', layerId: studio.layerId() }, 'Merge down')
            }
          />
          <ToolbarButton
            size="xs"
            variant="ghost"
            icon="trash-2"
            label="Delete layer"
            tooltip="Delete"
            disabled={studio.layers().length < 2}
            onClick={() =>
              studio.commands.edit(
                { kind: 'removeLayer', layerId: studio.layerId() },
                'Delete layer'
              )
            }
          />
        </>
      }
    >
      <ul class="flex flex-col gap-px" role="listbox" aria-label="Layers">
        <For each={studio.layers()}>
          {layer => (
            <li
              role="option"
              aria-selected={layer.id === studio.layerId() ? 'true' : 'false'}
              class={classes(
                'group flex h-8 cursor-default items-center gap-1 rounded-md pr-1 pl-1 text-xs',
                layer.id === studio.layerId()
                  ? 'bg-[color-mix(in_srgb,var(--salp-accent)_16%,transparent)] text-[var(--salp-text)]'
                  : 'text-[var(--salp-text-muted)] hover:bg-[var(--salp-surface-hover)]'
              )}
              onPointerDown={() => studio.commands.selectLayer(layer.id)}
            >
              <ToolbarToggleButton
                size="xs"
                icon={layer.visible ? 'eye' : 'eye-off'}
                label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                tooltip={layer.visible ? 'Hide' : 'Show'}
                pressed={layer.visible}
                onPressedChange={visible =>
                  update(layer, { kind: 'updateLayer', layerId: layer.id, props: { visible } })
                }
              />
              <ToolbarToggleButton
                size="xs"
                icon={layer.locked ? 'lock' : 'lock-open'}
                label={layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`}
                tooltip={layer.locked ? 'Unlock' : 'Lock'}
                pressed={layer.locked}
                onPressedChange={locked =>
                  update(layer, { kind: 'updateLayer', layerId: layer.id, props: { locked } })
                }
              />
              <LayerThumb studio={studio} layer={layer} frameId={studio.frameId()} />
              <span class="min-w-0 flex-1 truncate">{layer.name}</span>
              <Show when={layer.kind === 'reference'}>
                <span class="rounded bg-[var(--salp-surface-elevated)] px-1 text-3xs">ref</span>
              </Show>
              <Show when={layer.opacity < 255}>
                <span class="font-mono text-3xs tabular-nums opacity-70">{`${Math.round((layer.opacity / 255) * 100)}%`}</span>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={active()}>
        {layer => (
          <div class="flex flex-col gap-2 pt-1">
            <Slider
              label="Opacity"
              showValue
              value={opacityDraft() ?? Math.round((layer().opacity / 255) * 100)}
              min={0}
              max={100}
              size="xs"
              formatValue={value => `${Math.round(value)}%`}
              onValueChange={value => {
                setOpacityDraft(value)
                studio.commands.previewLayer(layer().id, {
                  opacity: Math.round((value / 100) * 255)
                })
              }}
              onValueCommit={value => {
                setOpacityDraft(null)
                studio.commands.commitLayer(
                  layer().id,
                  { opacity: Math.round((value / 100) * 255) },
                  `Layer ${layer().name}`
                )
              }}
            />
            <div class="grid grid-cols-2 gap-2">
              <Select
                label="Blend"
                value={layer().blend}
                options={BLEND_MODES.map(mode => ({
                  value: mode,
                  label: mode[0]!.toUpperCase() + mode.slice(1)
                }))}
                size="xs"
                onValueChange={value => {
                  if (value)
                    update(layer(), {
                      kind: 'updateLayer',
                      layerId: layer().id,
                      props: { blend: value as BlendMode }
                    })
                }}
              />
              <Select
                label="Kind"
                value={layer().kind}
                options={[
                  { value: 'pixel', label: 'Pixels' },
                  { value: 'reference', label: 'Reference' }
                ]}
                size="xs"
                onValueChange={value => {
                  if (value === 'pixel' || value === 'reference')
                    update(layer(), {
                      kind: 'updateLayer',
                      layerId: layer().id,
                      props: { kind: value }
                    })
                }}
              />
            </div>
          </div>
        )}
      </Show>
    </InspectorSection>
  )
}

type ThumbProps = { studio: TextureStudio; layer?: Layer; frameId: string }

function useThumbnail(props: ThumbProps) {
  let canvas!: HTMLCanvasElement
  const damage = untrack(() => props.studio).views.open(true)
  onCleanup(damage.dispose)
  createEffect(
    () => [props.studio.sprite(), props.layer, props.frameId] as const,
    ([sprite, layer, frameId]) => {
      if (!sprite || !canvas) return
      const dirty = damage.take(frameId, layer)
      if (dirty === null) return
      if (canvas.width !== sprite.width) canvas.width = sprite.width
      if (canvas.height !== sprite.height) canvas.height = sprite.height
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const rect = dirty ?? { x: 0, y: 0, width: sprite.width, height: sprite.height }
      const pixels = layer
        ? compositeLayers(sprite, frameId, [layer], rect)
        : compositeFrame(sprite, frameId, { rect })
      ctx.putImageData(
        new ImageData(
          new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength),
          rect.width,
          rect.height
        ),
        rect.x,
        rect.y
      )
    }
  )
  return (element: HTMLCanvasElement) => {
    canvas = element
  }
}

function LayerThumb(props: ThumbProps) {
  const attach = useThumbnail(props)
  return (
    <canvas
      ref={attach}
      aria-hidden="true"
      class="size-6 shrink-0 rounded-sm border border-[var(--salp-border)] [image-rendering:pixelated] [background:repeating-conic-gradient(#999_0%_25%,#ccc_0%_50%)_0_0/6px_6px]"
    />
  )
}

/** Frames as thumbnails with playback, under the canvas. */
/** Playback for the Frames panel header. */
export function FrameTransport(props: { studio: TextureStudio; openPath(path: string): void }) {
  const studio = untrack(() => props.studio)
  const index = () => studio.frames().findIndex(frame => frame.id === studio.frameId())
  const ticks = () => studio.flipbook()?.entry.ticks_per_frame
  return (
    <div class="flex items-center gap-2">
      <FlipbookSettings studio={studio} openPath={path => props.openPath(path)} />
      <span class="font-mono text-3xs tabular-nums text-[var(--salp-text-muted)]">
        {`${index() + 1}/${studio.frames().length}`}
        {ticks() ? ` · ${ticks()} ticks` : ''}
      </span>
      <TransportControls
        playing={studio.playing()}
        onTogglePlay={() => studio.commands.play(!studio.playing())}
        onPrevious={() => studio.commands.stepFrame(-1)}
        onNext={() => studio.commands.stepFrame(1)}
        subject="flipbook"
        marker="frame"
      />
    </div>
  )
}

/** The Frames panel: one thumbnail per flipbook frame and frame actions. */
/**
 * The flipbook entry in `flipbook_textures.json`: timing, smoothing, playback
 * order and atlas fields. Frames themselves are edited on the timeline.
 */
function FlipbookSettings(props: { studio: TextureStudio; openPath(path: string): void }) {
  const studio = untrack(() => props.studio)
  const [open, setOpen] = createSignal(false)
  const entry = () => studio.flipbook()?.entry
  const registered = () => !!studio.flipbook() && !studio.flipbook()!.heuristic
  const order = () => {
    const frames = entry()?.frames
    return Array.isArray(frames) ? frames.join(', ') : ''
  }
  // The field shows what was typed until it loses focus; the entry's normalized
  // order would otherwise drop a trailing comma or space mid-typing.
  const [orderDraft, setOrderDraft] = createSignal<string | null>(null)
  const setOrder = (text: string) => {
    setOrderDraft(text)
    const frames = text
      .split(/[,\s]+/)
      .map(value => Number.parseInt(value, 10))
      .filter(value => Number.isFinite(value) && value >= 0)
    studio.commands.editFlipbook({ frames: frames.length ? frames : undefined })
  }
  return (
    <Popover
      open={open()}
      onOpenChange={next => {
        setOpen(next)
        // Closing can unmount the field without a blur; the entry's order shows next time.
        if (!next) setOrderDraft(null)
      }}
      placement="top-end"
      ariaLabel="Flipbook settings"
      title="Flipbook"
      description={
        registered()
          ? entry()?.flipbook_texture
          : 'Not in flipbook_textures.json yet, so it does not animate in game.'
      }
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          size="xs"
          variant="ghost"
          icon="settings-2"
          label="Flipbook settings"
          tooltip="Flipbook"
        />
      )}
    >
      <Show
        when={registered()}
        fallback={
          <Button
            label="Register flipbook"
            icon="plus"
            size="xs"
            onClick={() => studio.commands.registerFlipbook()}
          />
        }
      >
        <div class="flex w-64 flex-col gap-2">
          <For each={studio.flipbook()?.warnings ?? []}>
            {warning => <p class="text-3xs text-[var(--salp-warning)]">{warning.message}</p>}
          </For>
          <NumberField
            label="Ticks per frame"
            value={entry()?.ticks_per_frame ?? 10}
            min={1}
            size="xs"
            onValueChange={value =>
              studio.commands.editFlipbook({ ticks_per_frame: Math.max(1, value || 10) })
            }
          />
          <Checkbox
            label="Smooth transitions"
            checked={entry()?.blend_frames ?? true}
            onCheckedChange={value => studio.commands.editFlipbook({ blend_frames: value })}
          />
          <Input
            label="Playback order"
            description="Frame numbers from 0; empty plays every frame in order."
            placeholder="0, 1, 2, 1"
            value={orderDraft() ?? order()}
            size="xs"
            onValueChange={setOrder}
            inputProps={{ onBlur: () => setOrderDraft(null) }}
          />
          <Input
            label="Atlas tile"
            value={entry()?.atlas_tile ?? ''}
            size="xs"
            onValueChange={value =>
              studio.commands.editFlipbook({ atlas_tile: value || undefined })
            }
          />
          <div class="grid grid-cols-3 gap-2">
            <NumberField
              label="Replicate"
              value={entry()?.replicate ?? 1}
              min={1}
              size="xs"
              onValueChange={value =>
                studio.commands.editFlipbook({ replicate: Math.max(1, value || 1) })
              }
            />
            <NumberField
              label="Atlas index"
              value={entry()?.atlas_index ?? null}
              min={0}
              size="xs"
              onValueChange={value =>
                studio.commands.editFlipbook({ atlas_index: value ?? undefined })
              }
            />
            <NumberField
              label="Variant"
              value={entry()?.atlas_tile_variant ?? null}
              min={0}
              size="xs"
              onValueChange={value =>
                studio.commands.editFlipbook({ atlas_tile_variant: value ?? undefined })
              }
            />
          </div>
          <Button
            label="Open flipbook_textures.json"
            icon="file-json"
            variant="ghost"
            size="xs"
            onClick={() => {
              const path = studio.flipbook()?.jsonPath
              if (path) props.openPath(path)
            }}
          />
        </div>
      </Show>
    </Popover>
  )
}

export function FrameTimeline(props: { studio: TextureStudio }) {
  const studio = untrack(() => props.studio)
  return (
    <section aria-label="Frames" class="flex min-h-0 flex-1 items-stretch gap-3 px-3">
      <ol
        class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-2"
        aria-label="Frame list"
      >
        <For each={studio.frames()}>
          {(frame, at) => (
            <li>
              <button
                type="button"
                aria-label={`Frame ${at() + 1}`}
                aria-current={frame.id === studio.frameId() ? 'true' : undefined}
                class={classes(
                  'relative grid size-12 place-items-center rounded-md border p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-[var(--salp-focus-outline)]',
                  frame.id === studio.frameId()
                    ? 'border-[var(--salp-accent)] bg-[color-mix(in_srgb,var(--salp-accent)_12%,transparent)]'
                    : 'border-[var(--salp-border)] hover:border-[var(--salp-text-muted)]'
                )}
                onClick={() => studio.commands.selectFrame(frame.id)}
              >
                <FrameThumb studio={studio} frameId={frame.id} />
                <span class="absolute right-0.5 bottom-0 font-mono text-[9px] text-[var(--salp-text-muted)]">
                  {at() + 1}
                </span>
              </button>
            </li>
          )}
        </For>
      </ol>
      <div class="flex items-center gap-px">
        <ToolbarButton
          size="xs"
          variant="ghost"
          icon="plus"
          label="New empty frame"
          tooltip="New frame"
          onClick={() => studio.commands.addFrame('empty')}
        />
        <ToolbarButton
          size="xs"
          variant="ghost"
          icon="copy"
          label="Duplicate frame"
          tooltip="Duplicate"
          onClick={() => studio.commands.addFrame('copy')}
        />
        <ToolbarButton
          size="xs"
          variant="ghost"
          icon="link"
          label="Linked frame"
          tooltip="Link frame"
          onClick={() => studio.commands.addFrame('linked')}
        />
        <ToolbarButton
          size="xs"
          variant="ghost"
          icon="trash-2"
          label="Delete frame"
          tooltip="Delete"
          disabled={studio.frames().length < 2}
          onClick={() =>
            studio.commands.edit({ kind: 'removeFrame', frameId: studio.frameId() }, 'Delete frame')
          }
        />
      </div>
    </section>
  )
}

function FrameThumb(props: ThumbProps) {
  const attach = useThumbnail(props)
  return (
    <canvas
      ref={attach}
      aria-hidden="true"
      class="block max-h-full max-w-full [image-rendering:pixelated] [background:repeating-conic-gradient(#999_0%_25%,#ccc_0%_50%)_0_0/6px_6px]"
      style={{ width: '40px', height: '40px', 'object-fit': 'contain' }}
    />
  )
}
