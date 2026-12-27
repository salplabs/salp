import { afterFirstPaint } from '../utils/afterFirstPaint'
import { useEditorServices } from './useEditorServices'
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
  Splitter,
  SplitterHandle,
  SplitterPanel,
  Surface,
  TabsRoot
} from '@salpland/ui'
import type {
  EditorGroupServices,
  EditorGroupSnapshot,
  EditorWorkspaceServices,
  EditorWorkspaceSnapshot
} from './contracts'
import { CodeChrome } from './CodeChrome'
import { NativeFeatureEditor } from './NativeFeatureEditor'
import { NativeTextEditor } from './NativeTextEditor'
import { EditorTabs } from './EditorTabs'
import { EditorToolbar } from './EditorToolbar'
import { CodeContextMenu, cursorDetail } from './CodeContextMenu'
import type { EditorView } from '@codemirror/view'

function RenameGroup(props: {
  group: EditorGroupSnapshot
  services: EditorGroupServices | undefined
}) {
  const { current: commands } = useEditorServices(() => props.services)
  const [name, setName] = createSignal(() => props.group.rename?.name ?? '')
  let input: HTMLInputElement | undefined
  return (
    <Dialog
      open={!!props.group.rename}
      onOpenChange={open => {
        if (!open) commands()?.rename(null)
      }}
      title="Rename Tab Group"
      initialFocus={() => input}
      footer={
        <>
          <Button
            label="Cancel"
            size="sm"
            variant="ghost"
            onClick={() => commands()?.rename(null)}
          />
          <Button
            label="Rename"
            size="sm"
            disabled={!name().trim()}
            onClick={() => commands()?.rename(name().trim())}
          />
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
            if (event.key === 'Enter' && name().trim()) commands()?.rename(name().trim())
          }
        }}
      />
    </Dialog>
  )
}
function EditorGroup(props: {
  released: boolean
  group: EditorGroupSnapshot
  services: EditorGroupServices | undefined
  runAction?: (id: string) => void
}) {
  const { value: services, current: commands } = useEditorServices(() => props.services)
  const id = `salp-editor-pane-${createUniqueId()}`
  let tabs: HTMLDivElement | undefined,
    insertLine: HTMLSpanElement | undefined,
    content: HTMLDivElement | undefined,
    pane: HTMLDivElement | undefined
  // Binding starts the native pane owner. Keep it alive across later focus changes.
  const admitted = createMemo<boolean>(
    previous => previous === true || props.group.focused || props.released
  )
  const [mounted, setMounted] = createSignal(false, { ownedWrite: true })
  onSettled(() => {
    setMounted(true)
  })
  createEffect(
    () => ({ service: services(), mounted: mounted() && admitted() }),
    ({ service, mounted }) => {
      if (!mounted || !tabs || !insertLine || !content || !pane) return
      return service?.bind({ tabs, insertLine, content, pane })
    }
  )
  return (
    <TabsRoot
      value={props.group.activeTabId ?? ''}
      // Canonical tab handlers own selection. Collection repair during a collapsed
      // representative swap must never select a stale vendor registration.
      onValueChange={() => {}}
      activationMode="manual"
      class="salp-native-editor-group flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--salp-surface)]"
      data-salp-editor-group={props.group.id}
      data-focused={props.group.focused || undefined}
      onMouseDown={() => commands()?.focus()}
      onFocusIn={() => commands()?.focus()}
    >
      <EditorTabs
        group={props.group}
        services={services()}
        panelId={id}
        tabsRef={element => {
          tabs = element
        }}
        insertRef={element => {
          insertLine = element
        }}
      />
      <EditorToolbar group={props.group} services={services()} />
      <CodeContextMenu
        enabled={props.group.pane === 'file'}
        services={services()}
        returnFocus={() => pane?.querySelector<HTMLElement>('.cm-content') ?? pane}
        header={() => {
          const tab = props.group.sections
            .flatMap(section => section.tabs)
            .find(item => item.id === props.group.activeTabId)
          if (!tab) return undefined
          const editor = pane?.querySelector<HTMLElement & { cmView?: { view?: EditorView } }>(
            '.cm-editor'
          )
          const view = editor?.cmView?.view ?? null
          return {
            icon: tab.icon,
            iconColor: tab.color,
            title: tab.label,
            detail: view ? cursorDetail(view.state) : undefined
          }
        }}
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
              class="cm-editor-host min-h-0 min-w-0 flex-1 overflow-hidden outline-none [&>.cm-editor]:h-full [&_.cm-scroller]:overflow-auto [&_.cm-scroller]:font-mono [&_.cm-scroller]:[font-family:var(--salp-editor-font-family,var(--font-mono))] [&_.cm-scroller]:text-[length:var(--salp-editor-font-size)] [&_.cm-scroller]:[line-height:var(--salp-editor-line-height,1.5)]"
              style={{ '--salp-editor-font-size': `${props.group.fontSize}px` }}
            />
            <Show when={admitted()}>
              <NativeTextEditor services={services()} target={mounted() ? pane : undefined} />
              <NativeFeatureEditor services={services()} target={mounted() ? pane : undefined} />
              <Show when={props.group.pane === 'file'}>
                <CodeChrome services={services()} />
              </Show>
            </Show>
            <Show when={props.group.pane === 'restoring'}>
              <LoadingState class="absolute inset-0" variant="fill" label="Restoring editor…" />
            </Show>
            <Show when={props.group.pane === 'empty'}>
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
          <Show when={props.group.dropHint}>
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
      <RenameGroup group={props.group} services={services()} />
    </TabsRoot>
  )
}

