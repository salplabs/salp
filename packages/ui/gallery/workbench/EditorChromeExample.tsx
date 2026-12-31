import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Button,
  Card,
  FileTab,
  Menu,
  Surface,
  TabAction,
  TabGroup,
  TabList,
  TabStrip,
  TabsRoot
} from '@salplabs/ui'

type ExampleFile = { id: string; icon: string; backIcon?: string }
const resources: readonly ExampleFile[] = [
  { id: 'manifest.json', icon: 'i-lucide-file-json' },
  { id: 'config.json', icon: 'i-lucide-file-json' },
  { id: 'languages.json', icon: 'i-lucide-languages' }
]
const behaviors: readonly ExampleFile[] = [
  { id: 'entity.json', icon: 'i-lucide-file-json', backIcon: 'i-lucide-box' },
  { id: 'entity.client.json', icon: 'i-lucide-file-json', backIcon: 'i-lucide-box' }
]

function createExamplePane(
  label: string,
  initial: readonly ExampleFile[],
  initiallyExpanded: boolean
) {
  const [files, setFiles] = createSignal(initial)
  const [selected, setSelected] = createSignal(initial[0]!.id)
  const [expanded, setExpanded] = createSignal(initiallyExpanded)
  const [dirty, setDirty] = createSignal(true)
  const representative = createMemo(
    () => files().find(file => file.id === selected()) ?? files()[0]
  )
  const hasDirty = createMemo(() => dirty() && files().some(file => file.id === initial[0]!.id))
  const close = (id: string) => {
    const next = files().filter(file => file.id !== id)
    setFiles(next)
    if (selected() === id) setSelected(next[0]?.id ?? '')
  }
  const closeAll = () => {
    setFiles([])
    setSelected('')
  }
  const keepOnly = (file: ExampleFile) => {
    setFiles([file])
    setSelected(file.id)
  }
  const reset = () => {
    setFiles(initial)
    setSelected(initial[0]!.id)
    setExpanded(initiallyExpanded)
    setDirty(true)
  }
  return {
    label,
    files,
    selected,
    setSelected,
    expanded,
    setExpanded,
    dirty,
    setDirty,
    hasDirty,
    representative,
    close,
    closeAll,
    keepOnly,
    reset,
    first: initial[0]!.id
  }
}
type ExamplePane = ReturnType<typeof createExamplePane>

function ExampleFileTab(props: { file: ExampleFile; pane: ExamplePane; collapsed?: boolean }) {
  return (
    <FileTab
      value={props.file.id}
      aria-description={props.file.id}
      label={props.collapsed ? props.pane.label : props.file.id}
      icon={props.file.icon}
      backIcon={props.file.backIcon}
      collapsed={props.collapsed}
      count={props.pane.files().length}
      dirty={
        props.collapsed
          ? props.pane.hasDirty()
          : props.pane.dirty() && props.file.id === props.pane.first
      }
      closeVisibility={
        props.pane.selected() === props.file.id && !props.pane.hasDirty() ? 'always' : 'hover'
      }
      onExpand={() => props.pane.setExpanded(true)}
      onClose={() => (props.collapsed ? props.pane.closeAll() : props.pane.close(props.file.id))}
      renderLeading={content => (
        <Menu
          ariaLabel={`Actions for ${props.file.id}`}
          groups={[
            [
              {
                id: 'save',
                label: 'Save file',
                iconName: 'i-lucide-save',
                disabled: !props.pane.dirty(),
                onSelect: () => props.pane.setDirty(false)
              },
              {
                id: 'close',
                label: 'Close file',
                iconName: 'i-lucide-x',
                onSelect: () => props.pane.close(props.file.id)
              },
              {
                id: 'others',
                label: 'Close other files',
                iconName: 'i-lucide-copy-minus',
                disabled: props.pane.files().length < 2,
                onSelect: () => props.pane.keepOnly(props.file)
              }
            ]
          ]}
          renderTrigger={attributes => (
            <TabAction
              {...attributes}
              label={`Files and actions for ${props.file.id}`}
              tooltip="Files & actions"
              class="size-6! min-h-6!"
            >
              {content}
            </TabAction>
          )}
        />
      )}
    />
  )
}

