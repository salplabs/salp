import { children, createMemo, createSignal, createUniqueId, omit, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Spinner } from './primitives'
import { collapsibleStyles as c } from './collapsible.styles'
import { classes } from './classes'

export interface CollapsibleProps extends Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'title' | 'children'
> {
  label: JSX.Element
  description?: JSX.Element
  icon?: string
  /** Interactive controls are siblings of the collapse button. */
  actions?: JSX.Element
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  ariaLabel?: string
  contentId?: string
  /** Disables only the disclosure button, leaving sibling actions available. */
  triggerDisabled?: boolean
  /** Compatibility alias for triggerDisabled. */
  disabled?: boolean
  busy?: boolean
  variant?: 'plain' | 'card'
  density?: 'comfortable' | 'compact'
  padding?: 'none' | 'sm' | 'md'
  headerClass?: JSX.ClassValue
  triggerClass?: JSX.ClassValue
  contentClass?: JSX.ClassValue
  children: JSX.Element
}

/** A button that opens a named region. Its content mounts on the first opening and keeps drafts. */
export function Collapsible(props: CollapsibleProps) {
  const rest = omit(
    props,
    'label',
    'description',
    'icon',
    'actions',
    'open',
    'defaultOpen',
    'onOpenChange',
    'ariaLabel',
    'contentId',
    'triggerDisabled',
    'disabled',
    'busy',
    'variant',
    'density',
    'padding',
    'headerClass',
    'triggerClass',
    'contentClass',
    'children',
    'class',
    'style'
  )
  const id = `salp-collapsible-${createUniqueId()}`
  const labelId = `${id}-label`
  const descriptionId = `${id}-description`
  const contentId = () => props.contentId ?? `${id}-content`
  const [localOpen, setLocalOpen] = createSignal(untrack(() => props.defaultOpen ?? false))
  const open = createMemo(() => props.open ?? localOpen())
  const present = createMemo<boolean>(previous => previous === true || open())
  // A region that starts open is there at its full height; every later opening grows.
  const grows = createMemo<boolean>(previous => previous === true || !open())
  const card = createMemo(() => props.variant === 'card')
  const unavailable = createMemo(() => !!(props.triggerDisabled || props.disabled || props.busy))
  const label = children(() => props.label)
  const description = children(() => props.description)
  const actions = children(() => props.actions)
  let trigger: HTMLButtonElement | undefined
  let panel: HTMLDivElement | undefined
  const toggle = () => {
    if (unavailable()) return
    const next = !open()
    if (!next && panel?.contains(document.activeElement)) trigger?.focus({ preventScroll: true })
    if (props.open === undefined) setLocalOpen(next)
    props.onOpenChange?.(next)
  }
  return (
    <div
      {...(rest as Omit<typeof rest, 'style'>)}
      style={props.style || undefined}
      class={classes(c.root, card() && c.card, props.class)}
      data-slot="collapsible"
      data-state={open() ? 'open' : 'closed'}
      aria-busy={props.busy ? 'true' : undefined}
    >
      <div
        class={classes(
          c.header,
          card() ? (props.density === 'compact' ? c.compactHeader : c.cardHeader) : c.plainHeader,
          props.headerClass
        )}
      >
        <button
          type="button"
          ref={element => {
            trigger = element
          }}
          aria-expanded={open() ? 'true' : 'false'}
          aria-controls={present() ? contentId() : undefined}
          aria-disabled={unavailable() ? 'true' : undefined}
          onClick={toggle}
          class={classes(
            c.trigger,
            card() ? c.cardTrigger : c.plainTrigger,
            card() &&
              (props.density === 'compact' ? c.compactTriggerPadding : c.cardTriggerPadding),
            props.triggerClass
          )}
          aria-label={props.ariaLabel}
          aria-labelledby={props.ariaLabel ? undefined : labelId}
          aria-describedby={description() != null ? descriptionId : undefined}
          data-expanded={open() ? '' : undefined}
        >
          <span
            class={classes(c.indicator, card() ? c.cardIndicator : c.plainIndicator)}
            aria-hidden="true"
          >
            <Icon name={card() ? 'chevron-down' : 'chevron-right'} size={16} />
          </span>
          <Show when={props.icon}>
            <Icon name={props.icon!} size={16} class={c.icon} />
          </Show>
          <span class={c.heading}>
            <span id={labelId} class={c.label}>
              {label()}
            </span>
            <Show when={description() != null}>
              <span id={descriptionId} class={c.description}>
                {description()}
              </span>
            </Show>
          </span>
          <Show when={props.busy}>
            <Spinner size="xs" />
          </Show>
        </button>
        <Show when={actions() != null}>
          <div class={c.actions}>{actions()}</div>
        </Show>
      </div>
      <Show when={present()}>
        <div
          ref={element => {
            panel = element
          }}
          id={contentId()}
          role="region"
          aria-label={props.ariaLabel}
          aria-labelledby={props.ariaLabel ? undefined : labelId}
          class={c.content}
          hidden={!open()}
          data-grows={grows() ? '' : undefined}
          data-state={open() ? 'open' : 'closed'}
        >
          <div class="min-h-0 overflow-hidden">
            <div
              class={classes(
                c.body,
                card() && c.cardBody,
                props.padding ? c.padding[props.padding] : card() ? c.padding.md : c.plainBody,
                props.contentClass
              )}
            >
              {props.children}
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}

export type CollapsibleCardProps = Omit<CollapsibleProps, 'label' | 'variant'> & {
  title: JSX.Element
}

/** Settings/review card anatomy, composed from the same disclosure and content lifecycle. */
export function CollapsibleCard(props: CollapsibleCardProps) {
  return <Collapsible {...omit(props, 'title')} label={props.title} variant="card" />
}