function splitPercent(width: string | undefined, count: number) {
  const percent = Number.parseFloat(width ?? '')
  return Number.isFinite(percent) && percent > 0 ? percent : 100 / Math.max(1, count)
}

/** Chrome is native Solid; each mount delegates to the existing canonical tab/session owner. */
export function SolidEditorWorkspace(props: {
  snapshot: EditorWorkspaceSnapshot | null
  services: EditorWorkspaceServices | null
  runAction?: (id: string) => void
}) {
  const { value: services } = useEditorServices(() => props.services)
  const groups = () => props.snapshot?.groups ?? []
  // Saved tabs shown during restore are inert: no group commands, no layout writes.
  const restoring = () => groups().some(group => group.pane === 'restoring')
  const released = afterFirstPaint(() => groups().length > 0 && !restoring() && !!services())
  const layoutServices = () => (restoring() ? undefined : services())
  const layout = () =>
    groups().map((_, index) => splitPercent(props.snapshot?.widths[index], groups().length))
  return (
    <Splitter
      class="salp-native-editor-workspace h-full"
      data-salp-native-editor-workspace
      layout={layout()}
      onLayoutChange={next => layoutServices()?.setSplitLayout(next)}
      onLayoutCommit={next => layoutServices()?.setSplitLayout(next, true)}
    >
      <For each={groups()} keyed={group => group.id}>
        {(group, index) => (
          <>
            <SplitterPanel
              id={`salp-editor-panel-${group().id}`}
              minSize={Math.min(props.snapshot?.minSplitPercent ?? 15, 100 / groups().length)}
            >
              <Surface
                variant="floating"
                role="region"
                aria-label={`Editor group ${index() + 1}`}
                data-focused={group().focused || undefined}
                class="flex h-full flex-col"
              >
                <EditorGroup
                  released={released()}
                  group={group()}
                  services={
                    group().pane === 'restoring' ? undefined : services()?.group(group().id)
                  }
                  runAction={props.runAction}
                />
              </Surface>
            </SplitterPanel>
            <Show when={index() < groups().length - 1}>
              <SplitterHandle
                variant="gutter"
                thickness="var(--salp-shell-gap, 6px)"
                label={`Resize editor groups ${index() + 1} and ${index() + 2}`}
                onDblClick={() => layoutServices()?.resetWidths()}
                onKeyDown={event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  layoutServices()?.resetWidths()
                }}
              />
            </Show>
          </>
        )}
      </For>
    </Splitter>
  )
}
