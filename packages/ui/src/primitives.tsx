import { children, createMemo, createSignal, createUniqueId, omit, onSettled, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button as UiButton } from '@ui-sdk/solid/button'
import { Progress as UiProgress, ProgressIndicator, ProgressTrack } from '@ui-sdk/solid/progress'
import { callEvent } from './events'
import { useIsTooltipTrigger } from './overlays/tooltip-trigger'
import * as primitiveStyles from './primitives.styles'
import { keyboardCombo, keyboardKey, type KeyboardPlatform } from './keyboard-key'
import { builtinIcon, normalizeIconName, type IconData } from './icons'
import { useIconRegistry } from './icon-registry'
import { classes } from './classes'

export type Size = 'xs' | 'sm' | 'md' | 'lg' | 'xl'
export type Tone = 'default' | 'primary' | 'success' | 'warning' | 'danger' | 'info'
/** Buttons add a status-bar density below the shared scale. */
export type ButtonSize = '2xs' | Size
export type ButtonVariant = 'solid' | 'soft' | 'outline' | 'subtle' | 'ghost' | 'link'

export interface IconProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  name: string
  /** Semantic size, pixels, or a CSS length. Omit to follow its parent control. */
  size?: Size | number | (string & {})
  label?: string
}

const ICON_SIZE: Record<Size, string> = {
  xs: '0.75rem',
  sm: '0.875rem',
  md: '1rem',
  lg: '1.25rem',
  xl: '1.5rem'
}

export function Icon(props: IconProps) {
  const rest = omit(
    props,
    'name',
    'size',
    'label',
    'class',
    'children',
    'role',
    'style',
    'aria-label',
    'aria-hidden'
  )
  const registry = useIconRegistry()
  const [revision, setRevision] = createSignal(0)
  onSettled(() => registry?.subscribe(() => setRevision(value => value + 1)))
  const name = () => normalizeIconName(props.name)
  const requested = createMemo<{ name: string; icon: Readonly<IconData> | undefined }>(
    () => {
      revision()
      const key = name()
      const icon = registry?.resolve(key) ?? builtinIcon(key)
      if (icon || !registry?.load) return { name: key, icon }
      return registry.load(key).then(
        icon => ({ name: key, icon }),
        () => ({ name: key, icon: undefined })
      )
    },
    { loadingValue: { name: '', icon: undefined } }
  )
  // A superseded request must never paint the previous name's SVG.
  const glyph = createMemo(() => (requested().name === name() ? requested().icon : undefined))
  const missing = () => !glyph()
  const label = () => props.label ?? props['aria-label']
  const semanticSize = () =>
    typeof props.size === 'string' && Object.hasOwn(ICON_SIZE, props.size.trim().toLowerCase())
      ? (props.size.trim().toLowerCase() as Size)
      : undefined
  const iconStyle = (): JSX.HTMLAttributes<HTMLSpanElement>['style'] => {
    const value =
      typeof props.size === 'number'
        ? Number.isFinite(props.size)
          ? `${Math.max(0, props.size)}px`
          : undefined
        : typeof props.size === 'string'
          ? (ICON_SIZE[semanticSize()!] ?? props.size.trim())
          : undefined
    if (!value) return props.style
    if (typeof props.style === 'string')
      return `--salp-icon-size:${value};width:var(--salp-icon-size);height:var(--salp-icon-size);${props.style}`
    return {
      '--salp-icon-size': value,
      width: 'var(--salp-icon-size)',
      height: 'var(--salp-icon-size)',
      ...(typeof props.style === 'object' ? props.style : {})
    }
  }
  return (
    <span
      {...rest}
      class={classes(primitiveStyles.ICON, props.class)}
      style={iconStyle()}
      data-slot="icon"
      data-icon={name()}
      data-size={semanticSize()}
      data-missing={missing() || undefined}
      role={props.role ?? (label() ? 'img' : undefined)}
      aria-label={label()}
      aria-hidden={props['aria-hidden'] ?? (label() ? undefined : 'true')}
    >
      <svg
        width="100%"
        height="100%"
        viewBox={`${glyph()?.left ?? 0} ${glyph()?.top ?? 0} ${glyph()?.width ?? 24} ${glyph()?.height ?? 24}`}
        fill="none"
        stroke={glyph()?.isLine ? 'currentColor' : undefined}
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="2"
        aria-hidden="true"
        innerHTML={(glyph() ?? builtinIcon('square'))!.body}
      />
    </span>
  )
}

