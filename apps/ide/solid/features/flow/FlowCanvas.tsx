import { For, Show, createSignal } from 'solid-js'
import {
  Button,
  ContextMenu,
  Divider,
  Empty,
  GraphCanvas,
  Toolbar,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportSlot,
  ViewportStatus
} from '@salpland/ui'
import type { FlowSnapshot, FlowCommands } from './contracts'
import { FlowNodes } from './FlowNodes'
import { FlowEdges } from './FlowEdges'
import { FlowMinimap } from './FlowMinimap'
import { FlowQuickAdd } from './FlowQuickAdd'
import { runtimeStyle } from '../../editor/runtimeStyle'
import { flowStyles as s } from './styles'

const ALIGNMENTS = [
  { value: 'left', icon: 'align-start-vertical', label: 'Align left edges' },
  { value: 'center', icon: 'align-center-vertical', label: 'Align centers horizontally' },
  { value: 'top', icon: 'align-start-horizontal', label: 'Align top edges' },
  { value: 'middle', icon: 'align-center-horizontal', label: 'Align centers vertically' }
] as const

export function FlowCanvas(props: { state: FlowSnapshot; commands: FlowCommands }) {
  let canvas: HTMLElement | undefined
  let pendingMenu: string | undefined
  // Hovering a group chip lights up the card it names.
  const [hoveredGroupId, setHoveredGroupId] = createSignal<string | null>(null)
  return (
    <div class="contents">
      <ContextMenu
        groups={props.state.menus}
        ariaLabel="Flow graph actions"
        onOpenChange={open => {
          if (open) pendingMenu = undefined
        }}
        onSelect={id => {
          pendingMenu = id
        }}
        onAfterClose={() => {
          const id = pendingMenu
          pendingMenu = undefined
          if (id) props.commands.runMenu(id)
        }}
        returnFocus={() => canvas}
        triggerClass="flex h-full min-h-0 min-w-0 flex-1"
        triggerTabIndex={-1}
      >
        <GraphCanvas
          ref={element => {
            canvas = element
            props.commands.bind('canvas', element)
          }}
          viewport={props.state.viewport}
          tier={props.state.zoomTier}
          data-flow-canvas
          data-flow-zoom={props.state.zoomTier}
          tabindex="0"
          ariaLabel="Flow graph canvas"
          class={props.state.connectingPort ? 'cursor-crosshair' : 'active:cursor-grabbing'}
          wires={<FlowEdges state={props.state} commands={props.commands} />}
          onContextMenu={event => props.commands.call('onCanvasContextMenu', event)}
          onKeyDown={event => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              const target =
                event.target instanceof HTMLElement ? event.target : event.currentTarget
              const bounds = target.getBoundingClientRect()
              const context = new MouseEvent('contextmenu', {
                clientX: bounds.left + bounds.width / 2,
                clientY: bounds.top + bounds.height / 2
              })
              Object.defineProperty(context, 'target', { value: target })
              props.commands.call('onCanvasContextMenu', context)
            } else props.commands.call('onCanvasKeydown', event)
          }}
          onWheel={event => props.commands.call('onCanvasWheel', event)}
          onPointerDown={event => props.commands.call('onCanvasPointerDown', event)}
          onPointerMove={event => props.commands.call('onCanvasPointerTrack', event)}
          onDblClick={event => props.commands.call('onCanvasDoubleClick', event)}
          overlay={
            <>
              <Show when={props.state.marqueeStyle}>
                <div
                  class="pointer-events-none absolute z-20 rounded-sm border border-[var(--salp-accent)] bg-[var(--salp-accent)]/10"
                  style={runtimeStyle(props.state.marqueeStyle)}
                />
              </Show>
              <Show when={!props.state.parseError && !props.state.hasFlowContent}>
                <div
                  data-flow-overlay
                  class="absolute top-1/2 left-1/2 z-20 w-[min(90%,480px)] -translate-1/2 rounded-2xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-5 shadow-xl"
                  onPointerDown={event => event.stopPropagation()}
                  onDblClick={event => event.stopPropagation()}
                >
                  <Empty
                    icon="workflow"
                    title="Start this entity flow"
                    description="Add components, events and responses, then wire them together. Press Space anywhere to add a node."
                    actions={
                      <>
                        <Button
                          icon="plus"
                          tone="primary"
                          variant="solid"
                          disabled={props.state.readonly}
                          onClick={() => props.commands.call('openQuickAdd')}
                        >
                          Add node
                        </Button>
                        <Button
                          icon="zap"
                          disabled={props.state.readonly}
                          onClick={() => props.commands.call('addNewEvent')}
                        >
                          Add event
                        </Button>
                        <Button
                          icon="folder-plus"
                          disabled={props.state.readonly}
                          onClick={() => props.commands.call('addGroup')}
                        >
                          Add group
                        </Button>
                      </>
                    }
                  />
                </div>
              </Show>
              <Show when={props.state.selection.length}>
                <Toolbar
                  data-flow-overlay
                  class={`${s.panel} top-3 left-1/2 max-w-[calc(100%-24px)] -translate-x-1/2`}

                  ariaLabel="Flow selection actions"
                  onPointerDown={event => event.stopPropagation()}
                  onDblClick={event => event.stopPropagation()}
                >
                  <span class="max-w-40 truncate px-1 text-xs">{props.state.selectionSummary}</span>
                  <Divider decorative orientation="vertical" spacing="none" />
                  <ToolbarButton
                    size="xs"
                    icon="focus"
                    label="Focus selection"
                    onClick={() => props.commands.call('fitSelection')}
                  />
                  <Show when={props.state.alignableSelection.length > 1}>
                    <For each={ALIGNMENTS}>
                      {alignment => (
                        <ToolbarButton
                          size="xs"
                          icon={alignment.icon}
                          label={alignment.label}
                          disabled={props.state.readonly}
                          onClick={() => props.commands.call('alignSelection', alignment.value)}
                        />
                      )}
                    </For>
                  </Show>
                  <Show when={props.state.canCollapse}>
                    <ToolbarButton
                      size="xs"
                      icon="chevrons-down-up"
                      label="Expand or collapse selection"
                      tooltip="Collapse"
                      onClick={() => props.commands.call('toggleSelectionCollapsed')}
                    />
                  </Show>
                  <ToolbarButton
                    size="xs"
                    icon="copy"
                    label="Duplicate selection"
                    disabled={props.state.readonly || !props.state.canDuplicate}
                    onClick={() => props.commands.call('duplicateSelected')}
                  />
                  <ToolbarButton
                    size="xs"
                    icon="trash-2"
                    label="Delete selection"
                    disabled={props.state.readonly || !props.state.canDelete}
                    onClick={() => props.commands.call('deleteSelection')}
                  />
                </Toolbar>
              </Show>
              <Show when={props.state.disconnectingPortId}>
                <div
                  data-flow-overlay
                  class={`${s.panel} top-3 right-3 max-w-sm flex-col items-stretch`}
                  onPointerDown={event => event.stopPropagation()}
                >
                  <span class="px-1 text-xs text-[var(--salp-text-muted)]">
                    Remove incoming connection
                  </span>
                  <For each={props.state.disconnectingChoices} keyed={item => item.id}>
                    {item => (
                      <Button
                        size="xs"
                        icon="minus"
                        tone="danger"
                        variant="ghost"
                        onClick={() => props.commands.disconnect(item().id)}
                      >
                        {item().label}
                      </Button>
                    )}
                  </For>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => props.commands.set('disconnectingPortId', null)}
                  >
                    Cancel
                  </Button>
                </div>
              </Show>
              <Show when={props.state.connectingPort}>
                <div
                  data-flow-overlay
                  class={`${s.panel} bottom-3 left-1/2 max-w-[calc(100%-24px)] -translate-x-1/2 text-xs`}
                  onPointerDown={event => event.stopPropagation()}
                >
                  {`Connecting ${props.state.connectingDescription}. Drop on a port or empty canvas.`}
                  <ToolbarButton
                    size="xs"
                    icon="x"
                    label="Cancel connection"
                    onClick={() => props.commands.call('cancelConnection')}
                  />
                </div>
              </Show>
              <Show when={props.state.connectionError}>
                <div
                  role="alert"
                  data-flow-overlay
                  class={`${s.panel} bottom-14 left-1/2 max-w-[calc(100%-24px)] -translate-x-1/2 text-xs text-[var(--salp-danger)]`}
                  onPointerDown={event => event.stopPropagation()}
                >
                  {props.state.connectionError}
                  <ToolbarButton
                    size="xs"
                    icon="x"
                    label="Dismiss connection error"
                    tooltip="Dismiss"
                    onClick={() => props.commands.set('connectionError', null)}
                  />
                </div>
              </Show>
              {/* Same spot as every studio's view controls. */}
              <ViewportSlot position="top-start">
                <div
                  data-flow-overlay
                  class="flow-canvas-toolbar"
                  onPointerDown={event => event.stopPropagation()}
                  onDblClick={event => event.stopPropagation()}
                >
                  <ViewportBar ariaLabel="Canvas">
                    <ToolbarButton
                      size="xs"
                      icon="plus"
                      label="Add node"
                      disabled={props.state.readonly}
                      onClick={() => props.commands.call('openQuickAdd')}
                    />
                    <ViewportBarDivider />
                    <ToolbarButton
                      size="xs"
                      icon="minus"
                      label="Zoom out"
                      onClick={() => props.commands.call('zoomBy', -1)}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="Reset zoom to 100 percent"
                      onClick={() => props.commands.call('resetZoom')}
                    >
                      {props.state.zoomPercent}
                    </Button>
                    <ToolbarButton
                      size="xs"
                      icon="plus"
                      label="Zoom in"
                      onClick={() => props.commands.call('zoomBy', 1)}
                    />
                    <ViewportBarDivider />
                    <ToolbarButton
                      size="xs"
                      icon="scan"
                      label="Fit graph to view"
                      tooltip="Frame all"
                      onClick={() => props.commands.call('fitView')}
                    />
                    <ToolbarButton
                      size="xs"
                      icon="layout-dashboard"
                      label="Re-layout graph"
                      disabled={props.state.readonly}
                      onClick={() => props.commands.call('relayout')}
                    />
                    <ToolbarToggleButton
                      size="xs"
                      icon="magnet"
                      label="Snap to grid"
                      pressed={props.state.snapToGrid}
                      onPressedChange={() => props.commands.call('toggleSnapToGrid')}
                    />
                    <ToolbarToggleButton
                      size="xs"
                      icon="map"
                      label="Toggle minimap"
                      pressed={props.state.minimapVisible}
                      onPressedChange={() => props.commands.call('toggleMinimap')}
                    />
                  </ViewportBar>
                </div>
              </ViewportSlot>
              <ViewportStatus
                stats={`${props.state.visibleNodeCount} nodes · ${props.state.edgeCount} wires`}
              />
              <Show when={props.state.minimapVisible && props.state.hasFlowContent}>
                <FlowMinimap state={props.state} commands={props.commands} />
              </Show>
              <Show when={props.state.quickAdd}>
                <FlowQuickAdd state={props.state} commands={props.commands} />
              </Show>
            </>
          }
        >
          <FlowNodes
            state={props.state}
            commands={props.commands}
            hoveredGroupId={hoveredGroupId()}
            onHoverGroup={setHoveredGroupId}
          />
        </GraphCanvas>
      </ContextMenu>
    </div>
  )
}
