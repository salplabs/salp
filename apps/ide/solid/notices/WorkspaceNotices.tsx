import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, Collapsible, ConfirmationDialog, Divider, Icon, TooltipArea } from '@salpland/ui'
import type { WorkspaceNoticeAction, WorkspaceNoticesSnapshot } from './contracts'

export function WorkspaceNotices(props: {
  state: WorkspaceNoticesSnapshot | null
  onAction(action: WorkspaceNoticeAction): void
}) {
  const visible = () => {
    const state = props.state
    return state &&
      (state.recovery?.error ||
        state.recovery?.retainedPaths.length ||
        state.recovery?.conflicts.length ||
        state.files.error ||
        state.files.choices.length)
      ? state
      : null
  }
  return (
    <Show when={visible()}>
      {state => (
        <div
          class="flex shrink-0 flex-col gap-2 pb-[var(--salp-shell-gap,0.5rem)]"
          data-workspace-notices
        >
          <RecoveryNotice state={state()} onAction={props.onAction} />
          <FileConflictNotice state={state()} onAction={props.onAction} />
        </div>
      )}
    </Show>
  )
}
const noticeClass =
  'overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] text-xs text-[var(--salp-text)] shadow-[var(--salp-shadow-raised)]'
function RecoveryNotice(props: {
  state: WorkspaceNoticesSnapshot
  onAction(action: WorkspaceNoticeAction): void
}) {
  const [discard, setDiscard] = createSignal<number | null>(null)
  const recovery = () => props.state.recovery
  const paths = createMemo(() => [
    ...new Set([
      ...(recovery()?.retainedPaths ?? []),
      ...(recovery()?.conflicts.map(choice => choice.path) ?? [])
    ])
  ])
  const visible = () => recovery() && (recovery()!.error || paths().length)
  const act = (kind: 'retry' | 'download' | 'discard') =>
    props.onAction({ kind, revision: props.state.revision })
  return (
    <Show when={visible()}>
      <section class={noticeClass} aria-label="Unsaved work recovery">
        <div class="flex flex-wrap items-start gap-3 p-3 sm:px-4">
          <Icon name="history" class="mt-0.5 shrink-0 text-[var(--salp-text-muted)]" size={17} />
          <div class="min-w-40 flex-1">
            <h2 class="text-xs font-medium">Unsaved work recovery</h2>
            <p
              class="mt-1 leading-relaxed text-[var(--salp-text-muted)]"
              role={recovery()?.error ? 'alert' : 'status'}
            >
              {recovery()?.error ??
                (recovery()?.retainedPaths.length
                  ? `${recovery()!.retainedPaths.length} saved draft(s) need attention. Recovery copies are retained.`
                  : 'Resolve changes from newer project files before saving.')}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              loading={recovery()?.busy}
              onClick={() => act('retry')}
            >
              Retry recovery
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={recovery()?.busy}
              onClick={() => act('download')}
            >
              Download drafts
            </Button>
            <Show when={recovery()?.retainedPaths.length}>
              <Button
                size="xs"
                variant="ghost"
                disabled={recovery()?.busy}
                onClick={() => setDiscard(props.state.revision)}
              >
                Discard drafts
              </Button>
            </Show>
          </div>
        </div>
        <Show when={recovery()?.conflicts.length}>
          <Divider decorative spacing="none" />
          <div class="divide-y divide-[var(--salp-border)]">
            <For each={recovery()?.conflicts} keyed={choice => choice.path}>
              {choice => (
                <div class="flex flex-wrap items-center gap-2 px-4 py-2">
                  <span class="min-w-40 flex-1 break-all font-mono text-2xs">{choice().path}</span>
                  <Button
                    size="xs"
                    variant="soft"
                    disabled={recovery()?.busy}
                    onClick={() =>
                      props.onAction({
                        kind: 'recovery',
                        revision: props.state.revision,
                        path: choice().path,
                        useDisk: false
                      })
                    }
                  >
                    Keep editor changes
                  </Button>
                  <Button
                    size="xs"
                    variant="soft"
                    disabled={recovery()?.busy || !choice().canUseDisk}
                    onClick={() =>
                      props.onAction({
                        kind: 'recovery',
                        revision: props.state.revision,
                        path: choice().path,
                        useDisk: true
                      })
                    }
                  >
                    Use project file
                  </Button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={paths().length}>
          <Collapsible
            label={`Affected files (${paths().length})`}
            ariaLabel="Affected recovery files"
            class="border-t border-[var(--salp-border)]"
            triggerClass="px-4 py-2 text-2xs text-[var(--salp-text-muted)]"
            contentClass="px-4 pb-3"
          >
            <ul class="space-y-1 font-mono text-2xs text-[var(--salp-text-muted)]">
              <For each={paths()}>{path => <li class="break-all">{path}</li>}</For>
            </ul>
          </Collapsible>
        </Show>
        <ConfirmationDialog
          ticket={
            discard() === props.state.revision
              ? {
                  id: props.state.revision,
                  title: 'Discard retained recovery drafts?',
                  description:
                    'This removes recovery copies that could not be applied. Open editor changes and project files are kept. Download drafts first if you want a backup.',
                  confirmLabel: 'Discard drafts',
                  danger: true
                }
              : null
          }
          pending={recovery()?.busy}
          onResolve={(id, confirmed) => {
            setDiscard(null)
            if (confirmed && id === props.state.revision) act('discard')
          }}
        />
      </section>
    </Show>
  )
}
function FileConflictNotice(props: {
  state: WorkspaceNoticesSnapshot
  onAction(action: WorkspaceNoticeAction): void
}) {
  return (
    <Show when={props.state.files.choices.length || props.state.files.error}>
      <section class={noticeClass} aria-label="File changed on disk">
        <div class="flex items-start gap-3 px-4 py-3">
          <Icon
            name="file-warning"
            class="mt-0.5 shrink-0 text-[var(--salp-text-muted)]"
            size={17}
          />
          <div>
            <h2 class="font-medium">File changed on disk</h2>
            <p class="mt-1 leading-relaxed text-[var(--salp-text-muted)]">
              Keep your edits for the next save, or replace them with the current file from disk.
            </p>
          </div>
        </div>
        <For each={props.state.files.choices} keyed={choice => choice.path}>
          {choice => (
            <div class="flex flex-wrap items-center gap-2 border-t border-[var(--salp-border)] px-4 py-2">
              <TooltipArea
                content={choice().displayPath}
                class="min-w-40 flex-1 truncate font-mono text-2xs"
              >
                {choice().label}
              </TooltipArea>
              <Button
                size="xs"
                variant="soft"
                disabled={props.state.files.busy}
                onClick={() =>
                  props.onAction({
                    kind: 'file',
                    revision: props.state.revision,
                    path: choice().path,
                    useDisk: false
                  })
                }
              >
                Keep mine
              </Button>
              <Button
                size="xs"
                variant="soft"
                disabled={props.state.files.busy}
                onClick={() =>
                  props.onAction({
                    kind: 'file',
                    revision: props.state.revision,
                    path: choice().path,
                    useDisk: true
                  })
                }
              >
                Use disk
              </Button>
            </div>
          )}
        </For>
        <Show when={props.state.files.error}>
          <p
            role="alert"
            class="border-t border-[var(--salp-border)] px-4 py-2 text-[var(--salp-danger)]"
          >
            {props.state.files.error}
          </p>
        </Show>
      </section>
    </Show>
  )
}