export interface SpinnerProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  size?: Size
  label?: string
}

export function Spinner(props: SpinnerProps) {
  const rest = omit(
    props,
    'size',
    'label',
    'class',
    'children',
    'role',
    'aria-label',
    'aria-hidden'
  )
  const label = () => props.label ?? props['aria-label']
  return (
    <span
      {...rest}
      class={classes(primitiveStyles.SPINNER, props.class)}
      data-slot="spinner"
      data-size={props.size ?? 'sm'}
      role={props.role ?? (label() ? 'status' : undefined)}
      aria-label={label()}
      aria-hidden={props['aria-hidden'] ?? (label() ? undefined : 'true')}
    >
      <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" opacity="0.2" />
        <path
          d="M12 3a9 9 0 0 1 9 9"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
    </span>
  )
}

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

/**
 * The styled button element without behavior, for parts that bring their own, like a toggle.
 * Disabling comes from the caller: pass `disabled` or the part's attributes.
 */
export function ButtonFrame(props: ButtonProps) {
  const rest = omit(
    props,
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
    'title'
  )
  const label = children(() =>
    props.loading && props.loadingLabel ? props.loadingLabel : (props.label ?? props.children)
  )
  const leading = children(() => props.leading)
  const trailing = children(() => props.trailing)
  const hasLabel = () => label() !== undefined && label() !== null && label() !== false
  const hasLeading = () =>
    props.loading || leading() != null || Boolean(props.leadingIcon ?? props.icon)
  const hasTrailing = () => trailing() != null || Boolean(props.trailingIcon)
  return (
    <button
      {...rest}
      type={props.type || 'button'}
      aria-busy={props.loading ? 'true' : props['aria-busy']}
      class={classes(
        primitiveStyles.BUTTON,
        primitiveStyles.CONTROL_SIZE[props.size ?? 'sm'],
        primitiveStyles.TONE[props.tone ?? 'default'],
        primitiveStyles.BUTTON_VARIANT[props.variant ?? 'soft'],
        props.class
      )}
      data-variant={props.variant ?? 'soft'}
      data-tone={props.tone ?? 'default'}
      data-size={props.size ?? 'sm'}
      data-loading={props.loading || undefined}
      data-active={props.active || undefined}
      data-square={(props.square ?? !hasLabel()) ? '' : undefined}
      data-block={props.block || undefined}
    >
      {hasLeading() && (
        <span
          class={classes('salp-button-leading', primitiveStyles.BUTTON_ADORNMENT)}
          data-slot="leading"
        >
          {props.loading ? (
            props.loadingIcon ? (
              <Icon name={props.loadingIcon} class={primitiveStyles.LOADING_ICON} />
            ) : (
              <Spinner size={props.size === '2xs' ? 'xs' : props.size} />
            )
          ) : (
            (leading() ?? <Icon name={props.leadingIcon ?? props.icon!} />)
          )}
        </span>
      )}
      {hasLabel() && (
        <span class="salp-button-label min-w-0 truncate" data-slot="label">
          {label()}
        </span>
      )}
      {hasTrailing() && (
        <>
          {' '}
          <span
            class={classes('salp-button-trailing', primitiveStyles.BUTTON_ADORNMENT)}
            data-slot="trailing"
          >
            {trailing() ?? <Icon name={props.trailingIcon!} />}
          </span>
        </>
      )}
    </button>
  )
}

