import { children, createMemo, createSignal, For, omit, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Kbd } from './primitives'
import { STATUS_TONES, type AgentStatusTone } from './status-tone'
export type { AgentStatusTone } from './status-tone'
import { agentStyles as s } from './agent.styles'
import { ResizeHandle } from './resize-handle'
import { useMorphFit } from './morph/surface'
import { MorphDockPill } from './morph/dock-pill'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

export type AgentPillProps = Omit<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'title'
> & {
  label: string
  icon?: string
  /** Activity remains clickable while busy. */
  busy?: boolean
  shortcuts?: readonly string[]
  /** `sm` fits inline chrome such as a status bar. */
  size?: 'md' | 'sm'
}

/** The agent's activity pill: a `MorphDockPill` with its label and shortcut. */
export function AgentPill(props: AgentPillProps) {
  const rest = omit(props, 'label', 'icon', 'shortcuts')
  return (
    <MorphDockPill {...rest} icon={props.icon ?? 'sparkles'}>
      <span class={s.label}>{props.label}</span>
      <Show when={props.shortcuts?.length}>
        <span class={s.shortcuts}>
          <Kbd keys={props.shortcuts} size="xs" />
        </span>
      </Show>
    </MorphDockPill>
  )
}

export type AgentPanelProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'children' | 'title' | 'role'
> & {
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
          onDblClick={() => setManual(null)}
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

export type AgentComposerFrameProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Shared prompt surface; the caller composes its input, context chips and model/actions row. */
export function AgentComposerFrame(props: AgentComposerFrameProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.composer, props.class)}>
      {props.children}
    </div>
  )
}

export type AgentComposerToolbarProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Model, context and send controls share one row under the draft. */
export function AgentComposerToolbar(props: AgentComposerToolbarProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.composerToolbar, props.class)}>
      {props.children}
    </div>
  )
}

export type AgentWorkspaceProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
  header: JSX.Element
  children: JSX.Element
  context?: JSX.Element
  composer: JSX.Element
}

/** Thread chrome keeps its composer docked while transcript and review context scroll independently. */
export function AgentWorkspace(props: AgentWorkspaceProps) {
  const rest = omit(props, 'header', 'children', 'context', 'composer', 'class')
  const context = children(() => props.context)
  return (
    <div {...rest} class={classes(s.workspace, props.class)}>
      <header class={s.workspaceHeader}>{props.header}</header>
      <div class={s.workspaceTranscript}>{props.children}</div>
      <div class={s.workspaceDock}>
        <Show when={context.toArray().length}>
          <div class={s.workspaceContext} data-agent-context>
            {context()}
          </div>
        </Show>
        {props.composer}
      </div>
    </div>
  )
}

export type AgentThreadHeaderProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'title' | 'children'
> & {
  title: JSX.Element
  /** Quiet facts under the title, such as the model. */
  status: JSX.Element
  /** The one thing to know now, such as "Needs approval". Its changes are announced. */
  state?: { label: string; tone: AgentStatusTone; busy?: boolean } | null
  actions?: JSX.Element
}

/** A thread's status as a dot and its label. */
export function AgentStatus(props: { label: string; tone: AgentStatusTone; busy?: boolean }) {
  return (
    <span class="inline-flex min-w-0 items-center gap-1.5">
      <span
        aria-hidden="true"
        class={classes(
          s.statusDot,
          STATUS_TONES[props.tone],
          props.busy && 'motion-safe:animate-[salp-pulse_1.6s_ease-in-out_infinite]'
        )}
      />
      <span class="truncate">{props.label}</span>
    </span>
  )
}

/** Compact thread chrome: title, live status, and trailing actions. */
export function AgentThreadHeader(props: AgentThreadHeaderProps) {
  const rest = omit(props, 'title', 'status', 'state', 'actions', 'class')
  const actions = children(() => props.actions)
  return (
    <div {...rest} class={classes(s.header, props.class)}>
      <div class={s.headerCopy}>
        <h2 class={s.headerTitle}>{props.title}</h2>
        <p class={s.headerStatus}>
          <span role="status" class="min-w-0 empty:hidden">
            <Show when={props.state}>
              {state => (
                <AgentStatus label={state().label} tone={state().tone} busy={state().busy} />
              )}
            </Show>
          </span>
          <Show when={props.state && props.status}>
            <span aria-hidden="true">·</span>
          </Show>
          <span class="truncate">{props.status}</span>
        </p>
      </div>
      <Show when={actions()}>
        <div class={s.headerActions}>{actions()}</div>
      </Show>
    </div>
  )
}

