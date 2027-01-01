import { createEffect, createSignal, onCleanup, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  mergeOverlayTriggerProps,
  Tooltip,
  TooltipArea,
  Alert,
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
  SortableItem,
  SortableList,
  classes
} from '@salplabs/ui'
import {
  BLEND_MODES,
  compositeFrame,
  compositeLayers,
  packedToHex,
  packHex,
  type BlendMode,
  type Layer
} from '@salplabs/editor-texture/sprite'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'
import { movedIndex } from '../../../../app/features/texture/studio/studioPalettes'
import { TextureColorPicker } from '../TextureColorPicker'
import { cssColor } from './StudioCanvas'

function Section(props: {
  title: string
  actions?: JSX.Element
  children: JSX.Element
  class?: string
}) {
  return (
    <InspectorSection
      label={props.title}
      actions={props.actions}
      density="dense"
      class={props.class}
    >
      {props.children}
    </InspectorSection>
  )
}

const TEXTURE_COLORS = 'texture-colors'
const opacityByte = (percent: number) =>
  Math.round((Math.max(0, Math.min(100, percent)) / 100) * 255)

/** A toolbar button that asks for a palette name. */
function PaletteNamePopover(props: {
  icon: string
  label: string
  tooltip: string
  title: string
  submitLabel: string
  initial: string
  disabled?: boolean
  submit(name: string): Promise<boolean>
}) {
  const [open, setOpen] = createSignal(false)
  const [name, setName] = createSignal('')
  const save = async () => {
    if (!name().trim()) return
    if (await props.submit(name().trim())) setOpen(false)
  }
  return (
    <Popover
      open={open()}
      onOpenChange={next => {
        if (next) setName(props.initial)
        setOpen(next)
      }}
      placement="bottom-end"
      ariaLabel={props.title}
      title={props.title}
      description="Saved palettes are shared by every texture in the project."
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          size="xs"
          variant="ghost"
          icon={props.icon}
          label={props.label}
          tooltip={props.tooltip}
          disabled={props.disabled}
        />
      )}
    >
      <form
        class="flex flex-col gap-2"
        onSubmit={event => {
          event.preventDefault()
          void save()
        }}
      >
        <Input label="Name" value={name()} size="xs" onValueChange={setName} />
        <Button
          type="submit"
          label={props.submitLabel}
          size="xs"
          disabled={!name().trim()}
          class="self-end"
        />
      </form>
    </Popover>
  )
}

/**
 * The palette as a grid that reorders by drag (or Space and the arrows). Click
 * picks the primary color, right click the secondary, Alt+click removes, and
 * double click (or F2) edits that swatch in place.
 */
