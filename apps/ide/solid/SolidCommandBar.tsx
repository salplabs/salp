import { createMemo, For, Show } from 'solid-js'
import {
  Button,
  CommandKeyHints,
  Divider,
  Icon,
  Kbd,
  Mark,
  MorphCommandPalette,
  panelListStyles,
  Skeleton,
  ToggleButton
} from '@salpland/ui'
import { commandBarSearchText, highlightSegments } from '../app/components/commandBarText'
import type {
  WorkbenchCommandBarItem,
  WorkbenchCommandBarSnapshot,
  WorkbenchHost
} from './runtime/host'

/** The title bar pill that this palette grows from. */
type CommandBarPill = {
  placeholder: string
  shortcuts: readonly string[]
  disabled: boolean
}
type SolidCommandBarProps = {
  host: WorkbenchHost
  state: WorkbenchCommandBarSnapshot
  pill?: CommandBarPill
  class?: string
}

const SCOPES = {
  files: {
    icon: 'search',
    title: 'Quick Open',
    placeholder: 'Search files by name…',
    empty: 'No files match your search.'
  },
  symbols: {
    icon: 'at-sign',
    title: 'Go to Symbol in File',
    placeholder: 'Search symbols in the active file…',
    empty: 'No symbols in the active file match.'
  },
  workspaceSymbols: {
    icon: 'hash',
    title: 'Go to Symbol in Project',
    placeholder: 'Search project symbols…',
    empty: 'No project symbols match.'
  },
  features: {
    icon: 'boxes',
    title: 'Go to Feature',
    placeholder: 'Search project features…',
    empty: 'No features match.'
  },
  commands: {
    icon: 'chevron-right',
    title: 'Command Palette',
    placeholder: 'Type a command…',
    empty: 'No commands match.'
  }
} as const

const PREFIX_HINTS = [
  { prefix: '@', label: 'Symbols', icon: 'at-sign' },
  { prefix: '#', label: 'Project', icon: 'hash' },
  { prefix: '.', label: 'Features', icon: 'boxes' },
  { prefix: '>', label: 'Commands', icon: 'chevron-right' }
] as const

function CommandBarItemIcon(props: {
  state: WorkbenchCommandBarSnapshot
  item: () => WorkbenchCommandBarItem
}) {
  const file = createMemo(() => {
    const path = props.item().filePath
    return path === undefined ? undefined : props.state.fileIcon(path)
  })
  // Compared as text, so a row that shows another file of the same kind leaves its icon alone.
  const color = createMemo(() => (file() ? file()!.color : props.item().iconColor))
  const style = createMemo(() => (color() ? { color: color() } : undefined))
  return (
    <span class={panelListStyles.iconTile} aria-hidden="true">
      <Icon name={file()?.icon ?? props.item().icon} style={style()} />
    </span>
  )
}

