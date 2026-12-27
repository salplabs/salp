import { children, createContext, merge } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { Size } from '../primitives'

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

/** JSX slot getters can construct owners and DOM; repeated presence checks must reuse them. */
export function resolveControlSlots<
  T extends ControlChrome & { leading?: JSX.Element; trailing?: JSX.Element }
>(source: T) {
  const label = children(() => source.label)
  const description = children(() => source.description)
  const error = children(() => source.error)
  const leading = children(() => source.leading)
  const trailing = children(() => source.trailing)
  return merge(source, {
    get label() {
      return label()
    },
    get description() {
      return description()
    },
    get error() {
      return error()
    },
    get leading() {
      return leading()
    },
    get trailing() {
      return trailing()
    }
  })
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
