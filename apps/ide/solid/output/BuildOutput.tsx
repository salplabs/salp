import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Badge,
  Button,
  Empty,
  Select,
  Icon,
  SidebarNotice,
  TreeIndicator,
  TreeRow,
  type MenuItem
} from '@salpland/ui'
import { parentPath } from '~/utils/fileTree'
import { useOutput } from './OutputContext'
import { OutputToolbar } from './OutputToolbar'
import { OutputFileIcon, OutputSubbar, LocationLabel, outputColumn } from './OutputParts'
import { OutputTree } from './OutputTree'
import { buildPhases, buildRows, type BuildRow } from './buildRows'

function rowIcon(row: BuildRow): string {
  if (row.tone === 'changed') {
    if (row.count !== undefined) return 'folder-sync'
    return row.change === 'removed' ? 'file-minus' : row.change ? 'file-pen' : 'ellipsis'
  }
  if (row.tone === 'warning') return 'triangle-alert'
  return row.count !== undefined ? 'hammer' : 'circle-x'
}

export function BuildOutput() {
  const { state, current } = useOutput()
  const build = () => state().build
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const rows = createMemo(() => buildRows(build().state, collapsed()))
  const phase = () => buildPhases[build().state.phase]
  const toggle = (key: string) =>
    setCollapsed(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const open = (row: BuildRow, repeat = false) => {
    if (row.count !== undefined) {
      if (!repeat) toggle(row.key)
      return
    }
    if (row.diagnostic) current()?.build.openDiagnostic(state().revision, row.diagnostic)
  }
  const menu = (row: BuildRow | null): MenuItem[][] => {
    if (!row) return []
    const ticket = state().revision
    return [
      [
        ...(row.path
          ? [
              {
                id: 'open',
                label: row.diagnostic ? 'Go to Location' : 'Open File',
                iconName: 'arrow-right',
                onSelect: () =>
                  row.diagnostic
                    ? current()?.build.openDiagnostic(ticket, row.diagnostic)
                    : current()?.openFile(ticket, row.path!)
              },
              {
                id: 'reveal',
                label: 'Reveal in Explorer View',
                iconName: 'locate-fixed',
                onSelect: () => current()?.reveal(ticket, row.path!)
              }
            ]
          : []),
        ...(row.count === undefined
          ? [
              {
                id: 'copy',
                label: 'Copy Message',
                iconName: 'copy',
                onSelect: () => {
                  void current()?.copy(ticket, row.label)
                }
              }
            ]
          : [])
      ]
    ]
  }
  return (
    <div class={outputColumn}>
      <OutputToolbar
        id="compiler"
        actions={[
          {
            id: 'build',
            label: 'Build',
            icon: 'play',
            color: 'primary',
            disabled: !build().available,
            loading: build().busy,
            run: () => current()?.build.run(state().revision)
          },
          {
            id: 'cancel',
            label: 'Cancel Build',
            icon: 'square',
            disabled: !build().busy,
            run: () => current()?.build.cancel(state().revision)
          },
          {
            id: 'clear',
            label: 'Clear Output',
            icon: 'list-x',
            disabled: build().busy || build().state.phase === 'idle',
            run: () => current()?.build.clear(state().revision)
          }
        ]}
      />
      <OutputSubbar>
        <span role="status" class="flex items-center gap-1.5 text-[var(--salp-text-highlighted)]">
          <Icon name={phase().icon} class={phase().tone} size={15} />
          {phase().label}
        </span>
        <Show when={build().state.startedAt}>
          <span class="tabular-nums">{`${(build().elapsedMs / 1000).toFixed(1)}s`}</span>
        </Show>
        <Show when={build().busy && build().state.progress}>
          <span class="min-w-0 truncate">{build().state.progress}</span>
        </Show>
        <span class="flex-1" />
        <Select
          ariaLabel="Build profile"
          size="xs"
          class="w-44"
          value={build().profile}
          options={build().profiles.map(profile => ({
            value: profile.name,
            label: profile.name,
            description: profile.description
          }))}
          disabled={!build().available || build().busy}
          onValueChange={value => {
            if (value) current()?.build.setProfile(state().revision, value)
          }}
        />
        <Show when={build().state.stats}>
          {stats => (
            <For
              each={[
                { label: 'written', count: stats().filesWritten },
                { label: 'rebuilt', count: stats().filesRebuilt },
                { label: 'cached', count: stats().filesCached },
                { label: 'discovered', count: stats().filesDiscovered }
              ]}
            >
              {stat => (
                <Badge size="xs" variant="soft">
                  {`${stat.count} ${stat.label}`}
                </Badge>
              )}
            </For>
          )}
        </Show>
      </OutputSubbar>
      <Show when={build().dirtyCount > 0}>
        <SidebarNotice icon="file-warning" tone="warning">
          {`${build().dirtyCount} unsaved ${build().dirtyCount === 1 ? 'file builds' : 'files build'} from editor contents; files on disk change only when you save.`}
        </SidebarNotice>
      </Show>
      <Show when={build().state.error}>
        <SidebarNotice tone="danger">{build().state.error}</SidebarNotice>
      </Show>
      <Show
        when={rows().length}
        fallback={
          <Empty
            variant="panel"
            icon={build().state.phase === 'success' ? 'circle-check' : 'hammer'}
            title={
              build().state.phase === 'success'
                ? 'No diagnostics'
                : build().busy
                  ? 'Building project…'
                  : 'No build diagnostics'
            }
            description={
              build().state.phase === 'success'
                ? 'The last build finished without errors or warnings.'
                : 'Compile the project to see progress, statistics and diagnostics here.'
            }
            actions={
              build().state.phase === 'idle' ? (
                <Button
                  size="sm"
                  icon="play"
                  tone="primary"
                  disabled={!build().available}
                  onClick={() => current()?.build.run(state().revision)}
                >
                  Build
                </Button>
              ) : undefined
            }
          />
        }
      >
        <OutputTree
          items={rows()}
          itemKey={row => row.key}
          label="Build diagnostics"
          revision={state().revision}
          rowLevel={row => (row.count !== undefined ? 1 : 2)}
          rowExpanded={row => (row.count !== undefined ? !row.collapsed : undefined)}
          onOpen={(row, options) => open(row, options.repeat)}
          onExpand={row => {
            if (row.count !== undefined && row.collapsed) toggle(row.key)
          }}
          onCollapse={row => {
            if (row.count !== undefined && !row.collapsed) toggle(row.key)
          }}
          menu={menu}
          renderRow={row => (
            <TreeRow
              label={row.item.label}
              description={
                row.item.count !== undefined && row.item.path
                  ? parentPath(row.item.path)
                  : undefined
              }
              depth={row.item.count !== undefined ? 0 : 1}
              directory={row.item.count !== undefined}
              expanded={!row.item.collapsed}
              selected={row.selected}
              focused={row.focused}
              leading={
                row.item.count !== undefined && row.item.path ? (
                  <>
                    <TreeIndicator directory expanded={!row.item.collapsed} />
                    <OutputFileIcon path={row.item.path} />
                  </>
                ) : undefined
              }
              icon={rowIcon(row.item)}
              iconClass={
                row.item.tone === 'changed'
                  ? 'text-[var(--salp-text-muted)]'
                  : row.item.tone === 'warning'
                    ? 'text-[var(--salp-warning)]'
                    : 'text-[var(--salp-danger)]'
              }
              decorations={
                <>
                  <Show when={row.item.count !== undefined}>
                    <Badge
                      size="xs"
                      tone={
                        row.item.tone === 'changed'
                          ? 'default'
                          : row.item.tone === 'error'
                            ? 'danger'
                            : 'warning'
                      }
                    >
                      {row.item.count}
                    </Badge>
                  </Show>
                  <LocationLabel
                    line={row.item.diagnostic?.line}
                    column={row.item.diagnostic?.column}
                  />
                </>
              }
            />
          )}
        />
      </Show>
    </div>
  )
}