/** Native shell view over the current session's ranked, uncapped command sources. */
export function SolidCommandBar(props: SolidCommandBarProps) {
  const current = () => SCOPES[props.state.scope]
  const searchText = () => commandBarSearchText(props.state.scope, props.state.query)
  // Other shell snapshots (including icon appearance) keep this row identity.
  const items = createMemo(() => props.state.items)
  // The closed snapshot drops its results; the folding palette keeps the count it last showed.
  let shownCount = 0
  const count = createMemo(() => (props.state.open ? (shownCount = items().length) : shownCount))
  let input: HTMLInputElement | undefined
  const emptyMessage = () =>
    props.state.scope === 'files' && !props.state.hasProject
      ? 'Open a project to search its files.'
      : props.state.scope === 'workspaceSymbols' && !searchText()
        ? 'Type to search entities, items, blocks, animations and functions.'
        : current().empty
  const applyPrefix = (prefix: string) => {
    const rest = props.state.query.trimStart().replace(/^[@#.>]\s*/, '')
    props.host.commands.setCommandQuery(`${prefix}${rest}`)
    queueMicrotask(() => {
      if (input?.isConnected) input.focus()
    })
  }
  return (
    <MorphCommandPalette
      open={props.state.open}
      pillLabel="Search files and commands"
      pillPlaceholder={props.pill?.placeholder ?? 'Search files and commands…'}
      shortcuts={props.pill?.shortcuts}
      disabled={props.pill?.disabled}
      class={props.class}
      query={props.state.query}
      items={items()}
      loading={props.state.loading}
      title={current().title}
      searchIcon={current().icon}
      placeholder={current().placeholder}
      emptyText={emptyMessage()}
      error={props.state.error}
      description={
        props.state.mode === 'commands' ? 'Run an IDE action' : 'Open a file, feature, or symbol'
      }
      surfaceClass="salp-ide-command-bar"
      onQueryChange={query => props.host.commands.setCommandQuery(query)}
      onOpenChange={open =>
        open
          ? props.host.commands.openCommandPalette('quickOpen')
          : props.host.commands.setCommandOpen(false)
      }
      onSelect={id => props.host.commands.selectCommandItem(id)}
      onAfterClose={() => props.host.commands.commandBarAfterClose()}
      inputRef={element => {
        input = element
      }}
      renderLeading={item => <CommandBarItemIcon item={item} state={props.state} />}
      renderLabel={item => (
        <>
          <Show when={item().prefix}>
            {prefix => (
              <span class="salp-command-prefix font-normal text-[var(--salp-text-muted)]">
                {prefix()}{' '}
              </span>
            )}
          </Show>
          <span class="salp-command-label">
            {/* By position, so the next key changes the texts instead of making new elements. */}
            <For each={highlightSegments(item().label, searchText())} keyed={false}>
              {segment => (
                <Show when={segment().match} fallback={segment().text}>
                  <Mark>{segment().text}</Mark>
                </Show>
              )}
            </For>
          </span>
          <Show when={item().suffix}>
            {suffix => (
              <span class="salp-command-suffix font-normal text-[var(--salp-text-muted)]">
                {' '}
                {suffix()}
              </span>
            )}
          </Show>
        </>
      )}
      renderShortcut={item => (
        <Show when={item().kbds.length}>
          <span class="salp-command-shortcut flex shrink-0 items-center gap-0.5" aria-hidden="true">
            <Kbd size="xs" keys={item().kbds} />
          </span>
        </Show>
      )}
      emptyContent={
        <Show
          when={props.state.loading}
          fallback={
            <div class="salp-command-empty flex min-h-40 flex-col items-center justify-center gap-3.5 p-8 text-center text-ui text-[var(--salp-text-muted)]">
              <span class="salp-command-empty-icon grid size-11 place-items-center rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface-muted)] text-[var(--salp-text-dimmed)]">
                <Icon name={current().icon} />
              </span>
              <p>{emptyMessage()}</p>
            </div>
          }
        >
          <div
            class="salp-command-loading space-y-1.5 p-2"
            role="status"
            aria-live="polite"
            aria-busy="true"
          >
            <span class="sr-only">
              {props.state.scope === 'features' ? 'Discovering features…' : 'Loading results…'}
            </span>
            <div aria-hidden="true">
              <For each={[0, 1, 2, 3]}>
                {() => (
                  <div class="flex items-center gap-2.5 px-2 py-1.5">
                    <Skeleton class="size-7" />
                    <div class="flex-1 space-y-1.5">
                      <Skeleton class="h-3 w-1/3" />
                      <Skeleton class="h-2.5 w-1/2" />
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
      }
      filters={
        (props.state.scope === 'files' ||
          (props.state.scope === 'features' && !!props.state.featureTypes?.length)) && (
          <>
            {props.state.scope === 'files' && (
              <For
                each={[
                  { value: 'project' as const, label: 'Project', icon: 'folder' },
                  { value: 'vanilla' as const, label: 'Vanilla', icon: 'i-mdi-minecraft' },
                  { value: 'all' as const, label: 'All files', icon: 'files' }
                ]}
              >
                {source => (
                  <ToggleButton
                    size="xs"
                    label={source.label}
                    icon={source.icon}
                    pressed={(props.state.fileSource ?? 'project') === source.value}
                    onPressedChange={() => props.host.commands.setCommandFileSource(source.value)}
                  />
                )}
              </For>
            )}
            {props.state.scope === 'features' && (
              <>
                <ToggleButton
                  size="xs"
                  label="All types"
                  pressed={!props.state.featureTypes?.some(type => type.selected)}
                  onPressedChange={() => props.host.commands.setCommandFeatureType(null, false)}
                />
                <For each={props.state.featureTypes}>
                  {type => (
                    <ToggleButton
                      size="xs"
                      label={type.label}
                      icon={type.icon}
                      pressed={type.selected}
                      onPressedChange={selected =>
                        props.host.commands.setCommandFeatureType(type.kind, selected)
                      }
                    />
                  )}
                </For>
              </>
            )}
          </>
        )
      }
      footer={
        <div class="salp-command-bar-footer flex w-full flex-col gap-3">
          <CommandKeyHints
            count={count()}
            selectLabel={props.state.mode === 'commands' ? 'Run' : 'Open'}
          />
          <Show when={props.state.mode !== 'commands'}>
            <>
              <Divider decorative spacing="none" />
              <div class="salp-command-prefix-hints flex items-center gap-1 [&_.salp-button]:font-normal">
                <For each={PREFIX_HINTS}>
                  {hint => (
                    <Button
                      size="xs"
                      tone="default"
                      variant={
                        props.state.query.trimStart().startsWith(hint.prefix) ? 'soft' : 'ghost'
                      }
                      icon={hint.icon}
                      label={hint.label}
                      onClick={() => applyPrefix(hint.prefix)}
                    />
                  )}
                </For>
              </div>
            </>
          </Show>
        </div>
      }
    />
  )
}
