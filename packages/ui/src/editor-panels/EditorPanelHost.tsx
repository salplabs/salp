import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { TabsRoot, TabList, TabTrigger } from '../tabs'
import { ToolbarToggleButton } from '../toolbar'
import { EditorPanelResizeHandle } from './EditorPanelResizeHandle'
import { EditorPanelSurface } from './EditorPanelSurface'
import {
  editorPanelCanResize,
  editorPanelDescriptorsForMain,
  editorPanelDescriptorsForMobile,
  editorPanelShowsRailControl,
  type EditorPanelDescriptor
} from './model'
import type { EditorPanelHostProps } from './types'
import { classes } from '../classes'
/** Controlled layout: the host paints and measures; the caller retains panel state. */
export function EditorPanelHost(props: EditorPanelHostProps) {
  let root: HTMLDivElement | undefined
  const [measuredWidth, setMeasuredWidth] = createSignal<number | undefined>(undefined)
  const visible = (id: string) =>
    props.layout.state.open[id] === true && props.layout.state.collapsed[id] !== true
  const main = createMemo(() => editorPanelDescriptorsForMain(props.layout.descriptors))
  const bottom = createMemo(() =>
    props.layout.descriptors.filter(panel => panel.placement === 'bottom')
  )
  const mobilePanels = createMemo(() => editorPanelDescriptorsForMobile(props.layout.descriptors))
  const desktopWidth = createMemo(() =>
    Math.max(
      768,
      main()
        .filter(panel => visible(panel.id))
        .reduce(
          (total, panel) =>
            total +
            (panel.flexible || panel.placement === 'center'
              ? 240
              : (props.layout.state.sizes[panel.id] ?? panel.defaultSize)),
          0
        )
    )
  )
  const mobile = createMemo(
    () => (props.width ?? measuredWidth() ?? desktopWidth()) < desktopWidth()
  )
  createEffect(mobile, value => {
    props.commands.setMobile?.(value)
    return () => props.commands.setMobile?.(false)
  })
  const active = createMemo(() => {
    const id = props.layout.state.activeMobileTab
    return (
      mobilePanels().find(panel => panel.id === id && visible(panel.id))?.id ??
      mobilePanels().find(panel => visible(panel.id))?.id ??
      null
    )
  })
  createEffect(
    () => ({ mobile: mobile(), selected: active(), stored: props.layout.state.activeMobileTab }),
    next => {
      if (next.mobile && next.selected && next.selected !== next.stored)
        untrack(() => props.commands.activate(next.selected!))
    }
  )
  onSettled(() => {
    if (!root) return
    // The first report comes before the first paint, without forcing a layout of its own.
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(entries => {
            // Mobile mode changes the padding, so only compare the outer width.
            const width =
              entries[0]?.borderBoxSize?.[0]?.inlineSize ?? root?.getBoundingClientRect().width
            if (width && width > 0) setMeasuredWidth(width)
          })
        : undefined
    observer?.observe(root, { box: 'border-box' })
    return () => observer?.disconnect()
  })
  const shown = (panel: EditorPanelDescriptor) =>
    visible(panel.id) && (!mobile() || panel.mobile === false || active() === panel.id)
  const resizable = (panel: EditorPanelDescriptor) =>
    !mobile() && visible(panel.id) && editorPanelCanResize(panel)
  const railPanels = (placement: string) =>
    props.layout.descriptors.filter(
      panel => panel.placement === placement && editorPanelShowsRailControl(panel)
    )
  // Panels sit 6px apart on the tray; a gutter resize handle fills the gap where one exists, otherwise a spacer does.
  const trailing = (panel: EditorPanelDescriptor) => resizable(panel) && panel.placement !== 'right'
  const leading = (panel: EditorPanelDescriptor) => resizable(panel) && panel.placement === 'right'
  const nextShown = (index: number) =>
    main()
      .slice(index + 1)
      .find(shown)
  const needsGap = (panel: EditorPanelDescriptor, index: number) => {
    const next = nextShown(index)
    return !mobile() && shown(panel) && !!next && !trailing(panel) && !leading(next)
  }
  const showRail = (placement: string) =>
    !mobile() &&
    (railPanels(placement).length > 1 || railPanels(placement).some(panel => !visible(panel.id)))
  /** A panel is made when it first shows. From then on it stays, so it keeps its state while closed. */
  const Surface = (local: { panel: EditorPanelDescriptor }) => {
    const isMade = createMemo<boolean>(
      before => before || local.panel.worksClosed === true || shown(local.panel)
    )
    return (
      <Show when={isMade()}>
        <EditorPanelSurface {...props} descriptor={local.panel} />
      </Show>
    )
  }
  const Rail = (local: { placement: 'left' | 'right' | 'inline' | 'bottom' }) => (
    <Show when={showRail(local.placement)}>
      <aside
        aria-label={`${local.placement} panel controls`}
        class={classes(
          'flex shrink-0 gap-1 bg-transparent',
          local.placement === 'bottom'
            ? 'h-9 items-center px-1'
            : 'w-9 flex-col items-center pe-1.5 pt-0.5'
        )}
      >
        <For each={railPanels(local.placement)} keyed={panel => panel.id}>
          {panel => (
            <ToolbarToggleButton
              icon={panel().icon ?? 'panel-right'}
              label={panel().label}
              size="xs"
              pressed={visible(panel().id)}
              onPressedChange={() => props.commands.activate(panel().id)}
            />
          )}
        </For>
      </aside>
    </Show>
  )
  return (
    <div
      ref={element => {
        root = element
      }}
      class={classes(
        'salp-editor-panel-host flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--salp-island-strip,var(--salp-surface-muted))] p-1.5 data-[mobile]:p-0',
        props.class
      )}
      data-mobile={mobile() ? '' : undefined}
    >
      <Show when={mobile()}>
        <TabsRoot value={active() ?? ''} onValueChange={id => props.commands.activate(id)}>
          <TabList ariaLabel={props.ariaLabel ?? 'Editor panels'} variant="panel" class="px-1 py-1">
            <For each={mobilePanels()} keyed={panel => panel.id}>
              {panel => <TabTrigger value={panel().id}>{panel().label}</TabTrigger>}
            </For>
          </TabList>
        </TabsRoot>
      </Show>
      <div
        class={classes('flex min-h-0 min-w-0 flex-1 overflow-hidden', {
          hidden: mobile() && !main().some(shown)
        })}
      >
        <Rail placement="left" />
        <Rail placement="inline" />
        <For each={main()} keyed={panel => panel.id}>
          {(panel, index) => (
            <>
              <Show when={resizable(panel()) && panel().placement === 'right'}>
                <EditorPanelResizeHandle
                  panel={panel()}
                  state={props.layout.state}
                  commands={props.commands}
                />
              </Show>
              <div
                hidden={!shown(panel())}
                class="flex min-h-0 min-w-0 overflow-hidden"
                style={{
                  flex:
                    mobile() || panel().flexible || panel().placement === 'center'
                      ? `1 1 ${editorPanelCanResize(panel()) ? (props.layout.state.sizes[panel().id] ?? panel().defaultSize) : 0}px`
                      : `0 0 ${props.layout.state.sizes[panel().id] ?? panel().defaultSize}px`
                }}
              >
                <Surface panel={panel()} />
              </div>
              <Show when={resizable(panel()) && panel().placement !== 'right'}>
                <EditorPanelResizeHandle
                  panel={panel()}
                  state={props.layout.state}
                  commands={props.commands}
                />
              </Show>
              <Show when={needsGap(panel(), index())}>
                <span aria-hidden="true" class="w-1.5 flex-none" />
              </Show>
            </>
          )}
        </For>
        <Rail placement="right" />
      </div>
      <For each={bottom()} keyed={panel => panel.id}>
        {panel => (
          <>
            <Show when={!mobile() && visible(panel().id)}>
              <Show
                when={resizable(panel())}
                fallback={<span aria-hidden="true" class="h-1.5 flex-none" />}
              >
                <EditorPanelResizeHandle
                  panel={panel()}
                  state={props.layout.state}
                  commands={props.commands}
                />
              </Show>
            </Show>
            <div
              hidden={!shown(panel())}
              class="flex min-h-0 min-w-0 overflow-hidden"
              style={{
                flex: mobile()
                  ? '1 1 0%'
                  : `0 0 ${props.layout.state.sizes[panel().id] ?? panel().defaultSize}px`
              }}
            >
              <Surface panel={panel()} />
            </div>
          </>
        )}
      </For>
      <Rail placement="bottom" />
    </div>
  )
}
