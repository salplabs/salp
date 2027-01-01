import { children as resolveChildren, createUniqueId, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'

export interface PanelProps extends Omit<JSX.HTMLAttributes<HTMLElement>, 'title'> {
  title?: JSX.Element
  description?: JSX.Element
  header?: JSX.Element
  actions?: JSX.Element
  footer?: JSX.Element
}

export function Panel(props: PanelProps) {
  const header = resolveChildren(() => props.header)
  const title = resolveChildren(() => props.title)
  const description = resolveChildren(() => props.description)
  const actions = resolveChildren(() => props.actions)
  const footer = resolveChildren(() => props.footer)
  const id = createUniqueId()
  const rest = omit(
    props,
    'title',
    'description',
    'header',
    'actions',
    'footer',
    'class',
    'children',
    'aria-labelledby',
    'aria-describedby'
  )
  return (
    <section
      {...rest}
      data-slot="root"
      class={classes(layoutStyles.PANEL, props.class)}
      aria-labelledby={
        props['aria-labelledby'] ?? (!header() && title() ? `${id}-title` : undefined)
      }
      aria-describedby={
        props['aria-describedby'] ?? (!header() && description() ? `${id}-description` : undefined)
      }
    >
      {header() ??
        ((title() || description() || actions()) && (
          <PanelHeader
            title={title()}
            description={description()}
            titleId={`${id}-title`}
            descriptionId={`${id}-description`}
            actions={actions()}
          />
        ))}
      <div class="salp-panel-body min-h-0 min-w-0 flex-1 overflow-auto" data-slot="body">
        {props.children}
      </div>
      {footer() && (
        <div class={layoutStyles.PANEL_FOOTER} data-slot="footer">
          {footer()}
        </div>
      )}
    </section>
  )
}

interface PanelHeaderProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: JSX.Element
  description?: JSX.Element
  actions?: JSX.Element
  titleId?: string
  descriptionId?: string
}

export function PanelHeader(props: PanelHeaderProps) {
  const title = resolveChildren(() => props.title)
  const description = resolveChildren(() => props.description)
  const actions = resolveChildren(() => props.actions)
  const rest = omit(
    props,
    'title',
    'description',
    'actions',
    'titleId',
    'descriptionId',
    'class',
    'children'
  )
  return (
    <div {...rest} data-slot="header" class={classes(layoutStyles.PANEL_HEADER, props.class)}>
      <div class="salp-panel-heading min-w-0">
        {title() && (
          <div id={props.titleId} class={layoutStyles.PANEL_TITLE} data-slot="title">
            {title()}
          </div>
        )}
        {description() && (
          <div
            id={props.descriptionId}
            class={layoutStyles.PANEL_DESCRIPTION}
            data-slot="description"
          >
            {description()}
          </div>
        )}
        {props.children}
      </div>
      {actions() && (
        <div class="salp-panel-actions flex shrink-0 items-center gap-1" data-slot="actions">
          {actions()}
        </div>
      )}
    </div>
  )
}
