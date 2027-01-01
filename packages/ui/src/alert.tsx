import { children, createUniqueId, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'
import type { Tone } from './appearance'
import { Icon } from './icon'
import { IconButton } from './button'
import type { BadgeVariant } from './badge'

interface AlertProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'onClose'> {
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
