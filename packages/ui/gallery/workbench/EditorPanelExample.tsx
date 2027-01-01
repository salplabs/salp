import { createMemo, createSignal } from 'solid-js'
import { Button, Card, EditorPanelHost, Input, Switch, ToolbarRow } from '@salplabs/ui'
import {
  clampEditorPanelSize,
  cloneEditorPanelLayoutState,
  createEditorPanelLayoutState,
  setEditorPanelCollapsed,
  setEditorPanelOpen,
  type EditorPanelCommands,
  type EditorPanelDescriptor,
  type EditorPanelLayoutState
} from '@salplabs/ui/editor-panel-model'

const descriptors: readonly EditorPanelDescriptor[] = [
  {
    id: 'outline',
    label: 'Outline',
    icon: 'list-tree',
    placement: 'left',
    defaultSize: 200,
    minSize: 160,
    maxSize: 300,
    defaultOpen: true,
    collapsible: true,
    mobile: true
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: 'sliders-horizontal',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    flexible: true,
    defaultOpen: true,
    mobile: true
  },
  {
    id: 'inspector',
    label: 'Inspector',
    icon: 'info',
    placement: 'right',
    defaultSize: 220,
    minSize: 160,
    maxSize: 340,
    defaultOpen: true,
    collapsible: true,
    mobile: true
  },
  {
    id: 'issues',
    label: 'Issues',
    icon: 'circle-alert',
    placement: 'bottom',
    defaultSize: 90,
    minSize: 60,
    maxSize: 150,
    defaultOpen: true,
    closable: true,
    mobile: true
  }
]
export function EditorPanelExample() {
  const [compact, setCompact] = createSignal(false)
  const [name, setName] = createSignal('Keeps its draft')
  const [state, setState] = createSignal(createEditorPanelLayoutState(descriptors))
  const change = (edit: (state: EditorPanelLayoutState) => void) =>
    setState(previous => {
      const next = cloneEditorPanelLayoutState(previous)
      edit(next)
      return next
    })
  const model: EditorPanelCommands = {
    activate: id =>
      change(next => {
        setEditorPanelOpen(next, descriptors, id, true)
        next.activeMobileTab = id
      }),
    toggle: id => {
      if (!state().open[id] || state().collapsed[id]) model.setOpen(id, true)
      else if (descriptors.find(panel => panel.id === id)?.collapsible) model.setCollapsed(id, true)
      else model.setOpen(id, false)
    },
    setOpen: (id, open) => change(next => setEditorPanelOpen(next, descriptors, id, open)),
    setCollapsed: (id, collapsed) =>
      change(next => setEditorPanelCollapsed(next, descriptors, id, collapsed)),
    setSize: (id, size) =>
      change(next => {
        const panel = descriptors.find(panel => panel.id === id)
        if (panel) next.sizes[id] = clampEditorPanelSize(panel, size)
      }),
    resetSize: id => {
      const panel = descriptors.find(panel => panel.id === id)
      if (panel) model.setSize(id, panel.defaultSize)
    }
  }
  const layout = createMemo(() => ({ descriptors, state: state() }))
  return (
    <Card
      class="col-span-full"
      title="Editor panels"
      description="One controlled layout for outline, settings, sidebars and bottom panels. Resize or collapse a panel; compact mode keeps the same controls mounted."
    >
      <ToolbarRow class="mb-2">
        <Switch label="Compact panel tabs" checked={compact()} onCheckedChange={setCompact} />
        <Button size="xs" onClick={() => model.activate('outline')}>
          Show outline
        </Button>
        <Button size="xs" onClick={() => model.activate('issues')}>
          Show issues
        </Button>
      </ToolbarRow>
      <div class="h-80 overflow-hidden rounded-lg border border-[var(--salp-border)]">
        <EditorPanelHost
          width={compact() ? 400 : 1000}
          layout={layout()}
          commands={model}
          ariaLabel="Example editor panels"
          renderPanel={panel =>
            panel.id === 'outline' ? (
              <nav class="p-3 text-xs" aria-label="Example outline">
                Project
                <br />
                Description
                <br />
                Components
              </nav>
            ) : panel.id === 'inspector' ? (
              <p class="p-3 text-xs text-[var(--salp-text-muted)]">
                Resize this panel from its left edge. Its width survives compact mode and collapse.
              </p>
            ) : panel.id === 'issues' ? (
              <p role="status" class="p-3 text-xs text-[var(--salp-text-muted)]">
                No issues in this example.
              </p>
            ) : (
              <div class="max-w-sm p-4">
                <Input label="Persistent panel draft" value={name()} onValueChange={setName} />
              </div>
            )
          }
        />
      </div>
    </Card>
  )
}
