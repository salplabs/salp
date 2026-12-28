import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Resizable as UiResizable,
  ResizableHandle as UiResizableHandle,
  ResizablePanel as UiResizablePanel
} from '@ui-sdk/solid/resizable'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'

export type SplitterProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'style' | 'onChange'> & {
  orientation?: 'horizontal' | 'vertical'
  /** Each panel's share of the group, in percent and in order. */
  layout?: number[]
  defaultLayout?: number[]
  /** Every step of a drag or key press. */
  onLayoutChange?: (layout: number[]) => void
  /** Once, when the drag or key press that changed the layout ends; save here. */
  onLayoutCommit?: (layout: number[]) => void
  style?: JSX.CSSProperties
}

/**
 * Panels that share a row or column, with ui-sdk's resizable behind the handles between them:
 * pointer drags, arrow keys, Home and End, Escape to put a drag back, and the separator ARIA.
 */
export function Splitter(props: SplitterProps) {
  const rest = omit(
    props,
    'orientation',
    'layout',
    'defaultLayout',
    'onLayoutChange',
    'onLayoutCommit',
    'class',
    'style'
  )
  return (
    <UiResizable
      {...rest}
      class={classes('flex min-h-0 min-w-0', props.class)}
      style={props.style}
      orientation={props.orientation ?? 'horizontal'}
      layout={props.layout}
      defaultLayout={props.defaultLayout}
      onLayoutChange={(layout: number[]) => props.onLayoutChange?.(layout)}
      onLayoutCommit={(layout: number[]) => props.onLayoutCommit?.(layout)}
    />
  )
}

/** Percent of the group as a number, or a length like `"240px"`. */
export type SplitterSize = number | `${number}%` | `${number}px` | `${number}rem`

export type SplitterPanelProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'style'> & {
  defaultSize?: SplitterSize
  minSize?: SplitterSize
  maxSize?: SplitterSize
  style?: JSX.CSSProperties
}

export function SplitterPanel(props: SplitterPanelProps) {
  const rest = omit(props, 'class', 'style')
  return (
    <UiResizablePanel
      {...rest}
      class={classes('min-h-0 min-w-0 overflow-hidden', props.class)}
      style={props.style}
    />
  )
}

export type SplitterHandleProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children' | 'style'> & {
  label: string
  /** `gutter` sits in the gap between floating surfaces and shows its grip on hover. */
  variant?: 'default' | 'gutter'
  /** In pixels or a CSS length. */
  thickness?: number | string
  disabled?: boolean
}

export function SplitterHandle(props: SplitterHandleProps) {
  const rest = omit(props, 'label', 'variant', 'thickness', 'class')
  const thickness = () =>
    typeof props.thickness === 'number' ? `${Math.max(0, props.thickness)}px` : props.thickness
  return (
    <UiResizableHandle
      {...rest}
      aria-label={props.label}
      data-variant={props.variant ?? 'default'}
      style={thickness() ? { '--salp-resize-thickness': thickness() } : undefined}
      class={classes(
        props.variant === 'gutter' ? layoutStyles.RESIZE_GUTTER : layoutStyles.RESIZE_HANDLE,
        props.class
      )}
    >
      <span
        class={
          props.variant === 'gutter' ? layoutStyles.RESIZE_GUTTER_GRIP : layoutStyles.RESIZE_GRIP
        }
        data-slot="grip"
        aria-hidden="true"
      />
    </UiResizableHandle>
  )
}
