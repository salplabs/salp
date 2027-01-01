import { children, createMemo, createSignal, omit, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { agentStyles as s } from './agent.styles'
import { ResizeHandle } from './resize-handle'
import { useMorphFit } from './morph/surface'
import { classes } from './classes'

type AgentPanelProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children' | 'title' | 'role'> & {
  ariaLabel?: string
  children?: JSX.Element
  composer: JSX.Element
  footer?: JSX.Element
  /** Size the scrolling body to the latest `AgentMessage role="user"` turn and follow its newest reply item; earlier turns stay one scroll away. */
  fitLastTurn?: boolean
  /** Show a top-edge grip that resizes the body; double-click returns to the fitted height. */
  resizable?: boolean
}

const BODY_MIN = 96
/** Matches the body's top padding (`pt-4`). */
const BODY_INSET = 16
const bodyMax = () =>
  Math.max(BODY_MIN, Math.round((typeof innerHeight === 'number' ? innerHeight : 800) * 0.62))

/** Nonmodal summon composition; services, approval state and prompt ownership stay with the caller. */
export function AgentPanel(props: AgentPanelProps) {
  const rest = omit(
    props,
    'ariaLabel',
    'children',
    'composer',
    'footer',
    'class',
    'fitLastTurn',
    'resizable'
  )
  const body = children(() => props.children)
  const footer = children(() => props.footer)
  const hasBody = createMemo(() => body.toArray().length > 0)
  const [fitted, setFitted] = createSignal<number | null>(null)
  const [manual, setManual] = createSignal<number | null>(null)
  /** Height the capped panel leaves its body beside the composer and footer. */
  const [room, setRoom] = createSignal(Infinity)
  const limit = (available: number) => Math.max(BODY_MIN, Math.min(bodyMax(), available))
  // A manual size honours the minimum; a fitted body is exactly its latest turn, so an empty thread collapses to the composer.
  const resolve = (own: number | null, value: number | null, available: number) =>
    own != null
      ? Math.min(limit(available), Math.max(BODY_MIN, Math.ceil(own)))
      : value == null
        ? null
        : Math.min(limit(available), Math.ceil(value))
  const height = createMemo(() => resolve(manual(), fitted(), room()))
  let panel: HTMLDivElement | undefined
  let composer: HTMLDivElement | undefined
  let scroller: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined
  let pinned = true
  let turnCount = 0
  const measure = () => {
    if (!props.fitLastTurn || !scroller || !content) return
    // Nothing rendered: the padded body folds away so the panel frames only its composer.
    if (!content.childElementCount) {
      setManual(null)
      fit(0, null)
      return
    }
    const turns = content.querySelectorAll<HTMLElement>('[data-agent-message="user"]')
    const last = turns[turns.length - 1]
    const top = last ? last.getBoundingClientRect().top - content.getBoundingClientRect().top : 0
    // The latest prompt keeps the body's top inset above it, like the first turn does.
    const inset = Math.min(top, BODY_INSET)
    // A new prompt always returns the reader to the latest turn.
    if (turns.length !== turnCount) {
      turnCount = turns.length
      pinned = true
    }
    fit(content.scrollHeight - top + inset, untrack(manual))
    // Follow the newest reply item (message, tool call, action) after the prompt, falling back to the prompt itself.
    const bodies = content.querySelectorAll<HTMLElement>('[data-agent-turn-body]')
    const item = bodies[bodies.length - 1]?.lastElementChild
    const anchor =
      item && (!last || last.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING)
        ? item.getBoundingClientRect().top - content.getBoundingClientRect().top
        : top
    // Show the turn's end when it fits, otherwise the anchor's start; scrolling away pauses this.
    if (pinned)
      queueMicrotask(() => {
        if (!scroller) return
        scroller.scrollTop = Math.min(
          scroller.scrollHeight - scroller.clientHeight,
          Math.max(0, anchor - inset)
        )
      })
  }
  const measureRoom = () => {
    const max = panel ? parseFloat(getComputedStyle(panel).maxHeight) : NaN
    if (!Number.isFinite(max)) return Infinity
    const footerHeight = panel!.querySelector<HTMLElement>(':scope > footer')?.offsetHeight ?? 0
    return Math.floor(max - (composer?.offsetHeight ?? 0) - footerHeight)
  }
  // Apply the height before the next layout read: an opening morph measures its target in the same task, ahead of the render flush.
  const fit = (value: number, own: number | null) => {
    const available = measureRoom()
    setFitted(value)
    setRoom(available)
    const next = resolve(own, value, available)
    if (scroller && next != null) scroller.style.height = `${next}px`
  }
  useMorphFit(measure)
  let observer: ResizeObserver | undefined
  const watch = () => {
    observer?.disconnect()
    if (content) observer?.observe(content)
    // A growing draft takes room from the body, which must refit and keep following the reply.
    if (composer) observer?.observe(composer)
  }
  onSettled(() => {
    if (typeof ResizeObserver !== 'function') return
    observer = new ResizeObserver(measure)
    watch()
    return () => observer?.disconnect()
  })
  return (
    <div
      {...rest}
      ref={[
        element => {
          panel = element
        },
        props.ref
      ]}
      role="dialog"
      aria-modal="false"
      aria-label={props.ariaLabel ?? props['aria-label'] ?? 'Ask the agent'}
      tabindex={props.tabindex ?? -1}
      class={classes(s.panel, props.class)}
    >
      <Show when={props.resizable && hasBody()}>
        <ResizeHandle
          class={s.grip}
          orientation="vertical"
          direction={-1}
          label="Resize conversation"
          value={height() ?? BODY_MIN}
          min={BODY_MIN}
          max={limit(room())}
          onValueChange={setManual}
          onReset={() => setManual(null)}
          hidden={!height()}
        />
      </Show>
      <Show when={hasBody()}>
        <div
          ref={element => {
            scroller = element
          }}
          class={classes(s.body, props.fitLastTurn && s.fitBody)}
          style={props.fitLastTurn && height() != null ? { height: `${height()}px` } : undefined}
          onWheel={() => {
            pinned = false
          }}
          onTouchMove={() => {
            pinned = false
          }}
          onKeyDown={() => {
            pinned = false
          }}
        >
          <div
            ref={element => {
              content = element
              watch()
              queueMicrotask(measure)
            }}
            class={s.bodyContent}
          >
            {body()}
          </div>
        </div>
      </Show>
      <div
        ref={element => {
          composer = element
        }}
        class={s.panelComposer}
      >
        {props.composer}
      </div>
      <Show when={footer()}>
        <footer class={s.footer}>{footer()}</footer>
      </Show>
    </div>
  )
}