export function Button(props: ButtonProps) {
  const tooltipTrigger = useIsTooltipTrigger()
  // Read optimistic loading directly so the spinner and disabled state settle together.
  const frame = omit(
    props,
    'disabled',
    'focusableWhenDisabled',
    'type',
    'onClick',
    'style',
    'loading'
  )
  return (
    <UiButton
      {...(frame as Omit<typeof frame, 'value'>)}
      style={props.style || undefined}
      type={(props.type || 'button') as 'button' | 'submit' | 'reset'}
      disabled={Boolean(props.disabled || props.loading)}
      focusableWhenDisabled={props.focusableWhenDisabled ?? tooltipTrigger}
      // `loading` owns the pending state, so a returned promise is not tracked.
      onClick={event => {
        callEvent(
          props.onClick,
          event as unknown as MouseEvent & { currentTarget: HTMLButtonElement }
        )
      }}
      render={attributes => (
        <ButtonFrame {...(attributes as ButtonProps)} loading={props.loading} />
      )}
    />
  )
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
  const rest = omit(props, 'icon', 'label', 'class')
  return (
    <Button
      {...rest}
      icon={props.icon}
      square
      class={classes('salp-icon-button', props.class)}
      aria-label={props.label}
    />
  )
}

export type BadgeVariant = 'solid' | 'soft' | 'outline' | 'subtle'
export type BadgeShape = 'rounded' | 'pill' | 'dot'
export interface BadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  shape?: BadgeShape
  /** Truncate numeric labels visually, retaining the full accessible count. */
  max?: number
  tone?: Tone
  variant?: BadgeVariant
  size?: Size
  label?: string | number
  icon?: string
  leadingIcon?: string
  trailingIcon?: string
  square?: boolean
}

export function Badge(props: BadgeProps) {
  const rest = omit(
    props,
    'tone',
    'variant',
    'size',
    'label',
    'icon',
    'leadingIcon',
    'trailingIcon',
    'square',
    'shape',
    'max',
    'class',
    'children',
    'role',
    'aria-label',
    'aria-hidden'
  )
  const content = children(() =>
    props.shape === 'dot' ? undefined : (props.label ?? props.children)
  )
  const overflow = createMemo(
    () =>
      typeof props.label === 'number' &&
      Number.isFinite(props.label) &&
      Number.isFinite(props.max) &&
      props.label > Math.max(0, Math.floor(props.max!))
  )
  const text = () => (overflow() ? `${Math.max(0, Math.floor(props.max!))}+` : content())
  const dot = () => props.shape === 'dot'
  const name = () =>
    props['aria-label'] ??
    (dot() || overflow() ? (props.label == null ? undefined : String(props.label)) : undefined)
  const graphic = () => dot() || overflow() || !!(props['aria-label'] && content() == null)
  return (
    <span
      {...rest}
      class={classes(
        primitiveStyles.BADGE,
        primitiveStyles.TONE[props.tone ?? 'default'],
        dot()
          ? primitiveStyles.BADGE_DOT[props.size ?? 'sm']
          : [
              primitiveStyles.BADGE_FRAME,
              primitiveStyles.BADGE_SIZE[props.size ?? 'sm'],
              primitiveStyles.BADGE_VARIANT[props.variant ?? 'soft'],
              props.shape === 'pill' && primitiveStyles.BADGE_PILL
            ],
        props.class
      )}
      data-slot="base"
      role={props.role ?? (graphic() && name() ? 'img' : undefined)}
      aria-label={name()}
      aria-hidden={props['aria-hidden'] ?? (dot() && !name() ? 'true' : undefined)}
      data-tone={props.tone ?? 'default'}
      data-variant={props.variant ?? 'soft'}
      data-shape={props.shape ?? 'rounded'}
      data-size={props.size ?? 'sm'}
      data-square={(!dot() && props.square) || undefined}
    >
      <Show when={!dot()}>
        {(props.leadingIcon || props.icon) && (
          <Icon name={props.leadingIcon ?? props.icon!} class="salp-badge-leading" />
        )}
        <Show when={text() != null}>
          <span
            class="salp-badge-label"
            data-slot="label"
            aria-hidden={overflow() ? 'true' : undefined}
          >
            {text()}
          </span>
        </Show>
        {props.trailingIcon && <Icon name={props.trailingIcon} class="salp-badge-trailing" />}
      </Show>
    </span>
  )
}

export interface AlertProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'onClose'> {
  title?: JSX.Element
  description?: JSX.Element
  tone?: Tone
  variant?: BadgeVariant
  orientation?: 'horizontal' | 'vertical'
  icon?: string
  actions?: JSX.Element
  onClose?: () => void
  closeLabel?: string
}

