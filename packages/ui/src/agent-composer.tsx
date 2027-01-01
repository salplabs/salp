import { omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import { agentStyles as s } from './agent.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

type AgentComposerFrameProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Shared prompt surface; the caller composes its input, context chips and model/actions row. */
export function AgentComposerFrame(props: AgentComposerFrameProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.composer, props.class)}>
      {props.children}
    </div>
  )
}

type AgentComposerToolbarProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

/** Model, context and send controls share one row under the draft. */
export function AgentComposerToolbar(props: AgentComposerToolbarProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div {...rest} class={classes(s.composerToolbar, props.class)}>
      {props.children}
    </div>
  )
}

type AgentContextChipProps = Omit<JSX.HTMLAttributes<HTMLSpanElement>, 'children' | 'title'> & {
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

type AgentContextRowProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'>

const CONTEXT_ROW_PROPS = ownProps('class', 'children')

/** Wrap context chips so they wrap consistently. */
export function AgentContextRow(props: AgentContextRowProps) {
  const element = <div class={classes(s.chipRow, props.class)}>{props.children}</div>
  applyRest(element as HTMLDivElement, props, CONTEXT_ROW_PROPS)
  return element
}
