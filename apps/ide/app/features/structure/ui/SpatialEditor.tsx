import { JigsawLegend, JigsawOverlay } from './jigsaw/JigsawOverlay'
import { StudioWelcome } from './StudioWelcome'
import { createMemo, Errored, Loading, Match, onSettled, Show, Switch, untrack } from 'solid-js'
import {
  Alert,
  Badge,
  Button,
  EditorPanelHost,
  Empty,
  LoadingState,
  PanelIdentity,
  Select,
  SegmentedControl,
  Spinner,
  ToolbarButton,
  ViewportNotice,
  ViewportSlot,
  ViewportToolRail,
  classes
} from '@salplabs/ui'
import { readableName } from '@salplabs/json-source'
import {
  STUDIO_TOOLS,
  needsEditableSource,
  isStudioTool
} from '~/features/voxel-studio/studioToolList'
import type { StructureResource } from '../structureResource'
import { StudioOpening } from '~/workbench/studio/ui/StudioOpening'
import { useSpatialRuntime, type SpatialRuntime } from './useSpatialRuntime'
import type { SpatialPaneModel } from './contracts'
import { BlockBrowser } from './BlockBrowser'
import { SelectionPanel } from './SelectionPanel'
import { StudioHistory } from './StudioHistory'
import { SpatialDetails } from './SpatialDetails'
import { StudioPlacementBar, StudioToolOptions } from './StudioTools'
import { StudioHotbar } from './StudioHotbar'
import { StudioNavigation } from './StudioNavigation'
import { StudioStatus } from './StudioStatus'
import { JigsawControls } from './jigsaw/JigsawControls'
import { lacksVanillaPacks, vanillaPacks } from '~/vanillaPacks'
import { MissingAssetsNotice } from '~/vanillaPacks/ui/MissingAssetsNotice'
import {
  JigsawInspectorActions,
  JigsawInspectorPanel,
  JigsawInspectorTitle,
  JigsawParts,
  JigsawPartsTitle
} from './jigsaw/JigsawPanels'

