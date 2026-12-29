import { children as resolveChildren, createUniqueId, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './primitives'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

export interface ToolbarRowProps extends JSX.HTMLAttributes<HTMLDivElement> {
  orientation?: 'horizontal' | 'vertical'
}

const TOOLBAR_ROW_PROPS = ownProps('orientation', 'class', 'children', 'role')

/** A visual row of controls in their regular tab order; use `Toolbar` for one tab stop with arrow keys. */
export function ToolbarRow(props: ToolbarRowProps) {
  const element = (
    <div
      role={props.role ?? 'group'}
      data-slot="root"
      class={classes(layoutStyles.TOOLBAR, props.class)}
      data-orientation={props.orientation ?? 'horizontal'}
    >
      {props.children}
    </div>
  )
  applyRest(element as HTMLDivElement, props, TOOLBAR_ROW_PROPS)
  return element
}

export function Sidebar(props: JSX.HTMLAttributes<HTMLElement>) {
  const rest = omit(props, 'class', 'children')
  return (
    <aside {...rest} data-slot="root" class={classes(layoutStyles.SIDEBAR, props.class)}>
      {props.children}
    </aside>
  )
}

export interface WorkbenchLayoutProps extends JSX.HTMLAttributes<HTMLDivElement> {
  header?: JSX.Element
  activityBar?: JSX.Element
  sidebar?: JSX.Element
  statusBar?: JSX.Element
}

/** Workbench chrome slots leave editor and project ownership with the host. */
export function WorkbenchLayout(props: WorkbenchLayoutProps) {
  const header = resolveChildren(() => props.header)
  const activityBar = resolveChildren(() => props.activityBar)
  const statusBar = resolveChildren(() => props.statusBar)
  const rest = omit(props, 'header', 'activityBar', 'sidebar', 'statusBar', 'children', 'class')
  return (
    <div {...rest} data-slot="root" class={classes(layoutStyles.WORKBENCH, props.class)}>
      {header() && (
        <div class="salp-workbench-header shrink-0" data-slot="header">
          {header()}
        </div>
      )}
      <div class="salp-workbench-body flex min-h-0 flex-1 overflow-hidden" data-slot="body">
        {activityBar() && (
          <nav class="salp-activity-bar flex shrink-0 flex-col" aria-label="Workbench">
            {activityBar()}
          </nav>
        )}
        {props.sidebar}
        {props.children}
      </div>
      {statusBar() && (
        <footer class="salp-status-bar shrink-0" data-slot="statusBar">
          {statusBar()}
        </footer>
      )}
    </div>
  )
}

export function WorkbenchMain(props: JSX.HTMLAttributes<HTMLElement>) {
  const rest = omit(props, 'class', 'children')
  return (
    <main
      {...rest}
      data-slot="root"
      class={classes(
        'salp-workbench-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
        props.class
      )}
    >
      {props.children}
    </main>
  )
}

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

export interface PanelHeaderProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> {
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

export interface DividerProps extends JSX.HTMLAttributes<HTMLDivElement> {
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

/** Compatibility name; existing bare separators retain their zero-spacing default. */
export type SeparatorProps = DividerProps
export function Separator(props: SeparatorProps) {
  return <Divider {...props} spacing={props.spacing ?? 'none'} />
}

export interface ScrollAreaProps extends JSX.HTMLAttributes<HTMLDivElement> {
  orientation?: 'vertical' | 'horizontal' | 'both'
}

export function ScrollArea(props: ScrollAreaProps) {
  const rest = omit(props, 'orientation', 'class', 'children', 'tabindex')
  return (
    <div
      {...rest}
      data-slot="viewport"
      class={classes(
        layoutStyles.SCROLL_AREA,
        layoutStyles.SCROLL_ORIENTATION[props.orientation ?? 'vertical'],
        props.class
      )}
      data-orientation={props.orientation ?? 'vertical'}
      tabindex={props.tabindex ?? 0}
    >
      {props.children}
    </div>
  )
}

export { ResizeHandle, type ResizeHandleProps } from './resize-handle'
export {
  Splitter,
  SplitterHandle,
  SplitterPanel,
  type SplitterHandleProps,
  type SplitterPanelProps,
  type SplitterProps,
  type SplitterSize
} from './splitter'
