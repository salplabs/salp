import { For, Show } from 'solid-js'
import { Icon } from '@salpland/ui'
import type { FormIssue } from '@salpland/editor-json-form'

const tone = { error: 'danger', warning: 'warning', info: 'info' } as const
export function FormIssues(props: { issues: readonly FormIssue[] }) {
  return (
    <ul class="flex flex-col gap-1.5" role="list">
      <For each={props.issues}>
        {issue => (
          <li
            class="flex items-start gap-1.5 text-xs leading-5"
            role={issue.severity === 'error' ? 'alert' : undefined}
          >
            <Icon
              name={
                issue.severity === 'error'
                  ? 'circle-x'
                  : issue.severity === 'warning'
                    ? 'triangle-alert'
                    : 'info'
              }
              size={14}
              label={issue.severity}
              class="mt-0.5 shrink-0"
              style={{ color: `var(--salp-${tone[issue.severity]})` }}
            />
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <p
                class="whitespace-pre-wrap wrap-anywhere"
                style={{ color: `var(--salp-${tone[issue.severity]})` }}
              >
                <For each={issue.message.split('`')} keyed={false}>
                  {(part, index) =>
                    index % 2 ? (
                      <code class="rounded bg-[var(--salp-surface-elevated)] px-1 font-mono text-2xs text-[var(--salp-text-highlighted)]">
                        {part()}
                      </code>
                    ) : (
                      <>{part()}</>
                    )
                  }
                </For>
              </p>
              <Show when={issue.help}>
                <p class="whitespace-pre-wrap text-[var(--salp-text-muted)] wrap-anywhere">
                  {issue.help}
                </p>
              </Show>
            </div>
          </li>
        )}
      </For>
    </ul>
  )
}
