import { For, Show } from 'solid-js'
import { Alert, Button, Dialog, Input, LoadingState, Select } from '@salplabs/ui'
import type { SourceControl } from '../runtime/panels/sourceControl'

/** Review the remote, effective push URL, branch and commit before publishing. */
export function ScmPublishDialog(props: { scm: SourceControl }) {
  const publish = () => props.scm.publishing()
  const form = () => publish()?.form
  const plan = () => form()?.plan ?? null
  const adding = () => !!plan() && !form()?.remote
  const target = () => publish()?.target() ?? null
  const disabled = () => !!form()?.pending || !!form()?.loading
  const confirm = () => void publish()?.confirm()
  return (
    <Dialog
      open={!!publish()}
      onOpenChange={open => {
        if (!open && !form()?.pending) publish()?.close()
      }}
      title="Publish branch"
      description={
        plan()
          ? `Push “${plan()!.branch}” and track it on the remote. Git uses your installed credentials.`
          : undefined
      }
      dismissible={!form()?.pending}
      footer={
        <div class="flex justify-end gap-2">
          <Button variant="ghost" disabled={form()?.pending} onClick={() => publish()?.close()}>
            Cancel
          </Button>
          <Show
            when={!adding() || target()}
            fallback={
              <Button
                tone="primary"
                loading={form()?.loading}
                disabled={!form()?.name.trim() || !form()?.url.trim()}
                onClick={confirm}
              >
                Review
              </Button>
            }
          >
            <Button
              variant="solid"
              tone="primary"
              icon="cloud-upload"
              loading={form()?.pending}
              disabled={!target() || form()?.loading || props.scm.busy()}
              onClick={confirm}
            >
              Publish
            </Button>
          </Show>
        </div>
      }
    >
      <form
        class="flex flex-col gap-3"
        onSubmit={event => {
          event.preventDefault()
          confirm()
        }}
      >
        <Show when={form()?.stale}>
          <Alert
            tone="warning"
            icon="refresh-ccw"
            description="The branch, commit or remote changed. Check the details below, then publish again."
          />
        </Show>
        <Show when={form()?.error}>
          <Alert tone="danger" icon="triangle-alert" description={form()!.error!} />
        </Show>
        <Show
          when={plan()}
          fallback={
            <Show when={form()?.loading}>
              <LoadingState variant="inline" label="Reading remotes…" />
            </Show>
          }
        >
          {current => (
            <>
              <Show when={current().remotes.length > 0}>
                <Select
                  label="Remote"
                  value={form()?.remote ?? ''}
                  disabled={disabled()}
                  options={[
                    ...current().remotes.map(remote => ({
                      value: remote.name,
                      label: remote.name
                    })),
                    { value: '', label: 'Add remote…' }
                  ]}
                  onValueChange={value => value !== null && publish()?.update({ remote: value })}
                />
              </Show>
              <Show when={adding()}>
                <Input
                  label="Remote name"
                  value={form()?.name ?? ''}
                  disabled={disabled()}
                  onValueChange={name => publish()?.update({ name })}
                />
                <Input
                  label="Remote URL"
                  placeholder="https://… or git@host:owner/repo.git"
                  description="HTTPS, SSH or a local path. It is added only when you publish."
                  value={form()?.url ?? ''}
                  disabled={disabled()}
                  onValueChange={url => publish()?.update({ url })}
                />
              </Show>
              <Show when={target()}>
                {remote => (
                  <dl
                    aria-label="Publish details"
                    class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm"
                  >
                    <dt class="text-[var(--salp-text-muted)]">Remote</dt>
                    <dd class="min-w-0 truncate">{remote().name}</dd>
                    <dt class="text-[var(--salp-text-muted)]">
                      {remote().pushUrls.length > 1 ? 'Push URLs' : 'Push URL'}
                    </dt>
                    <dd class="flex min-w-0 flex-col font-mono text-xs break-all">
                      <For each={remote().pushUrls}>{url => <span>{url}</span>}</For>
                    </dd>
                    <dt class="text-[var(--salp-text-muted)]">Branch</dt>
                    <dd class="min-w-0 truncate">{current().branch}</dd>
                    <dt class="text-[var(--salp-text-muted)]">Commit</dt>
                    <dd class="min-w-0 truncate">
                      <span class="font-mono text-xs">{current().head.slice(0, 12)}</span>{' '}
                      {current().subject}
                    </dd>
                  </dl>
                )}
              </Show>
            </>
          )}
        </Show>
      </form>
    </Dialog>
  )
}
