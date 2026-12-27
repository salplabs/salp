import { children, createMemo, omit } from 'solid-js'
import { Slider, type SliderProps } from './controls/slider'

export type HueSliderProps = Omit<SliderProps, 'track' | 'formatValue'>
export type OpacitySliderProps = HueSliderProps & { color: string }

const finite = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) ? value! : fallback
function useRange(props: HueSliderProps, limit: number) {
  const bounds = createMemo(() => {
    const min = Math.max(0, Math.min(limit, finite(props.min, 0)))
    return { min, max: Math.max(min, Math.min(limit, finite(props.max, limit))) }
  })
  const clamp = (value: number) =>
    Math.min(bounds().max, Math.max(bounds().min, finite(value, bounds().min)))
  return { bounds, clamp }
}

/** Degrees on the full hue wheel; vertical ranges increase from bottom to top. */
export function HueSlider(props: HueSliderProps) {
  const rest = omit(
    props,
    'value',
    'min',
    'max',
    'label',
    'ariaLabel',
    'onValueChange',
    'onValueCommit',
    'disabled'
  )
  const label = children(() => props.label)
  const { bounds, clamp } = useRange(props, 360)
  const gradient = () => {
    const { min, max } = bounds()
    const stops = Array.from(
      { length: 7 },
      (_, index) => `hsl(${min + ((max - min) * index) / 6} 100% 50%) ${(index * 100) / 6}%`
    )
    return `linear-gradient(to ${props.orientation === 'vertical' ? 'top' : 'right'},${stops.join(',')})`
  }
  return (
    <Slider
      {...rest}
      label={label()}
      ariaLabel={props.ariaLabel ?? (label() == null ? 'Hue' : undefined)}
      value={clamp(props.value)}
      min={bounds().min}
      max={bounds().max}
      disabled={props.disabled || bounds().min === bounds().max}
      onValueChange={value => props.onValueChange(clamp(value))}
      onValueCommit={value => props.onValueCommit?.(clamp(value))}
      formatValue={value => `${Math.round(value)} degrees`}
      track={<span class="block h-full w-full" style={{ background: gradient() }} />}
    />
  )
}

/** Percentage alpha over a checkerboard; its color is presentation-only. */
export function OpacitySlider(props: OpacitySliderProps) {
  const rest = omit(
    props,
    'color',
    'value',
    'min',
    'max',
    'label',
    'ariaLabel',
    'onValueChange',
    'onValueCommit',
    'disabled'
  )
  const label = children(() => props.label)
  const { bounds, clamp } = useRange(props, 100)
  return (
    <Slider
      {...rest}
      label={label()}
      ariaLabel={props.ariaLabel ?? (label() == null ? 'Opacity' : undefined)}
      value={clamp(props.value)}
      min={bounds().min}
      max={bounds().max}
      disabled={props.disabled || bounds().min === bounds().max}
      onValueChange={value => props.onValueChange(clamp(value))}
      onValueCommit={value => props.onValueCommit?.(clamp(value))}
      formatValue={value => `${Math.round(value)}%`}
      track={
        <span class="block h-full w-full bg-white [background-image:linear-gradient(45deg,#0002_25%,transparent_25%,transparent_75%,#0002_75%),linear-gradient(45deg,#0002_25%,transparent_25%,transparent_75%,#0002_75%)] [background-size:8px_8px] [background-position:0_0,4px_4px]">
          <span
            class="block h-full w-full"
            style={{
              background: `linear-gradient(to ${props.orientation === 'vertical' ? 'top' : 'right'},color-mix(in srgb,${props.color} ${bounds().min}%,transparent),color-mix(in srgb,${props.color} ${bounds().max}%,transparent))`
            }}
          />
        </span>
      }
    />
  )
}
