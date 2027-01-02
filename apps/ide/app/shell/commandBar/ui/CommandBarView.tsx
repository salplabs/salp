import { createMemo, createSignal, For, Show } from 'solid-js'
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
} from '@salplabs/ui'
import { commandBarSearchText, highlightSegments } from '../commandBarText'
import type { CommandBar } from '../commandBar'
import type { CommandBarPaletteItem } from '../commandBarItems'

/** The title bar pill that this palette grows from. */
type CommandBarPill = {
  label: string
  placeholder: string
  shortcuts: readonly string[]
  disabled: boolean
}
type CommandBarViewProps = {
  bar: CommandBar
  pill?: CommandBarPill
  class?: string
}

const SCOPES = {
  projects: {
    icon: 'search',
    title: 'Open Project',
    placeholder: 'Search projects by name…',
    empty: 'No projects match your search.'
  },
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

function CommandBarItemIcon(props: { bar: CommandBar; item: () => CommandBarPaletteItem }) {
  // Compared by content, so a row that shows another file of the same kind leaves its icon alone.
  const shown = createMemo(
    () => {
      const { filePath, icon, iconColor } = props.item()
      const file = filePath === undefined ? undefined : props.bar.fileIcon(filePath)
      return { icon: file?.icon ?? icon, color: file ? file.color : iconColor }
    },
    { equals: (before, next) => before.icon === next.icon && before.color === next.color }
  )
  return (
    <span class={panelListStyles.iconTile} aria-hidden="true">
      <Icon name={shown().icon} style={{ color: shown().color }} />
    </span>
  )
}

/** Quick Open and the Command Palette, which grow from the search field of the title bar. */
export function CommandBarView(props: CommandBarViewProps) {
  const [present, setPresent] = createSignal(false)
  // The model ends the search immediately, including any pending symbol or feature request.
  const shown = <T,>(read: () => T, folded: T) =>
    createMemo<T>(previous =>
      props.bar.open() ? read() : present() ? (previous ?? folded) : folded
    )
  const scope = shown(() => props.bar.scope(), 'files')
  const mode = shown(() => props.bar.mode(), 'quickOpen')
  const query = shown(() => props.bar.query(), '')
  const fileSource = shown(() => props.bar.fileSource(), 'project')
  const featureTypes = shown(() => props.bar.featureTypes(), [])
  const hasProject = shown(() => props.bar.hasProject(), false)
  const error = shown(() => props.bar.error(), null)
  const loading = shown(() => props.bar.loading(), false)
  const count = shown(() => props.bar.items().length, 0)
  const current = () => SCOPES[scope()]
  const searchText = () => commandBarSearchText(scope(), query())
  let input: HTMLInputElement | undefined
  const emptyMessage = () =>
    scope() === 'files' && !hasProject()
      ? 'Open a project to search its files.'
      : scope() === 'workspaceSymbols' && !searchText()
        ? 'Type to search entities, items, blocks, animations and functions.'
        : current().empty
  const applyPrefix = (prefix: string) => {
    const rest = props.bar
      .query()
      .trimStart()
      .replace(/^[@#.>]\s*/, '')
    props.bar.setQuery(`${prefix}${rest}`)
    queueMicrotask(() => {
      if (input?.isConnected) input.focus()
    })
  }
  return (
    <MorphCommandPalette
      open={props.bar.open()}
      onPhaseChange={phase => setPresent(phase !== 'collapsed')}
      pillLabel={props.pill?.label ?? 'Search files and commands'}
      pillPlaceholder={props.pill?.placeholder ?? 'Search files and commands…'}
      shortcuts={props.pill?.shortcuts}
      disabled={props.pill?.disabled}
      class={props.class}
      query={query()}
      items={props.bar.items()}
      loading={loading()}
      title={current().title}
      searchIcon={current().icon}
      placeholder={current().placeholder}
      emptyText={emptyMessage()}
      error={error()}
      description={
        mode() === 'commands'
          ? 'Run an IDE action'
          : scope() === 'projects'
            ? 'Open a project'
            : 'Open a file, feature, or symbol'
      }
      surfaceClass="salp-ide-command-bar"
      onQueryChange={query => props.bar.setQuery(query)}
      onOpenChange={open => (open ? props.bar.show('quickOpen') : props.bar.close())}
      onSelect={id => props.bar.select(id)}
      onAfterClose={() => props.bar.afterClose()}
      inputRef={element => {
        input = element
      }}
      renderLeading={item => <CommandBarItemIcon item={item} bar={props.bar} />}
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
          when={loading()}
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
              {scope() === 'features' ? 'Discovering features…' : 'Loading results…'}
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
        (scope() === 'files' || (scope() === 'features' && !!featureTypes().length)) && (
          <>
            {scope() === 'files' && (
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
                    pressed={fileSource() === source.value}
                    onPressedChange={() => props.bar.setFileSource(source.value)}
                  />
                )}
              </For>
            )}
            {scope() === 'features' && (
              <>
                <ToggleButton
                  size="xs"
                  label="All types"
                  pressed={!featureTypes().some(type => type.selected)}
                  onPressedChange={() => props.bar.setFeatureType(null, false)}
                />
                <For each={featureTypes()}>
                  {type => (
                    <ToggleButton
                      size="xs"
                      label={type.label}
                      icon={type.icon}
                      pressed={type.selected}
                      onPressedChange={selected => props.bar.setFeatureType(type.kind, selected)}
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
          <CommandKeyHints count={count()} selectLabel={mode() === 'commands' ? 'Run' : 'Open'} />
          <Show when={mode() !== 'commands'}>
            <>
              <Divider decorative spacing="none" />
              <div class="salp-command-prefix-hints flex items-center gap-1 [&_.salp-button]:font-normal">
                <For
                  each={
                    props.bar.hasProject()
                      ? PREFIX_HINTS
                      : PREFIX_HINTS.filter(hint => hint.prefix === '>')
                  }
                >
                  {hint => (
                    <Button
                      size="xs"
                      tone="default"
                      variant={query().trimStart().startsWith(hint.prefix) ? 'soft' : 'ghost'}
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