function ExampleEditor(props: {
  pane: ExamplePane
  focused: boolean
  onFocus: () => void
  onFocusOther: () => void
}) {
  return (
    <Surface
      as="section"
      variant="floating"
      class="min-w-64 flex-[1_1_320px]"
      aria-label={`${props.pane.label} editor example`}
      onMouseDown={props.onFocus}
      onFocusIn={props.onFocus}
    >
      <TabsRoot
        value={props.pane.selected()}
        onValueChange={props.pane.setSelected}
        class="flex flex-col"
      >
        <TabStrip
          focused={props.focused}
          actions={
            <TabAction
              label={`Focus other editor from ${props.pane.label}`}
              tooltip="Focus other editor"
              icon="columns-2"
              onClick={props.onFocusOther}
            />
          }
        >
          <TabList variant="strip" ariaLabel={`${props.pane.label} editor tabs`}>
            <Show when={props.pane.files().length > 0}>
              <TabGroup
                label={props.pane.label}
                expanded={props.pane.expanded()}
                onExpandedChange={props.pane.setExpanded}
                count={props.pane.files().length}
                dirty={props.pane.hasDirty()}
                color="var(--salp-accent)"
                headerActions={
                  <Menu
                    groups={[
                      [
                        {
                          id: 'collapse',
                          label: 'Collapse group',
                          iconName: 'i-lucide-chevron-right',
                          onSelect: () => props.pane.setExpanded(false)
                        },
                        {
                          id: 'save-all',
                          label: 'Save all files',
                          iconName: 'i-lucide-save-all',
                          disabled: !props.pane.hasDirty(),
                          onSelect: () => props.pane.setDirty(false)
                        },
                        {
                          id: 'close-group',
                          label: 'Close group',
                          iconName: 'i-lucide-x',
                          onSelect: props.pane.closeAll
                        }
                      ]
                    ]}
                    renderTrigger={attributes => (
                      <TabAction
                        {...attributes}
                        icon="ellipsis"
                        label={`Actions for ${props.pane.label}`}
                        tooltip="Group actions"
                      />
                    )}
                  />
                }
                collapsed={
                  <Show when={props.pane.representative()}>
                    {file => <ExampleFileTab file={file()} pane={props.pane} collapsed />}
                  </Show>
                }
              >
                <For each={props.pane.files()} keyed={file => file.id}>
                  {file => <ExampleFileTab file={file()} pane={props.pane} />}
                </For>
              </TabGroup>
            </Show>
          </TabList>
        </TabStrip>
        <div class="flex h-9 items-center gap-1 bg-[var(--salp-surface)] px-2">
          <Button label="Visual editor" icon="sliders-horizontal" variant="ghost" size="xs" />
          <span class="ms-auto truncate text-3xs text-[var(--salp-text-dimmed)]">
            {props.pane.representative()?.id}
          </span>
        </div>
        <div class="h-32 bg-[var(--salp-surface)] px-4 py-3 font-mono text-xs leading-6 text-[var(--salp-text-muted)]">
          <Show
            when={props.pane.files().length > 0}
            fallback="All example files closed. Reset the example to restore them."
          >
            <span class="text-[var(--salp-text-dimmed)]">1</span> {'{'}
            <br />
            <span class="text-[var(--salp-text-dimmed)]">2</span> {'  "namespace": "salp"'}
            <br />
            <span class="text-[var(--salp-text-dimmed)]">3</span> {'}'}
          </Show>
        </div>
      </TabsRoot>
    </Surface>
  )
}

/** The same public file and group parts used by the real editor workspace. */
export function EditorChromeExample() {
  const resourcePane = createExamplePane('Resources', resources, true)
  const behaviorPane = createExamplePane('Behaviors', behaviors, false)
  const [focused, setFocused] = createSignal('resources')
  const reset = () => {
    resourcePane.reset()
    behaviorPane.reset()
    setFocused('resources')
  }
  return (
    <Card
      class="col-span-full"
      title="Editor strips & floating surfaces"
      description="Expanded and collapsed groups share the IDE’s file tabs and actions. Each editor is an independent island with one continuous tab and toolbar surface."
    >
      <div class="flex flex-col gap-3">
        <div class="flex flex-wrap gap-1.5">
          <Button
            label={resourcePane.dirty() ? 'Clear dirty state' : 'Mark first file dirty'}
            variant="ghost"
            size="xs"
            onClick={() => resourcePane.setDirty(!resourcePane.dirty())}
          />
          <Button
            label="Reset example"
            icon="rotate-ccw"
            variant="ghost"
            size="xs"
            onClick={reset}
          />
        </div>
        <div class="flex min-w-0 flex-wrap gap-1.5 rounded-xl bg-[var(--salp-surface-accented)] p-1.5">
          <ExampleEditor
            pane={resourcePane}
            focused={focused() === 'resources'}
            onFocus={() => setFocused('resources')}
            onFocusOther={() => setFocused('behaviors')}
          />
          <ExampleEditor
            pane={behaviorPane}
            focused={focused() === 'behaviors'}
            onFocus={() => setFocused('behaviors')}
            onFocusOther={() => setFocused('resources')}
          />
        </div>
      </div>
    </Card>
  )
}
