import { createMemo, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { keyboardCombo, keyboardKey, type KeyboardPlatform } from './keyboard-key'
import { classes } from './classes'

interface KbdProps extends JSX.HTMLAttributes<HTMLElement> {
  /** Canonical key alias; string children use the same platform-aware formatting. */
  value?: string
  /** A whole combination in one key cap, like `['⌘', 'C']`; wins over `value`. */
  keys?: readonly string[]
  platform?: KeyboardPlatform
  size?: 'xs' | 'sm' | 'md'
}

export function Kbd(props: KbdProps) {
  const rest = omit(
    props,
    'value',
    'keys',
    'platform',
    'size',
    'class',
    'children',
    'aria-label',
    'title'
  )
  const key = createMemo(() => {
    if (props.keys?.length) return keyboardCombo(props.keys, props.platform)
    const value = props.value ?? props.children
    return typeof value === 'string'
      ? keyboardKey(value, props.platform)
      : { label: value, description: undefined }
  })
  return (
    <kbd
      {...rest}
      class={classes(primitiveStyles.KBD, props.class)}
      aria-label={props['aria-label'] ?? key().description}
      data-slot="base"
      data-size={props.size ?? 'sm'}
    >
      {key().label}
    </kbd>
  )
}