export function Alert(props: AlertProps) {
  const id = createUniqueId()
  const rest = omit(
    props,
    'title',
    'description',
    'tone',
    'variant',
    'orientation',
    'icon',
    'actions',
    'onClose',
    'closeLabel',
    'class',
    'children',
    'role',
    'aria-labelledby',
    'aria-describedby'
  )
  const title = children(() => props.title)
  const description = children(() => props.description ?? props.children)
  const actions = children(() => props.actions)
  const icon = () =>
    props.icon ??
    (props.tone === 'danger' || props.tone === 'warning'
      ? 'circle-alert'
      : props.tone === 'success'
        ? 'circle-check'
        : 'info')
  return (
    <div
      {...rest}
      role={props.role ?? (props.tone === 'danger' ? 'alert' : 'status')}
      aria-labelledby={props['aria-labelledby'] ?? (title() ? `${id}-title` : undefined)}
      aria-describedby={
        props['aria-describedby'] ?? (description() ? `${id}-description` : undefined)
      }
      class={classes(
        primitiveStyles.ALERT,
        primitiveStyles.TONE[props.tone ?? 'default'],
        primitiveStyles.ALERT_VARIANT[props.variant ?? 'soft'],
        props.class
      )}
      data-slot="root"
      data-tone={props.tone ?? 'default'}
      data-variant={props.variant ?? 'soft'}
      data-orientation={props.orientation ?? 'horizontal'}
    >
      <Icon name={icon()} class="salp-alert-icon mt-0.5 shrink-0" size="lg" />
      <div class="salp-alert-wrapper min-w-0 flex-1" data-slot="wrapper">
        {title() && (
          <div id={`${id}-title`} class="salp-alert-title text-sm font-semibold" data-slot="title">
            {title()}
          </div>
        )}
        {description() && (
          <div
            id={`${id}-description`}
            class="salp-alert-description mt-1 text-ui opacity-85"
            data-slot="description"
          >
            {description()}
          </div>
        )}
        {actions() && props.orientation === 'vertical' && (
          <div class={classes(primitiveStyles.ALERT_ACTIONS, 'mt-3')} data-slot="actions">
            {actions()}
          </div>
        )}
      </div>
      {actions() && props.orientation !== 'vertical' && (
        <div
          class={classes(primitiveStyles.ALERT_ACTIONS, 'shrink-0 self-center')}
          data-slot="actions"
        >
          {actions()}
        </div>
      )}
      {props.onClose && (
        <IconButton
          icon="x"
          label={props.closeLabel ?? 'Dismiss alert'}
          variant="link"
          size="xs"
          class="salp-alert-close -mt-1 -mr-1 shrink-0 text-inherit!"
          onClick={() => props.onClose?.()}
        />
      )}
    </div>
  )
}

export interface CardProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: JSX.Element
  description?: JSX.Element
  header?: JSX.Element
  actions?: JSX.Element
  footer?: JSX.Element
  variant?: 'solid' | 'outline' | 'soft' | 'subtle'
}

