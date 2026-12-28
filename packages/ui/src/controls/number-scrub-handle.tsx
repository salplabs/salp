import { onSettled, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ToolbarButton } from '../toolbar'
import { scrubPrecision, startNumberScrub } from './number-scrub'
import { classes } from '../classes'

export type NumberScrubHandleProps = {
  value: number
  onValueChange(value: number): void
  label: string
  step?: number
  min?: number
  max?: number
  disabled?: boolean
  readOnly?: boolean
  class?: string
  onScrubStart?(): void
  /** Cancellation restores the initial value; disposal ends the gesture without writing. */
  onScrubEnd?(value: number, cancelled: boolean): void
}

/** A drag handle for number-like inputs that are not plain numbers, such as expressions; hosts keep values and undo grouping. */
export function NumberScrubHandle(props: NumberScrubHandleProps) {
  let stop: ((cancelled: boolean, restore?: boolean) => void) | undefined
  const blocked = () => props.disabled || props.readOnly
  const clamp = (value: number) =>
    Math.max(props.min ?? -Infinity, Math.min(props.max ?? Infinity, Number(value.toPrecision(12))))
  const step = () => (Number.isFinite(props.step) && props.step! > 0 ? props.step! : 1)
  const begin: JSX.EventHandler<HTMLButtonElement, PointerEvent> = event =>
    untrack(() => {
      if (event.button !== 0 || blocked()) return
      event.preventDefault()
      stop?.(true)
      stop = startNumberScrub(event, {
        value: props.value,
        step: step(),
        clamp,
        blocked,
        onStart: props.onScrubStart,
        onChange: value => props.onValueChange(value),
        onEnd: props.onScrubEnd
      })
    })
  const keyboard: JSX.EventHandler<HTMLButtonElement, KeyboardEvent> = event =>
    untrack(() => {
      if (
        blocked() ||
        !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
      )
        return
      let next: number
      if (event.key === 'Home') {
        if (props.min === undefined) return
        next = props.min
      } else if (event.key === 'End') {
        if (props.max === undefined) return
        next = props.max
      } else
        next =
          props.value +
          (event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 1) *
            step() *
            scrubPrecision(event)
      event.preventDefault()
      props.onScrubStart?.()
      next = clamp(next)
      props.onValueChange(next)
      props.onScrubEnd?.(next, false)
    })
  onSettled(() => () => stop?.(true, false))
  return (
    <ToolbarButton
      icon="move-horizontal"
      label={props.label}
      size="xs"
      disabled={props.disabled || props.readOnly}
      class={classes(
        'salp-number-scrub-handle touch-none cursor-ew-resize select-none',
        props.class
      )}
      onPointerDown={begin}
      onKeyDown={keyboard}
    />
  )
}
