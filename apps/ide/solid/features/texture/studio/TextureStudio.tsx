import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
  useContext
} from 'solid-js'
import { Alert, Button, EditorPanelHost, LoadingState, ViewShown } from '@salplabs/ui'
import { previewReleaseRevision } from '../../../../app/shared/preview/previewReleaseRevision'
import { isOpenedFilePath } from '../../../../app/utils/openedFiles'
import { createEditorPanelLayout } from '../../../../app/workbench/panels/createEditorPanelLayout'
import { studioPanelDescriptors } from '../../../../app/features/texture/studio/studioPanels'
import type { TextureAdjustmentKind, TgaViewMode } from '@salplabs/editor-texture'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type {
  TextureResource,
  TextureSetResource
} from '../../../../app/features/texture/textureEditorResource'
import {
  createTextureStudio,
  STUDIO_TOOL_KEYS
} from '../../../../app/features/texture/studio/createTextureStudio'
import type { TextureMaterialSnapshot, TexturePaneModel } from '../contracts'
import type { MaterialOrbit } from '../../../../app/features/texture/model/textureSetRenderer'
import { createStudioOpening } from '../../studio/StudioOpening'
import { StudioCanvas, type CanvasControls } from './StudioCanvas'
import { ColorPanel, FrameTimeline, FrameTransport, LayersPanel } from './StudioPanels'
import { StudioDialogs, type StudioDialogsApi } from './StudioDialogs'
import { StudioChannels, StudioMaterial } from './StudioMaterial'
import { StudioBiomeTint } from './StudioBiomeTint'
import { studioFooterHints } from '../../../../app/features/texture/studio/studioFooterHints'
import { storedTgaView } from '../../../../app/features/texture/studio/studioTgaView'

/**
 * Texture Studio: the canvas with its tool rail (whose options open from the
 * active tool), colors and layers on the right, frames below, and the
 * material and biome tint previews, as standard editor panels. Image actions
 * (flip, rotate, canvas size, color filters, clipboard) are editor actions in
 * the tab action bar. A texture with a texture set paints one map at a time.
 */
