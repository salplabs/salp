import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Alert,
  Badge,
  Button,
  EditorPanelHost,
  Empty,
  ToolbarButton,
  TooltipArea,
  Tree,
  TreeActionButton,
  TreeIndent,
  TreeRow,
  classes
} from '@salpland/ui'
import { createEditorPanelLayout } from '../../app/workbench/panels/createEditorPanelLayout'
import type { EditorPanelDescriptor } from '../../app/workbench/panels/editorPanels'
import { TextDiff } from '../features/diff/TextDiff'
import { TextureComparison } from '../features/diff/TextureComparison'
import { useNativeFeatureModel } from '../editor/useNativeFeatureModel'
import type { AgentReviewFile, AgentReviewPaneModel } from './contracts'
import { AgentScope, useAgentUi } from './AgentContext'
import { AgentFileIcon } from './AgentFileIcon'
import { LineCounts } from './AgentTurnFiles'

const PANELS: EditorPanelDescriptor[] = [
  {
    id: 'changes',
    label: 'Changes',
    icon: 'i-lucide-list-tree',
    placement: 'left',
    defaultSize: 260,
    minSize: 200,
    maxSize: 480,
    collapsible: true,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'diff',
    label: 'Comparison',
    icon: 'i-lucide-file-diff',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    action: false,
    mobile: true,
    mobileOrder: 0
  }
]
const ACTION_LETTER = { created: 'A', edited: 'M', deleted: 'D' } as const
const ACTION_LABEL = { created: 'Added', edited: 'Modified', deleted: 'Deleted' } as const
const ACTION_TONE = { created: 'success', edited: 'warning', deleted: 'danger' } as const

/** Agent change review as an editor tab: a changeset overview beside the selected file's comparison. */
export function AgentReviewEditor(props: { model: AgentReviewPaneModel }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  return (
    <AgentScope state={state().agent} commands={commands()}>
      <AgentReview threadId={state().threadId} file={state().file} />
    </AgentScope>
  )
}

function AgentReview(props: { threadId: string; file: string }) {
  const ui = useAgentUi()
  const layout = createEditorPanelLayout(() => PANELS)
  const thread = createMemo(() => ui.state.threads.find(entry => entry.id === props.threadId))
  const review = () => thread()?.review ?? null
  const files = createMemo(() => review()?.groups.flatMap(group => group.files) ?? [])
  // A kept or rejected file leaves the changeset; fall back to the first remaining one.
  const selected = createMemo(
    () => files().find(file => file.path === props.file) ?? files()[0] ?? null
  )
  const index = () => files().findIndex(file => file.path === selected()?.path)
  const locked = () => !!thread()?.reviewing || ui.state.reviewLoading
  const open = (path: string) => ui.run({ type: 'openReview', thread: props.threadId, path })
  const step = (by: number) => {
    const next = files()[index() + by]
    if (next) open(next.path)
  }
  /** Comments join the thread's draft, where they can be edited and sent together. */
  const comment = (path: string, line: number, text: string) => {
    const draft = thread()?.draft.trimEnd()
    ui.run({
      type: 'draft',
      thread: props.threadId,
      value: `${draft ? `${draft}\n` : ''}${path}:${line}: ${text}`
    })
  }
  const decide = async (
    decision: 'keep' | 'reject',
    paths?: string[],
    prefer?: 'draft' | 'project'
  ) => {
    const id = review()?.id
    if (!id) return
    // Move the tab to the next undecided file before the decided ones disappear.
    const current = selected()?.path
    if (paths && current && paths.includes(current)) {
      const remaining = files().filter(file => !paths.includes(file.path))
      const after = remaining.find(file => files().indexOf(file) > index()) ?? remaining.at(-1)
      if (after) open(after.path)
    }
    await ui.commands.dispatch(ui.state.owner, {
      type: 'review',
      changeset: id,
      decision,
      paths,
      prefer
    })
  }
  return (
    <Show
      when={review() && selected()}
      fallback={
        <div class="flex h-full items-center justify-center p-6">
          <Show
            when={!ui.state.reviewLoading}
            fallback={<Empty icon="loader" title="Restoring changes to review" variant="inline" />}
          >
            <Empty
              icon="check-check"
              title="Nothing left to review"
              description="Every change from this thread was kept or rejected."
            />
          </Show>
        </div>
      }
    >
      <EditorPanelHost
        ariaLabel="Agent change review"
        layout={{ descriptors: layout.descriptors(), state: layout.state }}
        commands={layout}
        renderHeaderBadge={panel =>
          panel.id === 'changes' ? <Badge label={files().length} size="xs" /> : undefined
        }
        renderHeaderActions={panel =>
          panel.id === 'changes' ? (
            <div class="flex items-center gap-0.5">
              <ToolbarButton
                icon="undo-2"
                label="Reject all changes"
                tooltip="Reject all"
                size="xs"
                disabled={locked()}
                onClick={() => void decide('reject')}
              />
              <ToolbarButton
                icon="check-check"
                label="Keep all changes"
                tooltip="Keep all"
                size="xs"
                disabled={locked()}
                onClick={() => void decide('keep')}
              />
            </div>
          ) : undefined
        }
        renderPanel={panel =>
          panel.id === 'changes' ? (
            <ChangeList
              review={review()!}
              selected={selected()!.path}
              locked={locked()}
              running={!!thread()?.run}
              onOpen={open}
              onDecide={decide}
            />
          ) : (
            <FileComparison
              file={selected()!}
              position={index() + 1}
              total={files().length}
              locked={locked()}
              onStep={step}
              pendingComments={!!thread()?.draft.trim()}
              onDecide={(decision, prefer) => void decide(decision, [selected()!.path], prefer)}
              onComment={(line, text) => comment(selected()!.path, line, text)}
              onThread={() => ui.run({ type: 'openThread', thread: props.threadId })}
            />
          )
        }
      />
    </Show>
  )
}