function PaletteSwatches(props: { studio: TextureStudio }) {
  const studio = untrack(() => props.studio)
  const [editing, setEditing] = createSignal<number | null>(null)
  // Alt+click removes the swatch, so that press must not also pick its color.
  let removing = false
  const keys = () => studio.palette().map((_, index) => String(index))
  const selected = () => {
    // Swatches set as the primary are fitted to the shown TGA layer.
    const primary = studio.primary()
    const index = studio.palette().findIndex(color => studio.tgaView.fit(color) === primary)
    return index < 0 ? null : String(index)
  }
  const editedColor = () => {
    const index = editing()
    return index === null ? undefined : studio.palette()[index]
  }
  // The edited swatch can disappear (removed, palette switched); stop editing then.
  createEffect(editedColor, color => {
    if (color === undefined && untrack(editing) !== null) setEditing(null)
  })
  const finish = () => {
    setEditing(null)
    void studio.palettes.flush()
  }
  const setSwatch = (hex: string, alpha: number) => {
    const index = untrack(editing)
    const packed = packHex(hex.slice(0, 7))
    if (index === null || packed === null) return
    studio.commands.updateSwatch(index, ((packed & 0xffffff) | (alpha << 24)) >>> 0)
  }
  return (
    <>
      <SortableList
        class="grid grid-cols-[repeat(auto-fill,minmax(18px,1fr))] gap-[3px]"
        ariaLabel="Palette"
        orientation="grid"
        value={keys()}
        selected={selected()}
        onSelectedChange={key => {
          const color = studio.palette()[Number(key)]
          if (!removing && color !== undefined) studio.commands.setColor('primary', color)
        }}
        onValueChange={(_, { from, to }) => {
          const moved = studio.commands.moveSwatch(from, to)
          if (moved === false) return false
          // The palette shows the new order right away; the edited swatch follows it.
          const index = untrack(editing)
          if (index !== null) setEditing(movedIndex(index, from, to))
          // A reorder the palette file refused puts the swatches back.
          if (moved !== true)
            void moved.then(taken => {
              const current = untrack(editing)
              if (!taken && current !== null) setEditing(movedIndex(current, to, from))
            })
          return true
        }}
        itemLabel={key => {
          const color = studio.palette()[Number(key)]
          return color === undefined ? undefined : packedToHex(color)
        }}
      >
        {key => {
          const color = () => studio.palette()[Number(key)] ?? 0
          return (
            <Tooltip
              type="description"
              content={packedToHex(color())}
              trigger={attributes => (
                <SortableItem
                  {...(mergeOverlayTriggerProps(attributes, {
                    onPointerDown: (event: PointerEvent) => {
                      removing = event.altKey
                    },
                    onClick: (event: MouseEvent) => {
                      if (!event.altKey) return
                      removing = false
                      if (untrack(editing) !== null) finish()
                      studio.commands.removeSwatch(Number(key))
                    }
                  }) as object)}
                  value={key}
                  aria-label={`Swatch ${packedToHex(color())}`}
                  class={classes(
                    'relative aspect-square cursor-pointer touch-none rounded-[3px] shadow-[inset_0_0_0_1px_rgb(0_0_0/0.18)] outline-none select-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-[var(--salp-focus-outline)] data-[dragging]:cursor-grabbing data-[dragging]:[transform:translate(var(--drag-x,0),var(--drag-y,0))] data-[grabbed]:z-20 data-[grabbed]:shadow-[0_0_0_2px_var(--salp-info)] data-[selected]:z-10 data-[selected]:shadow-[inset_0_0_0_2px_var(--salp-surface),inset_0_0_0_3px_var(--salp-text)]',
                    editing() === Number(key) && 'ring-2 ring-[var(--salp-accent)]'
                  )}
                  style={{ background: cssColor(color()) }}
                  onDblClick={() => setEditing(Number(key))}
                  onKeyDown={(event: KeyboardEvent) => {
                    if (event.key !== 'F2') return
                    event.preventDefault()
                    setEditing(Number(key))
                  }}
                  onContextMenu={(event: MouseEvent) => {
                    event.preventDefault()
                    studio.commands.setColor('secondary', color())
                  }}
                />
              )}
            />
          )
        }}
      </SortableList>
      <Show when={editedColor() !== undefined}>
        <div
          class="flex flex-col gap-2 rounded-md border border-[var(--salp-border)] p-2"
          role="group"
          aria-label="Edit swatch"
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              finish()
            }
          }}
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-2xs font-semibold text-[var(--salp-text-muted)]">
              {`Edit swatch ${(editing() ?? 0) + 1} · ${packedToHex(editedColor() ?? 0).toUpperCase()}`}
            </span>
            <Button label="Done" size="xs" variant="ghost" onClick={finish} />
          </div>
          <TextureColorPicker
            color={packedToHex(editedColor() ?? 0).slice(0, 7)}
            opacity={Math.round((((editedColor() ?? 0) >>> 24) / 255) * 100)}
            min={0}
            max={100}
            disabled={false}
            onColor={value => setSwatch(value, (editedColor() ?? 0) >>> 24)}
            onOpacity={value => setSwatch(packedToHex(editedColor() ?? 0), opacityByte(value))}
          />
        </div>
      </Show>
    </>
  )
}