export type AgentQueuedMessageProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
  text: string
  children?: JSX.Element
  actions?: JSX.Element
}

/** A queued intent and its captured context remain separate from immediate steering actions. */
export function AgentQueuedMessage(props: AgentQueuedMessageProps) {
  const rest = omit(props, 'text', 'children', 'actions', 'class')
  return (
    <div {...rest} class={classes(s.queued, props.class)}>
      <Icon name="corner-down-right" size={13} class="shrink-0" />
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <p class="truncate">Next: {props.text}</p>
        {props.children}
      </div>
      <div class="flex shrink-0 items-center gap-1">{props.actions}</div>
    </div>
  )
}

export type AgentPromptProps = Omit<JSX.HTMLAttributes<HTMLParagraphElement>, 'children'> & {
  children: JSX.Element
}

/** User prompt bubble — right-weighted like common agent harnesses. */
export function AgentPrompt(props: AgentPromptProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <p {...rest} data-agent-prompt class={classes(s.prompt, props.class)}>
      {props.children}
    </p>
  )
}

export type AgentTurnProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
  children: JSX.Element
  actions?: JSX.Element
}

/** Assistant turn body with quiet hover actions. */
export function AgentTurn(props: AgentTurnProps) {
  const rest = omit(props, 'children', 'actions', 'class')
  const actions = children(() => props.actions)
  return (
    <div {...rest} class={classes(s.turn, props.class)}>
      <div class={s.turnBody} data-agent-turn-body>
        {props.children}
      </div>
      <Show when={actions()}>
        <div class={s.turnActions}>{actions()}</div>
      </Show>
    </div>
  )
}

export type AgentToolTone = 'default' | 'danger' | 'success' | 'running'

export type AgentToolRowProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children' | 'title'> & {
  label: JSX.Element
  icon?: string
  tone?: AgentToolTone
  busy?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Override whether the row can expand. Defaults to having detail children. */
  expandable?: boolean
  meta?: JSX.Element
  children?: JSX.Element
}

const TOOL_ROW_PROPS = ownProps(
  'label',
  'icon',
  'tone',
  'busy',
  'open',
  'defaultOpen',
  'onOpenChange',
  'expandable',
  'meta',
  'children',
  'class'
)

/** Compact expandable tool/outcome row used by transcript work. */
export function AgentToolRow(props: AgentToolRowProps) {
  const [localOpen, setLocalOpen] = createSignal(props.defaultOpen ?? false)
  const open = () => props.open ?? localOpen()
  const detail = children(() => props.children)
  const meta = children(() => props.meta)
  const canExpand = createMemo(() => props.expandable ?? detail.toArray().length > 0)
  const tone = () => props.tone ?? (props.busy ? 'running' : 'default')
  const iconName = () =>
    props.icon ??
    (props.busy || tone() === 'running'
      ? 'loader-circle'
      : tone() === 'danger'
        ? 'circle-x'
        : tone() === 'success'
          ? 'circle-check'
          : 'wrench')
  const iconClass = () => [
    s.toolIcon,
    tone() === 'danger' && 'text-[var(--salp-danger)]',
    tone() === 'success' && 'text-[var(--salp-success)]',
    (props.busy || tone() === 'running' || iconName() === 'loader-circle') && s.busyIcon,
    tone() === 'default' && 'text-[var(--salp-text-dimmed)]'
  ]
  const toggle = () => {
    if (!canExpand()) return
    const next = !open()
    if (props.open === undefined) setLocalOpen(next)
    props.onOpenChange?.(next)
  }
  const element = (
    <div
      class={classes(s.tool, props.class)}
      data-state={open() ? 'open' : 'closed'}
      data-tone={tone()}
    >
      <div class={s.toolRow}>
        <button
          type="button"
          class={classes(s.toolTrigger, !canExpand() && 'cursor-default')}
          aria-expanded={canExpand() ? (open() ? 'true' : 'false') : undefined}
          disabled={!canExpand()}
          onClick={toggle}
        >
          <Icon name={iconName()} size={13} class={iconClass()} />
          <span class={s.toolLabel}>{props.label}</span>
        </button>
        <Show when={meta()}>
          <div class={s.toolMeta}>{meta()}</div>
        </Show>
      </div>
      <Show when={canExpand() && open()}>
        <div class={s.toolDetail}>{detail()}</div>
      </Show>
    </div>
  )
  applyRest(element as HTMLDivElement, props, TOOL_ROW_PROPS)
  return element
}