type ReviewGroup = NonNullable<
  ReturnType<typeof useAgentUi>['state']['threads'][number]['review']
>['groups'][number]
type ChangeRow =
  | { kind: 'group'; key: string; group: ReviewGroup }
  | { kind: 'file'; key: string; file: AgentReviewFile }

function ChangeList(props: {
  review: NonNullable<ReturnType<typeof useAgentUi>['state']['threads'][number]['review']>
  selected: string
  locked: boolean
  running: boolean
  onOpen(path: string): void
  onDecide(decision: 'keep' | 'reject', paths: string[]): void
}) {
  const ui = useAgentUi()
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string, open: boolean) =>
    setCollapsed(current => {
      const next = new Set(current)
      if (open) next.delete(id)
      else next.add(id)
      return next
    })
  const rows = createMemo(() =>
    props.review.groups.flatMap((group): ChangeRow[] => [
      { kind: 'group', key: `group:${group.id}`, group },
      ...(collapsed().has(group.id)
        ? []
        : group.files.map(file => ({ kind: 'file' as const, key: file.path, file })))
    ])
  )
  const rowExpandedFor = (row: ChangeRow) =>
    row.kind === 'group' ? !collapsed().has(row.group.id) : undefined
  const decide = (row: ChangeRow, decision: 'keep' | 'reject') =>
    props.onDecide(
      decision,
      row.kind === 'group' ? row.group.files.map(file => file.path) : [row.file.path]
    )
  return (
    <div class="flex h-full min-h-0 flex-col text-xs">
      <Tree
        items={rows()}
        itemKey={row => row.key}
        label="Changed files"
        class="py-1"
        rowHeight={36}
        rowLevel={row => (row.kind === 'group' ? 1 : 2)}
        rowExpanded={row => rowExpandedFor(row)}
        typeAheadLabel={row =>
          row.kind === 'group' ? row.group.title : (row.file.path.split('/').pop() ?? '')
        }
        selection={[props.selected]}
        rowTooltip={row => (row.kind === 'file' ? row.file.path : undefined)}
        onExpand={row => {
          if (row.kind === 'group') toggle(row.group.id, true)
        }}
        onCollapse={row => {
          if (row.kind === 'group') toggle(row.group.id, false)
        }}
        onOpen={row => {
          if (row.kind === 'file') props.onOpen(row.file.path)
          else toggle(row.group.id, collapsed().has(row.group.id))
        }}
        renderRow={context => {
          const actions = () => (
            <>
              <TreeActionButton
                icon="undo-2"
                label={`Reject ${context.item.kind === 'group' ? context.item.group.title : context.item.file.path}`}
                tooltip="Reject"
                reveal="hover"
                disabled={props.locked}
                onClick={() => decide(context.item, 'reject')}
              />
              <TreeActionButton
                icon="check"
                label={`Keep ${context.item.kind === 'group' ? context.item.group.title : context.item.file.path}`}
                tooltip="Keep"
                reveal="hover"
                disabled={props.locked}
                onClick={() => decide(context.item, 'keep')}
              />
            </>
          )
          return (
            <Show
              when={context.item.kind === 'file' ? context.item.file : undefined}
              fallback={
                <TreeRow
                  label={(context.item as Extract<ChangeRow, { kind: 'group' }>).group.title}
                  description={(context.item as Extract<ChangeRow, { kind: 'group' }>).group.kind}
                  directory
                  expanded={rowExpandedFor(context.item)}
                  focused={context.focused}
                  labelClass="text-2xs font-medium uppercase tracking-wide text-[var(--salp-text-muted)]"
                  actions={actions()}
                />
              }
            >
              {file => (
                <TreeRow
                  label={file().path.split('/').pop() ?? file().path}
                  depth={1}
                  selected={context.selected}
                  focused={context.focused}
                  leading={
                    <>
                      <TreeIndent depth={1} />
                      <AgentFileIcon path={file().path} />
                    </>
                  }
                  actions={actions()}
                  decorations={
                    <>
                      <LineCounts added={file().added} removed={file().removed} />
                      <Show when={file().error}>
                        <span
                          role="img"
                          aria-label={file().error!}
                          class="size-1.5 rounded-full bg-[var(--salp-warning)]"
                        />
                      </Show>
                      <span
                        role="img"
                        aria-label={ACTION_LABEL[file().action]}
                        class="w-4 shrink-0 text-center font-mono text-2xs font-semibold"
                        style={{ color: `var(--salp-${ACTION_TONE[file().action]})` }}
                      >
                        {ACTION_LETTER[file().action]}
                      </span>
                    </>
                  }
                >
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span
                      class={classes('truncate', file().action === 'deleted' && 'line-through')}
                    >
                      {file().path.split('/').pop()}
                    </span>
                    <span class="truncate text-2xs text-[var(--salp-text-muted)]">
                      {file().path.split('/').slice(0, -1).join('/') || file().concept}
                    </span>
                  </span>
                </TreeRow>
              )}
            </Show>
          )
        }}
      />
      <Show when={props.review.issues.length}>
        <ul class="max-h-32 overflow-auto border-t border-[var(--salp-border)] px-3 py-2 font-mono text-2xs text-[var(--salp-text-muted)]">
          <For each={props.review.issues.slice(0, 6)}>{line => <li>{line}</li>}</For>
        </ul>
      </Show>
      <footer class="flex items-center gap-2 border-t border-[var(--salp-border)] px-3 py-2">
        <span class="flex min-w-0 flex-1 text-2xs text-[var(--salp-text-muted)]" role="status">
          <TooltipArea
            content={props.review.verification.detail || props.review.verification.label}
            class="truncate"
          >
            {props.review.verification.label}
          </TooltipArea>
        </span>
        <Button
          size="xs"
          variant="ghost"
          disabled={props.locked || props.running || props.review.verificationRunning}
          onClick={() =>
            ui.run({ type: 'review', changeset: props.review.id, decision: 'recheck' })
          }
        >
          Recheck
        </Button>
      </footer>
    </div>
  )
}

