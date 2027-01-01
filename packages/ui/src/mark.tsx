import type { JSX } from '@solidjs/web'
import { classes } from './classes'

/** The one search-match highlight: an accent tint that stays legible in both themes. */
const MARK_CLASS =
  'salp-mark rounded-[3px] bg-[color-mix(in_oklab,var(--salp-accent)_24%,transparent)] px-px font-medium text-[var(--salp-text-highlighted)]'
export function Mark(props: { children: JSX.Element; class?: JSX.ClassValue }) {
  return (
    <mark class={props.class ? classes(MARK_CLASS, props.class) : MARK_CLASS}>
      {props.children}
    </mark>
  )
}