export function SpatialEditor(props: { model: SpatialPaneModel }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Spatial editor failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState variant="fill" label="Loading studio" />}>
        <SpatialEditorContent model={props.model} />
      </Loading>
    </Errored>
  )
}
function SpatialEditorContent(props: { model: SpatialPaneModel }) {
  const runtime = useSpatialRuntime(untrack(() => props.model))
  const blocks = createMemo(() => Object.keys(runtime.library()?.blocks ?? {}).sort())
  return (
    <StudioOpening label="Loading studio" ready={runtime.isReady()}>
      <div
        class="flex size-full min-h-0 min-w-0 flex-col overflow-hidden"
        aria-label={
          runtime.kind === 'world'
            ? 'World studio'
            : runtime.isJigsaw
              ? 'Jigsaw studio'
              : 'Structure studio'
        }
      >
        <EditorPanelHost
          layout={runtime.panelSnapshot()}
          commands={runtime.panels}
          ariaLabel="Studio panels"
          renderHeaderTitle={panel => (
            <Show
              when={runtime.jigsaw}
              fallback={
                <Switch>
                  <Match when={panel.id === 'blocks'}>
                    <PanelIdentity
                      icon="boxes"
                      title="Blocks"
                      subtitle={
                        runtime.studio.activeBlock()
                          ? readableName(runtime.studio.activeBlock()!.name)
                          : 'Pick one to build with'
                      }
                    />
                  </Match>
                  <Match when={panel.id === 'inspector'}>
                    <InspectorTitle runtime={runtime} />
                  </Match>
                </Switch>
              }
            >
              {jigsaw => (
                <Switch>
                  <Match when={panel.id === 'parts'}>
                    <JigsawPartsTitle runtime={runtime} jigsaw={jigsaw()} />
                  </Match>
                  <Match when={panel.id === 'inspector'}>
                    <JigsawInspectorTitle runtime={runtime} jigsaw={jigsaw()} />
                  </Match>
                </Switch>
              )}
            </Show>
          )}
          renderHeaderActions={panel =>
            panel.id === 'inspector' ? (
              <Show when={runtime.jigsaw} fallback={<SelectionActions runtime={runtime} />}>
                {jigsaw => <JigsawInspectorActions runtime={runtime} jigsaw={jigsaw()} />}
              </Show>
            ) : undefined
          }
          renderPanel={panel => (
            <Switch fallback={<Empty title="Panel unavailable" />}>
              <Match when={panel.id === 'preview'}>
                <StudioViewport runtime={runtime} />
              </Match>
              <Match when={panel.id === 'blocks'}>
                <StudioBlocks runtime={runtime} />
              </Match>
              <Match when={panel.id === 'parts' && runtime.jigsaw}>
                {jigsaw => <JigsawParts runtime={runtime} jigsaw={jigsaw()} />}
              </Match>
              <Match when={panel.id === 'inspector' && runtime.jigsaw}>
                {jigsaw => (
                  <JigsawInspectorPanel runtime={runtime} jigsaw={jigsaw()} blocks={blocks} />
                )}
              </Match>
              <Match when={panel.id === 'inspector'}>
                <StudioInspector runtime={runtime} />
              </Match>
            </Switch>
          )}
        />
      </div>
    </StudioOpening>
  )
}
function StudioBlocks(props: { runtime: SpatialRuntime }) {
  const r = props.runtime,
    s = r.studio
  const used = createMemo(() => {
    void r.source.revision()
    return r.source.usedBlocks()
  })
  return (
    <BlockBrowser
      library={r.library()}
      used={used()}
      recent={s.persisted.recent}
      active={s.activeBlock()}
      icons={s.icons}
      iconRevision={s.iconRevision()}
      usedLabel={r.kind === 'world' ? 'Nearby' : 'In this structure'}
      onChoose={block => {
        s.chooseBlock(block)
        r.focus()
      }}
    />
  )
}
/** The selected blocks, else the whole structure or world. */
function InspectorTitle(props: { runtime: SpatialRuntime }) {
  const r = props.runtime
  const file = () => r.props.path.split('/').filter(Boolean).at(-1) ?? r.props.path
  const size = () =>
    r.kind === 'structure'
      ? (r.resource() as StructureResource | undefined)?.value.value?.preview.size
      : undefined
  return (
    <Show
      when={r.studio.selectionSize()}
      fallback={
        <PanelIdentity
          icon={r.kind === 'world' ? 'globe' : 'box'}
          title={file().replace(/\.mcstructure$/i, '')}
          subtitle={
            r.kind === 'world'
              ? 'World'
              : size()
                ? `Structure · ${size()!.x} × ${size()!.y} × ${size()!.z}`
                : 'Structure'
          }
          hint={r.props.path}
          status={
            <Show when={r.resource()?.dirty.value}>
              <Badge shape="dot" tone="warning" aria-label="Unsaved changes" />
            </Show>
          }
        />
      }
    >
      {dimensions => (
        <PanelIdentity
          icon="box-select"
          title="Selection"
          subtitle={`${dimensions().x} × ${dimensions().y} × ${dimensions().z} · ${(dimensions().x * dimensions().y * dimensions().z).toLocaleString()} blocks`}
        />
      )}
    </Show>
  )
}
function SelectionActions(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  return (
    <Show when={s.selectedRegion()}>
      <ToolbarButton
        label="Frame selection"
        icon="focus"
        size="xs"
        onClick={() => s.frameSelection()}
      />
      <ToolbarButton
        label="Clear selection"
        icon="square-dashed-mouse-pointer"
        size="xs"
        onClick={() => s.setSelection(null)}
      />
    </Show>
  )
}
function StudioInspector(props: { runtime: SpatialRuntime }) {
  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <Show
        when={props.runtime.studio.selectedRegion()}
        fallback={<SpatialDetails runtime={props.runtime} />}
      >
        <SelectionPanel runtime={props.runtime} />
      </Show>
      <StudioHistory runtime={props.runtime} />
    </div>
  )
}
function StudioViewport(props: { runtime: SpatialRuntime }) {
  const r = props.runtime,
    s = r.studio
  let viewport!: HTMLDivElement, canvas!: HTMLCanvasElement
  onSettled(() => r.attach(viewport, canvas))
  const conflict = () =>
    r.kind === 'structure' ? (r.resource() as StructureResource | undefined)?.conflict.value : null
  // A vanilla block that an installed release does not list is one the game draws itself.
  const missing = () =>
    lacksVanillaPacks(vanillaPacks.state())
      ? s.missing()
      : s.missing().filter(({ kind, name }) => kind !== 'block' || !name.startsWith('minecraft:'))
  return (
    <div
      ref={element => {
        viewport = element
      }}
      tabindex={0}
      aria-label="3D viewport"
      class="relative h-full min-h-0 overflow-hidden outline-none"
      style={{
        background:
          r.kind === 'world'
            ? 'linear-gradient(to bottom, #6f9fd8 0%, #a9c8ea 55%, #b7cfe8 100%)'
            : 'radial-gradient(ellipse at 50% 35%, #3a3f48 0%, #262a31 60%, #1d2026 100%)'
      }}
      onKeyDown={s.onKeyDown}
      onKeyUp={s.onKeyUp}
      onBlur={s.onBlur}
      onWheel={s.onWheel}
    >
      <canvas
        ref={element => {
          canvas = element
        }}
        class={classes(
          'absolute inset-0 block size-full touch-none select-none',
          s.camera.gesture() === 'look'
            ? 'cursor-none'
            : s.camera.gesture()
              ? 'cursor-grabbing'
              : s.placement()
                ? 'cursor-copy'
                : s.persisted.tool === 'pick'
                  ? 'cursor-crosshair'
                  : 'cursor-default'
        )}
      />
      {/* Same layout as every studio: camera bar and gizmo on top, tools and their options on the rail. */}
      <StudioNavigation
        camera={s.camera}
        frameSelection={s.frameSelection}
        context={r.isJigsaw ? undefined : <StudioContext runtime={r} />}
      />
      <Show when={!r.isJigsaw}>
        <ViewportToolRail
          ariaLabel="Build tools"
          tools={STUDIO_TOOLS.map(tool => ({
            id: tool.id,
            label: tool.label,
            icon: tool.icon.replace(/^i-lucide-/, ''),
            shortcut: tool.key,
            disabled: !s.editable() && needsEditableSource(tool.id)
          }))}
          value={s.persisted.tool}
          onValueChange={id => {
            if (isStudioTool(id)) s.setTool(id)
          }}
        >
          <StudioToolOptions runtime={r} />
        </ViewportToolRail>
      </Show>
      <ViewportSlot position="bottom-center" class="bottom-9!">
        <div class="flex max-w-md flex-col gap-2">
          <Show when={r.source.damage?.()}>
            {damage => (
              <ViewportNotice role="status" icon="triangle-alert" tone="warning">
                {`This world is damaged and read only. Parts of it may be missing: ${damage()}.`}
              </ViewportNotice>
            )}
          </Show>
          <Show
            when={r.catalog().error}
            fallback={<MissingAssetsNotice missing={missing()} needsVanilla />}
          >
            {error => (
              <ViewportNotice icon="image-off" tone="warning">
                {`The blocks could not be read: ${error()}`}
              </ViewportNotice>
            )}
          </Show>
        </div>
        <Show when={s.hint()}>
          <ViewportNotice icon="info" class="max-w-[min(42rem,100%)] rounded-full">
            {s.hint()}
          </ViewportNotice>
        </Show>
        <Show
          when={r.jigsaw}
          fallback={
            <Show when={s.placement()} fallback={<StudioHotbar runtime={r} />}>
              <StudioPlacementBar runtime={r} />
            </Show>
          }
        >
          {jigsaw => (
            <>
              <JigsawLegend runtime={jigsaw()} />
              <JigsawControls runtime={jigsaw()} />
            </>
          )}
        </Show>
      </ViewportSlot>
      <StudioStatus runtime={r} />
      {/* A jigsaw that assembled nothing says so itself and has no scene to wait for. */}
      <Show when={r.source.error() || (r.source.loading() && !r.jigsaw?.editor.assembly()?.error)}>
        <div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
          <Show
            when={r.source.error()}
            fallback={
              <ViewportNotice role="status">
                <span class="flex items-center gap-2">
                  <Spinner size="xs" />
                  {r.source.loading() ?? 'Loading scene'}
                </span>
              </ViewportNotice>
            }
          >
            <Alert tone="danger" title="Cannot load scene" description={r.source.error()!} />
          </Show>
        </div>
      </Show>
      <Show
        when={
          r.kind === 'structure' && !r.isJigsaw && s.editable() && s.ready() && !r.source.loading()
        }
      >
        <StudioWelcome />
      </Show>
      <Show when={conflict()}>
        <div class="absolute inset-x-16 top-20 z-30">
          <Alert
            tone="warning"
            title="Structure changed outside Salp"
            description="Your unsaved edits are still active. Choose which version should win."
          >
            <div class="mt-2 flex gap-1.5">
              <Button
                size="sm"
                tone="warning"
                onClick={() => void (r.resource() as StructureResource).resolveConflict(true)}
              >
                Reload external
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void (r.resource() as StructureResource).resolveConflict(false)}
              >
                Keep my edits
              </Button>
            </div>
          </Alert>
        </div>
      </Show>
      <Show when={r.jigsaw}>
        {jigsaw => <JigsawOverlay runtime={jigsaw()} source={r.source} openPath={r.openPath} />}
      </Show>
    </div>
  )
}
/** What part of the scene is being edited: the world's dimension or the structure's block layer. */
function StudioContext(props: { runtime: SpatialRuntime }) {
  const r = props.runtime
  return (
    <>
      <Show when={r.kind === 'world'}>
        <Select
          size="xs"
          ariaLabel="Dimension"
          class="w-28"
          value={r.dimension()}
          options={[
            { value: 'overworld', label: 'Overworld' },
            { value: 'nether', label: 'Nether' },
            { value: 'the_end', label: 'The End' }
          ]}
          onValueChange={value => {
            if (value === 'overworld' || value === 'nether' || value === 'the_end')
              r.selectDimension(value)
          }}
        />
      </Show>
      <Show when={r.kind === 'structure' && !r.isJigsaw}>
        <SegmentedControl
          label="Structure layer"
          value={r.layer()}
          options={[
            { value: 'primary', label: 'Main' },
            { value: 'secondary', label: 'Water' }
          ]}
          onValueChange={value => {
            r.selectLayer(value)
          }}
        />
      </Show>
    </>
  )
}
