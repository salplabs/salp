import {
  children,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  omit,
  Show,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Collapsible as UiCollapsible,
  CollapsiblePanel,
  CollapsibleTrigger
} from '@ui-sdk/solid/collapsible'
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
  /** Lazily mount once, then retain drafts while hidden. Defaults to true. */
  keepMounted?: boolean
  /** Set false to mount hidden content before the first opening. Defaults to true. */
  lazyMount?: boolean
  variant?: 'plain' | 'card'
  density?: 'comfortable' | 'compact'
  padding?: 'none' | 'sm' | 'md'
  headerClass?: JSX.ClassValue
  triggerClass?: JSX.ClassValue
  contentClass?: JSX.ClassValue
  children: JSX.Element
}

/** ui-sdk's disclosure: a button, a named region, and closed content retained hidden. */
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
    'keepMounted',
    'lazyMount',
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
  const [localOpen, setLocalOpen] = createSignal(untrack(() => props.defaultOpen ?? false))
  const open = createMemo(() => props.open ?? localOpen())
  // Lazily mounted on first open, then retained so drafts survive while hidden.
  const [present, setPresent] = createSignal(untrack(() => open() || props.lazyMount === false))
  // Eagerly mounted content stays until it has opened once; `keepMounted={false}` releases it after.
  const [opened, setOpened] = createSignal(untrack(() => open()))
  const card = createMemo(() => props.variant === 'card')
  const unavailable = createMemo(() => !!(props.triggerDisabled || props.disabled || props.busy))
  const label = children(() => props.label)
  const description = children(() => props.description)
  const actions = children(() => props.actions)
  let trigger: HTMLButtonElement | undefined
  let panel: HTMLDivElement | undefined
  createEffect(
    () => open(),
    expanded => {
      if (!expanded) return
      setPresent(true)
      setOpened(true)
    }
  )
  return (
    <UiCollapsible
      {...(rest as Omit<typeof rest, 'style'>)}
      style={props.style || undefined}
      class={classes(c.root, card() && c.card, props.class)}
      data-state={open() ? 'open' : 'closed'}
      aria-busy={props.busy ? 'true' : undefined}
      open={open()}
      disabled={unavailable()}
      onOpenChange={next =>
        untrack(() => {
          if (!next && panel?.contains(document.activeElement))
            trigger?.focus({ preventScroll: true })
          if (props.open === undefined) setLocalOpen(next)
          props.onOpenChange?.(next)
        })
      }
    >
      <div
        class={classes(
          c.header,
          card() ? (props.density === 'compact' ? c.compactHeader : c.cardHeader) : c.plainHeader,
          props.headerClass
        )}
      >
        <CollapsibleTrigger
          ref={(element: HTMLButtonElement) => {
            trigger = element
          }}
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
        </CollapsibleTrigger>
        <Show when={actions() != null}>
          <div class={c.actions}>{actions()}</div>
        </Show>
      </div>
      <Show when={present()}>
        <CollapsiblePanel
          ref={(element: HTMLDivElement) => {
            panel = element
          }}
          keepMounted={props.keepMounted !== false || !opened()}
          id={props.contentId}
          role="region"
          aria-label={props.ariaLabel}
          aria-labelledby={props.ariaLabel ? undefined : labelId}
          class={c.content}
          data-state={open() ? 'open' : 'closed'}
        >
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
        </CollapsiblePanel>
      </Show>
    </UiCollapsible>
  )
}

export type CollapsibleCardProps = Omit<CollapsibleProps, 'label' | 'variant'> & {
  title: JSX.Element
}

/** Settings/review card anatomy, composed from the same disclosure and content lifecycle. */
export function CollapsibleCard(props: CollapsibleCardProps) {
  return <Collapsible {...omit(props, 'title')} label={props.title} variant="card" />
}

/**
 * Unstyled disclosure parts for a custom layout, like a section whose header holds the trigger
 * beside other actions. `Collapsible` covers the common header and panel.
 */
export {
  Collapsible as Disclosure,
  CollapsiblePanel as DisclosurePanel,
  CollapsibleTrigger as DisclosureTrigger
} from '@ui-sdk/solid/collapsible'
