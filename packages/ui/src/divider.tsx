import { children as resolveChildren, createUniqueId, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'

interface DividerProps extends JSX.HTMLAttributes<HTMLDivElement> {
  orientation?: 'horizontal' | 'vertical'
  label?: string
  icon?: string
  /** Non-interactive content displayed between the lines; children take precedence. */
  adornment?: JSX.Element
  inset?: boolean | number | string
  spacing?: 'none' | 'xs' | 'sm' | 'md' | 'lg'
  decorative?: boolean
  /** Vertical only: span the full height of the row instead of a centered toolbar-sized line. */
  stretch?: boolean
}

/** A visual and semantic section boundary; it never owns keyboard focus. */
export function Divider(props: DividerProps) {
  const contentId = createUniqueId()
  const rest = omit(
    props,
    'orientation',
    'label',
    'icon',
    'adornment',
    'inset',
    'spacing',
    'decorative',
    'stretch',
    'class',
    'children',
    'role',
    'style',
    'aria-label',
    'aria-labelledby',
    'aria-hidden',
    'aria-orientation'
  )
  const orientation = () => props.orientation ?? 'horizontal'
  const customContent = resolveChildren(() => props.children ?? props.adornment)
  const hasCustomContent = () =>
    customContent() !== undefined && customContent() !== null && customContent() !== false
  const hasContent = () => hasCustomContent() || Boolean(props.label || props.icon)
  const insetStyle = (): JSX.HTMLAttributes<HTMLDivElement>['style'] => {
    const value =
      typeof props.inset === 'number'
        ? `${Math.max(0, props.inset)}px`
        : typeof props.inset === 'string'
          ? props.inset
          : undefined
    if (value === undefined) return props.style
    if (typeof props.style === 'string') return `--salp-divider-inset:${value};${props.style}`
    return {
      '--salp-divider-inset': value,
      ...(typeof props.style === 'object' ? props.style : {})
    }
  }
  return (
    <div
      {...rest}
      class={classes(
        layoutStyles.DIVIDER,
        layoutStyles.DIVIDER_ORIENTATION[orientation()],
        layoutStyles.DIVIDER_SPACING[orientation()][props.spacing ?? 'md'],
        props.class
      )}
      style={insetStyle()}
      data-slot="root"
      data-orientation={orientation()}
      data-spacing={props.spacing ?? 'md'}
      data-stretch={props.stretch ? '' : undefined}
      data-inset={props.inset !== undefined && props.inset !== false ? '' : undefined}
      data-content={hasContent() || undefined}
      role={props.decorative ? 'presentation' : (props.role ?? 'separator')}
      aria-hidden={props.decorative ? 'true' : props['aria-hidden']}
      aria-orientation={props.decorative ? undefined : orientation()}
      aria-label={props.decorative ? undefined : props['aria-label']}
      aria-labelledby={
        props.decorative
          ? undefined
          : (props['aria-labelledby'] ??
            (!props['aria-label'] && hasContent() ? contentId : undefined))
      }
    >
      <span class={layoutStyles.DIVIDER_LINE} data-slot="line" aria-hidden="true" />
      {hasContent() && (
        <>
          <span id={contentId} class={layoutStyles.DIVIDER_CONTENT} data-slot="content">
            {hasCustomContent() ? (
              customContent()
            ) : (
              <>
                {props.icon && <Icon name={props.icon} class="salp-divider-icon" />}
                {props.label && <span class="salp-divider-label">{props.label}</span>}
              </>
            )}
          </span>
          <span class={layoutStyles.DIVIDER_LINE} data-slot="line" aria-hidden="true" />
        </>
      )}
    </div>
  )
}
