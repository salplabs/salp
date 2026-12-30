import { omit, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { bindDrag } from '@ui-sdk/core'
import * as layoutStyles from './layout.styles'
import { classes } from './classes'

export interface ResizeHandleProps extends Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'children' | 'onPointerDown' | 'onKeyDown'
> {
  /** Size of the controlled pane, in pixels or in the unit of `pixelsPerUnit`. */
  value: number
  /** For a size in percent: how many pixels one is. Read once when a drag starts. */
  pixelsPerUnit?: () => number
  onValueChange: (value: number) => void
  min?: number
  max?: number
  /** Axis along which the panels are laid out. */
  orientation?: 'horizontal' | 'vertical'
  /** Use -1 when the controlled pane follows the handle. */
  direction?: 1 | -1
  step?: number
  pageStep?: number
  disabled?: boolean
  label?: string
  onResizeEnd?: (value: number) => void
  /** Double-click and Enter put the panes back to their default sizes. */
  onReset?: () => void
  variant?: 'default' | 'gutter'
  /** Runtime geometry, in pixels or a CSS length. */
  thickness?: number | string
}

/** Controlled splitter: ui-sdk tracks the drag, Escape restores the size, and arrows step it. */
export function ResizeHandle(props: ResizeHandleProps) {
  const rest = omit(
    props,
    'value',
    'pixelsPerUnit',
    'onValueChange',
    'min',
    'max',
    'orientation',
    'direction',
    'step',
    'pageStep',
    'disabled',
    'label',
    'onResizeEnd',
    'onReset',
    'variant',
    'thickness',
    'style',
    'class',
    'tabindex',
    'role'
  )
  let stopDrag: (() => void) | undefined
  const clamp = (value: number) =>
    Math.min(Math.max(props.min ?? 0, props.max ?? Infinity), Math.max(props.min ?? 0, value))

  /** Which way the pane grows along the axis; right to left turns the row around. */
  const towards = (element: Element) =>
    (props.direction ?? 1) *
    ((props.orientation ?? 'horizontal') === 'horizontal' &&
    getComputedStyle(element).direction === 'rtl'
      ? -1
      : 1)

  onSettled(() => () => stopDrag?.())

  const onPointerDown: JSX.EventHandler<HTMLDivElement, PointerEvent> = event => {
    if (props.disabled || event.button !== 0) return
    event.preventDefault()
    stopDrag?.()
    const element = event.currentTarget
    const axis = props.orientation ?? 'horizontal'
    const startPoint = axis === 'horizontal' ? event.clientX : event.clientY
    const startValue = props.value
    const direction = towards(element) / (props.pixelsPerUnit?.() || 1)
    let lastValue = startValue
    element.focus()
    element.setAttribute('data-resizing', '')
    const finish = () => {
      element.removeAttribute('data-resizing')
      stopDrag = undefined
    }
    // ui-sdk follows the pointer with capture and document listeners, a move per frame.
    const stop = bindDrag(element, event, {
      cancelOnEscape: true,
      onMove: ({ x, y }) => {
        lastValue = clamp(startValue + ((axis === 'horizontal' ? x : y) - startPoint) * direction)
        props.onValueChange(lastValue)
      },
      onEnd: (end, canceled) => {
        finish()
        // Escape puts the pane back; a pointer the browser takes over keeps where it got to.
        if (canceled && end.type !== 'pointercancel' && lastValue !== startValue) {
          lastValue = startValue
          props.onValueChange(startValue)
        }
        props.onResizeEnd?.(lastValue)
      }
    })
    stopDrag = () => {
      stop()
      finish()
    }
  }

  const onKeyDown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = event => {
    if (props.disabled) return
    const horizontal = (props.orientation ?? 'horizontal') === 'horizontal'
    const step = event.shiftKey ? (props.pageStep ?? (props.step ?? 10) * 10) : (props.step ?? 10)
    let value: number
    if (event.key === (horizontal ? 'ArrowLeft' : 'ArrowUp'))
      value = props.value - step * towards(event.currentTarget)
    else if (event.key === (horizontal ? 'ArrowRight' : 'ArrowDown'))
      value = props.value + step * towards(event.currentTarget)
    else if (event.key === 'Enter' && props.onReset) {
      event.preventDefault()
      props.onReset()
      return
    } else if (event.key === 'Home') value = props.min ?? 0
    else if (event.key === 'End' && Number.isFinite(props.max)) value = props.max!
    else return
    event.preventDefault()
    const next = clamp(value)
    props.onValueChange(next)
    props.onResizeEnd?.(next)
  }

  const geometry = () => {
    const thickness =
      typeof props.thickness === 'number' ? `${Math.max(0, props.thickness)}px` : props.thickness
    if (!thickness) return props.style
    return typeof props.style === 'string'
      ? `--salp-resize-thickness:${thickness};${props.style}`
      : { '--salp-resize-thickness': thickness, ...props.style }
  }
  return (
    <div
      {...rest}
      data-slot="handle"
      data-variant={props.variant ?? 'default'}
      style={geometry()}
      class={classes(
        props.variant === 'gutter' ? layoutStyles.RESIZE_GUTTER : layoutStyles.RESIZE_HANDLE,
        props.class
      )}
      role="separator"
      aria-label={props.label ?? 'Resize panel'}
      aria-disabled={props.disabled ? 'true' : undefined}
      aria-orientation={
        (props.orientation ?? 'horizontal') === 'horizontal' ? 'vertical' : 'horizontal'
      }
      aria-valuenow={props.value}
      aria-valuemin={props.min ?? 0}
      aria-valuemax={Number.isFinite(props.max) ? props.max : undefined}
      aria-valuetext={`${Math.round(props.value)} ${props.pixelsPerUnit ? 'percent' : 'pixels'}`}
      tabindex={props.disabled ? -1 : (props.tabindex ?? 0)}
      data-orientation={props.orientation ?? 'horizontal'}
      data-disabled={props.disabled || undefined}
      onPointerDown={onPointerDown}
      onDblClick={() => props.onReset?.()}
      onKeyDown={onKeyDown}
    >
      <span
        class={
          props.variant === 'gutter' ? layoutStyles.RESIZE_GUTTER_GRIP : layoutStyles.RESIZE_GRIP
        }
        data-slot="grip"
        aria-hidden="true"
      />
    </div>
  )
}