/** Primary and secondary colors, the picker, recent colors and the palette. */
export function ColorPanel(props: { studio: TextureStudio }) {
  const studio = untrack(() => props.studio)
  const palettes = studio.palettes
  const hex = () => packedToHex(studio.primary()).slice(0, 7)
  /** Opacity in percent, within what the shown TGA layer allows (254 alpha would round to 100). */
  const opacity = () => {
    const { min, max } = studio.tgaView.opacityRange()
    return Math.max(min, Math.min(max, Math.round(((studio.primary() >>> 24) / 255) * 100)))
  }
  /** A new hue keeps the exact alpha (`onColor`), which going through the percent would round. */
  const setColor = (color: string, alpha: number) => {
    const packed = packHex(color.slice(0, 7))
    if (packed === null) return
    studio.commands.setColor('primary', ((packed & 0xffffff) | (alpha << 24)) >>> 0)
  }
  return (
    <>
      <Section title="Color">
        <div class="flex items-center gap-3">
          <div
            class="relative size-11 shrink-0"
            role="group"
            aria-label="Primary and secondary colors"
          >
            <TooltipArea
              class="absolute right-0 bottom-0 size-7 rounded-md border border-[var(--salp-border)] shadow-sm [background:repeating-conic-gradient(#bbb_0%_25%,#eee_0%_50%)_0_0/8px_8px]"
              content="Secondary"
            >
              <span
                class="block size-full rounded-[5px]"
                style={{ background: cssColor(studio.secondary()) }}
              />
            </TooltipArea>
            <TooltipArea
              class="absolute top-0 left-0 size-7 rounded-md border-2 border-[var(--salp-surface)] shadow-[0_0_0_1px_var(--salp-border)] [background:repeating-conic-gradient(#bbb_0%_25%,#eee_0%_50%)_0_0/8px_8px]"
              content="Primary"
            >
              <span
                class="block size-full rounded-[4px]"
                style={{ background: cssColor(studio.primary()) }}
              />
            </TooltipArea>
          </div>
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="font-mono text-xs text-[var(--salp-text)]">
              {packedToHex(studio.primary()).toUpperCase()}
            </span>
            <span class="font-mono text-3xs text-[var(--salp-text-muted)]">
              {packedToHex(studio.secondary()).toUpperCase()}
            </span>
          </div>
          <ToolbarButton
            size="xs"
            variant="ghost"
            icon="arrow-left-right"
            label="Swap colors"
            tooltip="Swap"
            onClick={() => studio.commands.swapColors()}
          />
        </div>
        <TextureColorPicker
          color={hex()}
          opacity={opacity()}
          min={studio.tgaView.opacityRange().min}
          max={studio.tgaView.opacityRange().max}
          disabled={studio.tgaView.opacityRange().min === studio.tgaView.opacityRange().max}
          onColor={value => setColor(value, studio.primary() >>> 24)}
          onOpacity={value => setColor(hex(), opacityByte(value))}
        />
      </Section>
      <Section
        title={`Palette · ${studio.palette().length}`}
        actions={
          <>
            <ToolbarButton
              size="xs"
              variant="ghost"
              icon="plus"
              label="Add color to palette"
              tooltip="Add color"
              loading={palettes.busy()}
              onClick={() => studio.commands.addSwatch(studio.primary())}
            />
            <Show when={palettes.available()}>
              <Show
                when={palettes.active()}
                fallback={
                  <PaletteNamePopover
                    icon="save"
                    label="Save as project palette"
                    tooltip="Save palette"
                    title="Save palette"
                    submitLabel="Save"
                    initial=""
                    disabled={!studio.palette().length}
                    submit={name => palettes.create(name)}
                  />
                }
              >
                {active => (
                  <>
                    <PaletteNamePopover
                      icon="pencil"
                      label="Rename palette"
                      tooltip="Rename"
                      title="Rename palette"
                      submitLabel="Rename"
                      initial={active().name}
                      submit={name => palettes.rename(name)}
                    />
                    <ToolbarButton
                      size="xs"
                      variant="ghost"
                      icon="trash-2"
                      label={`Delete palette ${active().name}`}
                      tooltip="Delete"
                      onClick={() => void palettes.deletePalette()}
                    />
                  </>
                )}
              </Show>
            </Show>
          </>
        }
      >
        <Show when={palettes.available() && palettes.saved().length}>
          <Select
            ariaLabel="Palette shown"
            value={palettes.active()?.id ?? TEXTURE_COLORS}
            options={[
              { value: TEXTURE_COLORS, label: 'Colors in this texture' },
              ...palettes.saved().map(palette => ({ value: palette.id, label: palette.name }))
            ]}
            size="xs"
            onValueChange={value =>
              palettes.pick(value === TEXTURE_COLORS ? null : (value ?? null))
            }
          />
        </Show>
        <Show when={palettes.error()}>
          {message => <Alert tone="warning" description={message()} />}
        </Show>
        <Show when={studio.recentColors().length}>
          <div
            class="flex flex-wrap items-center gap-[3px]"
            role="listbox"
            aria-label="Recent colors"
          >
            <span class="mr-1 text-3xs text-[var(--salp-text-muted)]">Recent</span>
            <For each={studio.recentColors()}>
              {color => (
                <Tooltip
                  type="description"
                  content={packedToHex(color)}
                  trigger={attributes => (
                    <button
                      {...mergeOverlayTriggerProps(attributes, {
                        onClick: () => studio.commands.setColor('primary', color)
                      })}
                      type="button"
                      role="option"
                      aria-selected={
                        studio.tgaView.fit(color) === studio.primary() ? 'true' : 'false'
                      }
                      aria-label={`Recent color ${packedToHex(color)}`}
                      class="size-3.5 rounded-[3px] shadow-[inset_0_0_0_1px_rgb(0_0_0/0.18)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--salp-focus-outline)]"
                      style={{ background: cssColor(color) }}
                      onContextMenu={event => {
                        event.preventDefault()
                        studio.commands.setColor('secondary', color)
                      }}
                    />
                  )}
                />
              )}
            </For>
          </div>
        </Show>
        <PaletteSwatches studio={studio} />
        <Show when={studio.settings().ink === 'shading'}>
          <p class="text-3xs leading-relaxed text-[var(--salp-text-muted)]">
            Shading steps a pixel to the next swatch with the left button and the previous one with
            the right.
          </p>
        </Show>
      </Section>
    </>
  )
}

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
    <Section
      title="Layers"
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
    </Section>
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
