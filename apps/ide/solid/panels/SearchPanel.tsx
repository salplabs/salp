import { createMemo, Show } from 'solid-js'
import {
  ConfirmationDialog,
  Empty,
  Mark,
  SidebarFilterInput,
  SidebarView,
  SidebarNotice,
  TreeActionButton,
  TreeRow,
  type SidebarAction,
  type TreeHandle,
  ToolbarToggleButton,
  ToolbarButton
} from '@salpland/ui'
import { baseName, parentPath } from '~/utils/fileTree'
import { searchPreview } from '~/utils/searchResults'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelTree } from './PanelTree'
import { SearchFilters } from './SearchFilters'
import type { Search, SearchRow } from '../runtime/panels/search'

/** A setting that a button turns on and off. */
type Flag = 'caseSensitive' | 'wholeWord' | 'regex'
const FLAGS: readonly { id: Flag; label: string; icon: string; code: string }[] = [
  { id: 'caseSensitive', label: 'Match Case', icon: 'case-sensitive', code: 'KeyC' },
  { id: 'wholeWord', label: 'Match Whole Word', icon: 'whole-word', code: 'KeyW' },
  { id: 'regex', label: 'Use Regular Expression', icon: 'regex', code: 'KeyR' }
]
const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

export function SearchPanel(props: { search: Search }) {
  let input: HTMLInputElement | undefined
  let tree: TreeHandle<SearchRow> | undefined
  const focusInput = () => input?.focus({ preventScroll: true })
  useSidebarPanelFocus('search', () => {
    focusInput()
    input?.select()
  })
  const settings = () => props.search.settings
  const flip = (flag: Flag) => props.search.update({ [flag]: !settings()[flag] })
  const canReplaceAll = () =>
    props.search.searched() && props.search.resultCount() > 0 && !props.search.loading()
  const summary = () =>
    props.search.loading()
      ? 'Searching…'
      : `${counted(props.search.resultCount(), 'result')} in ${counted(props.search.fileCount(), 'file')}`
  const requestReplaceAll = () => {
    if (canReplaceAll()) props.search.requestReplaceAll()
  }
  const actions: SidebarAction[] = [
    {
      id: 'refresh',
      label: 'Refresh Search',
      icon: 'refresh-cw',
      get disabled() {
        return !settings().query || props.search.loading()
      },
      run: () => props.search.search()
    },
    {
      id: 'clear',
      label: 'Clear Search Results',
      icon: 'list-x',
      get disabled() {
        return !props.search.rows().length && !settings().query
      },
      run: () => {
        props.search.clear()
        focusInput()
      }
    },
    {
      id: 'collapse',
      label: 'Expand or Collapse All',
      icon: 'chevrons-down-up',
      get disabled() {
        return !props.search.rows().length
      },
      run: () => props.search.toggleAll()
    }
  ]
  const toggles = FLAGS.map(({ id, label, icon }) => ({
    id,
    label,
    icon,
    get active() {
      return settings()[id]
    },
    toggle: () => flip(id)
  }))
  return (
    <SidebarView
      title="Search"
      icon="search"
      eyebrow="Project"
      description="Find and replace across every file"
      meta={
        <Show when={props.search.searched()}>
          <span aria-hidden="true" class="truncate">
            {summary()}
          </span>
        </Show>
      }
      busy={props.search.loading()}
      actions={actions}
      toolbar={
        <div
          class="flex flex-col gap-1.5"
          onKeyDown={event => {
            const flag = event.altKey && FLAGS.find(flag => flag.code === event.code)
            if (!flag) return
            flip(flag.id)
            event.preventDefault()
          }}
        >
          <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 gap-y-1.5">
            <ToolbarToggleButton
              icon="replace"
              label="Toggle Replace"
              pressed={settings().showReplace}
              size="xs"
              onPressedChange={showReplace => props.search.update({ showReplace })}
            />
            <SidebarFilterInput
              value={settings().query}
              onValueChange={query => props.search.update({ query })}
              placeholder="Search"
              label="Search project"
              inputRef={element => {
                input = element
              }}
              onSubmit={() => props.search.search()}
              onArrowDown={() => tree?.focus()}
              toggles={toggles}
            />
            <ToolbarToggleButton
              icon="i-lucide-funnel"
              label="Toggle Search Details"
              size="xs"
              pressed={settings().showDetails}
              onPressedChange={showDetails => props.search.update({ showDetails })}
            />
            <Show when={settings().showReplace}>
              <span aria-hidden="true" class="size-6" />
              <SidebarFilterInput
                value={settings().replacement}
                onValueChange={replacement => props.search.update({ replacement })}
                placeholder="Replace"
                label="Replacement"
                icon={false}
                onSubmit={requestReplaceAll}
              />
              <ToolbarButton
                icon="replace-all"
                label="Replace All"
                disabled={!canReplaceAll()}
                size="xs"
                variant="ghost"
                onClick={requestReplaceAll}
              />
            </Show>
          </div>
          <Show when={settings().showDetails}>
            <SearchFilters search={props.search} />
          </Show>
        </div>
      }
    >
      <Show when={props.search.error()}>
        <SidebarNotice tone="danger">{props.search.error()}</SidebarNotice>
      </Show>
      {/* The header shows the summary; this live region announces it. */}
      <Show when={props.search.searched()}>
        <p role="status" class="sr-only">
          {summary()}
        </p>
      </Show>
      <Show
        when={props.search.rows().length}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="text-search"
            title={props.search.searched() ? 'No results found' : 'Search across your project'}
            description="Find text in every pack file. Adjust case, whole word, regular expressions, and file filters."
          />
        }
      >
        <PanelTree
          items={props.search.rows()}
          itemKey={row => row.key}
          label="Search results"
          revision={props.search.revision()}
          api={api => {
            tree = api
          }}
          rowLevel={row => (row.type === 'file' ? 1 : 2)}
          rowExpanded={row => (row.type === 'file' ? props.search.expanded(row.path) : undefined)}
          onOpen={(row, options) => {
            if (row.type === 'match' || !options.repeat)
              props.search.open(row, { preview: !options.pinned, side: options.side })
          }}
          onExpand={row => {
            if (row.type === 'file' && !props.search.expanded(row.path))
              props.search.toggle(row.path)
          }}
          onCollapse={row => {
            if (row.type === 'match') tree?.reveal(`f:${row.path}`)
            else if (props.search.expanded(row.path)) props.search.toggle(row.path)
          }}
          onKeyDown={(event, row) => {
            if (row && ['Delete', 'Backspace'].includes(event.key)) {
              event.preventDefault()
              props.search.dismiss(row.path)
            }
          }}
          prepareMenu={key => props.search.rowMenu(key)}
          runMenu={id => props.search.runMenu(id)}
          renderRow={context => (
            <SearchResult
              row={context.item}
              selected={context.selected}
              focused={context.focused}
              search={props.search}
            />
          )}
        />
      </Show>
      <ConfirmationDialog
        ticket={props.search.confirmation()}
        onResolve={(id, confirmed) => props.search.settle(id, confirmed)}
      >
        <p class="text-sm text-[var(--salp-text-muted)]">
          Edited files stay unsaved so you can review each change before saving.
        </p>
      </ConfirmationDialog>
    </SidebarView>
  )
}

