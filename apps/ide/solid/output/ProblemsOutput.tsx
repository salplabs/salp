import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import {
  Badge,
  Count,
  Empty,
  FilePicker,
  Select,
  SidebarFilterInput,
  SidebarNotice,
  ToggleButton,
  ToggleGroup,
  TreeActionButton,
  TreeIndicator,
  TreeRow,
  type TreeHandle,
  TooltipArea
} from '@salpland/ui'
import {
  groupProblems,
  problemRows,
  problemSeverityIcon,
  PROBLEM_SOURCES,
  type ProblemProvider,
  type ProblemRow
} from '~/utils/problems'
import { pickBrowserFile } from '~/utils/pickBrowserFile'
import { useOutput } from './OutputContext'
import { OutputSubbar, OutputFileIcon, LocationLabel, outputColumn } from './OutputParts'
import { OutputToolbar } from './OutputToolbar'
import { OutputTree } from './OutputTree'
import { problemMenu } from './problemMenus'

/** Content logs Minecraft writes, as text. */
const LOG_TYPES = ['.txt', '.log']

/** Narrower than this, messages wrap onto a second line instead of losing their end. */
const WIDE = 720

export function ProblemsOutput() {
  const { state, current } = useOutput()
  const [filter, setFilter] = createSignal('')
  const [hidden, setHidden] = createSignal<ReadonlySet<number>>(new Set())
  const [sources, setSources] = createSignal<ReadonlySet<ProblemProvider>>(
    new Set(PROBLEM_SOURCES.map(source => source.id))
  )
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const [feedback, setFeedback] = createSignal('')
  let tree: TreeHandle<ProblemRow> | undefined
  let root: HTMLDivElement | undefined
  const [narrow, setNarrow] = createSignal(false)
  onSettled(() => {
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setNarrow(entry!.contentRect.width < WIDE))
    observer.observe(root)
    return () => observer.disconnect()
  })
  const problems = createMemo(() => new Map(state().problems.entries))
  const groups = createMemo(() =>
    groupProblems(problems(), { text: filter(), hidden: hidden(), sources: sources() })
  )
  const rows = createMemo(() => problemRows(groups(), collapsed()))
  const counts = createMemo(() => {
    const severity = [0, 0, 0, 0]
    const providers = { language: 0, lint: 0, build: 0, minecraft: 0 }
    for (const diagnostics of problems().values())
      for (const item of diagnostics) {
        severity[Math.min(item.severity ?? 1, 3)]!++
        providers[item.provider ?? 'language']++
      }
    return { severity, providers }
  })
  const log = () => state().problems.contentLog
  const toggle = <T,>(
    setter: (update: (previous: ReadonlySet<T>) => ReadonlySet<T>) => unknown,
    value: T
  ) =>
    setter(previous => {
      const next = new Set(previous)
      if (next.has(value)) next.delete(value)
      else next.add(value)
      return next
    })
  const copy = async (text: string, ticket = state().revision) => {
    const success = await current()?.copy(ticket, text)
    if (ticket === state().revision)
      setFeedback(success ? 'Copied to clipboard.' : 'Could not copy to clipboard.')
  }
  const importLog = (file: File) => current()?.problems.importLog(state().revision, file)
  const pickLog = async () => {
    const file = await pickBrowserFile(LOG_TYPES.join(','))
    if (file) importLog(file)
  }
  const open = (row: ProblemRow, repeat: boolean) => {
    if (row.kind === 'group') {
      if (!repeat) toggle(setCollapsed, row.group.path)
    } else current()?.problems.open(state().revision, row.group.path, row.item)
  }
  return (
    <div
      ref={element => {
        root = element
      }}
      class={outputColumn}
    >
      <OutputToolbar
        id="problems"
        actions={[
          {
            id: 'copy',
            label: 'Copy Loaded Log',
            icon: 'copy',
            disabled: !log().rawText,
            run: () => copy(log().rawText)
          },
          {
            id: 'import',
            label: 'Import Content Log…',
            icon: 'file-up',
            run: () => void pickLog()
          },
          {
            id: 'follow',
            label: log().following ? 'Pause Content Log' : 'Follow Content Log',
            icon: log().following ? 'pause' : 'play',
            hidden: !log().native,
            run: () => current()?.problems.toggleFollowing(state().revision)
          },
          {
            id: 'clear',
            label: 'Clear Minecraft Problems',
            icon: 'eraser',
            disabled: !counts().providers.minecraft,
            run: () => current()?.problems.clearLog(state().revision)
          },
          {
            id: 'collapse',
            label: collapsed().size ? 'Expand All' : 'Collapse All',
            icon: collapsed().size ? 'chevrons-up-down' : 'chevrons-down-up',
            disabled: !groups().length,
            run: () => {
              setCollapsed(
                collapsed().size ? new Set<string>() : new Set(groups().map(group => group.path))
              )
            }
          }
        ]}
      />
      <OutputSubbar>
        <div class="w-56 max-w-full">
          <SidebarFilterInput
            label="Filter problems"
            placeholder="Filter (e.g. text, BP/entities)"
            value={filter()}
            onValueChange={setFilter}
            onArrowDown={() => tree?.focus()}
          />
        </div>
        <ToggleGroup ariaLabel="Severity">
          <For
            each={[
              { level: 1, label: 'Errors', icon: 'circle-x' },
              { level: 2, label: 'Warnings', icon: 'triangle-alert' },
              { level: 3, label: 'Information and verbose logs', icon: 'info' }
            ]}
          >
            {level => (
              <ToggleButton
                activeAppearance="neutral"
                size="xs"
                icon={level.icon}
                iconTone={level.level === 1 ? 'danger' : level.level === 2 ? 'warning' : 'info'}
                aria-label={level.label}
                pressed={!hidden().has(level.level)}
                onPressedChange={() => toggle(setHidden, level.level)}
              >
                {counts().severity[level.level]}
              </ToggleButton>
            )}
          </For>
        </ToggleGroup>
        <ToggleGroup ariaLabel="Problem sources" wrap>
          <For each={PROBLEM_SOURCES}>
            {source => (
              <ToggleButton
                activeAppearance="neutral"
                size="xs"
                pressed={sources().has(source.id)}
                onPressedChange={() => toggle(setSources, source.id)}
              >
                {source.label} <Count value={counts().providers[source.id] ?? 0} />
              </ToggleButton>
            )}
          </For>
        </ToggleGroup>
        <Show when={state().language.indexing}>
          <span>
            {state().language.indexing?.label ??
              `Indexing${state().language.indexing?.percentage == null ? '…' : ` ${state().language.indexing?.percentage}%`}`}
          </span>
        </Show>
        <Show when={filter() || hidden().size || sources().size < PROBLEM_SOURCES.length}>
          <span class="ms-auto tabular-nums">
            {`Showing ${groups().reduce((sum, group) => sum + group.items.length, 0)} of ${counts()
              .severity.slice(1)
              .reduce((a, b) => a + b, 0)}`}
          </span>
        </Show>
        <Show when={feedback()}>
          <span role="status">{feedback()}</span>
        </Show>
      </OutputSubbar>
      {/* Without a log there is nothing to describe; the empty state carries the import hint instead. */}
      <Show
        when={
          sources().has('minecraft') &&
          (log().native || log().path || log().error || log().truncated)
        }
      >
        <OutputSubbar>
          <Show when={log().native}>
            <Select
              size="xs"
              ariaLabel="Minecraft content log"
              class="max-w-72"
              value={log().selectedPath ?? 'latest'}
              options={[
                { label: 'Follow latest content log', value: 'latest' },
                ...log().paths.map(path => ({
                  label: path.split(/[\\/]/).pop() ?? path,
                  value: path
                }))
              ]}
              onValueChange={value =>
                current()?.problems.selectLog(
                  state().revision,
                  value === 'latest' ? null : String(value)
                )
              }
            />
          </Show>
          <Show
            when={log().error}
            fallback={
              <TooltipArea content={log().path ?? undefined}>
                {log().path
                  ? `${log().path?.split(/[\\/]/).pop()} · ${log().following ? 'Live' : 'Paused / imported'} · May include other packs; reflects loaded content.`
                  : log().native
                    ? 'No content log found. Enable Content Log File in Minecraft → Settings → Creator, or import a log.'
                    : 'Import a Minecraft content log using the panel toolbar.'}
              </TooltipArea>
            }
          >
            <span class="text-[var(--salp-warning)]">{log().error}</span>
          </Show>
          <Show when={log().truncated}>
            <span>Showing the latest 512 KiB; earlier records are not loaded.</span>
          </Show>
        </OutputSubbar>
      </Show>
      <Show when={state().language.status === 'error'}>
        <SidebarNotice tone="warning">
          Language server is not running. Other problem sources remain available.
        </SidebarNotice>
      </Show>
      <Show
        when={rows().length}
        fallback={
          <Empty
            variant="panel"
            icon={problems().size ? 'filter-x' : 'circle-check'}
            title={problems().size ? 'No problems match the filter' : 'No problems detected'}
            description={
              !problems().size
                ? `Language, build, and Minecraft findings appear here.${log().native ? '' : ' Import a Minecraft content log to include it.'}`
                : undefined
            }
            actions={
              <Show when={!problems().size && !log().native}>
                <FilePicker
                  label="Import log…"
                  aria-label="Import Minecraft content log"
                  icon="file-up"
                  size="xs"
                  variant="soft"
                  accept={LOG_TYPES}
                  droppable
                  onFile={importLog}
                  onReject={message => setFeedback(message)}
                />
              </Show>
            }
          />
        }
      >
        <OutputTree
          items={rows()}
          itemKey={row => row.key}
          label="Problems"
          rowHeight={narrow() ? 36 : undefined}
          revision={state().revision}
          api={value => {
            tree = value
          }}
          rowLevel={row => (row.kind === 'group' ? 1 : 2)}
          rowExpanded={row => (row.kind === 'group' ? !row.collapsed : undefined)}
          typeAheadLabel={row => (row.kind === 'group' ? row.group.name : row.item.message)}
          onOpen={(row, options) => open(row, options.repeat)}
          onExpand={row => {
            if (row.kind === 'group' && row.collapsed) toggle(setCollapsed, row.group.path)
          }}
          onCollapse={row => {
            if (row.kind === 'group' && !row.collapsed) toggle(setCollapsed, row.group.path)
            else if (row.kind === 'item') tree?.reveal(`group:${row.group.path}`)
          }}
          menu={row => {
            const ticket = state().revision
            return problemMenu(row, ticket, current, text => {
              void copy(text, ticket)
            })
          }}
          renderRow={row => (
            <ProblemResult
              row={row.item}
              selected={row.selected}
              focused={row.focused}
              wrap={narrow()}
            />
          )}
        />
      </Show>
    </div>
  )
}
function ProblemResult(props: {
  row: ProblemRow
  selected: boolean
  focused: boolean
  wrap: boolean
}) {
  const { state, current } = useOutput()
  const group = createMemo(() => (props.row.kind === 'group' ? props.row : null))
  const item = createMemo(() => (props.row.kind === 'item' ? props.row.item : null))
  const fix = () => item()?.lint?.fixes?.[0]
  return (
    <TooltipArea as="div" content={item()?.message ?? props.row.group.path} class="h-full w-full">
      <TreeRow
        label={group()?.group.name ?? item()?.summary ?? item()?.message ?? ''}
        description={group()?.group.directory ?? (props.wrap ? undefined : item()?.source)}
        labelClass={
          props.wrap && item() ? 'line-clamp-2 text-xs leading-4 whitespace-normal!' : undefined
        }
        depth={group() ? 0 : 1}
        selected={props.selected}
        focused={props.focused}
        directory={!!group()}
        expanded={!group()?.collapsed}
        dimmed={item()?.stale}
        leading={
          group() ? (
            <>
              <TreeIndicator directory expanded={!group()?.collapsed} />
              <OutputFileIcon path={props.row.group.path} fallback="box" />
            </>
          ) : undefined
        }
        icon={item() ? problemSeverityIcon(item()!.severity).icon : undefined}
        iconClass={
          item()?.severity === 1
            ? 'text-[var(--salp-danger)]'
            : item()?.severity === 2
              ? 'text-[var(--salp-warning)]'
              : 'text-[var(--salp-info)]'
        }
        decorations={
          <>
            <Show when={group()}>
              {row => (
                <Badge
                  size="xs"
                  tone={
                    row().group.errors ? 'danger' : row().group.warnings ? 'warning' : 'default'
                  }
                >
                  {row().group.items.length}
                </Badge>
              )}
            </Show>
            <Show when={fix()}>
              {entry => (
                <TreeActionButton
                  icon={entry().safe ? 'wand-sparkles' : 'lightbulb'}
                  label={`${entry().safe ? 'Fix' : 'Suggested fix'}: ${entry().title}`}
                  onClick={() =>
                    current()?.problems.fix(
                      state().revision,
                      props.row.group.path,
                      item()!,
                      entry().title
                    )
                  }
                />
              )}
            </Show>
            <Show when={item()?.stale}>
              <span class="text-[var(--salp-text-dimmed)]">earlier load</span>
            </Show>
            <Show when={(item()?.occurrences ?? 0) > 1}>{`×${item()?.occurrences}`}</Show>
            <LocationLabel line={item()?.line} column={item()?.column} />
          </>
        }
      />
    </TooltipArea>
  )
}
