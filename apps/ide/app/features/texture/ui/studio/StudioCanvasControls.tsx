import {
  Icon,
  Menu,
  SegmentedControl,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportSlot,
  ViewportToolRail
} from '@salplabs/ui'
import { Show, untrack } from 'solid-js'
import { textureTools, toolIds, isToolId } from '@salplabs/editor-texture/sprite'
import { isTgaViewMode, TGA_VIEW_MODES } from '@salplabs/editor-texture'
import type { TextureStudio } from '../../studio/createTextureStudio'
import { StudioToolOptions } from './StudioToolOptions'
import { keybindParts, resolveKeybind, trackKeybinds } from '~/shell/actions/keybinds'

// The rail groups the gradient with shapes. Commands group it with Fill.
const railOrder = toolIds.toSorted((a, b) => railGroup(a) - railGroup(b))
function railGroup(id: keyof typeof textureTools) {
  const tool = textureTools[id]
  return tool.selection ? 2 : tool.gesture === 'gradient' ? 1 : 0
}

function railTools() {
  trackKeybinds()
  return railOrder.map(id => {
    const { label, icon, keybind } = textureTools[id]
    const bind = resolveKeybind({ id: `texture.tool.${id}`, defaultKeybind: keybind })
    return { id, label, icon, shortcut: bind && keybindParts(bind).join('+') }
  })
}

export type CanvasControls = {
  heldBytes(): number
  zoomBy(direction: number): void
  fit(): void
  actualSize(): void
}

export function StudioCanvasControls(props: {
  studio: TextureStudio
  controls: CanvasControls
  zoom: number
}) {
  const studio = untrack(() => props.studio)
  return (
    <>
      <ViewportToolRail
        ariaLabel="Tools"
        tools={railTools()}
        value={studio.tool()}
        onValueChange={tool => {
          if (isToolId(tool)) studio.commands.setTool(tool)
        }}
      >
        <StudioToolOptions studio={studio} />
      </ViewportToolRail>
      <ViewportSlot position="top-end">
        <ViewportBar ariaLabel="Canvas view">
          <ToolbarToggleButton
            size="xs"
            icon="grid-3x3"
            label="Pixel grid"
            pressed={studio.view().grid}
            onPressedChange={grid => studio.commands.setView({ grid })}
          />
          <ToolbarToggleButton
            size="xs"
            icon="layout-grid"
            label="Tile mode"
            pressed={studio.view().tileMode}
            onPressedChange={tileMode => studio.commands.setView({ tileMode })}
          />
          <Show when={studio.uv.models().length}>
            <ToolbarToggleButton
              size="xs"
              icon="scan-line"
              label="Model UVs"
              tooltip="UVs"
              pressed={studio.uv.visible()}
              onPressedChange={visible => studio.uv.setVisible(visible)}
            />
          </Show>
          <Show when={studio.uv.visible() && studio.uv.models().length > 1}>
            <Menu
              ariaLabel="Model to outline"
              groups={[
                studio.uv.models().map(model => ({
                  id: model.id,
                  label: model.label,
                  checked: studio.uv.model()?.id === model.id,
                  onSelect: () => studio.uv.pick(model.id)
                }))
              ]}
              renderTrigger={attributes => (
                <button
                  {...attributes}
                  type="button"
                  class="flex h-6 max-w-40 cursor-pointer select-none items-center gap-1 rounded px-1.5 hover:bg-[var(--salp-state-hover)]"
                >
                  <span class="truncate">{studio.uv.model()?.label}</span>
                  <Icon name="chevron-down" size="xs" />
                </button>
              )}
            />
          </Show>
          <Show when={studio.frames().length > 1}>
            <ToolbarToggleButton
              size="xs"
              icon="ghost"
              label="Onion skin"
              pressed={studio.view().onion}
              onPressedChange={onion => studio.commands.setView({ onion })}
            />
          </Show>
          <ViewportBarDivider />
          <ToolbarButton
            size="xs"
            icon="zoom-out"
            label="Zoom out"
            onClick={() => props.controls.zoomBy(-1)}
          />
          <span
            class="min-w-12 text-center font-mono text-3xs tabular-nums text-[var(--salp-text-muted)]"
            aria-label="Zoom"
          >{`${Math.round(props.zoom * 100)}%`}</span>
          <ToolbarButton
            size="xs"
            icon="zoom-in"
            label="Zoom in"
            onClick={() => props.controls.zoomBy(1)}
          />
          <ToolbarButton size="xs" icon="scan" label="Fit" onClick={() => props.controls.fit()} />
        </ViewportBar>
        {/* Bedrock colorable TGAs keep two layers in alpha; show one at a time. */}
        <Show when={studio.tgaView.mode()}>
          {mode => (
            <ViewportBar ariaLabel="TGA layer" role="group" class="self-end">
              <SegmentedControl
                label="TGA layer"
                value={mode()}
                options={TGA_VIEW_MODES}
                onValueChange={next => {
                  if (isTgaViewMode(next)) studio.commands.setTgaView(next)
                }}
              />
            </ViewportBar>
          )}
        </Show>
      </ViewportSlot>
    </>
  )
}
