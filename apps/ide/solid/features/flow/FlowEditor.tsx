import { GenerationPane } from '../../../app/features/flow/generationPane'
import { GenerationEditor } from './GenerationEditor'
import { onSettled, Show, untrack } from 'solid-js'
import {
  Button,
  ContextMenu,
  Empty,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportSlot,
  ViewportStatus
} from '@salpland/ui'
import type { FlowOverlay, FlowPane } from '../../../app/features/flow/flowPane'
import type { NativeFeatureModel } from '../../editor/nativePane'
import { FlowCardEditor } from './FlowCardEditor'
import { FlowPalette } from './FlowPalette'
import { FlowValueEditor } from './FlowValueEditor'
import type { FlowServices } from './contracts'

/** The canvas draws itself. Solid only owns what floats over it, so moving things runs none of it. */
export function FlowEditor(props: {
  model: NativeFeatureModel<FlowPane | GenerationPane, FlowServices>
}) {
  const pane = untrack(() => props.model.getSnapshot())
  if (pane instanceof GenerationPane)
    return <GenerationEditor pane={pane} services={props.model.commands} />
  let canvas!: HTMLDivElement
  let map!: HTMLDivElement
  onSettled(() => {
    canvas.prepend(pane.view.element)
    map.append(pane.minimap.element)
    pane.view.measure()
  })
  const overlayOf = <K extends FlowOverlay['kind']>(kind: K) => {
    const overlay = pane.overlay.value
    return overlay?.kind === kind ? (overlay as Extract<FlowOverlay, { kind: K }>) : null
  }
  return (
    <div
      class="flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)] text-[var(--salp-text)]"
      data-native-flow-editor
    >
      <Show when={pane.layoutError.value}>
        {error => (
          <div
            class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-1 text-xs text-[var(--salp-danger)]"
            role="alert"
          >
            <span class="min-w-0 flex-1">{`${error()} Moved cards are not saved.`}</span>
            <Button size="xs" disabled={pane.isReadonly.value} onClick={() => pane.repairLayout()}>
              Start a new layout file
            </Button>
          </div>
        )}
      </Show>
      <Show when={pane.isBroken.value}>
        <div
          class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-1 text-xs text-[var(--salp-warning)]"
          role="status"
        >
          <span class="min-w-0 flex-1">
            {pane.emptiness.value
              ? 'The file has a syntax error, so there is no graph to show.'
              : 'The file has a syntax error. The graph shows it as it was before.'}
          </span>
          <Button size="xs" onClick={() => pane.openSource()}>
            Open text editor
          </Button>
        </div>
      </Show>
      <ContextMenu
        groups={pane.menuItems.value}
        ariaLabel="Flow graph actions"
        returnFocus={() => pane.view.element}
        triggerClass="flex min-h-0 min-w-0 flex-1"
        triggerTabIndex={-1}
      >
        <div
          ref={canvas}
          class="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--salp-graph-canvas)]"
          data-flow-canvas
        >
          <ViewportSlot position="top-start">
            <CanvasBar pane={pane} />
          </ViewportSlot>
          <div
            ref={map}
            class="absolute right-2 bottom-8 z-20 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)]/88"
            hidden={!pane.state.value.hasMinimap || !!pane.emptiness.value}
          />
          <ViewportStatus selection={pane.selection.value.summary} stats={pane.stats.value} />
          <Show when={pane.emptiness.value === 'file' && !pane.isBroken.value}>
            <div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center [&_button]:pointer-events-auto">
              <Empty
                icon="workflow"
                title="No entity in this file"
                description='The graph appears once the file has a "minecraft:entity".'
                actions={<Button onClick={() => pane.openSource()}>Open text editor</Button>}
              />
            </div>
          </Show>
          <Show when={pane.emptiness.value === 'entity' && !pane.overlay.value}>
            <div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center [&_button]:pointer-events-auto">
              <Empty
                icon="workflow"
                title="Nothing here yet"
                description="Press Space or double-click anywhere to add components, groups and events."
                actions={
                  <Button
                    icon="plus"
                    tone="primary"
                    variant="solid"
                    disabled={pane.isReadonly.value}
                    onClick={() => pane.add()}
                  >
                    Add
                  </Button>
                }
              />
            </div>
          </Show>
          <Show when={pane.notice.value}>
            {notice => (
              <div
                role="status"
                class="absolute bottom-8 left-1/2 z-30 max-w-[80%] -translate-x-1/2 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-3 py-1.5 text-xs shadow-lg"
              >
                {notice()}
              </div>
            )}
          </Show>
          <Show when={overlayOf('palette')} keyed>
            {overlay => <FlowPalette pane={pane} overlay={overlay} />}
          </Show>
          <Show when={overlayOf('value')} keyed>
            {overlay => <FlowValueEditor pane={pane} overlay={overlay} />}
          </Show>
          <Show when={overlayOf('form')} keyed>
            {overlay => (
              <FlowCardEditor pane={pane} overlay={overlay} services={props.model.commands} />
            )}
          </Show>
        </div>
      </ContextMenu>
    </div>
  )
}

function CanvasBar(props: { pane: FlowPane }) {
  const { pane } = props
  return (
    <ViewportBar ariaLabel="Canvas">
      <ToolbarButton
        size="xs"
        icon="plus"
        label="Add"
        shortcuts={['Space']}
        disabled={pane.isReadonly.value}
        onClick={() => pane.add()}
      />
      <ToolbarButton
        size="xs"
        icon="search"
        label="Find card"
        shortcuts={['Mod', 'F']}
        onClick={() => pane.find()}
      />
      <ViewportBarDivider />
      <Button
        size="xs"
        variant="ghost"
        aria-label="Reset zoom"
        onClick={() => pane.zoomBy(1 / pane.view.scene.scale)}
      >
        {`${pane.zoom.value}%`}
      </Button>
      <ToolbarButton
        size="xs"
        icon="scan"
        label="Show everything"
        shortcuts={['Home']}
        onClick={() => pane.view.fit()}
      />
      <ViewportBarDivider />
      <ToolbarButton
        size="xs"
        icon="layout-dashboard"
        label="Arrange cards"
        disabled={pane.isReadonly.value}
        onClick={() => pane.arrange()}
      />
      <ToolbarToggleButton
        size="xs"
        icon="magnet"
        label="Snap to grid"
        pressed={pane.state.value.isSnapping}
        onPressedChange={() => pane.toggleSnapping()}
      />
      <ToolbarToggleButton
        size="xs"
        icon="map"
        label="Minimap"
        pressed={pane.state.value.hasMinimap}
        onPressedChange={() => pane.toggleMinimap()}
      />
    </ViewportBar>
  )
}