function FileComparison(props: {
  file: AgentReviewFile
  position: number
  total: number
  locked: boolean
  /** The thread's composer holds comments to send. */
  pendingComments: boolean
  onStep(by: number): void
  onDecide(decision: 'keep' | 'reject', prefer?: 'draft' | 'project'): void
  onComment(line: number, text: string): void
  onThread(): void
}) {
  const ui = useAgentUi()
  return (
    <div class="flex h-full min-h-0 flex-col" aria-label="Agent change comparison">
      <header class="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--salp-divider-color,var(--salp-border))] px-3 py-1.5">
        <AgentFileIcon path={props.file.path} />
        <div class="min-w-0 flex-1">
          <p class="flex min-w-0 text-sm text-[var(--salp-text-highlighted)]">
            <TooltipArea content={props.file.path} class="truncate">
              {props.file.path}
            </TooltipArea>
          </p>
          <p class="truncate text-2xs text-[var(--salp-text-muted)]">
            {`${props.file.concept} · click + beside a line to comment`}
          </p>
        </div>
        <Badge
          label={ACTION_LABEL[props.file.action]}
          tone={ACTION_TONE[props.file.action]}
          size="xs"
        />
        <span class="flex items-center">
          <ToolbarButton
            icon="chevron-up"
            label="Previous changed file"
            tooltip="Previous file"
            size="xs"
            disabled={props.position <= 1}
            onClick={() => props.onStep(-1)}
          />
          <span class="min-w-10 text-center text-2xs tabular-nums text-[var(--salp-text-muted)]">{`${props.position} / ${props.total}`}</span>
          <ToolbarButton
            icon="chevron-down"
            label="Next changed file"
            tooltip="Next file"
            size="xs"
            disabled={props.position >= props.total}
            onClick={() => props.onStep(1)}
          />
        </span>
        <Show when={props.pendingComments}>
          <Button size="xs" variant="outline" icon="message-square" onClick={props.onThread}>
            Send comments…
          </Button>
        </Show>
        <Show when={props.file.action === 'edited'}>
          <ToolbarButton
            icon="file-pen"
            label="Open current file"
            tooltip="Open file"
            size="xs"
            onClick={() => ui.run({ type: 'openFile', path: props.file.path })}
          />
        </Show>
        <Button
          size="xs"
          icon="undo-2"
          variant="outline"
          disabled={props.locked}
          onClick={() => props.onDecide('reject')}
        >
          Reject file
        </Button>
        <Button
          size="xs"
          icon="check"
          tone="primary"
          disabled={props.locked}
          onClick={() => props.onDecide('keep')}
        >
          Keep file
        </Button>
      </header>
      <Show when={ui.state.reviewError}>
        <Alert tone="warning" title={ui.state.reviewError!}>
          <Button
            size="xs"
            variant="link"
            disabled={props.locked}
            onClick={() => ui.run({ type: 'retryStorage' })}
          >
            Retry review storage
          </Button>
        </Alert>
      </Show>
      <Show when={props.file.error}>
        <Alert
          tone="warning"
          title="Not kept"
          description={props.file.error!}
          orientation="vertical"
          actions={
            <div class="flex gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={props.locked}
                onClick={() => props.onDecide('keep', 'draft')}
              >
                Use the agent’s
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={props.locked}
                onClick={() => props.onDecide('keep', 'project')}
              >
                Use mine
              </Button>
            </div>
          }
        />
      </Show>
      <div class="flex min-h-0 flex-1 flex-col">
        <Show
          when={props.file.text}
          fallback={
            <Show
              when={props.file.texture}
              fallback={
                <div class="flex flex-1 flex-col justify-center gap-3 p-6 text-sm">
                  <p>Binary comparison unavailable</p>
                  <p class="text-[var(--salp-text-muted)]">
                    The project keeps the version before this change until you keep it.
                  </p>
                  <dl class="grid w-fit grid-cols-2 gap-x-6 gap-y-2">
                    <dt class="text-[var(--salp-text-muted)]">Before</dt>
                    <dd>{props.file.beforeSize}</dd>
                    <dt class="text-[var(--salp-text-muted)]">After</dt>
                    <dd>{props.file.afterSize}</dd>
                  </dl>
                </div>
              }
            >
              {texture => <TextureComparison path={props.file.path} texture={texture()} />}
            </Show>
          }
        >
          {text => (
            <TextDiff
              path={props.file.path}
              original={text().before}
              modified={text().after}
              onComment={props.onComment}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
