import { For, Show } from 'solid-js'
import { Badge, Button, Empty, LoadingState, Select, Window } from '@salplabs/ui'
import { AgentMarkdown } from '~/workbench/agent/ui/AgentMarkdown'
import type { Extensions } from '../extensions'

const KINDS: Record<string, string> = {
  loaders: 'Loaders',
  transformers: 'Transformers',
  finalizers: 'Finalizers',
  rules: 'Rules',
  languages: 'Languages',
  themes: 'Themes',
  ui: 'Has full access to Salp'
}

/** An extension of the registry: its README and versions, and where to install it. */
export function ExtensionDetails(props: { extensions: Extensions }) {
  const details = () => props.extensions.details
  const offer = () => details().offer()
  const version = () => details().version() ?? undefined
  const busy = () => !!props.extensions.busy()
  const has = (row: { version: string } | null) => row?.version === version()
  return (
    <Window
      open
      size="xl"
      title={offer()?.name ?? ''}
      description={offer()?.description}
      icon="puzzle"
      onOpenChange={open => {
        if (!open) details().close()
      }}
      footer={
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Show when={details().loaded()?.versions.length}>
            <Select
              ariaLabel="Version"
              size="sm"
              class="me-auto w-36"
              value={details().version()}
              options={details()
                .loaded()!
                .versions.map(({ version, size, salp }) => ({
                  value: version,
                  label: version,
                  disabled: size === null,
                  description: size === null && salp ? `Needs Salp ${salp}` : undefined
                }))}
              onValueChange={value => details().selectVersion(value)}
            />
          </Show>
          <Button
            variant="ghost"
            disabled={busy() || has(details().installedForAll())}
            onClick={() => props.extensions.installForAll(offer()!.id, version())}
          >
            {has(details().installedForAll())
              ? 'Installed for all projects'
              : 'Install for all projects'}
          </Button>
          <Button
            variant="solid"
            tone="primary"
            loading={busy()}
            disabled={has(details().installedInProject())}
            onClick={() => props.extensions.addToProject(offer()!.id, version())}
          >
            {has(details().installedInProject()) ? 'In this project' : 'Add to project'}
          </Button>
        </div>
      }
    >
      <div class="space-y-4">
        <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--salp-text-muted)]">
          <span>{offer()?.author}</span>
          <Show when={details().loaded()}>
            {loaded => (
              <>
                <span>{loaded().license}</span>
                <Show when={loaded().repository}>
                  {url => (
                    <a
                      class="text-[var(--salp-accent)] hover:underline"
                      href={url()}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Source code
                    </a>
                  )}
                </Show>
              </>
            )}
          </Show>
          <For each={offer()?.contributes ?? []}>
            {kind => (
              <Badge tone={kind === 'ui' ? 'warning' : 'default'}>{KINDS[kind] ?? kind}</Badge>
            )}
          </For>
        </div>
        <Show when={details().error()}>
          {error => (
            <Empty
              icon="circle-alert"
              tone="danger"
              title="Could not load the details"
              description={error()}
              actions={<Button onClick={() => details().retry()}>Try again</Button>}
            />
          )}
        </Show>
        <Show
          when={details().loaded()}
          fallback={
            <Show when={!details().error()}>
              <LoadingState label="Loading details" />
            </Show>
          }
        >
          {loaded => <AgentMarkdown text={loaded().readme} onOpen={() => {}} />}
        </Show>
      </div>
    </Window>
  )
}
