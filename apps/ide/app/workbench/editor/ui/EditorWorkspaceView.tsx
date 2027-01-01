import { afterFirstPaint } from '~/shared/afterFirstPaint'
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show
} from 'solid-js'
import {
  Dialog,
  Button,
  Empty,
  Icon,
  Input,
  Kbd,
  LoadingState,
  ResizeHandle,
  Surface,
  TabsRoot
} from '@salplabs/ui'
import type { EditorGroup as Group, EditorWorkspace } from '../group'
import { CodeChrome } from '~/workbench/codeEditor/ui/CodeChrome'
import { FeatureEditorPane } from './FeatureEditorPane'
import { TextEditorPane } from '~/workbench/codeEditor/ui/TextEditorPane'
import { EditorTabs } from '~/workbench/tabs/ui/EditorTabs'
import { EditorToolbar } from './EditorToolbar'
import { CodeContextMenu } from '~/workbench/codeEditor/ui/CodeContextMenu'

function RenameGroup(props: { group: Group }) {
  const [name, setName] = createSignal(() => props.group.renaming()?.name ?? '')
  const rename = () => {
    if (name().trim()) void props.group.rename(name().trim())
  }
  let input: HTMLInputElement | undefined
  return (
    <Dialog
      open={!!props.group.renaming()}
      onOpenChange={open => {
        if (!open) props.group.cancelRename()
      }}
      title="Rename Tab Group"
      initialFocus={() => input}
      footer={
        <>
          <Button label="Cancel" size="sm" variant="ghost" onClick={props.group.cancelRename} />
          <Button label="Rename" size="sm" disabled={!name().trim()} onClick={rename} />
        </>
      }
    >
      <Input
        ariaLabel="Tab group name"
        value={name()}
        onValueChange={setName}
        inputRef={element => {
          input = element
        }}
        inputProps={{
          onKeyDown: event => {
            if (event.key === 'Enter') rename()
          }
        }}
      />
    </Dialog>
  )
}
function EditorGroup(props: { released: boolean; group: Group; runAction?: (id: string) => void }) {
  const id = `salp-editor-pane-${createUniqueId()}`
  let tabs: HTMLDivElement | undefined,
    insertLine: HTMLSpanElement | undefined,
    content: HTMLDivElement | undefined,
    pane: HTMLDivElement | undefined
  // Binding starts the native pane owner. Keep it alive across later focus changes.
  const admitted = createMemo<boolean>(
    previous => previous === true || props.group.focused() || props.released
  )
  const [mounted, setMounted] = createSignal(false, { ownedWrite: true })
  onSettled(() => {
    setMounted(true)
  })
  createEffect(
    () => ({ group: props.group, mounted: mounted() && admitted() }),
    ({ group, mounted }) => {
      if (!mounted || !tabs || !insertLine || !content || !pane) return
      return group.bind({ tabs, insertLine, content, pane })
    }
  )
  return (
    <TabsRoot
      value={props.group.activeTabId() ?? ''}
      // Canonical tab handlers own selection. Collection repair during a collapsed
      // representative swap must never select a stale vendor registration.
      onValueChange={() => {}}
      activationMode="manual"
      class="salp-native-editor-group flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--salp-surface)]"
      data-salp-editor-group={props.group.id}
      data-focused={props.group.focused() || undefined}
      onMouseDown={() => props.group.focus()}
      onFocusIn={() => props.group.focus()}
    >
      <EditorTabs
        group={props.group}
        panelId={id}
        tabsRef={element => {
          tabs = element
        }}
        insertRef={element => {
          insertLine = element
        }}
      />
      <EditorToolbar group={props.group} />
      <CodeContextMenu
        group={props.group}
        returnFocus={() => pane?.querySelector<HTMLElement>('.pegea-content') ?? pane}
      >
        <div
          class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
          data-salp-editor-pane={props.group.id}
        >
          <div
            ref={element => {
              content = element
            }}
            class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
            data-salp-editor-content
          >
            <div
              id={id}
              ref={element => {
                pane = element
              }}
              role="tabpanel"
              aria-label="Editor content"
              tabindex={-1}
              class="min-h-0 min-w-0 flex-1 overflow-hidden outline-none"
              style={{ '--salp-editor-font-size': `${props.group.fontSize()}px` }}
            />
            <Show when={admitted()}>
              <TextEditorPane pane={props.group.pane()} target={mounted() ? pane : undefined} />
              <FeatureEditorPane group={props.group} target={mounted() ? pane : undefined} />
              <Show when={props.group.kind() === 'file'}>
                <CodeChrome code={props.group.code()} />
              </Show>
            </Show>
            <Show when={props.group.kind() === 'restoring'}>
              <LoadingState class="absolute inset-0" variant="fill" label="Restoring editor…" />
            </Show>
            <Show when={props.group.kind() === 'empty'}>
              <Empty
                class="absolute inset-0"
                icon="file-code"
                title="Open a file to start editing"
                description="Pick a file in the explorer, search for one, or scaffold something new."
                actions={
                  <Show when={props.runAction}>
                    <Button
                      size="sm"
                      icon="search"
                      onClick={() => props.runAction?.('work.commandBar')}
                    >
                      Find a file
                      <Kbd keys={['mod', 'P']} size="xs" class="ms-1.5" />
                    </Button>
                    <Button
                      size="sm"
                      icon="file-plus"
                      variant="ghost"
                      onClick={() => props.runAction?.('file.newFile')}
                    >
                      New file
                    </Button>
                    <Button
                      size="sm"
                      icon="file-plus"
                      variant="ghost"
                      data-tour="create-feature"
                      onClick={() => props.runAction?.('file.createFeature')}
                    >
                      Create feature
                    </Button>
                  </Show>
                }
              />
            </Show>
          </div>
          <Show when={props.group.dropHint()}>
            {hint => (
              <div
                class={`pointer-events-none absolute inset-y-1.5 z-40 flex items-center justify-center gap-2 rounded-lg bg-[var(--salp-state-selected)] text-[var(--salp-text-highlighted)] ${hint().areaClass}`}
              >
                <Icon name={hint().icon} />
                {hint().label}
              </div>
            )}
          </Show>
        </div>
      </CodeContextMenu>
      <RenameGroup group={props.group} />
    </TabsRoot>
  )
}

