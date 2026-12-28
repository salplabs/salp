import type { JSX } from '@solidjs/web'
import {
  ColorPicker as UiColorPicker,
  ColorPickerArea,
  ColorPickerAreaThumb,
  ColorPickerSlider,
  ColorPickerSliderThumb
} from '@ui-sdk/solid/color-picker'
import { classes } from './classes'

export type ColorPlaneProps = {
  ariaLabel: string
  /** Names the saturation and brightness area. */
  areaLabel?: string
  /** Names the hue strip. */
  hueLabel?: string
  /** A hex color, like `#0ea5e9`. */
  value: string
  onValueChange(value: string): void
  /** Once a drag or key press that changed the color ends. */
  onValueCommit?(value: string): void
  disabled?: boolean
  class?: JSX.ClassValue
}

const thumb =
  'size-3 rounded-full border-2 border-white bg-[var(--color-picker-color)] shadow-[0_0_0_1px_#0008] [translate:-50%_-50%] outline-none focus-visible:shadow-[0_0_0_1px_#0008,0_0_0_3px_var(--salp-focus-outline)]'

/**
 * ui-sdk's color picker as a saturation and brightness area beside a hue strip, in hex. It keeps
 * the hue while the color turns gray, and arrow keys step both.
 */
export function ColorPlane(props: ColorPlaneProps) {
  return (
    <UiColorPicker
      class={classes('salp-color-plane flex gap-2 data-[disabled]:opacity-50', props.class)}
      aria-label={props.ariaLabel}
      space="hsv"
      format="hex"
      value={props.value}
      onValueChange={value => props.onValueChange(value)}
      onValueCommit={value => props.onValueCommit?.(value)}
      disabled={props.disabled}
    >
      <ColorPickerArea class="relative min-w-0 flex-1 cursor-crosshair touch-none select-none data-[disabled]:cursor-not-allowed rounded border border-[var(--salp-border)] [background:var(--color-area-background)]">
        <ColorPickerAreaThumb class={thumb} aria-label={props.areaLabel} />
      </ColorPickerArea>
      <ColorPickerSlider
        channel="hue"
        orientation="vertical"
        class="relative w-5 shrink-0 cursor-grab touch-none select-none data-[disabled]:cursor-not-allowed rounded border border-[var(--salp-border)] [background:var(--color-slider-background)]"
      >
        <ColorPickerSliderThumb class={`${thumb} left-1/2`} aria-label={props.hueLabel} />
      </ColorPickerSlider>
    </UiColorPicker>
  )
}
