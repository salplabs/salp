import { For, Show } from 'solid-js'
import { Alert, Button, Dialog, Input, LoadingState, Select } from '@salpland/ui'
import type { SourceControlPanelCommands, SourceControlPanelSnapshot } from './contracts'

/** Review the remote, effective push URL, branch and commit before publishing. */
export function ScmPublishDialog(props: {
  state: SourceControlPanelSnapshot
  commands: SourceControlPanelCommands
}) {
  const publish = () => props.state.publish
  const token = () => publish()?.token ?? -1
  const plan = () => publish()?.plan ?? null
  const adding = () => !!plan() && !publish()?.remote
  const target = () =>
    adding()
      ? (publish()?.reviewed ?? null)
      : (plan()?.remotes.find(remote => remote.name === publish()?.remote) ?? null)
  const disabled = () => !!publish()?.pending || !!publish()?.loading
  const confirm = () => {
    if (disabled()) return
    if (adding() && !target()) {
      if (publish()?.name.trim() && publish()?.url.trim())
        void props.commands.reviewPublish(token())
    } else if (target() && !props.state.busy) void props.commands.settlePublish(token(), true)
  }
  return (
    <Dialog
      open={!!publish()}
      onOpenChange={open => {
        if (!open) void props.commands.settlePublish(token(), false)
      }}
      title="Publish branch"
      description={
        plan()
          ? `Push “${plan()!.branch}” and track it on the remote. Git uses your installed credentials.`
          : undefined
      }
      dismissible={!publish()?.pending}
      footer={
        <div class="flex justify-end gap-2">
          <Button
            variant="ghost"
            disabled={publish()?.pending}
            onClick={() => props.commands.settlePublish(token(), false)}
          >
            Cancel
          </Button>
          <Show
            when={!adding() || target()}
            fallback={
              <Button
                tone="primary"
                loading={publish()?.loading}
                disabled={!publish()?.name.trim() || !publish()?.url.trim()}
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
              loading={publish()?.pending}
              disabled={!target() || publish()?.loading || props.state.busy}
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
        <Show when={publish()?.stale}>
          <Alert
            tone="warning"
            icon="refresh-ccw"
            description="The branch, commit or remote changed. Check the details below, then publish again."
          />
        </Show>
        <Show when={publish()?.error}>
          <Alert tone="danger" icon="triangle-alert" description={publish()!.error!} />
        </Show>
        <Show
          when={plan()}
          fallback={
            <Show when={publish()?.loading}>
              <LoadingState variant="inline" label="Reading remotes…" />
            </Show>
          }
        >
          {current => (
            <>
              <Show when={current().remotes.length > 0}>
                <Select
                  label="Remote"
                  value={publish()?.remote ?? ''}
                  disabled={disabled()}
                  options={[
                    ...current().remotes.map(remote => ({
                      value: remote.name,
                      label: remote.name
                    })),
                    { value: '', label: 'Add remote…' }
                  ]}
                  onValueChange={value =>
                    value !== null && props.commands.updatePublish(token(), { remote: value })
                  }
                />
              </Show>
              <Show when={adding()}>
                <Input
                  label="Remote name"
                  value={publish()?.name ?? ''}
                  disabled={disabled()}
                  onValueChange={name => props.commands.updatePublish(token(), { name })}
                />
                <Input
                  label="Remote URL"
                  placeholder="https://… or git@host:owner/repo.git"
                  description="HTTPS, SSH or a local path. It is added only when you publish."
                  value={publish()?.url ?? ''}
                  disabled={disabled()}
                  onValueChange={url => props.commands.updatePublish(token(), { url })}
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
