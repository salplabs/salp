import type { JSX } from '@solidjs/web'
import type { Size, Tone } from '../primitives'
import type { OverlayPlacement, OverlayTrigger } from './types'

export type MenuDensity = 'default' | 'compact'

export type MenuItem = {
  id: string
  label: string
  description?: string
  disabled?: boolean
  loading?: boolean
  checked?: boolean
  shortcut?: string
  shortcuts?: readonly string[]
  danger?: boolean
  tone?: Tone
  badge?: string | number
  badgeTone?: Tone
  /** Plain icon descriptors are safe to create in event handlers; rendering owns the registry context. */
  iconName?: string
  /** Custom JSX adornment. Prefer iconName when the menu is prepared outside a render owner. */
  icon?: JSX.Element
  children?: readonly (readonly MenuItem[])[]
  onSelect?: () => void
  onCheckedChange?: (checked: boolean) => void
  closeOnSelect?: boolean
  /** An everyday action a context menu shows in its icon bar instead of its list. */
  quick?: boolean
}

/** Names what a context menu acts on, above its quick actions. */
export type MenuHeader = {
  /** Icon name for the target, like `file` or `folder`. */
  icon?: string
  /** A tint for the icon, as the target's row shows it. */
  iconColor?: string
  title: string
  /** A quiet second line, like where the target lives. */
  detail?: string
}

export type MenuProps = {
  /** Button content; provide renderTrigger for an existing styled button. */
  label?: JSX.Element
  trigger?: JSX.Element
  renderTrigger?: OverlayTrigger
  ariaLabel?: string
  groups: readonly (readonly MenuItem[])[]
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onSelect?: (id: string) => void
  /** Closing selections run after dismissal. Disable only to capture a ticket dispatched by onAfterClose. Connected MenuGroup commands always defer. */
  deferSelection?: boolean
  /** Runs after dismissal restores the trigger focus owner. */
  onAfterClose?: () => void
  placement?: OverlayPlacement
  disabled?: boolean
  size?: Size
  class?: string
  density?: MenuDensity
  /** Styles the actual trigger, including a caller-supplied trigger button. */
  triggerClass?: JSX.ClassValue
}
