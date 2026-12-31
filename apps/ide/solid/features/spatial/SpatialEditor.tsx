import {
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
  untrack
} from 'solid-js'
import {
  Alert,
  Badge,
  Button,
  EditorPanelHost,
  Empty,
  Icon,
  Kbd,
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
} from '@salpland/ui'
import { readableName } from '@salpland/json-source'
import { STUDIO_TOOLS } from '../../../app/features/voxel-studio/ui/studioToolList'
import { boxSize, type StudioToolId } from '../../../app/features/voxel-studio/engine/studioTypes'
import type { StructureResource } from '../../../app/features/structure/structureResource'
import { CONNECTOR_COLORS } from '../../../app/features/structure/jigsaw/jigsawScene'
import { cssColor, type JigsawSelection } from '../../../app/features/structure/jigsaw/jigsawModel'
import { StudioOpening } from '../studio/StudioOpening'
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
import type { JigsawRuntime } from './jigsaw/createJigsawRuntime'
import { VanillaPacksNotice } from '../../vanillaPacks/VanillaPacksNotice'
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
  const model = createMemo(() => props.model)
  const runtime = useSpatialRuntime(untrack(model))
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
      iconRevision={r.iconRevision()}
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
      when={r.studio.persisted.selection}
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
      {box => (
        <PanelIdentity
          icon="box-select"
          title="Selection"
          subtitle={`${boxSize(box()).x} × ${boxSize(box()).y} × ${boxSize(box()).z} · ${(boxSize(box()).x * boxSize(box()).y * boxSize(box()).z).toLocaleString()} blocks`}
        />
      )}
    </Show>
  )
}
function SelectionActions(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  return (
    <Show when={s.persisted.selection}>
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
        when={props.runtime.studio.persisted.selection}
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
  // No usable vanilla release (nor one installing or failed): most blocks
  // draw untextured. Quiet while the first check runs.
  const vanillaNotice = () => {
    const { status, install } = r.vanilla.state()
    return install.kind !== 'idle' || status.kind === 'missing' || status.kind === 'error'
  }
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
          s.gesture[0]() === 'look'
            ? 'cursor-none'
            : s.gesture[0]()
              ? 'cursor-grabbing'
              : s.placement[0]()
                ? 'cursor-copy'
                : s.persisted.tool === 'pick'
                  ? 'cursor-crosshair'
                  : 'cursor-default'
        )}
      />
      {/* Same layout as every studio: camera bar and gizmo on top, tools and their options on the rail. */}
      <StudioNavigation
        runtime={r}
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
            disabled: !s.editable() && tool.id !== 'select' && tool.id !== 'pick'
          }))}
          value={s.persisted.tool}
          onValueChange={id => s.setTool(id as StudioToolId)}
        >
          <StudioToolOptions runtime={r} />
        </ViewportToolRail>
      </Show>
      <ViewportSlot position="bottom-center" class="bottom-9!">
        <Show when={r.catalog().error || vanillaNotice() || r.source.damage?.()}>
          <div class="flex max-w-md flex-col gap-2">
            <Show when={r.source.damage?.()}>
              {damage => (
                <ViewportNotice role="status" icon="triangle-alert" tone="warning">
                  {`This world is damaged and read only. Parts of it may be missing: ${damage()}.`}
                </ViewportNotice>
              )}
            </Show>
            <Show when={vanillaNotice()}>
              <VanillaPacksNotice
                variant="viewport"
                state={r.vanilla.state()}
                canDownload={r.vanilla.canDownload()}
                purpose="to show vanilla blocks and their textures"
                onRequest={r.vanilla.request}
                onRefresh={r.vanilla.refresh}
              />
            </Show>
            <Show when={r.catalog().error}>
              <ViewportNotice
                icon="image-off"
                tone="warning"
              >{`Some block textures are unavailable: ${r.catalog().error}`}</ViewportNotice>
            </Show>
          </div>
        </Show>
        <Show when={s.hint[0]()}>
          <ViewportNotice icon="info" class="max-w-[min(42rem,100%)] rounded-full">
            {s.hint[0]()}
          </ViewportNotice>
        </Show>
        <Show
          when={r.jigsaw}
          fallback={
            <Show when={s.placement[0]()} fallback={<StudioHotbar runtime={r} />}>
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
      <Show when={s.notice[0]()}>
        {notice => (
          <div class="pointer-events-none absolute left-1/2 top-14 z-30 max-w-[min(32rem,calc(100%-2rem))] -translate-x-1/2">
            <ViewportNotice
              role="status"
              icon={notice().tone === 'error' ? 'circle-alert' : 'check'}
              tone={notice().tone === 'error' ? 'danger' : 'primary'}
            >
              {notice().message}
            </ViewportNotice>
          </div>
        )}
      </Show>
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
          r.kind === 'structure' &&
          !r.isJigsaw &&
          s.editable() &&
          s.ready[0]() &&
          !r.source.loading()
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
        <JigsawOverlay runtime={r} />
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
type NextStep = {
  tone?: 'info' | 'warning'
  title: string
  description: string
  action: string
  run(): void
}
function JigsawOverlay(props: { runtime: SpatialRuntime }) {
  const r = props.runtime,
    j = r.jigsaw!
  const inspect = (selection: JigsawSelection) => {
    j.editor.select(selection)
    j.reveal()
  }
  /** Why nothing is shown yet, told as the next thing to do. */
  const nextStep = createMemo<NextStep | null>(() => {
    const e = j.editor
    const error = e.assembly()?.error
    const buildPiece = (path: string): NextStep => ({
      title: 'The first piece is empty',
      description: 'Build it, and put a jigsaw block wherever another piece should attach.',
      action: 'Edit blocks',
      run: () => r.openPath(path)
    })
    if (!error) {
      const [only, more] = e.pieces()
      void r.source.revision()
      return only &&
        !more &&
        !r.source.loading() &&
        r.source.usedBlocks().every(block => block.name.endsWith(':air'))
        ? buildPiece(only.path)
        : null
    }
    const model = e.model(),
      structure = e.structure(),
      set = e.structureSet()
    if (e.undefinedKind())
      return {
        title: e.undefinedKind() === 'set' ? 'An empty structure set' : 'An empty jigsaw structure',
        description: 'Answer a few questions to set it up.',
        action: 'Set up',
        run: j.reveal
      }
    if (set && !structure)
      return {
        title: 'Nothing to generate yet',
        description: 'Add a jigsaw structure to this set.',
        action: 'Add a structure',
        run: () => inspect({ kind: 'set', path: set.path })
      }
    const start = structure?.startPool
    const pool = start ? model?.pools.get(start) : undefined
    if (structure && !model?.resolvePoolIdentifiers(start ?? '').some(id => model.pools.has(id)))
      return {
        title: 'No start pool yet',
        description: 'The first piece is drawn from the start pool.',
        action: 'Choose a pool',
        run: () => inspect({ kind: 'structure', path: structure.path })
      }
    if (pool && !pool.elements.length)
      return {
        title: 'Add the first piece',
        description: 'Every copy of the structure starts with a piece from this pool.',
        action: 'Add a piece',
        run: () => inspect({ kind: 'pool', identifier: pool.identifier })
      }
    const blank = pool?.elements.find(element => element.structurePath)?.structurePath
    if (blank && /no renderable blocks/i.test(error)) return buildPiece(blank)
    return {
      tone: 'warning',
      title: 'Nothing to assemble yet',
      description: error,
      action: 'Show problems',
      run: () => j.showProblems(true)
    }
  })
  return (
    <>
      <Show when={nextStep()}>
        {step => (
          <div class="pointer-events-auto absolute left-1/2 top-1/3 z-20 w-[min(26rem,calc(100%-2rem))] -translate-x-1/2">
            <Alert
              tone={step().tone ?? 'info'}
              icon="puzzle"
              title={step().title}
              description={step().description}
              actions={
                <Button size="xs" variant="soft" onClick={step().run}>
                  {step().action}
                </Button>
              }
            />
          </div>
        )}
      </Show>
    </>
  )
}

/**
 * What the connector colors mean, or the part under the pointer; stacked over
 * the controls. The pointer passes through, so covering a piece never ends its hover.
 */
function JigsawLegend(props: { runtime: JigsawRuntime }) {
  const j = props.runtime
  return (
    <Show
      when={j.hoverInfo()}
      fallback={
        <Show when={j.view.connectors && j.editor.connectors().length}>
          <div class="pointer-events-none! max-w-full">
            <ViewportNotice class="pointer-events-none!">
              <span class="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <For each={Object.entries(CONNECTOR_COLORS)}>
                  {entry => (
                    <span class="flex items-center gap-1">
                      <span class="size-2 rounded-sm" style={{ background: cssColor(entry[1]) }} />
                      {entry[0] === 'unused' ? 'receiver' : entry[0]}
                    </span>
                  )}
                </For>
                <span class="text-[var(--salp-text-muted)]">
                  Double-click a piece to edit its blocks
                </span>
              </span>
            </ViewportNotice>
          </div>
        </Show>
      }
    >
      {info => (
        <div class="pointer-events-none! max-w-xs">
          <ViewportNotice class="pointer-events-none!">
            <p class="flex items-center gap-1.5 font-medium text-[var(--salp-text-highlighted)]">
              <span
                class="size-2.5 shrink-0 rounded-sm"
                style={{ background: cssColor(info().color) }}
              />
              <span class="truncate">{info().title}</span>
            </p>
            <p class="text-[var(--salp-text-muted)]">{info().detail}</p>
          </ViewportNotice>
        </div>
      )}
    </Show>
  )
}

const WELCOME_KEY = 'salp.voxelStudio.welcomeDismissed'
function readWelcome() {
  try {
    return window.localStorage.getItem(WELCOME_KEY) === '1'
  } catch {
    return false
  }
}
/** First-run controls for building; dismissal is a per-browser convenience. */
function StudioWelcome() {
  const [dismissed, setDismissed] = createSignal(readWelcome())
  const dismiss = () => {
    setDismissed(true)
    try {
      window.localStorage.setItem(WELCOME_KEY, '1')
    } catch {
      // Storage may be unavailable; the card simply returns next time.
    }
  }
  const rows: Array<[string[], string]> = [
    [['Click'], 'place blocks with the Pencil'],
    [['Right click'], 'remove a block'],
    [['Right drag'], 'look around'],
    [['W', 'A', 'S', 'D'], 'fly'],
    [['1–9'], 'choose a hotbar block'],
    [['?'], 'all shortcuts']
  ]
  return (
    <Show when={!dismissed()}>
      <section
        aria-label="Start building"
        class="pointer-events-auto absolute right-3 top-32 z-30 w-64 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)]/97 p-3 text-xs shadow-xl"
      >
        <div class="mb-2 flex items-center gap-2">
          <Icon name="hammer" size="sm" class="text-[var(--salp-accent)]" />
          <h3 class="flex-1 font-semibold text-[var(--salp-text-highlighted)]">Start building</h3>
          <ToolbarButton label="Dismiss" icon="x" size="xs" onClick={dismiss} />
        </div>
        <ul class="space-y-1.5 text-[var(--salp-text)]">
          <For each={rows}>
            {row => (
              <li class="flex items-center gap-2">
                <span class="flex shrink-0 gap-0.5">
                  <For each={row[0]}>{key => <Kbd size="xs">{key}</Kbd>}</For>
                </span>
                <span class="text-[var(--salp-text-muted)]">{row[1]}</span>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}