export function TextureStudio(props: { model: TexturePaneModel }) {
  const model = untrack(() => props.model)
  const props_ = () => model.getSnapshot().props
  const [publication, setPublication] = createSignal(0)
  onCleanup(model.subscribe(() => setPublication(value => value + 1)))
  const snapshot = createMemo(() => {
    publication()
    return props_()
  })
  const tabPath = createMemo(() => snapshot().path)
  const outer = createMemo(() => {
    publication()
    return model.commands.resource()
  })
  const set = createMemo(() => {
    const value = outer()
    return value && 'isTextureSet' in value ? (value as TextureSetResource) : null
  })
  /** The texture the canvas paints: the file, or the texture set's active map. */
  const texture = createMemo(() => {
    const value = set()
    return value ? (value.activeTexture.value ?? undefined) : (outer() as TextureResource)
  })
  const path = createMemo(() => texture()?.sourcePaths?.[0] ?? tabPath())
  const mapName = createMemo(() => set()?.activeLayer.value ?? null)
  const studio = createTextureStudio({
    path,
    context: () => untrack(props_).context,
    resource: texture,
    textureSet: set,
    tgaView: storedTgaView(untrack(props_).viewState),
    isShown: useContext(ViewShown),
    previewUpdated: objectUrl => {
      // The tab shows the texture it opened, not another map of its set.
      if (untrack(path) === untrack(tabPath))
        model.commands.emit('texture-updated', { path: untrack(tabPath), objectUrl })
    }
  })
  const material = createMemo<TextureMaterialSnapshot | null>(() => {
    const value = set()
    if (!value) return null
    const resolved = studio.flipbook()
    const document = value.sourceDocument.value
    return {
      sourcePath: tabPath(),
      document: value.textureSetDocument.value,
      sourceError: value.sourceError.value,
      activeLayer: value.activeLayer.value,
      layers: [...value.layerNames.value],
      images: Object.fromEntries(
        value.layerNames.value.map(name => [name, value.materialForLayer(name)])
      ),
      animation:
        resolved && (mapName() === 'color' || mapName() === 'color_unlit')
          ? {
              sourcePath: path(),
              resolved,
              activeSlot: 0,
              viewMode: 'single',
              previewPlaying: false
            }
          : null,
      revision: value.mapRevision.value,
      sourceRevision: document?.revision.value ?? 0,
      documentPath:
        document?.sourcePaths?.[0] ?? document?.identity.replace(/^document:json:/, '') ?? null,
      documentSource: document?.read().source ?? '',
      documentValue: textureSetJson(document?.read().parsed, value.textureSetDocument.value)
    }
  })
  onCleanup(() => studio.dispose())
  // The material's camera outlives its preview: panels close and tabs move.
  let orbit: MaterialOrbit | undefined
  const materialOrbit = () =>
    orbit ?? (model.commands.viewState()?.materialOrbit as MaterialOrbit | undefined)
  function persistTransientState() {
    const kept = orbit && { ...orbit }
    if (kept)
      model.commands.updateViewState(draft => {
        draft.materialOrbit = kept
      })
  }
  onCleanup(persistTransientState)
  const [spaceHeld, setSpaceHeld] = createSignal(false)
  let controls: CanvasControls | null = null
  let dialogs: StudioDialogsApi | null = null
  const panelCache = model.commands.panelCache
  const restored = panelCache?.load()
  const panelOptions = createMemo(
    () => ({
      canAnimate: studio.canAnimate(),
      hasTextureSet: !!set(),
      hasBiomeTint: studio.biome.available()
    }),
    {
      equals: (before, next) =>
        before?.canAnimate === next.canAnimate &&
        before.hasTextureSet === next.hasTextureSet &&
        before.hasBiomeTint === next.hasBiomeTint
    }
  )
  const layout = createEditorPanelLayout(
    () => studioPanelDescriptors(panelOptions()),
    restored,
    { cache: panelCache },
    restored
  )
  createEffect(panelOptions, () => layout.refreshDescriptors(), { defer: true })
  const [isTintKnown, setTintKnown] = createSignal(false)
  const [areModelsKnown, setModelsKnown] = createSignal(false)
  /** The panels show once they know what they list. */
  const isOpen = createStudioOpening(
    () =>
      !!studio.error() ||
      (!studio.loading() &&
        ((isTintKnown() && areModelsKnown()) || snapshot().context?.indexReady?.() === false))
  )
  // Which tints apply comes from the project index; the panel searches palettes when opened.
  createEffect(path, file => {
    void studio.biome.refresh(false, file).finally(() => setTintKnown(true))
  })
  const context = createMemo(() => snapshot().context)
  const isIndexReady = createMemo(() => context()?.indexReady?.())
  // Which models draw it comes from the index too; a saved definition can change that.
  createEffect(
    () => ({
      path: path(),
      context: context(),
      isIndexReady: isIndexReady(),
      release: previewReleaseRevision()
    }),
    ({ context }) => {
      void studio.uv.refresh().then(isLatest => {
        if (isLatest) setModelsKnown(true)
      })
      return context?.subscribeAssetChanges?.(change => {
        if (change.path.endsWith('.json')) void studio.uv.refresh()
      })
    }
  )
  /** F hides the side and bottom panels, leaving the canvas and its rail. */
  function toggleFocus() {
    const open = layout.isVisible('colors') || layout.isVisible('frames')
    layout.setOpen('colors', !open)
    if (untrack(studio.canAnimate)) layout.setOpen('frames', !open)
  }
  let root!: HTMLDivElement
  const openPath = (target: string) => model.commands.emit('open-path', target)

  // Keep the IDE's tool commands and toolbar state in step with the studio.
  createEffect(
    () => ({
      tool: studio.tool(),
      selection: !!studio.selection(),
      view: studio.view(),
      tgaView: studio.tgaView.mode(),
      panels: layout.snapshot(),
      options: panelOptions()
    }),
    state =>
      model.commands.emit('state-change', {
        tool: state.tool,
        hasSelection: state.selection,
        clipboardReady: studio.commands.canPaste(),
        showGrid: state.view.grid,
        tilePreview: state.view.tileMode,
        hasAnimation: state.options.canAnimate,
        hasTextureSet: state.options.hasTextureSet,
        hasBiomeTint: state.options.hasBiomeTint,
        tgaView: state.tgaView,
        panels: state.panels
      })
  )

  // Status bar hints follow the active tool; the provider reads the latest state when asked.
  createEffect(
    () => snapshot().footerHints,
    hints =>
      hints?.register(() =>
        studioFooterHints({
          tool: untrack(studio.tool),
          hasSelection: !!untrack(studio.selection),
          canAnimate: untrack(studio.canAnimate)
        })
      )
  )
  createEffect(
    () => [studio.tool(), !!studio.selection(), studio.canAnimate()],
    () => untrack(snapshot).footerHints?.invalidate(),
    { defer: true }
  )

  onSettled(() => {
    const handle: EditorPaneHandle = {
      focusEditor: () => root.focus({ preventScroll: true }),
      flush: () => studio.commands.flush(),
      persistTransientState,
      undo: () => void studio.commands.undo(),
      redo: () => void studio.commands.redo(),
      canUndo: () => !!(untrack(set) ?? untrack(texture))?.history.canUndo,
      canRedo: () => !!(untrack(set) ?? untrack(texture))?.history.canRedo,
      selectAll: () => studio.commands.selectAll(),
      copySelection: () => void studio.commands.copy(),
      cutSelection: () => void studio.commands.cut(),
      pasteClipboard: () => void studio.commands.paste(),
      canCopySelection: () => true,
      canCutSelection: () => !!untrack(studio.selection),
      canPasteClipboard: () => studio.commands.canPaste(),
      panels: layout,
      capabilities: {
        texture: {
          setTool: (next: string) => studio.commands.setTool(next),
          selectAll: () => studio.commands.selectAll(),
          deselect: () => studio.commands.deselect(),
          invertSelection: () => studio.commands.invertSelection(),
          deleteSelection: () => studio.commands.deleteSelection(),
          toggleGrid: () => studio.commands.setView({ grid: !untrack(studio.view).grid }),
          toggleTilePreview: () =>
            studio.commands.setView({ tileMode: !untrack(studio.view).tileMode }),
          swapColors: () => studio.commands.swapColors(),
          setTgaView: (mode: TgaViewMode) => studio.commands.setTgaView(mode),
          flip: (axis: 'horizontal' | 'vertical') =>
            studio.commands.flip(axis === 'vertical' ? 'y' : 'x'),
          rotate: (turns: 1 | 3) => studio.commands.rotate(turns),
          copySelection: () => studio.commands.copy(),
          cutSelection: () => studio.commands.cut(),
          pasteClipboard: () => studio.commands.paste(),
          openAdjustmentDialog: (kind: TextureAdjustmentKind) => dialogs?.openAdjustment(kind),
          openResizeCanvasDialog: () => dialogs?.openResize()
        }
      } as EditorPaneHandle['capabilities']
    }
    return model.commands.connect(handle, layout)
  })

  function onKeyDown(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="combobox"]'))
      return
    if ((event.key === ' ' || event.key === 'Enter') && target?.closest('button, [role="button"]'))
      return
    const key = event.key.toLowerCase()
    const primary = event.metaKey || event.ctrlKey
    const handled = (() => {
      if (primary) {
        if (key === 'a') return (studio.commands.selectAll(), true)
        if (key === 'd') return (studio.commands.deselect(), true)
        if (key === 'i' && event.shiftKey) return (studio.commands.invertSelection(), true)
        if (key === '0') return (controls?.fit(), true)
        return false
      }
      if (event.altKey) return false
      if (key === ' ') return (setSpaceHeld(true), true)
      if (key === 'f') return (toggleFocus(), true)
      if (key === 'g' && event.shiftKey) return (studio.commands.setTool('gradient'), true)
      if (key === 'escape') {
        studio.commands.cancelGesture()
        studio.commands.deselect()
        return true
      }
      if (key === 'x') return (studio.commands.swapColors(), true)
      if (key === '[') return (studio.commands.adjustSize(-1), true)
      if (key === ']') return (studio.commands.adjustSize(1), true)
      if (key === ',') return (studio.commands.stepFrame(-1), true)
      if (key === '.') return (studio.commands.stepFrame(1), true)
      if (key === 'enter') return (studio.commands.play(!untrack(studio.playing)), true)
      if (key === 'delete' || key === 'backspace') return (studio.commands.deleteSelection(), true)
      if (key === '+' || key === '=') return (controls?.zoomBy(1), true)
      if (key === '-') return (controls?.zoomBy(-1), true)
      if (key === '1' && event.shiftKey) return (controls?.actualSize(), true)
      const tool = STUDIO_TOOL_KEYS[key]
      if (tool) return (studio.commands.setTool(tool), true)
      return false
    })()
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return (
    <div
      ref={element => {
        root = element
      }}
      tabindex={-1}
      aria-label="Texture Studio"
      class="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden outline-none"
      onKeyDown={onKeyDown}
      onKeyUp={event => {
        if (event.key === ' ') setSpaceHeld(false)
      }}
      onFocusOut={() => setSpaceHeld(false)}
    >
      <Show
        when={isOpen()}
        fallback={<LoadingState variant="fill" label="Loading texture" size="lg" />}
      >
        <Show when={isOpenedFilePath(path())}>
          <Alert
            tone="warning"
            title="Layer edits require a project."
            description="You can paint and save this image. Open it in a project to save layers."
          />
        </Show>
        <Show when={texture()?.rejectedLayers()}>
          {issue => (
            <Alert
              tone="warning"
              title={
                {
                  mismatch:
                    'The image changed outside Texture Studio and no longer matches its saved layers.',
                  invalid: 'The saved layer file is invalid.',
                  unreadable: 'Texture Studio could not read the saved layers.'
                }[issue().reason]
              }
              description={
                issue().failed
                  ? 'Could not move the layer file to Trash. Layer edits are still unavailable.'
                  : 'You can paint and save the image. To edit layers, move the saved layer file to Trash. You can restore it later.'
              }
              actions={
                <Button
                  size="sm"
                  icon="trash-2"
                  disabled={issue().moving}
                  onClick={() => void texture()?.trashRejectedLayers(issue())}
                >
                  Move layer file to Trash
                </Button>
              }
            />
          )}
        </Show>
        <EditorPanelHost
          layout={{ descriptors: layout.descriptors(), state: layout.state }}
          commands={layout}
          ariaLabel="Texture Studio panels"
          renderHeaderActions={panel =>
            panel.id === 'frames' ? (
              <FrameTransport studio={studio} openPath={openPath} />
            ) : undefined
          }
          renderPanel={panel => {
            if (panel.id === 'colors')
              return (
                <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
                  <StudioChannels studio={studio} map={mapName()} />
                  <ColorPanel studio={studio} />
                  <LayersPanel studio={studio} />
                </div>
              )
            if (panel.id === 'frames') return <FrameTimeline studio={studio} />
            if (panel.id === 'material')
              return (
                <StudioMaterial
                  orbit={materialOrbit()}
                  orbitRef={next => {
                    orbit = next
                  }}
                  set={set()}
                  material={material()}
                  fields={{
                    languageService: () => {
                      const { lspConnection, lspClient } = untrack(props_)
                      return lspConnection && lspClient
                        ? { connection: lspConnection, client: lspClient }
                        : null
                    },
                    updateLayer: (name, value) =>
                      untrack(set)?.updateTextureSetLayer(name, value) ?? Promise.resolve(false)
                  }}
                  setUp={() => {
                    // Maps match the whole file, so a flipbook strip gets strip-sized maps.
                    const image = untrack(texture)?.value.value?.imageData
                    if (image)
                      model.commands.emit('texture-setup', {
                        kind: 'texture-set',
                        width: image.width,
                        height: image.height
                      })
                  }}
                />
              )
            if (panel.id === 'biomeTint') return <StudioBiomeTint studio={studio} />
            return (
              <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
                <StudioCanvas
                  studio={studio}
                  spaceHeld={spaceHeld()}
                  controls={next => {
                    controls = next
                  }}
                />
                <Show when={studio.loading()}>
                  <div class="absolute inset-0 grid place-items-center bg-[var(--salp-surface)]/60">
                    <LoadingState label="Loading texture" size="lg" />
                  </div>
                </Show>
                <Show when={studio.error()}>
                  {message => (
                    <Alert
                      tone="danger"
                      title="Could not load texture"
                      description={message()}
                      class="absolute inset-x-3 top-3"
                    />
                  )}
                </Show>
              </div>
            )
          }}
        />
      </Show>
      <StudioDialogs
        studio={studio}
        api={api => {
          dialogs = api
        }}
      />
    </div>
  )
}

/**
 * The texture set as authored JSON. The project parser may hand back its
 * normalized projection (`layers`) instead; the form edits the JSON shape.
 */
function textureSetJson(
  parsed: unknown,
  document: TextureSetResource['textureSetDocument']['value']
): unknown {
  if (parsed && typeof parsed === 'object' && 'minecraft:texture_set' in parsed) return parsed
  if (!document) return parsed ?? null
  return {
    format_version: document.formatVersion ?? undefined,
    'minecraft:texture_set': Object.fromEntries(
      Object.entries(document.layers).map(([name, layer]) => [name, layer.value])
    )
  }
}
