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
  type TreeHandle,
  ToolbarToggleButton,
  ToolbarButton
} from '@salpland/ui'
import { baseName, parentPath } from '~/utils/fileTree'
import { searchPreview } from '~/utils/searchResults'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelTree } from './PanelTree'
import { SearchFilters } from './SearchFilters'
import type { SearchPanelCommands, SearchPanelSnapshot, SearchRow } from './contracts'

export function SearchPanel(props: { state: SearchPanelSnapshot; commands: SearchPanelCommands }) {
  let input: HTMLInputElement | undefined
  let tree: TreeHandle<SearchRow> | undefined
  useSidebarPanelFocus('search', () => {
    input?.focus({ preventScroll: true })

    input?.select()
  })
  const run = () => props.commands.search()
  const canReplaceAll = () =>
    props.state.searched && props.state.resultCount > 0 && !props.state.loading
  const summary = () =>
    props.state.loading
      ? 'Searching…'
      : `${props.state.resultCount} ${props.state.resultCount === 1 ? 'result' : 'results'} in ${props.state.fileCount} ${props.state.fileCount === 1 ? 'file' : 'files'}`
  const requestReplaceAll = () => {
    if (canReplaceAll()) props.commands.requestReplaceAll()
  }
  return (
    <SidebarView
      title="Search"
      icon="search"
      eyebrow="Project"
      description="Find and replace across every file"
      meta={
        props.state.searched ? (
          <span aria-hidden="true" class="truncate">
            {summary()}
          </span>
        ) : undefined
      }
      busy={props.state.loading}
      actions={[
        {
          id: 'refresh',
          label: 'Refresh Search',
          icon: 'refresh-cw',
          disabled: !props.state.query || props.state.loading,
          run
        },
        {
          id: 'clear',
          label: 'Clear Search Results',
          icon: 'list-x',
          disabled: !props.state.rows.length && !props.state.query,
          run: () => {
            props.commands.clear()

            input?.focus({ preventScroll: true })
          }
        },
        {
          id: 'collapse',
          label: 'Expand or Collapse All',
          icon: 'chevrons-down-up',
          disabled: !props.state.rows.length,
          run: () => props.commands.collapseAll()
        }
      ]}
      toolbar={
        <div
          class="flex flex-col gap-1.5"
          onKeyDown={event => {
            if (!event.altKey) return
            if (event.code === 'KeyC')
              props.commands.update({ caseSensitive: !props.state.caseSensitive })
            else if (event.code === 'KeyW')
              props.commands.update({ wholeWord: !props.state.wholeWord })
            else if (event.code === 'KeyR') props.commands.update({ regex: !props.state.regex })
            else return
            event.preventDefault()
          }}
        >
          <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 gap-y-1.5">
            <ToolbarToggleButton
              icon="replace"
              label="Toggle Replace"
              pressed={props.state.showReplace}
              size="xs"
              onPressedChange={showReplace => props.commands.update({ showReplace })}
            />
            <SidebarFilterInput
              value={props.state.query}
              onValueChange={query => props.commands.update({ query })}
              placeholder="Search"
              label="Search project"
              inputRef={element => {
                input = element
              }}
              onSubmit={run}
              onArrowDown={() => tree?.focus()}
              toggles={[
                {
                  id: 'case',
                  label: 'Match Case',
                  icon: 'case-sensitive',
                  active: props.state.caseSensitive,
                  toggle: () => props.commands.update({ caseSensitive: !props.state.caseSensitive })
                },
                {
                  id: 'word',
                  label: 'Match Whole Word',
                  icon: 'whole-word',
                  active: props.state.wholeWord,
                  toggle: () => props.commands.update({ wholeWord: !props.state.wholeWord })
                },
                {
                  id: 'regex',
                  label: 'Use Regular Expression',
                  icon: 'regex',
                  active: props.state.regex,
                  toggle: () => props.commands.update({ regex: !props.state.regex })
                }
              ]}
            />
            <ToolbarToggleButton
              icon="i-lucide-funnel"
              label="Toggle Search Details"
              size="xs"
              pressed={props.state.showDetails}
              onPressedChange={showDetails => props.commands.update({ showDetails })}
            />
            <Show when={props.state.showReplace}>
              <span aria-hidden="true" class="size-6" />
              <SidebarFilterInput
                value={props.state.replacement}
                onValueChange={replacement => props.commands.update({ replacement })}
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
          <Show when={props.state.showDetails}>
            <SearchFilters state={props.state} commands={props.commands} />
          </Show>
        </div>
      }
    >
      <Show when={props.state.error}>
        <SidebarNotice tone="danger">{props.state.error}</SidebarNotice>
      </Show>
      {/* The header shows the summary; this live region announces it. */}
      <Show when={props.state.searched}>
        <p role="status" class="sr-only">
          {summary()}
        </p>
      </Show>
      <Show
        when={props.state.rows.length}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="text-search"
            title={props.state.searched ? 'No results found' : 'Search across your project'}
            description="Find text in every pack file. Adjust case, whole word, regular expressions, and file filters."
          />
        }
      >
        <PanelTree
          items={props.state.rows}
          itemKey={row => row.key}
          label="Search results"
          revision={props.state.revision}
          api={api => {
            tree = api
          }}
          rowLevel={row => (row.type === 'file' ? 1 : 2)}
          rowExpanded={row => (row.type === 'file' ? row.expanded : undefined)}
          onOpen={(row, options) => {
            if (row.type === 'match' || !options.repeat)
              props.commands.open(row.key, { preview: !options.pinned, side: options.side })
          }}
          onExpand={row => {
            if (row.type === 'file' && !row.expanded) props.commands.toggle(row.path)
          }}
          onCollapse={row => {
            if (row.type === 'file' && row.expanded) props.commands.toggle(row.path)
            else if (row.type === 'match') tree?.reveal(`f:${row.match.path}`)
          }}
          onKeyDown={(event, row) => {
            if (row && ['Delete', 'Backspace'].includes(event.key)) {
              event.preventDefault()

              props.commands.dismiss(row.type === 'file' ? row.path : row.match.path)
            }
          }}
          prepareMenu={key => props.commands.prepareMenu(key)}
          runMenu={id => props.commands.runMenu(id)}
          renderRow={context => (
            <SearchResult
              row={context.item}
              selected={context.selected}
              focused={context.focused}
              state={props.state}
              commands={props.commands}
            />
          )}
        />
      </Show>
      <ConfirmationDialog
        ticket={
          props.state.confirmReplace
            ? {
                id: props.state.confirmReplace.token,
                title: 'Replace All',
                description: `Replace ${props.state.confirmReplace.count} occurrences across ${props.state.confirmReplace.files} files with “${props.state.confirmReplace.replacement}”?`,
                confirmLabel: 'Replace'
              }
            : null
        }
        onResolve={(token, confirmed) => props.commands.settleReplace(Number(token), confirmed)}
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
  state: SearchPanelSnapshot
  commands: SearchPanelCommands
}) {
  const path = () => (props.row.type === 'file' ? props.row.path : props.row.match.path)
  return (
    <TreeRow
      label={props.row.type === 'file' ? baseName(props.row.path) : ''}
      description={props.row.type === 'file' ? parentPath(props.row.path) : undefined}
      depth={props.row.type === 'file' ? 0 : 1}
      icon={props.row.type === 'file' ? 'file' : undefined}
      directory={props.row.type === 'file'}
      expanded={props.row.type === 'file' && props.row.expanded}
      selected={props.selected}
      focused={props.focused}
      actions={
        <>
          <Show when={props.state.showReplace}>
            <TreeActionButton
              icon="replace-all"
              label="Replace All in File"
              disabled={!props.state.searched || props.state.loading}
              size="xs"
              variant="ghost"
              onClick={event => {
                event.stopPropagation()

                props.commands.replaceFile(path())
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

              props.commands.dismiss(path())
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
        <MatchPreview
          match={props.row.match}
          replacement={props.state.replacement}
          showReplace={props.state.showReplace}
        />
      ) : undefined}
    </TreeRow>
  )
}

function MatchPreview(props: {
  match: Extract<SearchRow, { type: 'match' }>['match']
  replacement: string
  showReplace: boolean
}) {
  const preview = createMemo(() => searchPreview(props.match))
  return (
    <span class="truncate font-mono text-xs">
      <span>{preview().before}</span>
      <Mark>{preview().match}</Mark>
      <Show when={props.showReplace && props.replacement}>
        <ins class="bg-[color-mix(in_srgb,var(--salp-success)_15%,transparent)] no-underline">
          {props.replacement}
        </ins>
      </Show>
      <span>{preview().after}</span>
    </span>
  )
}