export type AgentToolPathProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  path: string
}

/** Quiet file link in a tool row's meta slot. */
export function AgentToolPath(props: AgentToolPathProps) {
  const rest = omit(props, 'path', 'class', 'type')
  return (
    <button {...rest} type={props.type ?? 'button'} class={classes(s.toolPath, props.class)}>
      {props.path}
    </button>
  )
}

export type AgentContextChipProps = Omit<
  JSX.HTMLAttributes<HTMLSpanElement>,
  'children' | 'title'
> & {
  label: JSX.Element
  icon?: string
  /** Shown before the label instead of an icon, such as a thumbnail. */
  leading?: JSX.Element
  onRemove?: () => void
  removeLabel?: string
}

/** Removable context attachment chip under the composer draft. */
export function AgentContextChip(props: AgentContextChipProps) {
  const rest = omit(props, 'label', 'icon', 'leading', 'onRemove', 'removeLabel', 'class')
  return (
    <span {...rest} class={classes(s.chip, props.class)}>
      <Show when={props.icon}>
        <Icon name={props.icon!} size={11} class="shrink-0 text-[var(--salp-text-dimmed)]" />
      </Show>
      {props.leading}
      <span class="min-w-0 truncate">{props.label}</span>
      <Show when={props.onRemove}>
        <button
          type="button"
          class={s.chipRemove}
          aria-label={props.removeLabel ?? 'Remove'}
          onClick={props.onRemove}
        >
          <Icon name="x" size={10} />
        </button>
      </Show>
    </span>
  )
}

export type AgentContextRowProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

const CONTEXT_ROW_PROPS = ownProps('class', 'children')

/** Wrap context chips so they wrap consistently. */
export function AgentContextRow(props: AgentContextRowProps) {
  const element = <div class={classes(s.chipRow, props.class)}>{props.children}</div>
  applyRest(element as HTMLDivElement, props, CONTEXT_ROW_PROPS)
  return element
}

export type AgentWelcomeProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'children'> & {
  title: JSX.Element
  description?: JSX.Element
  starters?: readonly string[]
  onStarter?: (text: string) => void
  children?: JSX.Element
}

/** Empty-thread welcome with optional starter prompts. */
export function AgentWelcome(props: AgentWelcomeProps) {
  const rest = omit(props, 'title', 'description', 'starters', 'onStarter', 'children', 'class')
  return (
    <div {...rest} class={classes(s.welcome, props.class)}>
      <h3 class={s.welcomeTitle}>{props.title}</h3>
      <Show when={props.description}>
        <p class={s.welcomeCopy}>{props.description}</p>
      </Show>
      {props.children}
      <Show when={props.starters?.length}>
        <div class={s.welcomeStarters}>
          <For each={props.starters}>
            {text => (
              <button type="button" class={s.starter} onClick={() => props.onStarter?.(text)}>
                {text}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

export type AgentRequestCardProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'title'>

/** Shared surface for questions and permission prompts above the composer. */
export function AgentRequestCard(props: AgentRequestCardProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <section {...rest} class={classes(s.request, props.class)}>
      {props.children}
    </section>
  )
}

export type AgentTranscriptFrameProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Centered column that holds harness-style turns. */
export function AgentTranscriptFrame(props: AgentTranscriptFrameProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.transcript, props.class)}>
      {props.children}
    </div>
  )
}

export type AgentMessageProps = Omit<
  JSX.HTMLAttributes<HTMLElement>,
  'title' | 'role' | 'children'
> & {
  role: 'user' | 'assistant'
  children: JSX.Element
}

/** One transcript message article. */
export function AgentMessage(props: AgentMessageProps) {
  const rest = omit(props, 'role', 'class', 'children')
  return (
    <article
      {...rest}
      data-agent-message={props.role}
      class={classes(s.message, props.role === 'user' && 'flex justify-end', props.class)}
    >
      {props.children}
    </article>
  )
}
