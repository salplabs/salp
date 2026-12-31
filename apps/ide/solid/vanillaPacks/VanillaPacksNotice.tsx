import { type JSX } from '@solidjs/web'
import { createSignal, For, Match, onSettled, Show, Switch } from 'solid-js'
import {
  Button,
  Empty,
  formatFileSize,
  Icon,
  Progress,
  Spinner,
  ViewportNotice,
  classes
} from '@salplabs/ui'
import type { VanillaPacksProgress, VanillaPacksState } from '~/shared/vanillaPacks'

export type VanillaPacksNoticeProps = {
  state: VanillaPacksState
  /** Desktop downloads a release itself; browsers install a downloaded ZIP. */
  canDownload: boolean
  /** Opens the download dialog: the only way to install packs. */
  onRequest(): void
  /** Opens Vanilla Packs settings. */
  onSettings?(): void
  /** Checks the installed packs again after an error. */
  onRefresh?(): void
  /**
   * `banner` is one row beside other content, such as project features in a mixed list.
   * `viewport` is a short line over a 3D view, which stays in sight behind it.
   */
  variant?: 'panel' | 'sidebar' | 'banner' | 'viewport'
  /** What the packs are needed for, such as "to copy vanilla features". */
  purpose?: string
  /** Overrides the browser's network status, for snapshots. */
  online?: boolean
}

/** Whether the browser reports a network connection, following changes. */
export function createOnlineStatus() {
  const [online, setOnline] = createSignal(typeof navigator === 'undefined' || navigator.onLine)
  onSettled(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  })
  return online
}

/** The phase of an install as a short line, with sizes while downloading. */
function vanillaProgressLabel(progress: VanillaPacksProgress | null): string {
  if (!progress || progress.phase === 'resolving') return 'Reading release metadata…'
  if (progress.phase === 'download')
    return progress.total
      ? `Downloading · ${formatFileSize(progress.completed)} of ${formatFileSize(progress.total)}`
      : 'Downloading release ZIP…'
  return 'Verifying and unpacking files…'
}

type Action = {
  label: string
  icon: string
  run(): void
  primary?: boolean
}
type View = {
  kind: 'checking' | 'error' | 'running' | 'failed' | 'missing' | 'web' | 'offline'
  tone: 'neutral' | 'danger'
  title: string
  description: JSX.Element
  actions: Action[]
  progress?: VanillaPacksProgress | null
}

/**
 * The one "vanilla packs are not ready" state: checking, missing, installing,
 * failed, browser and offline. Renders nothing once the settings' release is
 * installed and no install is running or failed.
 */
export function VanillaPacksNotice(props: VanillaPacksNoticeProps) {
  const browserOnline = createOnlineStatus()
  const online = () => props.online ?? browserOnline()
  const purpose = () => (props.purpose ? ` ${props.purpose}` : '')
  const settings = (): Action[] =>
    props.onSettings
      ? [{ label: 'Settings', icon: 'settings', run: () => props.onSettings?.() }]
      : []
  const view = (): View | null => {
    const { status, install } = props.state
    if (install.kind === 'running')
      return {
        kind: 'running',
        tone: 'neutral',
        title: 'Installing vanilla packs',
        description: vanillaProgressLabel(install.progress),
        actions: [],
        progress: install.progress
      }
    if (install.kind === 'failed') {
      const archive = install.source === 'archive'
      return {
        kind: 'failed',
        tone: 'danger',
        title: archive ? 'Install failed' : 'Download failed',
        description: install.message,
        actions: [
          archive
            ? {
                label: 'Install ZIP…',
                icon: 'file-archive',
                run: () => install.retry(),
                primary: true
              }
            : { label: 'Retry', icon: 'refresh-cw', run: () => install.retry(), primary: true },
          ...settings()
        ]
      }
    }
    if (status.kind === 'installed') return null
    if (status.kind === 'checking')
      return {
        kind: 'checking',
        tone: 'neutral',
        title: 'Checking vanilla packs…',
        description: 'Looking for the release chosen in settings.',
        actions: []
      }
    if (status.kind === 'error')
      return {
        kind: 'error',
        tone: 'danger',
        title: 'Could not read vanilla packs',
        description: status.message,
        actions: [
          ...(props.onRefresh
            ? [{ label: 'Retry', icon: 'refresh-cw', run: () => props.onRefresh?.() }]
            : []),
          ...settings()
        ]
      }
    const installZip: Action = {
      label: 'Install ZIP…',
      icon: 'file-archive',
      run: () => props.onRequest(),
      primary: true
    }
    if (!online())
      return {
        kind: 'offline',
        tone: 'neutral',
        title: 'You are offline',
        description: `Connect to download a Minecraft release${purpose()}, or install a release ZIP you already have.`,
        actions: [installZip, ...settings()]
      }
    if (!props.canDownload)
      return {
        kind: 'web',
        tone: 'neutral',
        title: 'No vanilla packs installed yet',
        description: (
          <ol class="list-inside list-decimal space-y-0.5 text-start">
            <li>Download a Minecraft release ZIP from GitHub.</li>
            <li>Install the ZIP here{purpose()}.</li>
          </ol>
        ),
        actions: [installZip, ...settings()]
      }
    return {
      kind: 'missing',
      tone: 'neutral',
      title: 'No vanilla packs downloaded yet',
      description: `Download a Minecraft release${purpose()}.`,
      actions: [
        { label: 'Download…', icon: 'download', run: () => props.onRequest(), primary: true },
        ...settings()
      ]
    }
  }
  return (
    <Show when={view()}>
      {current => (
        <Switch fallback={<NoticeState view={current()} sidebar={props.variant === 'sidebar'} />}>
          <Match when={props.variant === 'banner'}>
            <NoticeBanner view={current()} />
          </Match>
          <Match when={props.variant === 'viewport'}>
            <NoticeLine view={current()} />
          </Match>
        </Switch>
      )}
    </Show>
  )
}

