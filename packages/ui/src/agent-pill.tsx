import { omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Kbd } from './kbd'
import { agentStyles as s } from './agent.styles'
import { MorphDockPill } from './morph/dock-pill'

type AgentPillProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'title'> & {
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
