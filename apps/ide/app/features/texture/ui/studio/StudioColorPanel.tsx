import { createEffect, createSignal, For, Show, untrack } from 'solid-js'
import {
  mergeOverlayTriggerProps,
  Tooltip,
  TooltipArea,
  Alert,
  Button,
  Input,
  InspectorSection,
  Popover,
  Select,
  ToolbarButton,
  SortableItem,
  SortableList,
  classes
} from '@salplabs/ui'
import { packedToHex, packHex } from '@salplabs/editor-texture/sprite'
import type { TextureStudio } from '../../studio/createTextureStudio'
import { movedIndex, cssColor } from '../../studio/studioPalettes'
import { TextureColorPicker } from '../TextureColorPicker'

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
      <InspectorSection density="dense" label="Color">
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
      </InspectorSection>
      <InspectorSection
        density="dense"
        label={`Palette · ${studio.palette().length}`}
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
      </InspectorSection>
    </>
  )
}
