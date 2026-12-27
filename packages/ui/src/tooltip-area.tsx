import { merge, omit, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Tooltip, type TooltipProps } from './overlays/tooltip'

export type TooltipAreaProps = Omit<
  JSX.HTMLAttributes<HTMLElement>,
  'title' | 'children' | 'class' | 'style' | 'ref' | 'role' | 'tabindex'
> &
  Pick<
    TooltipProps,
    | 'content'
    | 'disabled'
    | 'open'
    | 'onOpenChange'
    | 'placement'
    | 'delay'
    | 'closeDelay'
    | 'shortcuts'
  > & {
    as?: 'span' | 'div'
    /** Passive content only; a control takes its hint from `Tooltip` on that control. */
    children?: JSX.Element
    class?: JSX.ClassValue
    style?: JSX.CSSProperties
    tooltipClass?: string
  }

/**
 * A hint on passive content, like a swatch, a count or truncated text. The anchor is a
 * tab stop named by its hint, so keyboard and screen reader users reach it too.
 */
export function TooltipArea(props: TooltipAreaProps) {
  const tag = untrack(() => props.as ?? 'span')
  const rest = omit(
    props,
    'as',
    'content',
    'children',
    'class',
    'style',
    'tooltipClass',
    'disabled',
    'open',
    'onOpenChange',
    'placement',
    'delay',
    'closeDelay',
    'shortcuts'
  )
  return (
    <Tooltip
      type="label"
      content={props.content}
      disabled={props.disabled}
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement={props.placement}
      delay={props.delay}
      closeDelay={props.closeDelay}
      shortcuts={props.shortcuts}
      class={props.tooltipClass}
      trigger={attributes => {
        const anchor = merge(attributes as JSX.HTMLAttributes<HTMLElement>, rest, {
          role: 'img' as const,
          get tabindex() {
            // A pointer-only affordance hidden from assistive tech must not become a tab stop.
            return props['aria-hidden'] === 'true' ? undefined : 0
          },
          get class() {
            return props.class
          },
          get style() {
            return props.style
          }
        })
        return tag === 'div' ? (
          <div {...(anchor as JSX.HTMLAttributes<HTMLDivElement>)}>{props.children}</div>
        ) : (
          <span {...anchor}>{props.children}</span>
        )
      }}
    />
  )
}
