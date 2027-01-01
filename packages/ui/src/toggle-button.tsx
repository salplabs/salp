import { createEffect } from 'solid-js'
import { callEvent } from './events'
import { useIsTooltipTrigger } from './overlays/tooltip-trigger'
import {
  buttonElement,
  LOOK_PROPS,
  type ButtonKind,
  type ButtonProps,
  type IconButtonProps
} from './button'
import { type Tone } from './appearance'
import { ownProps } from './rest'
import * as toggleStyles from './toggle-button.styles'
import { joinToolbar, useInToolbar } from './toolbar-context'
import { classes } from './classes'

type ToggleActiveAppearance = 'primary' | 'neutral'
type ToggleState = {
  /** Neutral raised chrome keeps semantic color on the active icon only. */
  activeAppearance?: ToggleActiveAppearance
  iconTone?: Tone
  /** CSS color override for the pressed neutral icon. */
  iconColor?: string
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
}
type ToggleButtonProps = Omit<ButtonProps, 'active' | 'aria-pressed'> & ToggleState
export type IconToggleButtonProps = Omit<IconButtonProps, 'active' | 'aria-pressed'> & ToggleState

const STATE_PROPS = [
  'pressed',
  'onPressedChange',
  'onClick',
  'disabled',
  'aria-disabled',
  'activeAppearance',
  'iconTone',
  'iconColor',
  'tooltip',
  'shortcuts',
  'placement'
]
const TOGGLE_PROPS = ownProps(...LOOK_PROPS, ...STATE_PROPS)
const ICON_TOGGLE: ButtonKind = {
  iconOnly: true,
  class: 'salp-icon-button salp-icon-toggle-button'
}
const TOGGLE = classes('salp-toggle-button', toggleStyles.neutral)

const pressedTone = (props: ToggleButtonProps): Tone =>
  props.activeAppearance !== 'neutral' && props.pressed ? 'primary' : 'default'

/** Colors the pressed icon of a neutral toggle. */
function iconColor(props: ToggleButtonProps) {
  if (props.iconColor) return props.iconColor
  const tone = props.iconTone ?? 'primary'
  if (tone === 'default') return 'var(--salp-text-highlighted)'
  return tone === 'primary' ? 'var(--salp-accent)' : `var(--salp-${tone})`
}

/** The one element behind every toggle. A press requests a change; the host owns the state. */
export function toggleElement(props: ToggleButtonProps, kind?: ButtonKind) {
  const element = buttonElement(props, {
    variant: 'ghost',
    focusable: useIsTooltipTrigger() || useInToolbar(),
    attach: joinToolbar,
    ...kind,
    class: classes(TOGGLE, kind?.class),
    own: TOGGLE_PROPS,
    tone: () => pressedTone(props),
    pressed: () => props.pressed,
    onPressedChange: pressed => props.onPressedChange(pressed),
    press(event) {
      callEvent(
        props.onClick,
        event as unknown as MouseEvent & { currentTarget: HTMLButtonElement }
      )
      if (!event.defaultPrevented) props.onPressedChange(!props.pressed)
    }
  })
  createEffect(
    () => props.activeAppearance ?? 'primary',
    appearance => {
      element.dataset.activeAppearance = appearance
    }
  )
  createEffect(
    () => iconColor(props),
    color => element.style.setProperty('--salp-toggle-icon-color', color)
  )
  return element
}

/** A press requests a change; the host owns the pressed state. Joins a surrounding toolbar. */
export function ToggleButton(props: ToggleButtonProps) {
  return toggleElement(props)
}

/** Keeps the accessible name stable while its pressed state changes. */
export function IconToggleButton(props: IconToggleButtonProps) {
  return toggleElement(props, ICON_TOGGLE)
}
