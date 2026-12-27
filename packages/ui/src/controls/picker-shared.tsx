import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import type { SelectProps } from './picker-types'

type PickerToggleProps = {
  open: boolean
  controls?: string
  disabled?: boolean
  label?: string
  class: string
  onToggle: () => void
}

/** One shared toggle keeps pointer, assistive-click, and state-icon behavior aligned. */
export function PickerToggle(props: PickerToggleProps) {
  return (
    <button
      type="button"
      tabindex={-1}
      class={props.class}
      disabled={props.disabled}
      aria-label={props.label ?? 'Show options'}
      aria-haspopup="listbox"
      aria-expanded={props.open ? 'true' : 'false'}
      aria-controls={props.controls}
      data-expanded={props.open ? '' : undefined}
      data-closed={!props.open ? '' : undefined}
      onPointerDown={event => {
        if (!props.disabled && event.button === 0) event.preventDefault()
      }}
      onClick={() => {
        if (!props.disabled) props.onToggle()
      }}
    >
      <span class={c.pickerChevron} data-expanded={props.open ? '' : undefined} aria-hidden="true">
        <Icon name="chevron-down" />
      </span>
    </button>
  )
}

export function pickerToggleLabel(props: Pick<SelectProps, 'toggleLabel' | 'label' | 'ariaLabel'>) {
  const name = props.ariaLabel ?? (typeof props.label === 'string' ? props.label : undefined)
  return props.toggleLabel ?? `Show${name ? ` ${name}` : ''} options`
}
