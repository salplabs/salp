import { For, onSettled, Show } from 'solid-js'
import {
  Alert,
  Checkbox,
  Menu,
  Select,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportNotice,
  ViewportSlot,
  ViewportStatus,
  ViewportToolbar,
  ViewportToolRail
} from '@salplabs/ui'
import {
  MODEL_ROTATION_SNAP_STEPS,
  MODEL_SNAP_STEPS
} from '../../../app/features/model/runtime/useModelSelectionState'
import { MissingAssetsNotice } from '../../vanillaPacks/MissingAssetsNotice'
import { ModelPlayBar, type ScenarioPanel } from './ModelPlayBar'
import { ModelItemDisplayMenu, ModelItemDisplayStatus } from './ModelItemDisplay'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

const formatStep = (step: number) => (step >= 1 ? String(step) : `1/${Math.round(1 / step)}`)
const MODEL_TOOLS = [
  { id: 'select', label: 'Select', icon: 'mouse-pointer-2', shortcut: 's' },
  { id: 'move', label: 'Move', icon: 'move-3d', shortcut: 'w' },
  { id: 'rotate', label: 'Rotate', icon: 'rotate-3d', shortcut: 'e' },
  { id: 'scale', label: 'Scale', icon: 'scaling', shortcut: 'r' },
  { id: 'pivot', label: 'Pivot', icon: 'crosshair', shortcut: 'p' }
] as const

/** Why faces that name `names` do not show those materials here. */
const missingMaterialsNotice = (names: readonly string[], block: boolean, entity: boolean) => {
  const list = names.map(name => `“${name}”`).join(', ')
  return block
    ? `This block look has no material named ${list}. Faces that use it draw another one. Add it under Materials, or give those faces another material.`
    : entity
      ? `The entity or attachable has no material named ${list}. Faces that use it draw the base texture.`
      : `Faces use the block material ${list}, which this file does not define. Open the block that does to see its texture.`
}

