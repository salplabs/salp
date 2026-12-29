import { merge, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { hintRef, type HintProps } from './overlays/hint'
import { applyRest, ownProps } from './rest'

export type TooltipAreaProps = Omit<
  JSX.HTMLAttributes<HTMLElement>,
  'title' | 'children' | 'class' | 'style' | 'ref' | 'role' | 'tabindex'
> &
  Pick<HintProps, 'disabled' | 'placement' | 'delay' | 'closeDelay' | 'shortcuts'> & {
    /** Also what assistive technology calls the content. */
    content: string | undefined
    as?: 'span' | 'div'
    /** Passive content only; a control takes its hint from `Tooltip` on that control. */
    children?: JSX.Element
    class?: JSX.ClassValue
    style?: JSX.CSSProperties
    tooltipClass?: string
  }

const AREA_PROPS = ownProps(
  'as',
  'content',
  'children',
  'class',
  'style',
  'tooltipClass',
  'disabled',
  'placement',
  'delay',
  'closeDelay',
  'shortcuts'
)

/**
 * A hint on passive content, like a swatch, a count or truncated text. The anchor is a
 * tab stop named by its hint, so keyboard and screen reader users reach it too.
 */
export function TooltipArea(props: TooltipAreaProps) {
  const attach = hintRef(
    merge(props, {
      described: true,
      get class() {
        return props.tooltipClass
      }
    }) as HintProps
  )
  // A pointer-only affordance hidden from assistive tech must not become a tab stop.
  const tabindex = () => (props['aria-hidden'] === 'true' ? undefined : 0)
  const element =
    untrack(() => props.as) === 'div' ? (
      <div
        ref={attach}
        role="img"
        aria-label={props.content}
        tabindex={tabindex()}
        class={props.class}
        style={props.style}
      >
        {props.children}
      </div>
    ) : (
      <span
        ref={attach}
        role="img"
        aria-label={props.content}
        tabindex={tabindex()}
        class={props.class}
        style={props.style}
      >
        {props.children}
      </span>
    )
  applyRest(element as HTMLElement, props, AREA_PROPS)
  return element
}