export function Card(props: CardProps) {
  const rest = omit(
    props,
    'title',
    'description',
    'header',
    'actions',
    'footer',
    'variant',
    'class',
    'children'
  )
  const content = children(() => props.children)
  const header = children(() => props.header)
  const title = children(() => props.title)
  const description = children(() => props.description)
  const actions = children(() => props.actions)
  const footer = children(() => props.footer)
  return (
    <div
      {...rest}
      class={classes(
        primitiveStyles.CARD,
        primitiveStyles.CARD_VARIANT[props.variant ?? 'outline'],
        props.class
      )}
      data-slot="root"
      data-variant={props.variant ?? 'outline'}
    >
      {(header() || title() || description() || actions()) && (
        <div class={primitiveStyles.CARD_HEADER} data-slot="header">
          {header() ?? (
            <>
              <div class="salp-card-heading min-w-0">
                {title() && (
                  <div class={primitiveStyles.CARD_TITLE} data-slot="title">
                    {title()}
                  </div>
                )}
                {description() && (
                  <div class={primitiveStyles.CARD_DESCRIPTION} data-slot="description">
                    {description()}
                  </div>
                )}
              </div>
              {actions() && (
                <div
                  class="salp-card-actions flex shrink-0 items-center gap-1.5"
                  data-slot="actions"
                >
                  {actions()}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {content() != null && (
        <div class="salp-card-body p-5" data-slot="body">
          {content()}
        </div>
      )}
      {footer() && (
        <div class={primitiveStyles.CARD_FOOTER} data-slot="footer">
          {footer()}
        </div>
      )}
    </div>
  )
}

export interface SkeletonProps extends JSX.HTMLAttributes<HTMLDivElement> {
  circle?: boolean
}

export function Skeleton(props: SkeletonProps) {
  const rest = omit(props, 'circle', 'class', 'children')
  return (
    <div
      {...rest}
      class={classes(primitiveStyles.SKELETON, props.class)}
      data-slot="root"
      data-circle={props.circle || undefined}
      aria-hidden="true"
    />
  )
}

export interface ProgressProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Completed amount; omit for indeterminate work. */
  value?: number
  max?: number
  size?: Size
  tone?: Tone
  label?: string
}

/** A determinate fill that glides between updates, or an indeterminate sweep while the total is unknown. */
export function Progress(props: ProgressProps) {
  const rest = omit(
    props,
    'value',
    'max',
    'size',
    'tone',
    'label',
    'class',
    'role',
    'aria-label',
    'style'
  )
  const max = () => (props.max !== undefined && props.max > 0 ? props.max : 100)
  const value = () =>
    props.value === undefined || !Number.isFinite(props.value)
      ? null
      : Math.min(max(), Math.max(0, props.value))
  return (
    <UiProgress
      {...rest}
      style={props.style || undefined}
      value={value()}
      min={0}
      max={max()}
      aria-label={props.label ?? props['aria-label']}
      class={classes(
        primitiveStyles.PROGRESS,
        primitiveStyles.TONE[props.tone ?? 'primary'],
        props.class
      )}
      data-size={props.size ?? 'sm'}
      data-tone={props.tone ?? 'primary'}
    >
      <ProgressTrack class={primitiveStyles.PROGRESS_TRACK}>
        <ProgressIndicator class={primitiveStyles.PROGRESS_INDICATOR} />
      </ProgressTrack>
    </UiProgress>
  )
}

export interface KbdProps extends JSX.HTMLAttributes<HTMLElement> {
  /** Canonical key alias; string children use the same platform-aware formatting. */
  value?: string
  /** A whole combination in one key cap, like `['⌘', 'C']`; wins over `value`. */
  keys?: readonly string[]
  platform?: KeyboardPlatform
  size?: 'xs' | 'sm' | 'md'
  variant?: 'solid' | 'outline' | 'soft' | 'subtle'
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

/** A tabular count that mutes itself at zero, e.g. inside filter chips. */
export function Count(props: { value: number; class?: JSX.ClassValue }) {
  return (
    <span
      class={classes(
        'tabular-nums',
        { 'text-[var(--salp-text-dimmed)]': !props.value },
        props.class
      )}
    >
      {props.value}
    </span>
  )
}

/** The one search-match highlight: an accent tint that stays legible in both themes. */
export const MARK_CLASS =
  'salp-mark rounded-[3px] bg-[color-mix(in_oklab,var(--salp-accent)_24%,transparent)] px-px font-medium text-[var(--salp-text-highlighted)]'
export function Mark(props: { children: JSX.Element; class?: JSX.ClassValue }) {
  return (
    <mark class={props.class ? classes(MARK_CLASS, props.class) : MARK_CLASS}>
      {props.children}
    </mark>
  )
}

export function Kbd(props: KbdProps) {
  const rest = omit(
    props,
    'value',
    'keys',
    'platform',
    'size',
    'variant',
    'class',
    'children',
    'aria-label',
    'title'
  )
  const key = createMemo(() => {
    if (props.keys?.length) return keyboardCombo(props.keys, props.platform)
    const value = props.value ?? props.children
    return typeof value === 'string'
      ? keyboardKey(value, props.platform)
      : { label: value, description: undefined }
  })
  return (
    <kbd
      {...rest}
      class={classes(primitiveStyles.KBD, props.class)}
      aria-label={props['aria-label'] ?? key().description}
      data-slot="base"
      data-size={props.size ?? 'sm'}
      data-variant={props.variant ?? 'outline'}
    >
      {key().label}
    </kbd>
  )
}