function NoticeProgress(props: {
  progress: VanillaPacksProgress | null | undefined
  class: string
}) {
  return (
    <Progress
      class={props.class}
      label="Installing vanilla packs"
      value={props.progress?.total ? props.progress.completed : undefined}
      max={props.progress?.total || undefined}
    />
  )
}

function NoticeActions(props: { view: View; size: 'xs' | 'sm' }) {
  return (
    <For each={props.view.actions}>
      {action => (
        <Button
          size={props.size}
          tone={action.primary ? 'primary' : undefined}
          variant={action.primary ? undefined : 'ghost'}
          icon={action.icon}
          onClick={() => action.run()}
        >
          {action.label}
        </Button>
      )}
    </For>
  )
}

/** The title and its actions; how to get a release is in the dialog they open. */
function NoticeLine(props: { view: View }) {
  const running = () => props.view.kind === 'running'
  return (
    <ViewportNotice
      role={props.view.tone === 'danger' ? 'alert' : 'status'}
      icon={props.view.tone === 'danger' ? 'circle-alert' : 'i-mdi-minecraft'}
      tone={props.view.tone === 'danger' ? 'danger' : undefined}
      actions={
        running() ? (
          <NoticeProgress class="w-24" progress={props.view.progress} />
        ) : props.view.actions.length ? (
          <NoticeActions view={props.view} size="xs" />
        ) : undefined
      }
    >
      <span class="flex flex-wrap gap-x-2" data-vanilla-packs-notice={props.view.kind}>
        <span>{props.view.title}</span>
        <Show when={running() || props.view.tone === 'danger'}>
          <span class="text-[var(--salp-text-muted)]">{props.view.description}</span>
        </Show>
      </span>
    </ViewportNotice>
  )
}

/** One row that leaves the content beside it in charge. */
function NoticeBanner(props: { view: View }) {
  return (
    <div
      class={classes(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2',
        props.view.tone === 'danger'
          ? 'border-[var(--salp-danger)] bg-[var(--salp-surface)]'
          : 'border-[var(--salp-divider-color)] bg-[var(--salp-surface-muted)]'
      )}
      role={props.view.tone === 'danger' ? 'alert' : 'status'}
      data-vanilla-packs-notice={props.view.kind}
    >
      <Show
        when={props.view.kind === 'checking'}
        fallback={
          <Icon
            name={props.view.tone === 'danger' ? 'circle-alert' : 'i-mdi-minecraft'}
            size={18}
            class="shrink-0 text-[var(--salp-text-muted)]"
          />
        }
      >
        <Spinner size="sm" />
      </Show>
      <div class="min-w-48 flex-1">
        <p class="text-sm font-medium text-[var(--salp-text-highlighted)]">{props.view.title}</p>
        <div class="text-xs text-[var(--salp-text-muted)]">{props.view.description}</div>
      </div>
      <Show when={props.view.kind === 'running'}>
        <NoticeProgress class="w-40" progress={props.view.progress} />
      </Show>
      <div class="flex flex-wrap gap-2">
        <NoticeActions view={props.view} size="sm" />
      </div>
    </div>
  )
}

function NoticeState(props: { view: View; sidebar: boolean }) {
  return (
    <Empty
      variant={props.sidebar ? 'sidebar' : 'default'}
      icon={props.view.tone === 'danger' ? 'circle-alert' : 'i-mdi-minecraft'}
      tone={props.view.tone}
      title={props.view.title}
      description={props.view.description}
      role={props.view.tone === 'danger' ? 'alert' : 'status'}
      data-vanilla-packs-notice={props.view.kind}
      actions={
        <Show
          when={props.view.kind === 'running' || props.view.actions.length}
          fallback={props.view.kind === 'checking' ? <Spinner size="sm" /> : undefined}
        >
          <div class="flex w-full max-w-64 flex-col items-center gap-2">
            <Show when={props.view.kind === 'running'}>
              <NoticeProgress class="w-full" progress={props.view.progress} />
            </Show>
            <div class={classes('flex flex-wrap gap-2', !props.sidebar && 'justify-center')}>
              <NoticeActions view={props.view} size="sm" />
            </div>
          </div>
        </Show>
      }
    />
  )
}
