import { children, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { callEvent } from './events'
import { useIsTooltipTrigger } from './overlays/tooltip-trigger'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'
import type { Size, Tone } from './appearance'
import { Icon } from './icon'
import { Spinner } from './spinner'

/** Buttons add a status-bar density below the shared scale. */
type ButtonSize = '2xs' | Size
type ButtonVariant = 'solid' | 'soft' | 'outline' | 'subtle' | 'ghost' | 'link'

export interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  tone?: Tone
  size?: ButtonSize
  label?: string
  loading?: boolean
  loadingLabel?: string
  loadingIcon?: string
  /** Shorthand for leadingIcon, retained for the workbench and extension SDK. */
  icon?: string
  leadingIcon?: string
  trailingIcon?: string
  leading?: JSX.Element
  trailing?: JSX.Element
  square?: boolean
  block?: boolean
  /** Visual selection. Supply aria-pressed or aria-current for its meaning. */
  active?: boolean
  /** Keeps a disabled button in the tab order, so a tooltip can say why it's unavailable. */
  focusableWhenDisabled?: boolean
}

export const LOOK_PROPS = [
  'variant',
  'tone',
  'size',
  'label',
  'loading',
  'loadingLabel',
  'loadingIcon',
  'icon',
  'leadingIcon',
  'trailingIcon',
  'leading',
  'trailing',
  'square',
  'block',
  'active',
  'class',
  'children',
  'focusableWhenDisabled',
  'type',
  'aria-busy',
  'aria-label',
  'title'
]
const FRAME_PROPS = ownProps(...LOOK_PROPS)
const BUTTON_PROPS = ownProps(...LOOK_PROPS, 'onClick', 'disabled', 'aria-disabled')

type ButtonConnection = {
  disabled: () => boolean
  focusable: () => boolean
  pressed?: () => boolean
  onPressedChange?: (pressed: boolean) => void
}
let connect: ((element: HTMLButtonElement, button: ButtonConnection) => void) | undefined
/** For `exposeButtonsToAgents`: runs for every button that is created from now on. */
export function connectButtons(run: typeof connect) {
  connect = run
}

/** What a kind of button adds to the shared element. Everything is read when it is needed. */
export type ButtonKind = {
  /** `label` is the button's accessible name, and only its icon or children show. */
  iconOnly?: boolean
  /** The same for all buttons of the kind, because their looks are kept with it. */
  class?: string
  variant?: ButtonVariant
  size?: ButtonSize
  tone?: () => Tone
  /** Disables it besides its own `disabled`, like a row does with its actions. */
  disabled?: () => boolean
  /** A disabled button that has a hint stays focusable, because the hint can say why. */
  focusable?: boolean
  /** Called once with the element, like a `ref`. */
  attach?: (element: HTMLButtonElement) => void
  /** Whether it is pressed, for a toggle. */
  pressed?: () => boolean
  onPressedChange?: (pressed: boolean) => void
  /** Runs instead of `onClick`. */
  press?: (event: MouseEvent) => void
  /** More of the caller's properties that aren't attributes. */
  own?: Readonly<Record<string, true>>
}

type ButtonLooks = Record<
  string,
  Record<string, Record<string, Partial<Record<ButtonSize, string>>>>
>
/**
 * The classes of each look, joined once. They are long and most buttons add none of their own, so
 * those share one string instead of making a new one with every button.
 */
const buttonLooks: ButtonLooks = {}

function buttonLook(kind = '', variant: ButtonVariant, tone: Tone, size: ButtonSize): string {
  const sizes = (((buttonLooks[kind] ??= {})[variant] ??= {})[tone] ??= {})
  return (sizes[size] ??= classes(
    primitiveStyles.BUTTON,
    primitiveStyles.CONTROL_SIZE[size],
    primitiveStyles.TONE[tone],
    primitiveStyles.BUTTON_VARIANT[variant],
    kind
  ))
}

const LEADING = `salp-button-leading ${primitiveStyles.BUTTON_ADORNMENT}`
const TRAILING = `salp-button-trailing ${primitiveStyles.BUTTON_ADORNMENT}`

/**
 * The one element behind every button. Kinds of buttons call it instead of wrapping each other, so
 * a page with hundreds of them has one component and one set of effects for each.
 */
