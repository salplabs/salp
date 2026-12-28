import { createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { PanelSection } from '../section'
import { classes } from '../classes'
export type InspectorSectionProps = {
  label: string
  icon?: string
  description?: string
  actions?: JSX.Element
  /** Show icon actions only while the section is hovered or focused. Leave off for status such as badges or switches. */
  revealActions?: boolean
  /** Secondary heading text such as an identifier, shown after the label. */
  meta?: JSX.Element
  /** Collapsible sections toggle from their header, like sidebar sections. */
  collapsible?: boolean
  defaultOpen?: boolean
  /** Set to control the open state; `onOpenChange` then reports every toggle. */
  open?: boolean
  onOpenChange?(open: boolean): void
  /** `dense` suits narrow studio side panels. */
  density?: 'default' | 'dense'
  children?: JSX.Element
  class?: string
}
/**
 * A restrained inspector group shared by viewport and document editors. It
 * is a sidebar section in look: the same header, divider and action reveal.
 */
export function InspectorSection(props: InspectorSectionProps) {
  const [ownOpen, setOwnOpen] = createSignal(untrack(() => props.defaultOpen ?? true))
  const open = () => props.open ?? ownOpen()
  const dense = () => props.density === 'dense'
  return (
    <PanelSection
      title={props.label}
      icon={props.icon}
      extra={
        <Show when={props.meta}>
          <span class="min-w-0 truncate font-normal text-[var(--salp-text-dimmed)]">
            {props.meta}
          </span>
        </Show>
      }
      open={props.collapsible ? open() : undefined}
      onOpenChange={next => {
        setOwnOpen(next)
        props.onOpenChange?.(next)
      }}
      headerActions={props.actions}
      actionsAlwaysVisible={!props.revealActions}
      actionsWhenCollapsed
      ariaLabel={props.collapsible ? undefined : props.label}
      bodyLabel={props.collapsible ? props.label : undefined}
      class={props.class}
      bodyClass={dense() ? 'space-y-1.5 px-3 pb-2' : 'space-y-2 px-3 pb-3'}
    >
      <Show when={props.description}>
        <p
          class={classes(
            'leading-relaxed text-[var(--salp-text-muted)]',
            dense() ? 'text-2xs' : 'text-xs'
          )}
        >
          {props.description}
        </p>
      </Show>
      {props.children}
    </PanelSection>
  )
}
