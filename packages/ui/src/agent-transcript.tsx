import { children, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import { agentStyles as s } from './agent.styles'
import { classes } from './classes'

type AgentQueuedMessageProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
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

type AgentPromptProps = Omit<JSX.HTMLAttributes<HTMLParagraphElement>, 'children'> & {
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

type AgentTurnProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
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

type AgentRequestCardProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'title'>

/** Shared surface for questions and permission prompts above the composer. */
export function AgentRequestCard(props: AgentRequestCardProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <section {...rest} class={classes(s.request, props.class)}>
      {props.children}
    </section>
  )
}

type AgentTranscriptFrameProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Centered column that holds harness-style turns. */
export function AgentTranscriptFrame(props: AgentTranscriptFrameProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.transcript, props.class)}>
      {props.children}
    </div>
  )
}

type AgentMessageProps = Omit<JSX.HTMLAttributes<HTMLElement>, 'title' | 'role' | 'children'> & {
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
