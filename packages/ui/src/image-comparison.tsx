import { Show } from 'solid-js'
import { Slider, SliderControl, SliderThumb, SliderTrack } from '@ui-sdk/solid/slider'
import { Icon } from './primitives'
import { classes } from './classes'

export type ImageComparisonProps = {
  before?: string | null
  after?: string | null
  position: number
  onPositionChange(value: number): void
  onImageLoad?(side: 'before' | 'after', image: HTMLImageElement): void
  class?: string
}
export type ComparisonSliderProps = {
  label: string
  /** Share of the width that shows the first side, 0 to 100. */
  position: number
  onPositionChange(value: number): void
  /** `handle` leaves the stage to what's below, like a 3D view that turns when dragged. */
  grab?: 'anywhere' | 'handle'
}
/** The divider of a wipe between two layers. It fills its positioned parent, which clips the layers. */
export function ComparisonSlider(props: ComparisonSliderProps) {
  const handle = () => props.grab === 'handle'
  return (
    <Slider
      class={classes('absolute inset-0 z-10', handle() && 'pointer-events-none')}
      value={props.position}
      min={0}
      max={100}
      step={1}
      largeStep={10}
      format={value => `${Math.round(100 - value)}% after`}
      onValueChange={value => props.onPositionChange(value as number)}
    >
      <SliderControl
        class={classes(
          'absolute inset-0 touch-none select-none',
          handle() ? 'pointer-events-none' : 'cursor-ew-resize'
        )}
      >
        <SliderTrack class="absolute! inset-0">
          <SliderThumb
            aria-label={props.label}
            class="pointer-events-auto absolute inset-y-0 top-0! w-8 cursor-ew-resize outline-none [translate:none]! has-[:focus-visible]:[&>span:last-child]:shadow-[var(--salp-shadow-raised)]"
          >
            <span class="absolute inset-y-0 left-1/2 w-px bg-[var(--salp-text-highlighted)] shadow-sm" />
            <span class="absolute left-1/2 top-1/2 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--salp-surface-elevated)] text-[var(--salp-text)] shadow-md">
              <Icon name="chevrons-left-right" size="sm" />
            </span>
          </SliderThumb>
        </SliderTrack>
      </SliderControl>
    </Slider>
  )
}
/** Controlled image wipe on ui-sdk's slider: drag or press anywhere on the stage, or use the keys. */
export function ImageComparison(props: ImageComparisonProps) {
  const position = () => Math.max(0, Math.min(100, props.position))
  const image = (side: 'before' | 'after', src: () => string) => (
    <img
      src={src()}
      alt={`Texture ${side} change`}
      draggable={false}
      class="absolute inset-0 size-full select-none object-contain p-4 [image-rendering:pixelated]"
      onLoad={event => props.onImageLoad?.(side, event.currentTarget)}
    />
  )
  // Each side is clipped to its own half so transparent pixels show the checkerboard, never the other image.
  const clip = (side: 'before' | 'after') =>
    props.before && props.after
      ? side === 'before'
        ? `inset(0 ${100 - position()}% 0 0)`
        : `inset(0 0 0 ${position()}%)`
      : undefined
  return (
    <div
      aria-label="Image comparison"
      class={`relative min-h-72 min-w-0 flex-1 select-none overflow-hidden rounded-lg bg-[var(--salp-surface)] [background-image:conic-gradient(color-mix(in_oklab,var(--salp-text)_16%,transparent)_25%,transparent_0_50%,color-mix(in_oklab,var(--salp-text)_16%,transparent)_0_75%,transparent_0)] [background-size:16px_16px] ${props.class ?? ''}`}
    >
      <Show when={props.before}>
        {src => (
          <div class="absolute inset-0" style={{ 'clip-path': clip('before') }}>
            {image('before', src)}
          </div>
        )}
      </Show>
      <Show when={props.after}>
        {src => (
          <div class="absolute inset-0" style={{ 'clip-path': clip('after') }}>
            {image('after', src)}
          </div>
        )}
      </Show>
      <Show when={props.before && props.after}>
        <ComparisonSlider
          label="Texture comparison position"
          position={position()}
          onPositionChange={props.onPositionChange}
        />
      </Show>
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-x-3 top-3 flex justify-between text-xs"
      >
        <span class="rounded bg-[var(--salp-surface)]/90 px-2 py-1">
          {props.before ? 'Before' : 'Added'}
        </span>
        <span class="rounded bg-[var(--salp-surface)]/90 px-2 py-1">
          {props.after ? 'After' : 'Deleted'}
        </span>
      </div>
    </div>
  )
}