export function buttonElement(props: ButtonProps, kind?: ButtonKind) {
  const given = (key: keyof ButtonProps) => key in props
  const has = untrack(() => ({
    label: given('children') || (!kind?.iconOnly && (given('label') || given('loadingLabel'))),
    leading: given('icon') || given('leadingIcon') || given('leading') || given('loading'),
    trailing: given('trailing') || given('trailingIcon'),
    // Content that a caller passed as an element may only be read once.
    leadingSlot: given('leading'),
    trailingSlot: given('trailing')
  }))
  const label = has.label
    ? children(() => {
        if (kind?.iconOnly) return props.children
        return props.loading && props.loadingLabel
          ? props.loadingLabel
          : (props.label ?? props.children)
      })
    : () => undefined
  const leading = has.leadingSlot ? children(() => props.leading) : () => undefined
  const trailing = has.trailingSlot ? children(() => props.trailing) : () => undefined
  const hasLabel = () => label() !== undefined && label() !== null && label() !== false
  const leadingIcon = () => props.leadingIcon ?? props.icon
  const unavailable = () =>
    Boolean(props.disabled || kind?.disabled?.() || props.loading) ||
    (!!kind?.pressed && String(props['aria-disabled']) === 'true')
  const size = () => props.size ?? kind?.size ?? 'sm'
  const tone = () => props.tone ?? kind?.tone?.() ?? 'default'
  const focusable = () => props.focusableWhenDisabled ?? kind?.focusable ?? false
  const spinnerSize = () => (size() === '2xs' ? 'xs' : (size() as Size))
  // Which parts a button has never changes, so they are made here: a condition in the element would
  // follow it with a memo and an effect for each part of every button.
  const leadingPart = has.leading ? (
    <Show when={props.loading || leading() != null || leadingIcon()}>
      <span class={/*@static*/ LEADING} data-slot="leading">
        <Show when={props.loading} fallback={leading() ?? <Icon name={leadingIcon()!} />}>
          <Show when={props.loadingIcon} fallback={<Spinner size={spinnerSize()} />}>
            {icon => <Icon name={icon()} class={primitiveStyles.LOADING_ICON} />}
          </Show>
        </Show>
      </span>
    </Show>
  ) : undefined
  const labelPart = has.label ? (
    <Show when={hasLabel()}>
      <span class="salp-button-label min-w-0 truncate" data-slot="label">
        {label()}
      </span>
    </Show>
  ) : undefined
  const trailingPart = has.trailing ? (
    <Show when={trailing() != null || props.trailingIcon}>
      {' '}
      <span class={/*@static*/ TRAILING} data-slot="trailing">
        {trailing() ?? <Icon name={props.trailingIcon!} />}
      </span>
    </Show>
  ) : undefined
  const element = (
    <button
      type={props.type || 'button'}
      disabled={kind ? unavailable() && !focusable() : undefined}
      aria-disabled={
        kind ? (unavailable() && focusable() ? 'true' : props['aria-disabled']) : undefined
      }
      data-disabled={kind && unavailable() ? '' : undefined}
      aria-busy={props.loading ? 'true' : props['aria-busy']}
      aria-label={kind?.iconOnly ? props.label : props['aria-label']}
      aria-pressed={kind?.pressed ? (kind.pressed() ? 'true' : 'false') : undefined}
      data-pressed={kind?.pressed?.() ? '' : undefined}
      class={classes(
        buttonLook(kind?.class, props.variant ?? kind?.variant ?? 'soft', tone(), size()),
        props.class
      )}
      data-variant={props.variant ?? kind?.variant ?? 'soft'}
      data-tone={tone()}
      data-size={size()}
      data-loading={props.loading || undefined}
      data-active={(kind?.pressed?.() ?? props.active) || undefined}
      data-square={(props.square ?? (kind?.iconOnly || !hasLabel())) ? '' : undefined}
      data-block={props.block || undefined}
    >
      {leadingPart}
      {labelPart}
      {trailingPart}
    </button>
  ) as HTMLButtonElement
  if (kind) {
    // On the element itself, so a handler that stops the event also stops it for native listeners
    // around the button.
    element.addEventListener('click', event =>
      untrack(() => {
        if (unavailable()) event.preventDefault()
        else if (kind.press) kind.press(event)
        else
          callEvent(
            props.onClick,
            event as unknown as MouseEvent & { currentTarget: HTMLButtonElement }
          )
      })
    )
    kind.attach?.(element)
    connect?.(element, {
      disabled: unavailable,
      focusable,
      pressed: kind.pressed,
      onPressedChange: kind.onPressedChange
    })
  }
  applyRest(element, props, kind ? (kind.own ?? BUTTON_PROPS) : FRAME_PROPS)
  return element
}

/**
 * The styled button element without behavior, for parts that bring their own, like a toggle.
 * Disabling comes from the caller: pass `disabled` or the part's attributes.
 */
export function ButtonFrame(props: ButtonProps) {
  return buttonElement(props)
}

export function Button(props: ButtonProps) {
  return buttonElement(props, { focusable: useIsTooltipTrigger() })
}

export interface IconButtonProps extends Omit<
  ButtonProps,
  | 'children'
  | 'icon'
  | 'label'
  | 'leadingIcon'
  | 'trailingIcon'
  | 'leading'
  | 'trailing'
  | 'loadingLabel'
> {
  icon: string
  label: string
}

export function IconButton(props: IconButtonProps) {
  return buttonElement(props, {
    iconOnly: true,
    class: 'salp-icon-button',
    focusable: useIsTooltipTrigger()
  })
}

/** Attached buttons such as a split action: shared edges lose their inner radius and the main action fills a `block` group. */
export function ButtonGroup(props: {
  children: JSX.Element
  block?: boolean
  ariaLabel?: string
  class?: JSX.ClassValue
}) {
  return (
    <div
      role="group"
      aria-label={props.ariaLabel}
      class={classes(
        'salp-button-group flex min-w-0 items-stretch [&>*:not(:first-child)]:rounded-s-none [&>*:not(:last-child)]:rounded-e-none [&>*:not(:first-child)]:border-s [&>*:not(:first-child)]:border-s-black/15',
        props.block ? 'w-full [&>:first-child]:min-w-0 [&>:first-child]:flex-1' : 'inline-flex',
        props.class
      )}
    >
      {props.children}
    </div>
  )
}
