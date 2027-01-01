import { children, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'

interface CardProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: JSX.Element
  description?: JSX.Element
  header?: JSX.Element
  actions?: JSX.Element
  footer?: JSX.Element
}

export function Card(props: CardProps) {
  const rest = omit(
    props,
    'title',
    'description',
    'header',
    'actions',
    'footer',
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
    <div {...rest} class={classes(primitiveStyles.CARD, props.class)} data-slot="root">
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