function splitPercent(width: string | undefined, count: number) {
  const percent = Number.parseFloat(width ?? '')
  return Number.isFinite(percent) && percent > 0 ? percent : 100 / Math.max(1, count)
}

/** The editor groups beside each other. Each borrows the elements that its pane shows in. */
export function EditorWorkspaceView(props: {
  workspace: EditorWorkspace | null
  runAction?: (id: string) => void
}) {
  const groups = () => props.workspace?.groups() ?? []
  const restored = () =>
    groups().length > 0 && groups().every(group => group.kind() !== 'restoring')
  const released = afterFirstPaint(restored)
  const layout = createMemo(() =>
    groups().map((_, index) => splitPercent(props.workspace?.widths()[index], groups().length))
  )
  const minimum = () => Math.min(props.workspace?.minSplitPercent ?? 15, 100 / groups().length)
  let root!: HTMLDivElement
  /** Moves the edge after a pane, which takes from or gives to the pane beside it. */
  const resize = (index: number, width: number, commit = false) => {
    const next = layout().slice()
    next[index + 1]! += next[index]! - width
    next[index] = width
    props.workspace?.setLayout(next, commit)
  }
  return (
    <div
      ref={root}
      class="salp-native-editor-workspace flex h-full min-h-0 min-w-0"
      data-salp-native-editor-workspace
    >
      <For each={groups()} keyed={group => group.id}>
        {(group, index) => (
          <>
            <div
              id={`salp-editor-panel-${group().id}`}
              class="min-h-0 min-w-0 overflow-hidden"
              style={{ flex: `${layout()[index()]} 1 0px` }}
            >
              <Surface
                variant="floating"
                role="region"
                aria-label={`Editor group ${index() + 1}`}
                data-focused={group().focused() || undefined}
                class="flex h-full flex-col"
              >
                <EditorGroup released={released()} group={group()} runAction={props.runAction} />
              </Surface>
            </div>
            <Show when={index() < groups().length - 1}>
              <ResizeHandle
                variant="gutter"
                thickness="var(--salp-shell-gap, 6px)"
                label={`Resize editor groups ${index() + 1} and ${index() + 2}`}
                value={layout()[index()]!}
                pixelsPerUnit={() => root.clientWidth / 100}
                min={minimum()}
                max={layout()[index()]! + layout()[index() + 1]! - minimum()}
                step={1}
                onValueChange={width => resize(index(), width)}
                onResizeEnd={width => resize(index(), width, true)}
                onReset={() => props.workspace?.resetWidths()}
              />
            </Show>
          </>
        )}
      </For>
    </div>
  )
}
