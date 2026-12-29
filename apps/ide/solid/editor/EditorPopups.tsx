import { For } from 'solid-js'
import { render } from '@solidjs/web'
import { Badge, Button, Icon, classes } from '@salpland/ui'
import type { ProblemDetails, SignatureDetails } from '@salpland/pegea-lsp'
import { valueTone } from '../../app/workbench/debugger/debuggerView'

const icons = {
  error: 'circle-alert',
  warning: 'triangle-alert',
  info: 'info',
  hint: 'mdi-lightbulb'
}

function Message(props: { parts: ProblemDetails['message'] }) {
  return (
    <For each={props.parts}>
      {part =>
        typeof part === 'string' ? (
          part
        ) : (
          <code class="rounded bg-[var(--salp-surface-elevated)] px-1 font-mono text-2xs text-[var(--salp-text-highlighted)]">
            {part.code}
          </code>
        )
      }
    </For>
  )
}

export function renderProblem(element: HTMLElement, problem: ProblemDetails) {
  return render(
    () => (
      <div class="flex items-start gap-2 text-xs leading-5 [font-family:var(--salp-font)]">
        <Icon
          name={icons[problem.severity]}
          size="md"
          label={problem.severity}
          class="mt-0.5"
          style={{ color: `var(--salp-code-${problem.severity})` }}
        />
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <p class="whitespace-pre-wrap">
            <Message parts={problem.message} />
          </p>
          {problem.help && (
            <p class="whitespace-pre-wrap text-[var(--salp-text-muted)]">
              <Message parts={problem.help} />
            </p>
          )}
          <For each={problem.related}>
            {item => (
              <p>
                <Button
                  size="xs"
                  variant="link"
                  tone="info"
                  class="max-w-full"
                  label={item.label}
                  onClick={item.open}
                />{' '}
                {item.message}
              </p>
            )}
          </For>
          {(problem.quickFix || problem.documentation || problem.origin) && (
            <div class="mt-1 flex flex-wrap items-center gap-1.5">
              {problem.quickFix && (
                <Button size="xs" variant="subtle" label="Quick fix" onClick={problem.quickFix} />
              )}
              {problem.documentation && (
                <Button
                  size="xs"
                  variant="subtle"
                  trailingIcon="external-link"
                  label="Documentation"
                  onClick={problem.documentation}
                />
              )}
              {problem.origin && (
                <span class="ms-auto text-2xs text-[var(--salp-text-muted)]">{problem.origin}</span>
              )}
            </div>
          )}
        </div>
      </div>
    ),
    element
  )
}

export function renderSignature(element: HTMLElement, signature: SignatureDetails) {
  return render(
    () => (
      <div class="flex items-baseline gap-2">
        {signature.counter && <Badge size="sm" label={signature.counter} />}
        <code class="min-w-0 font-mono text-xs whitespace-pre-wrap">
          {signature.before}
          {signature.parameter && (
            <strong class="rounded bg-[var(--salp-surface-elevated)] font-semibold text-[var(--salp-accent)]">
              {signature.parameter}
            </strong>
          )}
          {signature.after}
        </code>
      </div>
    ),
    element
  )
}

export function renderPausedValue(
  element: HTMLElement,
  expression: string,
  value: string,
  type?: string
) {
  return render(
    () => (
      <div class="flex max-w-[30rem] flex-wrap items-baseline gap-1.5 font-mono text-xs">
        <span class="text-[var(--salp-text-muted)]">{expression}</span>
        <span class={classes('whitespace-pre-wrap wrap-anywhere', valueTone(value, type))}>
          {value}
        </span>
        {type && (
          <Badge size="sm" class="max-w-full whitespace-normal! wrap-anywhere" label={type} />
        )}
      </div>
    ),
    element
  )
}
