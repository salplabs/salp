import { children, For, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { STATUS_TONES, type AgentStatusTone } from './status-tone'
import { agentStyles as s } from './agent.styles'
import { classes } from './classes'

type AgentWorkspaceProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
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

type AgentThreadHeaderProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'children'> & {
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

type AgentWelcomeProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title' | 'children'> & {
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