export function ModelViewport(
  props: { preview: ModelPreviewController } & (
    | { api: ModelController; scenario: ScenarioPanel }
    | { api: null; scenario?: never }
  )
) {
  let root: HTMLElement | undefined
  onSettled(() => {
    const pointer = (event: PointerEvent) => props.preview.onViewportPointerDown(event)
    const click = (event: MouseEvent) => props.preview.onViewportClick(event)
    root?.addEventListener('pointerdown', pointer, true)
    root?.addEventListener('click', click, true)
    return () => {
      root?.removeEventListener('pointerdown', pointer, true)
      root?.removeEventListener('click', click, true)
    }
  })
  return (
    <section
      ref={element => {
        root = element
      }}
      aria-label="Model viewport"
      class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--salp-surface)]"
      tabindex="-1"
    >
      <div
        ref={element => {
          props.preview.canvasHostRef[1](element)
        }}
        class="absolute inset-0"
      />
      <Show when={props.api}>
        {api => (
          <>
            <ViewportToolbar
              view={api().cameraView[0]()}
              projection={api().viewport[0]().projection}
              quaternion={api().cameraQuaternion[0]()}
              grid={api().viewport[0]().grid}
              toggles={[
                { id: 'wireframe', label: 'Wireframe', checked: api().viewport[0]().wireframe }
              ]}
              onView={view => api().setCameraView(view)}
              onProjection={() => api().toggleProjection()}
              onFrame={() => api().frameAll()}
              onFocusSelection={() => props.preview.exposed.focusSelection()}
              onGrid={grid => api().updateViewport({ grid })}
              onToggle={(_id, wireframe) => api().updateViewport({ wireframe })}
            >
              <ModelItemDisplayMenu preview={props.preview} />
            </ViewportToolbar>
            {/* The studio's one tool surface: transform tools, then their snap and gizmo options. */}
            <Show when={api().sidePanel[0]() !== 'animate'}>
              <ViewportToolRail
                ariaLabel="Model tools"
                tools={MODEL_TOOLS}
                value={api().tool[0]()}
                onValueChange={tool => api().setTool(tool as (typeof MODEL_TOOLS)[number]['id'])}
              >
                <Show when={['move', 'rotate', 'pivot'].includes(api().tool[0]())}>
                  <ToolbarButton
                    label={
                      api().viewport[0]().transformSpace === 'local'
                        ? 'Gizmo space: local'
                        : 'Gizmo space: world'
                    }
                    tooltip={
                      api().viewport[0]().transformSpace === 'local' ? 'Local axes' : 'World axes'
                    }
                    icon={api().viewport[0]().transformSpace === 'local' ? 'locate' : 'globe'}
                    size="sm"
                    onClick={() =>
                      api().updateViewport({
                        transformSpace:
                          api().viewport[0]().transformSpace === 'local' ? 'world' : 'local'
                      })
                    }
                  />
                </Show>
                <ToolbarToggleButton
                  label="Snap transforms"
                  tooltip="Snap"
                  icon="magnet"
                  pressed={api().snap[0]()}
                  onPressedChange={value => api().setSnap(value)}
                  size="sm"
                />
                <Menu
                  ariaLabel="Snap increments"
                  placement="right-start"
                  renderTrigger={attributes => (
                    <ToolbarButton
                      {...attributes}
                      size="sm"
                      icon="ruler"
                      label="Snap increments"
                      tooltip={`${formatStep(api().viewport[0]().snapStep)} px · ${api().viewport[0]().rotationSnapStep}°`}
                    />
                  )}
                  groups={[
                    MODEL_SNAP_STEPS.map(step => ({
                      id: `move:${step}`,
                      label: `Move / scale: ${formatStep(step)} px`,
                      checked: api().viewport[0]().snapStep === step,
                      onCheckedChange: () => api().updateViewport({ snapStep: step })
                    })),
                    MODEL_ROTATION_SNAP_STEPS.map(step => ({
                      id: `rotation:${step}`,
                      label: `Rotation: ${step}°`,
                      checked: api().viewport[0]().rotationSnapStep === step,
                      onCheckedChange: () => api().updateViewport({ rotationSnapStep: step })
                    }))
                  ]}
                />
              </ViewportToolRail>
            </Show>
            <div class="absolute left-14 right-24 top-12 z-20 flex max-h-[50%] flex-col items-start gap-1 overflow-auto">
              <ModelItemDisplayStatus preview={props.preview} />
              <Show when={api().unsupportedPolyMesh()}>
                <Alert
                  tone="warning"
                  title="Legacy poly/texture meshes are preserved, but editing is read-only and some encodings may not preview."
                />
              </Show>
              <Show when={api().missingMaterialInstances().length}>
                <Alert
                  tone="warning"
                  title={missingMaterialsNotice(
                    api().missingMaterialInstances(),
                    props.preview.exposed.isBlockSeed(),
                    !!props.preview.exposed.entityOwnerPath()
                  )}
                />
              </Show>
              <Show when={api().geometryDiagnostics().length}>
                <Alert
                  tone="warning"
                  title={`${api().geometryDiagnostics().length} Bedrock schema diagnostic${api().geometryDiagnostics().length === 1 ? '' : 's'} — unsupported values are preserved where possible.`}
                >
                  <ul class="list-disc pl-4 text-2xs">
                    <For each={api().geometryDiagnostics().slice(0, 4)}>
                      {diagnostic => <li>{diagnostic}</li>}
                    </For>
                    <Show when={api().geometryDiagnostics().length > 4}>
                      <li>…and {api().geometryDiagnostics().length - 4} more</li>
                    </Show>
                  </ul>
                </Alert>
              </Show>
            </div>
            <ModelPlayBar preview={props.preview} scenario={props.scenario!} />
            <ViewportStatus
              hover={api().hoverLabel()}
              selection={api().selectionLabel()}
              stats={api().viewportStats()}
            />
          </>
        )}
      </Show>
      <Show when={props.preview.showBiomeTintControls()}>
        <div
          role="group"
          aria-label="Biome tint preview"
          class="absolute bottom-12 right-2 z-20 w-56 space-y-2 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)]/95 p-2 shadow-sm"
        >
          <Checkbox
            label="Biome tint"
            checked={props.preview.biomeTintEnabled[0]()}
            onCheckedChange={value => {
              props.preview.biomeTintEnabled[1](value)
            }}
          />
          <Select
            label="Biome"
            size="xs"
            value={props.preview.selectedBiomeTintId[0]()}
            onOpenChange={open => props.preview.biomeTintOpen[1](open)}
            options={props.preview
              .visibleBiomeTints()
              .map(tint => ({ value: tint.id, label: `${tint.biomeId} · ${tint.category}` }))}
            onValueChange={value => {
              props.preview.selectedBiomeTintId[1](value)
            }}
          />
          <Show when={props.preview.showBiomeTintLayerControls()}>
            <Checkbox
              label="Tint normal layer"
              checked={props.preview.biomeTintLayerSelection[0]().normal}
              onCheckedChange={normal => {
                props.preview.biomeTintLayerSelection[1]({
                  ...props.preview.biomeTintLayerSelection[0](),
                  normal
                })
              }}
            />
            <Checkbox
              label="Tint colorable layer"
              checked={props.preview.biomeTintLayerSelection[0]().colorable}
              onCheckedChange={colorable => {
                props.preview.biomeTintLayerSelection[1]({
                  ...props.preview.biomeTintLayerSelection[0](),
                  colorable
                })
              }}
            />
          </Show>
        </div>
      </Show>
      <Show when={!props.preview.loading[0]()}>
        {/* Above the play bar of the studio. */}
        <ViewportSlot position="bottom-center" class={props.api ? 'bottom-24!' : undefined}>
          <Show when={props.preview.undrawnReason[0]()}>
            {reason => (
              <ViewportNotice role="status" icon="info">
                {reason()}
              </ViewportNotice>
            )}
          </Show>
          <MissingAssetsNotice missing={props.preview.missingAssets()} />
        </ViewportSlot>
      </Show>
      <Show when={props.preview.loading[0]()}>
        <div
          role="status"
          class="absolute inset-0 z-30 grid place-items-center bg-[var(--salp-surface)]/70 text-xs text-[var(--salp-text-muted)]"
        >
          {props.preview.status[0]() ?? 'Loading 3D preview…'}
        </div>
      </Show>
      <Show when={props.preview.error[0]() && !props.api?.error[0]()}>
        <Alert
          tone="danger"
          title={props.preview.error[0]() ?? ''}
          class="absolute inset-x-2 top-2 z-30"
        />
      </Show>
    </section>
  )
}
