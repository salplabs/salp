import { createEffect, createSignal, For, untrack } from 'solid-js'
import { Button, Dialog, NumberField, Slider, classes } from '@salplabs/ui'
import type { TextureAdjustmentKind } from '@salplabs/editor-texture'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'
import {
  NO_ADJUSTMENTS,
  type ResizeAnchorPoint
} from '../../../../app/features/texture/studio/studioImageCommands'

const ADJUSTMENT_TITLES: Record<TextureAdjustmentKind, string> = {
  hue: 'Hue',
  saturation: 'Saturation',
  brightness: 'Brightness',
  contrast: 'Contrast'
}

const ANCHORS: ResizeAnchorPoint[] = [0, 0.5, 1].flatMap(y =>
  [0, 0.5, 1].map(x => ({ x, y }) as ResizeAnchorPoint)
)

export type StudioDialogsApi = {
  openAdjustment(kind: TextureAdjustmentKind): void
  openResize(): void
}

/** Color filters preview live on the canvas; canvas size keeps pixels where the anchor says. */
export function StudioDialogs(props: { studio: TextureStudio; api(api: StudioDialogsApi): void }) {
  const studio = untrack(() => props.studio)
  const [kind, setKind] = createSignal<TextureAdjustmentKind | null>(null)
  const [value, setValue] = createSignal(0)
  const [resizing, setResizing] = createSignal(false)
  const [width, setWidth] = createSignal(16)
  const [height, setHeight] = createSignal(16)
  const [anchor, setAnchor] = createSignal<ResizeAnchorPoint>({ x: 0.5, y: 0.5 })

  const preview = (next: number) => {
    setValue(next)
    const current = untrack(kind)
    if (current) studio.commands.previewAdjust({ ...NO_ADJUSTMENTS, [current]: next })
  }
  const closeAdjustment = (apply: boolean) => {
    if (apply) studio.commands.applyAdjust()
    else studio.commands.cancelAdjust()
    setKind(null)
  }
  // Undo, redo or an outside change ends the preview; the dialog closes with it.
  createEffect(studio.filtering, open => {
    if (!open && untrack(kind) !== null) setKind(null)
  })

  props.api({
    openAdjustment(next) {
      if (!studio.commands.beginAdjust()) return
      setValue(0)
      setKind(next)
    },
    openResize() {
      const sprite = untrack(studio.sprite)
      if (!sprite) return
      setWidth(sprite.width)
      setHeight(sprite.height)
      setAnchor({ x: 0.5, y: 0.5 })
      setResizing(true)
    }
  })

  return (
    <>
      <Dialog
        open={kind() !== null}
        onOpenChange={open => {
          if (!open) closeAdjustment(false)
        }}
        modal={false}
        closesWithView
        title={kind() ? ADJUSTMENT_TITLES[kind()!] : ''}
        description="Previews on the canvas; applies to the selection or the whole layer."
        size="sm"
        footer={
          <>
            <Button label="Cancel" variant="ghost" onClick={() => closeAdjustment(false)} />
            <Button label="Apply" tone="primary" onClick={() => closeAdjustment(true)} />
          </>
        }
      >
        <div class="flex items-center gap-3">
          <Slider
            ariaLabel={kind() ? ADJUSTMENT_TITLES[kind()!] : 'Adjustment'}
            value={value()}
            min={kind() === 'hue' ? -180 : -100}
            max={kind() === 'hue' ? 180 : 100}
            onValueChange={preview}
            class="flex-1"
          />
          <NumberField
            ariaLabel="Adjustment value"
            size="xs"
            value={value()}
            min={kind() === 'hue' ? -180 : -100}
            max={kind() === 'hue' ? 180 : 100}
            onValueChange={next => preview(next ?? 0)}
            class="w-20"
          />
        </div>
      </Dialog>
      <Dialog
        open={resizing()}
        onOpenChange={setResizing}
        closesWithView
        title="Resize canvas"
        description={
          studio.canResizeCanvas()
            ? 'Crop or pad every layer and frame without resampling pixels.'
            : "An animated texture-set map can't be resized together with the set's other maps."
        }
        size="sm"
        footer={
          <>
            <Button label="Cancel" variant="ghost" onClick={() => setResizing(false)} />
            <Button
              label="Apply"
              tone="primary"
              disabled={!studio.canResizeCanvas() || studio.resizing()}
              onClick={() => {
                studio.commands.resizeCanvas(width(), height(), anchor())
                setResizing(false)
              }}
            />
          </>
        }
      >
        <div class="flex items-end gap-4">
          <div class="grid flex-1 grid-cols-2 gap-2">
            <NumberField
              label="Width"
              ariaLabel="Canvas width"
              min={1}
              max={4096}
              size="sm"
              value={width()}
              onValueChange={next => setWidth(Math.max(1, next ?? 1))}
            />
            <NumberField
              label="Height"
              ariaLabel="Canvas height"
              min={1}
              max={4096}
              size="sm"
              value={height()}
              onValueChange={next => setHeight(Math.max(1, next ?? 1))}
            />
          </div>
          <div role="radiogroup" aria-label="Keep pixels at" class="grid grid-cols-3 gap-0.5">
            <For each={ANCHORS}>
              {point => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={anchor().x === point.x && anchor().y === point.y ? 'true' : 'false'}
                  aria-label={anchorLabel(point)}
                  class={classes(
                    'size-5 rounded-sm border outline-none focus-visible:ring-2 focus-visible:ring-[var(--salp-focus-outline)]',
                    anchor().x === point.x && anchor().y === point.y
                      ? 'border-[var(--salp-accent)] bg-[var(--salp-accent)]'
                      : 'border-[var(--salp-border)] hover:bg-[var(--salp-surface-hover)]'
                  )}
                  onClick={() => setAnchor(point)}
                />
              )}
            </For>
          </div>
        </div>
      </Dialog>
    </>
  )
}

function anchorLabel(point: ResizeAnchorPoint): string {
  const row = point.y === 0 ? 'Top' : point.y === 1 ? 'Bottom' : 'Middle'
  const column = point.x === 0 ? 'left' : point.x === 1 ? 'right' : 'centre'
  return `${row} ${column}`
}