function SearchResult(props: {
  row: SearchRow
  selected: boolean
  focused: boolean
  search: Search
}) {
  const file = () => props.row.type === 'file'
  return (
    <TreeRow
      label={file() ? baseName(props.row.path) : ''}
      description={file() ? parentPath(props.row.path) : undefined}
      depth={file() ? 0 : 1}
      icon={file() ? 'file' : undefined}
      directory={file()}
      expanded={file() && props.search.expanded(props.row.path)}
      selected={props.selected}
      focused={props.focused}
      actions={
        <>
          <Show when={props.search.settings.showReplace}>
            <TreeActionButton
              icon="replace-all"
              label="Replace All in File"
              disabled={!props.search.searched() || props.search.loading()}
              size="xs"
              variant="ghost"
              onClick={event => {
                event.stopPropagation()
                props.search.replaceFile(props.row.path)
              }}
            />
          </Show>
          <TreeActionButton
            icon="x"
            label="Dismiss result"
            size="xs"
            variant="ghost"
            onClick={event => {
              event.stopPropagation()
              props.search.dismiss(props.row.path)
            }}
          />
        </>
      }
      decorations={
        <span class="text-3xs text-[var(--salp-text-dimmed)]">
          {props.row.type === 'file' ? props.row.count : props.row.match.line}
        </span>
      }
    >
      {props.row.type === 'match' ? (
        <MatchPreview match={props.row.match} search={props.search} />
      ) : undefined}
    </TreeRow>
  )
}

function MatchPreview(props: {
  match: Extract<SearchRow, { type: 'match' }>['match']
  search: Search
}) {
  const preview = createMemo(() => searchPreview(props.match))
  return (
    <span class="truncate font-mono text-xs">
      <span>{preview().before}</span>
      <Mark>{preview().match}</Mark>
      <Show when={props.search.settings.showReplace && props.search.settings.replacement}>
        <ins class="bg-[color-mix(in_srgb,var(--salp-success)_15%,transparent)] no-underline">
          {props.search.settings.replacement}
        </ins>
      </Show>
      <span>{preview().after}</span>
    </span>
  )
}
