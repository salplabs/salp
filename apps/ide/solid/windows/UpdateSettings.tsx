import { createSignal, Show } from 'solid-js'
import {
  Button,
  ConfirmationDialog,
  formatFileSize,
  Input,
  Progress,
  SettingRow
} from '@salpland/ui'
import { openDocumentationUrl } from '@salpland/ide-runtime/browser/shell'
import type { NativeUpdater } from '~/composables/useNativeUpdate'
import { WEB_APP_VERSION } from '~/utils/appInfo'
import type { UpdateChannel } from '@salpland/ide-runtime/protocol'

const openReleases = () =>
  void openDocumentationUrl('https://github.com/salpland/salp/releases').catch(cause =>
    console.error('[salp] Could not open releases.', cause)
  )

/** Status of the desktop updater, with the one action that moves it forward. */
export function UpdateStatusRow(props: {
  updater: NativeUpdater
  channel: UpdateChannel
  highlighted?: string | null
}) {
  const [confirming, setConfirming] = createSignal(false)
  const update = () => props.updater.state().update
  const downgrade = () => !!update()?.downgrade
  const status = () => {
    const state = props.updater.state()
    const offered = update()
    if (state.phase === 'downloading')
      return `Downloading Salp IDE ${offered?.version} in the background.`
    if (state.phase === 'ready' || state.phase === 'installing')
      return `Salp IDE ${offered?.version} is ready. Restart to apply it.`
    if (offered && offered.downgrade)
      return `This build is newer than the ${props.channel} channel. You can switch back to its latest release, ${offered.version}.`
    if (offered) return `Salp IDE ${offered.version} is available.`
    if (state.error) return 'Could not check for updates.'
    return `Salp IDE ${WEB_APP_VERSION} is up to date on the ${props.channel} channel.`
  }
  return (
    <SettingRow
      data-setting="update-status"
      label={`Version ${WEB_APP_VERSION}`}
      description={status()}
      highlighted={props.highlighted === 'update-status'}
    >
      <div class="flex max-w-xs flex-col items-end gap-2">
        <Show
          when={
            props.updater.state().phase === 'ready' || props.updater.state().phase === 'installing'
          }
          fallback={
            <Show
              when={update() && props.updater.state().phase !== 'idle'}
              fallback={
                <Button
                  size="sm"
                  variant="outline"
                  icon="refresh-cw"
                  loading={props.updater.state().checking}
                  onClick={() => void props.updater.check(props.channel)}
                >
                  Check now
                </Button>
              }
            >
              <Button
                size="sm"
                variant={downgrade() ? 'outline' : undefined}
                tone={downgrade() ? 'danger' : undefined}
                icon="download"
                loading={props.updater.state().phase === 'downloading'}
                disabled={props.updater.state().phase === 'downloading'}
                aria-label={`Download Salp IDE ${update()?.version}`}
                onClick={() => (downgrade() ? setConfirming(true) : void props.updater.download())}
              >
                {downgrade() ? `Switch to ${update()?.version}` : 'Download'}
              </Button>
            </Show>
          }
        >
          <Button
            size="sm"
            icon="refresh-cw"
            loading={props.updater.state().phase === 'installing'}
            onClick={() => void props.updater.restart()}
          >
            Restart
          </Button>
        </Show>
        <Show when={props.updater.state().progress}>
          {progress => (
            <div role="status" aria-live="polite" class="w-48 space-y-1 text-xs">
              <span>
                {progress().total
                  ? `${formatFileSize(progress().downloaded)} of ${formatFileSize(progress().total!)}`
                  : formatFileSize(progress().downloaded)}
              </span>
              <Progress
                label="Update download progress"
                size="sm"
                max={progress().total || 1}
                value={progress().total ? progress().downloaded : undefined}
              />
            </div>
          )}
        </Show>
        <Show when={props.updater.state().error}>
          {error => (
            <p role="alert" class="text-right text-xs text-[var(--salp-danger)]">
              {error()}
            </p>
          )}
        </Show>
      </div>
      <ConfirmationDialog
        ticket={
          confirming()
            ? {
                id: 'update-downgrade',
                title: `Switch to Salp IDE ${update()?.version}?`,
                description: `This replaces ${WEB_APP_VERSION} with the older ${props.channel} release after a restart. Projects you saved with the newer build may use features that ${update()?.version} does not support, so keep a backup or commit your work first.`,
                confirmLabel: 'Download',
                danger: true
              }
            : null
        }
        onResolve={(_, confirmed) => {
          setConfirming(false)
          if (confirmed) void props.updater.download()
        }}
      />
    </SettingRow>
  )
}

/**
 * Installs one exact release, usually older, for when a release has a serious
 * bug. Collapsed until requested and always confirmed with a warning.
 */
export function UpdateVersionRow(props: { updater: NativeUpdater; highlighted?: string | null }) {
  const [open, setOpen] = createSignal(false)
  const [version, setVersion] = createSignal('')
  const [confirming, setConfirming] = createSignal(false)
  const busy = () =>
    props.updater.state().checking ||
    props.updater.state().phase === 'downloading' ||
    props.updater.state().phase === 'installing'
  const requested = () => version().trim()
  return (
    <SettingRow
      data-setting="update-version"
      label="Install a specific version"
      description="Only for working around a serious bug in your current version. Older versions may not open projects saved with newer ones, and the next update check offers newer releases again."
      highlighted={props.highlighted === 'update-version'}
    >
      <Show
        when={open()}
        fallback={
          <Button size="sm" variant="outline" icon="history" onClick={() => setOpen(true)}>
            Choose version
          </Button>
        }
      >
        <div class="flex max-w-xs flex-col items-end gap-2">
          <div class="flex items-center gap-2">
            <Input
              value={version()}
              placeholder="0.2.0"
              ariaLabel="Release version"
              onValueChange={value => setVersion(String(value))}
              class="w-36"
            />
            <Button
              size="sm"
              tone="danger"
              variant="outline"
              disabled={!requested() || busy()}
              loading={props.updater.state().checking}
              aria-label={`Install Salp IDE ${requested()}`}
              onClick={() => setConfirming(true)}
            >
              Install
            </Button>
          </div>
          <Button
            size="xs"
            variant="ghost"
            icon="external-link"
            aria-label="Browse Salp releases"
            onClick={() => openReleases()}
          >
            Releases
          </Button>
        </div>
      </Show>
      <ConfirmationDialog
        ticket={
          confirming()
            ? {
                id: 'update-version',
                title: `Install Salp IDE ${requested()}?`,
                description: `Salp IDE ${WEB_APP_VERSION} is replaced by ${requested()} after a restart. Installing an older version can break projects saved with a newer one, so commit or back up your work first. Return to your release channel later with Check now.`,
                confirmLabel: 'Download',
                danger: true
              }
            : null
        }
        onResolve={(_, confirmed) => {
          setConfirming(false)
          if (confirmed) void props.updater.installVersion(requested())
        }}
      />
    </SettingRow>
  )
}
