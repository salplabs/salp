import { children, createContext, merge, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { Size } from '../appearance'
import { controlStyles as c } from '../controls.styles'

export type ControlChrome = {
  id?: string
  name?: string
  label?: JSX.Element
  ariaLabel?: string
  description?: JSX.Element
  error?: JSX.Element
  disabled?: boolean
  readOnly?: boolean
  required?: boolean
  /** Invalid state can be shown before an error message is available. */
  invalid?: boolean
  size?: Size
  class?: string
}

const SLOTS = ['label', 'description', 'error', 'leading', 'trailing'] as const

/**
 * JSX slot getters can construct owners and DOM; repeated presence checks must reuse them. A slot
 * the caller didn't pass costs nothing.
 */
export function resolveControlSlots<T extends ControlChrome>(source: T): T {
  let slots: Record<string, unknown> | undefined
  for (const name of SLOTS)
    if (name in source)
      Object.defineProperty((slots ??= {}), name, {
        enumerable: true,
        get: children(() => (source as Record<string, JSX.Element>)[name])
      })
  return slots ? (merge(source, slots) as T) : source
}

type Messages = Pick<ControlChrome, 'description' | 'error'>

/** Names the messages of `ControlMessages` and what else describes the control. */
export function describedBy(id: string, props: Messages, ...more: unknown[]) {
  let ids = ''
  for (const other of more) if (typeof other === 'string' && other) ids += `${other} `
  if (props.description) ids += `${id}-description `
  if (props.error) ids += `${id}-error `
  return ids ? ids.slice(0, -1) : undefined
}

/** What stands below a control. */
export function ControlMessages(props: { id: string; control: Messages }) {
  return (
    <>
      <Show when={props.control.description}>
        <p class={c.description} id={`${props.id}-description`}>
          {props.control.description}
        </p>
      </Show>
      <Show when={props.control.error}>
        <p class={c.error} id={`${props.id}-error`}>
          {props.control.error}
        </p>
      </Show>
    </>
  )
}

export type FieldControlAttributes = {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': 'true' | undefined
  required: boolean | undefined
  disabled?: boolean
  readonly?: boolean
}

export const FieldContext = createContext<FieldControlAttributes | null>(null)
