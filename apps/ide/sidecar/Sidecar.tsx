import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { Badge, Button, classes, Icon, Spinner } from '@salpland/ui'
import type { DeviceExport } from '@salpland/protocol'
import { fileHref, sidecarStatus, type SidecarConnection, type SidecarStatus } from './connection'

/** `ms` ago in a few words: `just now`, `12s ago`, `4 min ago`. */
export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`
}

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const CARD =
  'rounded-2xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-[var(--salp-shadow-raised)]'

/**
 * The page a phone opens from Salp's QR code: the project's latest build,
 * the export it can download, and whether that export holds the latest
 * changes. It follows the desktop app live.
 */
export function Sidecar(props: { connection: SidecarConnection }) {
  // Read once: the page owns one connection for its lifetime.
  const owned = props.connection
  const connection = () => owned
  onCleanup(() => owned.dispose())
  const state = () => connection().state()
  const status = createMemo<SidecarStatus | null>(() => {
    const current = state()
    return current ? sidecarStatus(current) : null
  })
  // Times tick by the server's clock.
  const [clock, setClock] = createSignal(Date.now())
  const timer = setInterval(() => setClock(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const since = (at: number) => ago(clock() + connection().skew() - at)

  // A new export flashes its card, so the change is seen.
  const [arrived, setArrived] = createSignal(false)
  createEffect(
    () => state()?.export?.revision,
    (revision, previous) => {
      if (revision === undefined || previous === undefined || revision === previous) return
      setArrived(true)
      const reset = setTimeout(() => setArrived(false), 1000)
      return () => clearTimeout(reset)
    }
  )
  createEffect(
    () => [state()?.project?.name, status()?.kind] as const,
    ([name, kind]) => {
      const prefix =
        kind === 'building' || kind === 'preparing' ? '⏳ ' : kind === 'stale' ? '● ' : ''
      document.title = `${prefix}${name ?? 'Salp'}`
    }
  )

  return (
    <main class="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-4 px-4 pt-[max(1.25rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <header class="flex items-center gap-2.5">
        <img src="/pwa-192.png" alt="" width="28" height="28" class="rounded-lg" />
        <span class="text-sm font-semibold text-[var(--salp-text-highlighted)]">Salp</span>
        <span class="ms-auto">
          <Show
            when={connection().online()}
            fallback={
              <Badge
                tone="warning"
                variant="soft"
                size="sm"
                leadingIcon="i-lucide-wifi-off"
                label="Offline"
              />
            }
          >
            <span class="inline-flex items-center gap-1.5 text-xs text-[var(--salp-text-muted)]">
              <span class="sidecar-pulse size-2 rounded-full bg-[var(--salp-success)]" />
              Live
            </span>
          </Show>
        </span>
      </header>

      <Show
        when={state()}
        fallback={
          <section class={classes(CARD, 'grid place-items-center gap-3 p-10')}>
            <Spinner size="lg" />
            <p class="text-sm text-[var(--salp-text-muted)]">Connecting to Salp…</p>
          </section>
        }
      >
        {current => (
          <>
            <section class="space-y-2 px-1">
              <h1 class="text-2xl leading-tight font-semibold tracking-tight text-[var(--salp-text-highlighted)]">
                {current().project?.name ?? 'Development build'}
              </h1>
              <div class="flex flex-wrap items-center gap-1.5">
                <Show when={current().project?.label}>
                  {label => (
                    <Badge
                      tone="primary"
                      variant="soft"
                      size="sm"
                      leadingIcon="i-lucide-tag"
                      label={`[${label()}]`}
                    />
                  )}
                </Show>
                <Show when={current().project?.profile}>
                  {profile => (
                    <Badge
                      variant="outline"
                      size="sm"
                      leadingIcon="i-lucide-layers"
                      label={`${profile()} profile`}
                    />
                  )}
                </Show>
              </div>
            </section>

            <StatusCard
              status={status()!}
              since={since}
              waiting={connection().waiting()}
              problem={current().problem}
              onPrepare={() => void connection().prepare()}
            />

            <Show when={current().export}>
              {exported => (
                <Downloads
                  export={exported()}
                  latest={status()?.kind === 'current'}
                  arrived={arrived()}
                  since={since}
                />
              )}
            </Show>

            <section class="space-y-3 px-1 text-sm">
              <h2 class="font-medium text-[var(--salp-text-highlighted)]">
                Install on this device
              </h2>
              <ol class="space-y-2 text-[var(--salp-text-toned)]">
                <For
                  each={[
                    'Download the file.',
                    'Open it with Minecraft; it imports the packs.',
                    current().project?.label
                      ? `Turn on the packs marked [${current().project!.label}] in your world.`
                      : 'Turn on the packs in your world.'
                  ]}
                >
                  {(step, index) => (
                    <li class="flex gap-3">
                      <span class="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--salp-surface-elevated)] text-xs font-semibold">
                        {index() + 1}
                      </span>
                      <span class="pt-0.5">{step}</span>
                    </li>
                  )}
                </For>
              </ol>
              <p class="text-xs text-[var(--salp-text-muted)]">
                Each export has a new version, so Minecraft replaces the last one.
              </p>
            </section>
          </>
        )}
      </Show>
    </main>
  )
}

function StatusCard(props: {
  status: SidecarStatus
  since: (at: number) => string
  waiting: boolean
  problem?: string
  onPrepare(): void
}) {
  const view = createMemo(() => {
    const status = props.status
    switch (status.kind) {
      case 'current':
        return {
          tone: 'success',
          icon: 'i-lucide-circle-check',
          title: 'Up to date',
          detail: `${status.export.version ? `Version ${status.export.version} · ` : ''}exported ${props.since(status.export.at)}`
        }
      case 'building':
        return {
          tone: 'info',
          icon: null,
          title: 'Building…',
          detail: `Started ${props.since(status.since)}. This page updates when it’s done.`
        }
      case 'preparing':
        return {
          tone: 'info',
          icon: null,
          title: 'Packaging the latest build…',
          detail: props.waiting
            ? 'The download starts by itself.'
            : 'Another device asked for it; it appears here shortly.'
        }
      case 'failed':
        return {
          tone: 'danger',
          icon: 'i-lucide-circle-x',
          title: 'The build failed',
          detail: `${props.since(status.at)}. Fix it in Salp; this page updates by itself.`
        }
      case 'stale':
        return {
          tone: 'warning',
          icon: 'i-lucide-sparkles',
          title: 'Newer changes are ready',
          detail: `Built ${props.since(status.at)}${status.export?.version ? `, after version ${status.export.version}` : ''}. Package them to download.`
        }
      default:
        return {
          tone: 'default',
          icon: 'i-lucide-hourglass',
          title: 'Waiting for a build',
          detail: 'Build in Salp, and the download appears here.'
        }
    }
  })
  const color = () =>
    ({
      success: 'var(--salp-success)',
      info: 'var(--salp-info)',
      danger: 'var(--salp-danger)',
      warning: 'var(--salp-warning)',
      default: 'var(--salp-text-muted)'
    })[view().tone]
  return (
    <section
      class={classes(CARD, 'space-y-4 p-5')}
      style={{ '--sidecar-tone': color() }}
      role="status"
      aria-live="polite"
    >
      <div class="flex items-start gap-3.5">
        <span class="grid size-11 shrink-0 place-items-center rounded-xl bg-[color-mix(in_oklab,var(--sidecar-tone)_14%,transparent)] text-[var(--sidecar-tone)]">
          <Show when={view().icon} fallback={<Spinner size="md" />}>
            {icon => <Icon name={icon()} size={22} />}
          </Show>
        </span>
        <div class="min-w-0 space-y-1">
          <h2 class="text-base font-semibold text-[var(--salp-text-highlighted)]">
            {view().title}
          </h2>
          <p class="text-sm text-[var(--salp-text-toned)]">{view().detail}</p>
        </div>
      </div>
      <Show when={props.status.kind === 'failed' && props.status.message}>
        {message => (
          <pre class="max-h-40 overflow-auto rounded-lg bg-[var(--salp-surface-muted)] p-3 font-mono text-xs whitespace-pre-wrap text-[var(--salp-text)]">
            {message()}
          </pre>
        )}
      </Show>
      <Show when={props.problem && props.status.kind !== 'preparing'}>
        <p class="rounded-lg bg-[color-mix(in_oklab,var(--salp-danger)_10%,transparent)] p-3 text-sm text-[var(--salp-danger)]">
          {`Couldn’t package it: ${props.problem}`}
        </p>
      </Show>
      <Show when={props.status.kind === 'stale'}>
        <Button
          tone="primary"
          variant="solid"
          size="lg"
          block
          icon="i-lucide-download"
          loading={props.waiting}
          onClick={() => props.onPrepare()}
        >
          Get the latest version
        </Button>
      </Show>
    </section>
  )
}

function Downloads(props: {
  export: DeviceExport
  latest: boolean
  arrived: boolean
  since: (at: number) => string
}) {
  return (
    <section class={classes(CARD, 'overflow-hidden', props.arrived && 'sidecar-arrived')}>
      <header class="flex items-center justify-between gap-2 border-b border-[var(--salp-border)] px-5 py-3">
        <h2 class="text-sm font-medium text-[var(--salp-text-highlighted)]">
          {props.latest ? 'Download' : 'Previous version'}
        </h2>
        <Show when={props.export.version}>
          {version => <Badge variant="soft" size="sm" label={`v${version()}`} />}
        </Show>
      </header>
      <ul class="divide-y divide-[var(--salp-border)]">
        <For each={props.export.files}>
          {(file, index) => (
            <li>
              <a
                href={fileHref(props.export, index())}
                download={file.name}
                class="flex items-center gap-3 px-5 py-4 text-[var(--salp-text)] no-underline transition-colors hover:bg-[var(--salp-state-hover)] active:bg-[var(--salp-state-hover)]"
              >
                <span class="grid size-10 shrink-0 place-items-center rounded-xl bg-[color-mix(in_oklab,var(--salp-accent)_12%,transparent)] text-[var(--salp-accent)]">
                  <Icon name="i-lucide-package" size={20} />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-sm font-medium text-[var(--salp-text-highlighted)]">
                    {file.name}
                  </span>
                  <span class="block text-xs text-[var(--salp-text-muted)]">
                    {`${size(file.bytes)} · ${props.since(props.export.at)}`}
                  </span>
                </span>
                <Icon
                  name="i-lucide-download"
                  size={20}
                  class={
                    props.latest ? 'text-[var(--salp-accent)]' : 'text-[var(--salp-text-muted)]'
                  }
                />
              </a>
            </li>
          )}
        </For>
      </ul>
      <Show when={!props.latest}>
        <p class="border-t border-[var(--salp-border)] px-5 py-3 text-xs text-[var(--salp-text-muted)]">
          This doesn’t hold your latest changes yet.
        </p>
      </Show>
    </section>
  )
}
