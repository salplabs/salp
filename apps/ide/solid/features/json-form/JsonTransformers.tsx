import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import {
  Button,
  Collapsible,
  Disclosure,
  DisclosurePanel,
  DisclosureTrigger,
  Icon,
  Menu,
  Textarea
} from '@salpland/ui'
import type {
  JsonTransformers as TransformerState,
  TransformerDescriptor
} from '@salpland/ide-runtime/protocol'
import type { FormIssue, TransformerEdit } from '@salpland/editor-json-form'
import { TransformerStatement } from './TransformerStatement'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

export function JsonTransformers(props: {
  value: TransformerState
  source: string
  issues: ReadonlyArray<
    FormIssue & {
      transformer: string
    }
  >
  readOnly: boolean
  /** Start expanded; otherwise only problems open the card. */
  defaultOpen?: boolean
  onEdit(change: TransformerEdit): void
}) {
  const [comment, setComment] = createSignal('', { ownedWrite: true })
  const [error, setError] = createSignal<string | null>(null)
  useFormValue(
    () => {
      const current = props.value.comment
      return current ? props.source.slice(current.start + 2, current.end - 2) : ''
    },
    value => {
      setComment(value)
    }
  )
  const catalog = (name: string) => props.value.catalog.find(entry => entry.name === name)
  const edit = (change: TransformerEdit) => {
    if (!props.readOnly) props.onEdit(change)
  }
  // Tooling sits behind a one-line summary so the file's own fields lead; problems keep it open.
  const summary = createMemo(() => {
    const statements = props.value.comment?.statements ?? []
    if (!statements.length) return 'None'
    return statements
      .map(
        statement =>
          `@${statement.name}${statement.arguments[0] ? ` ${String(statement.arguments[0]).split('/').pop()}` : ''}`
      )
      .join(' · ')
  })
  const [open, setOpen] = createSignal(untrackedOpen(props))
  const add = (entry: TransformerDescriptor) =>
    edit({
      kind: 'add',
      statement: {
        name: entry.name,
        arguments: entry.argumentKind === 'path' && entry.argumentRequired ? ['./base.json'] : [],
        options: {}
      }
    })
  return (
    <section
      class="rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/25"
      aria-label="Transformers"
    >
      <Disclosure open={open()} onOpenChange={setOpen}>
        <header class="flex items-center gap-2 px-3 py-1.5">
          <DisclosureTrigger class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded text-start outline-none focus-visible:bg-[var(--salp-state-focus)]">
            <Icon
              name="chevron-right"
              size={12}
              class={[
                'shrink-0 text-[var(--salp-text-muted)] transition-transform',
                { 'rotate-90': open() }
              ]}
            />
            <h3 class="shrink-0 text-xs font-medium text-[var(--salp-text-highlighted)]">
              Transformers
            </h3>
            <span class="min-w-0 truncate font-mono text-2xs text-[var(--salp-text-muted)]">
              {summary()}
            </span>
          </DisclosureTrigger>
          <Show when={!props.readOnly && !props.value.comment?.error}>
            <Menu
              groups={[
                props.value.catalog.map(entry => ({
                  id: entry.name,
                  label: `@${entry.name}`,
                  description: entry.detail,
                  onSelect: () => {
                    setOpen(true)
                    add(entry)
                  }
                }))
              ]}
              renderTrigger={attributes => (
                <Button {...attributes} size="xs" icon="plus" label="Add" variant="ghost" />
              )}
            />
          </Show>
        </header>
        <DisclosurePanel>
          <p class="px-3 pb-1 text-2xs text-[var(--salp-text-muted)]">
            Applied by Salp when this file is built.
          </p>
          <Show when={props.value.comment?.error}>
            <p class="border-t border-[var(--salp-border)] px-3 py-2 text-xs text-[var(--salp-danger)]">
              {`The comment at the top of the file can't be read: ${props.value.comment?.error} Edit the comment below to repair it.`}
            </p>
          </Show>
          <Show when={!props.value.comment?.error}>
            <For each={props.value.comment?.statements ?? []} keyed={false}>
              {(statement, index) => (
                <TransformerStatement
                  statement={statement()}
                  index={index}
                  descriptor={catalog(statement().name)}
                  issues={props.issues.filter(issue => issue.transformer === statement().name)}
                  readOnly={props.readOnly}
                  onEdit={edit}
                />
              )}
            </For>
            <Show when={!props.value.comment?.statements.length}>
              <p class="border-t border-[var(--salp-border)] px-3 py-2 text-2xs text-[var(--salp-text-muted)]">
                None yet. Use Add to import a base file, extend one or leave this file out of the
                build.
              </p>
            </Show>
          </Show>
          <Collapsible
            label="Top-level comment"
            density="compact"
            padding="sm"
            class="border-t border-[var(--salp-border)]"
            headerClass="px-3 py-1.5"
            triggerClass="text-xs! font-medium"
          >
            <Textarea
              class="mt-2 w-full font-mono"
              rows={4}
              autoResize
              disabled={props.readOnly}
              value={comment()}
              onValueChange={setComment}
              ariaLabel="Top-level comment body"
              placeholder="Documentation and @transformer statements"
              error={error() ?? undefined}
            />
            <Show when={!props.readOnly}>
              <Button
                class="mt-2"
                size="xs"
                label="Save comment"
                onClick={() => {
                  const invalid = comment().includes('*/')
                  setError(invalid ? 'The comment body cannot contain */.' : null)
                  if (!invalid) edit({ kind: 'comment', body: comment() })
                }}
              />
            </Show>
          </Collapsible>
        </DisclosurePanel>
      </Disclosure>
    </section>
  )
}

function untrackedOpen(props: {
  value: TransformerState
  issues: ReadonlyArray<unknown>
  defaultOpen?: boolean
}) {
  return untrack(
    () => !!props.defaultOpen || !!props.value.comment?.error || props.issues.length > 0
  )
}
