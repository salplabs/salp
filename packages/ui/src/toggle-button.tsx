import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Toggle } from '@ui-sdk/solid/toggle'
import { useIsTooltipTrigger } from './overlays/tooltip-trigger'
import { ButtonFrame, type ButtonProps, type IconButtonProps, type Tone } from './primitives'
import * as toggleStyles from './toggle-button.styles'
import { classes } from './classes'

export type ToggleActiveAppearance = 'primary' | 'neutral'
type ToggleState = {
  /** Neutral raised chrome keeps semantic color on the active icon only. */
  activeAppearance?: ToggleActiveAppearance
  iconTone?: Tone
  /** CSS color override for the pressed neutral icon. */
  iconColor?: string
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
}
export type ToggleButtonProps = Omit<ButtonProps, 'active' | 'aria-pressed'> & ToggleState

/** A press requests a change; the host owns the pressed state. Joins a surrounding toolbar. */
export function ToggleButton(props: ToggleButtonProps) {
  const tooltipTrigger = useIsTooltipTrigger()
  const rest = omit(
    props,
    'pressed',
    'onPressedChange',
    'onClick',
    'disabled',
    'aria-disabled',
    'tone',
    'variant',
    'class',
    'activeAppearance',
    'iconTone',
    'iconColor',
    'style'
  )
  const unavailable = () =>
    Boolean(props.disabled || props.loading || String(props['aria-disabled']) === 'true')
  const iconStyle = (): ButtonProps['style'] => {
    const tone = props.iconTone ?? 'primary'
    const color =
      props.iconColor ??
      (tone === 'default'
        ? 'var(--salp-text-highlighted)'
        : tone === 'primary'
          ? 'var(--salp-accent)'
          : `var(--salp-${tone})`)
    return typeof props.style === 'string'
      ? `--salp-toggle-icon-color:${color};${props.style}`
      : { '--salp-toggle-icon-color': color, ...props.style }
  }
  return (
    <Toggle
      {...(rest as Omit<typeof rest, 'style' | 'type' | 'value'>)}
      pressed={props.pressed}
      onPressedChange={pressed => props.onPressedChange(pressed)}
      disabled={unavailable()}
      focusableWhenDisabled={tooltipTrigger || undefined}
      onClick={props.onClick as JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent>}
      render={attributes => (
        <ButtonFrame
          {...(attributes as ButtonProps)}
          class={classes('salp-toggle-button', toggleStyles.neutral, props.class)}
          style={iconStyle()}
          data-active-appearance={props.activeAppearance ?? 'primary'}
          active={props.pressed}
          tone={
            props.tone ??
            (props.activeAppearance !== 'neutral' && props.pressed ? 'primary' : 'default')
          }
          variant={props.variant ?? 'ghost'}
        />
      )}
    />
  )
}

export type IconToggleButtonProps = Omit<IconButtonProps, 'active' | 'aria-pressed'> & ToggleState

/** Keeps the accessible name stable while its pressed state changes. */
export function IconToggleButton(props: IconToggleButtonProps) {
  const rest = omit(props, 'icon', 'label', 'class', 'title')
  return (
    <ToggleButton
      {...rest}
      icon={props.icon}
      square
      aria-label={props.label}
      class={classes('salp-icon-button salp-icon-toggle-button', props.class)}
    />
  )
}
