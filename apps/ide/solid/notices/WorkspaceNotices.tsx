import { createSignal, For, Show } from 'solid-js'
import { Button, Collapsible, ConfirmationDialog, Divider, Icon, TooltipArea } from '@salpland/ui'
import type { Notices } from '../runtime/notices'

export function WorkspaceNotices(props: { notices: Notices }) {
  const recovery = () => props.notices.recovery.error() || props.notices.recovery.paths().length
  const files = () => props.notices.files.error() || props.notices.files.choices().length
  return (
    <Show when={recovery() || files()}>
      <div
        class="flex shrink-0 flex-col gap-2 pb-[var(--salp-shell-gap,0.5rem)]"
        data-workspace-notices
      >
        <Show when={recovery()}>
          <RecoveryNotice recovery={props.notices.recovery} revision={props.notices.revision()} />
        </Show>
        <Show when={files()}>
          <FileConflictNotice files={props.notices.files} />
        </Show>
      </div>
    </Show>
  )
}
const noticeClass =
  'overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] text-xs text-[var(--salp-text)] shadow-[var(--salp-shadow-raised)]'
function RecoveryNotice(props: { recovery: Notices['recovery']; revision: number }) {
  /** Asked for the files as they are: any change to them takes the question back. */
  const [discarding, setDiscarding] = createSignal(() => (props.revision, false))
  return (
    <section class={noticeClass} aria-label="Unsaved work recovery">
      <div class="flex flex-wrap items-start gap-3 p-3 sm:px-4">
        <Icon name="history" class="mt-0.5 shrink-0 text-[var(--salp-text-muted)]" size={17} />
        <div class="min-w-40 flex-1">
          <h2 class="text-xs font-medium">Unsaved work recovery</h2>
          <p
            class="mt-1 leading-relaxed text-[var(--salp-text-muted)]"
            role={props.recovery.error() ? 'alert' : 'status'}
          >
            {props.recovery.error() ??
              (props.recovery.retainedPaths().length
                ? `${props.recovery.retainedPaths().length} saved draft(s) need attention. Recovery copies are retained.`
                : 'Resolve changes from newer project files before saving.')}
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            loading={props.recovery.busy()}
            onClick={() => props.recovery.retry()}
          >
            Retry recovery
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={props.recovery.busy()}
            onClick={() => props.recovery.download()}
          >
            Download drafts
          </Button>
          <Show when={props.recovery.retainedPaths().length}>
            <Button
              size="xs"
              variant="ghost"
              disabled={props.recovery.busy()}
              onClick={() => setDiscarding(true)}
            >
              Discard drafts
            </Button>
          </Show>
        </div>
      </div>
      <Show when={props.recovery.conflicts().length}>
        <Divider decorative spacing="none" />
        <div class="divide-y divide-[var(--salp-border)]">
          <For each={props.recovery.conflicts()} keyed={choice => choice.path}>
            {choice => (
              <div class="flex flex-wrap items-center gap-2 px-4 py-2">
                <span class="min-w-40 flex-1 break-all font-mono text-2xs">{choice().path}</span>
                <Button
                  size="xs"
                  variant="soft"
                  disabled={props.recovery.busy()}
                  onClick={() => props.recovery.resolve(choice().path, false)}
                >
                  Keep editor changes
                </Button>
                <Button
                  size="xs"
                  variant="soft"
                  disabled={props.recovery.busy() || !choice().canUseDisk}
                  onClick={() => props.recovery.resolve(choice().path, true)}
                >
                  Use project file
                </Button>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.recovery.paths().length}>
        <Collapsible
          label={`Affected files (${props.recovery.paths().length})`}
          ariaLabel="Affected recovery files"
          class="border-t border-[var(--salp-border)]"
          triggerClass="px-4 py-2 text-2xs text-[var(--salp-text-muted)]"
          contentClass="px-4 pb-3"
        >
          <ul class="space-y-1 font-mono text-2xs text-[var(--salp-text-muted)]">
            <For each={props.recovery.paths()}>{path => <li class="break-all">{path}</li>}</For>
          </ul>
        </Collapsible>
      </Show>
      <ConfirmationDialog
        ticket={
          discarding()
            ? {
                id: props.revision,
                title: 'Discard retained recovery drafts?',
                description:
                  'This removes recovery copies that could not be applied. Open editor changes and project files are kept. Download drafts first if you want a backup.',
                confirmLabel: 'Discard drafts',
                danger: true
              }
            : null
        }
        pending={props.recovery.busy()}
        onResolve={(id, confirmed) => {
          setDiscarding(false)
          if (confirmed && id === props.revision) props.recovery.discard()
        }}
      />
    </section>
  )
}
function FileConflictNotice(props: { files: Notices['files'] }) {
  return (
    <section class={noticeClass} aria-label="File changed on disk">
      <div class="flex items-start gap-3 px-4 py-3">
        <Icon name="file-warning" class="mt-0.5 shrink-0 text-[var(--salp-text-muted)]" size={17} />
        <div>
          <h2 class="font-medium">File changed on disk</h2>
          <p class="mt-1 leading-relaxed text-[var(--salp-text-muted)]">
            Keep your edits for the next save, or replace them with the current file from disk.
          </p>
        </div>
      </div>
      <For each={props.files.choices()} keyed={choice => choice.path}>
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
              disabled={props.files.busy()}
              onClick={() => props.files.resolve(choice().path, false)}
            >
              Keep mine
            </Button>
            <Button
              size="xs"
              variant="soft"
              disabled={props.files.busy()}
              onClick={() => props.files.resolve(choice().path, true)}
            >
              Use disk
            </Button>
          </div>
        )}
      </For>
      <Show when={props.files.error()}>
        <p
          role="alert"
          class="border-t border-[var(--salp-border)] px-4 py-2 text-[var(--salp-danger)]"
        >
          {props.files.error()}
        </p>
      </Show>
    </section>
  )
}
