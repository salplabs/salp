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
  type SidebarAction,
  type TreeHandle,
  TooltipArea
} from '@salpland/ui'
import {
  groupProblems,
  problemDetails,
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
import { openProblem, problemMenu } from './problemMenus'

/** Content logs Minecraft writes, as text. */
const LOG_TYPES = ['.txt', '.log']

/** Narrower than this, messages wrap onto a second line instead of losing their end. */
const WIDE = 720

export function ProblemsOutput() {
  const { host, copy: copyText, run } = useOutput()
  const { diagnostics, language } = host
  const log = diagnostics.contentLog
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
    const observer = new ResizeObserver(([entry]) => {
      const { width } = entry!.contentRect
      // A hidden panel has no width and keeps its layout.
      if (width) setNarrow(width < WIDE)
    })
    observer.observe(root)
    return () => observer.disconnect()
  })
  const projectGroups = createMemo(() =>
    groupProblems(diagnostics.problems, { text: filter(), hidden: hidden(), sources: sources() })
  )
  const groups = createMemo(() =>
    log.showOther
      ? [
          ...projectGroups(),
          ...groupProblems(log.otherPacks, { text: filter(), hidden: hidden(), otherPack: true })
        ]
      : projectGroups()
  )
  const otherCount = createMemo(() => {
    let count = 0
    for (const items of log.otherPacks.values()) count += items.length
    return count
  })
  const rows = createMemo(() => problemRows(groups(), collapsed()))
  const counts = createMemo(() => {
    const severity = [0, 0, 0, 0]
    const providers = { language: 0, lint: 0, build: 0, minecraft: 0 }
    for (const items of diagnostics.problems.values())
      for (const item of items) {
        severity[Math.min(item.severity ?? 1, 3)]!++
        providers[item.provider ?? 'language']++
      }
    return { severity, providers }
  })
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
  const copy = async (text: string) =>
    void setFeedback(
      (await copyText(text)) ? 'Copied to clipboard.' : 'Could not copy to clipboard.'
    )
  const importLog = (file: File) => run(() => log.importLog(file))
  const pickLog = async () => {
    const file = await pickBrowserFile(LOG_TYPES.join(','))
    if (file) importLog(file)
  }
  const open = (row: ProblemRow, repeat: boolean) => {
    if (row.kind === 'group') {
      if (!repeat) toggle(setCollapsed, row.group.path)
    } else if (!row.group.otherPack) void openProblem(host, row.group.path, row.item)
  }
  const actions: SidebarAction[] = [
    {
      id: 'copy',
      label: 'Copy Loaded Log',
      icon: 'copy',
      get disabled() {
        return !log.rawText
      },
      run: () => copy(log.rawText)
    },
    {
      id: 'import',
      label: 'Import Content Log…',
      icon: 'file-up',
      run: () => void pickLog()
    },
    {
      id: 'follow',
      get label() {
        return log.following ? 'Pause Content Log' : 'Follow Content Log'
      },
      get icon() {
        return log.following ? 'pause' : 'play'
      },
      get hidden() {
        return !log.native
      },
      run: () => log.toggleFollowing()
    },
    {
      id: 'clear',
      label: 'Clear Minecraft Problems',
      icon: 'eraser',
      get disabled() {
        return !counts().providers.minecraft && !otherCount()
      },
      run: () => log.clear()
    },
    {
      id: 'collapse',
      get label() {
        return collapsed().size ? 'Expand All' : 'Collapse All'
      },
      get icon() {
        return collapsed().size ? 'chevrons-up-down' : 'chevrons-down-up'
      },
      get disabled() {
        return !groups().length
      },
      run: () => {
        setCollapsed(
          collapsed().size ? new Set<string>() : new Set(groups().map(group => group.path))
        )
      }
    }
  ]
  return (
    <div
      ref={element => {
        root = element
      }}
      class={outputColumn}
    >
      <OutputToolbar id="problems" actions={actions} />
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
          <ToggleButton
            activeAppearance="neutral"
            size="xs"
            pressed={log.showOther}
            onPressedChange={() => log.toggleOther()}
          >
            Other packs <Count value={otherCount()} />
          </ToggleButton>
        </ToggleGroup>
        <Show when={language.indexing}>
          <span>
            {language.indexing?.label ??
              `Indexing${language.indexing?.percentage == null ? '…' : ` ${language.indexing?.percentage}%`}`}
          </span>
        </Show>
        <Show when={filter() || hidden().size || sources().size < PROBLEM_SOURCES.length}>
          <span class="ms-auto tabular-nums">
            {`Showing ${projectGroups().reduce((sum, group) => sum + group.items.length, 0)} of ${counts()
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
        when={sources().has('minecraft') && (log.native || log.path || log.error || log.truncated)}
      >
        <OutputSubbar>
          <Show when={log.native}>
            <Select
              size="xs"
              ariaLabel="Minecraft content log"
              class="max-w-72"
              value={log.selectedPath ?? 'latest'}
              options={[
                { label: 'Follow latest content log', value: 'latest' },
                ...log.paths.map(path => ({
                  label: path.split(/[\\/]/).pop() ?? path,
                  value: path
                }))
              ]}
              onValueChange={value => log.select(value === 'latest' ? null : String(value))}
            />
          </Show>
          <Show
            when={log.error}
            fallback={
              <TooltipArea content={log.path ?? undefined}>
                {log.path
                  ? `${log.path?.split(/[\\/]/).pop()} · ${log.following ? 'Live' : 'Paused / imported'}`
                  : log.native
                    ? 'No content log found. Enable Content Log File in Minecraft → Settings → Creator, or import a log.'
                    : 'Import a Minecraft content log using the panel toolbar.'}
              </TooltipArea>
            }
          >
            <span class="text-[var(--salp-warning)]">{log.error}</span>
          </Show>
          <Show when={log.truncated}>
            <span>Showing the latest 512 KiB; earlier records are not loaded.</span>
          </Show>
        </OutputSubbar>
      </Show>
      <Show when={language.status === 'error'}>
        <SidebarNotice tone="warning">
          Language server is not running. Other problem sources remain available.
        </SidebarNotice>
      </Show>
      <Show
        when={rows().length}
        fallback={
          <Empty
            variant="panel"
            icon={diagnostics.problems.size ? 'filter-x' : 'circle-check'}
            title={
              diagnostics.problems.size ? 'No problems match the filter' : 'No problems detected'
            }
            description={
              !diagnostics.problems.size
                ? `Language, build, and Minecraft findings appear here.${log.native ? '' : ' Import a Minecraft content log to include it.'}`
                : undefined
            }
            actions={
              <Show when={!diagnostics.problems.size && !log.native}>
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
          menu={row => problemMenu(row, host, text => void copy(text))}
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
  const { host } = useOutput()
  const group = createMemo(() => (props.row.kind === 'group' ? props.row : null))
  const item = createMemo(() => (props.row.kind === 'item' ? props.row.item : null))
  const fix = () => item()?.lint?.fixes?.[0]
  return (
    <TooltipArea
      as="div"
      content={item() ? problemDetails(item()!) : props.row.group.path}
      class="h-full w-full"
    >
      <TreeRow
        label={group()?.group.name ?? item()?.summary ?? item()?.message ?? ''}
        description={
          group()?.group.directory ?? item()?.context ?? (props.wrap ? undefined : item()?.source)
        }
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
                  onClick={() => host.diagnostics.applyLintFix(item()!.lint!, entry().title)}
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
