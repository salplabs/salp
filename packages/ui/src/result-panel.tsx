import { children, createUniqueId, onSettled, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createCopyFeedback } from './copy-feedback'
import { Icon } from './primitives'
import { ToolbarButton } from './toolbar'
import { classes } from './classes'

export type ResultPanelProps = {
  tone?: 'success' | 'warning' | 'danger'
  icon?: string
  title: JSX.Element
  /** A monospace line under the title, such as an identifier. */
  subtitle?: JSX.Element
  description?: JSX.Element
  /** Focus the title when the panel appears, so the outcome is announced. */
  autoFocus?: boolean
  /** Sections such as next steps or written files. */
  children?: JSX.Element
  actions?: JSX.Element
  class?: string
}

const TONE = {
  success: 'bg-[var(--salp-success)]/15 text-[var(--salp-success)]',
  warning: 'bg-[var(--salp-warning)]/15 text-[var(--salp-warning)]',
  danger: 'bg-[var(--salp-danger)]/15 text-[var(--salp-danger)]'
} as const
const ICON = { success: 'check', warning: 'triangle-alert', danger: 'circle-alert' } as const

/** The outcome of a finished task: what happened, what to do with it, and where to go next. */
export function ResultPanel(props: ResultPanelProps) {
  const subtitle = children(() => props.subtitle)
  const description = children(() => props.description)
  const actions = children(() => props.actions)
  const tone = () => props.tone ?? 'success'
  const headingId = `salp-result-${createUniqueId()}`
  let heading: HTMLHeadingElement | undefined
  onSettled(() => {
    if (props.autoFocus) heading?.focus({ preventScroll: true })
  })
  return (
    <section
      class={classes('salp-result-panel flex min-w-0 flex-col gap-6', props.class)}
      aria-labelledby={headingId}
      data-tone={tone()}
    >
      <div class="flex items-start gap-3">
        <span
          class={classes('grid size-10 shrink-0 place-items-center rounded-full', TONE[tone()])}
          aria-hidden="true"
        >
          <Icon name={props.icon ?? ICON[tone()]} size={20} />
        </span>
        <div class="min-w-0">
          <h1
            id={headingId}
            ref={element => {
              heading = element
            }}
            tabindex={-1}
            class="text-lg font-semibold text-[var(--salp-text-highlighted)] outline-none"
          >
            {props.title}
          </h1>
          <Show when={subtitle()}>
            <p class="truncate font-mono text-sm text-[var(--salp-text-muted)]">{subtitle()}</p>
          </Show>
          <Show when={description()}>
            <p class="mt-1 text-sm text-[var(--salp-text-muted)]">{description()}</p>
          </Show>
        </div>
      </div>
      {props.children}
      <Show when={actions()}>
        <div class="flex flex-wrap gap-2" data-slot="actions">
          {actions()}
        </div>
      </Show>
    </section>
  )
}

export type CommandRowProps = {
  /** What the command does, such as `Summon it`. */
  label: JSX.Element
  command: string
  /** Copy the command; reject when the clipboard refused. */
  onCopy(command: string): Promise<void> | void
  class?: string
}

/** A command to run elsewhere, such as in game, with a copy action that confirms itself. */
export function CommandRow(props: CommandRowProps) {
  /** The last copy's outcome, announced and shown on the action until it fades. */
  const feedback = createCopyFeedback()
  const copy = () => feedback.copy(() => props.onCopy(props.command))
  return (
    <div
      class={classes(
        'salp-command-row flex min-w-0 items-center gap-2 rounded-lg border border-[var(--salp-divider-color)] py-1 ps-3 pe-1',
        props.class
      )}
    >
      <span class="min-w-0 flex-1">
        <span class="block text-xs text-[var(--salp-text-muted)]">{props.label}</span>
        <code class="block truncate font-mono text-sm text-[var(--salp-text)]">
          {props.command}
        </code>
      </span>
      <ToolbarButton
        icon={feedback.icon()}
        label={`Copy ${props.command}`}
        tooltip={feedback.label({ idle: 'Copy' })}
        onClick={() => void copy()}
      />
      <feedback.Status failed="Could not copy. Select the command to copy it." />
    </div>
  )
}
