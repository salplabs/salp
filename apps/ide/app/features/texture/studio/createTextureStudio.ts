import { createMemo, createSignal, untrack } from '@solidjs/signals'
import { extractPalette, flipbookIntervalMs } from '@salpland/editor-texture'
import {
  DEFAULT_TOOL_SETTINGS,
  getCel,
  packHex,
  packRgba,
  Selection,
  ToolSession,
  type PackedColor,
  type Sprite,
  type SpriteChange,
  type Gesture,
  type LayerProps,
  type SpriteEdit,
  type DisplayFilter,
  type ToolButton,
  type ToolHost,
  type ToolId,
  type ToolSettings
} from '@salpland/editor-texture/sprite'
import type { PixelRect, TgaViewMode } from '@salpland/editor-texture'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import type { FlipbookEntry } from '@salpland/editor-texture/flipbook-file'
import type { TextureResource, TextureSetResource } from '../textureEditorResource'
import { createStudioDocument } from './studioDocument'
import { createStudioBiomeTint } from './studioBiomeTint'
import { createStudioPalettes } from './studioPalettes'
import { createStudioUvOverlay } from './studioUvOverlay'
import { createStudioTgaView } from './studioTgaView'
import { createRecentColors } from './studioRecentColors'
import { createStudioImageCommands, type ResizeAnchorPoint } from './studioImageCommands'
import { textureSetMapPadding } from '../textureResourceValues'

type TextureStudioOptions = {
  /** The painted texture: the file itself, or a texture set's active map. */
  path(): string
  context(): ImageEditContext | null
  resource(): TextureResource | undefined
  /** The texture set the texture belongs to; its maps resize and undo together. */
  textureSet?(): TextureSetResource | null
  /** The colorable TGA layer this tab showed last. */
  tgaView?: TgaViewMode
  previewUpdated(objectUrl: string): void
}

/** Studio shortcuts, Aseprite-compatible where Aseprite has one. */
export const STUDIO_TOOL_KEYS: Readonly<Record<string, ToolId>> = {
  b: 'pencil',
  e: 'eraser',
  g: 'bucket',
  i: 'pick',
  l: 'line',
  u: 'rectangle',
  o: 'ellipse',
  m: 'marquee',
  q: 'lasso',
  w: 'wand',
  v: 'move'
}

/** Old Texture Studio tool names, still used by IDE commands and agents. */
const LEGACY_TOOLS: Readonly<Record<string, ToolId>> = {
  brush: 'pencil',
  bucket: 'bucket',
  pipette: 'pick',
  eraser: 'eraser',
  select: 'marquee',
  wand: 'wand',
  line: 'line',
  rectangle: 'rectangle',
  ellipse: 'ellipse'
}

/** Tools whose strokes paint with the pressed button's color, so it becomes a recent color. */
const COLOR_TOOLS: ReadonlySet<ToolId> = new Set([
  'pencil',
  'bucket',
  'line',
  'rectangle',
  'ellipse',
  'gradient'
])

/** Ramps of earth, foliage, stone, water, ore and skin tones for blank textures. */
const STARTER_PALETTE = [
  '#14100e',
  '#2b211c',
  '#4a3628',
  '#6e4f35',
  '#94704a',
  '#bf9a66',
  '#1c2a14',
  '#2f4a1f',
  '#46702b',
  '#62963a',
  '#86bd4f',
  '#b5de7a',
  '#18181c',
  '#2e2e35',
  '#4a4a55',
  '#6b6b78',
  '#9393a0',
  '#c4c4cc',
  '#0f1b33',
  '#1d3561',
  '#2c5797',
  '#3f80c9',
  '#6cb0e8',
  '#b4e0fa',
  '#2b0f4a',
  '#4e1d86',
  '#7b3fd1',
  '#a874f0',
  '#d3b5ff',
  '#f3e6ff',
  '#3d1410',
  '#7a241a',
  '#b83a26',
  '#e0633a',
  '#f29a5c',
  '#fbd09a',
  '#5c3d00',
  '#9a6c00',
  '#d9a400',
  '#f5d33d',
  '#fff08f',
  '#ffffff'
]

type StudioView = {
  grid: boolean
  tileMode: boolean
  onion: boolean
}

/** What the renderer must redraw, published after every change. */
type StudioRedraw = { dirty: PixelRect | null | undefined }

/**
 * Composition root of the redesigned Texture Studio: the document (load,
 * history, resource commits), the tool session, colors and palette, layers
 * and frames, and playback. Presentation reads its signals and calls its
 * commands; it never touches the document directly.
 */
export function createTextureStudio(options: TextureStudioOptions) {
  const tgaView = createStudioTgaView({
    path: options.path,
    inTextureSet: () => !!options.textureSet?.(),
    initial: options.tgaView
  })
  const [tool, setToolSignal] = createSignal<ToolId>('pencil')
  const [settings, setSettings] = createSignal<ToolSettings>({ ...DEFAULT_TOOL_SETTINGS })
  // A restored layer starts the paint colors on it, as switching to it would.
  const [primary, setPrimary] = createSignal<PackedColor>(tgaView.fit(packRgba(0, 0, 0)))
  const [secondary, setSecondary] = createSignal<PackedColor>(tgaView.fit(packRgba(255, 255, 255)))
  const [textureColors, setTextureColors] = createSignal<readonly PackedColor[]>([])
  const [layerId, setLayerId] = createSignal('l1')
  const [frameId, setFrameId] = createSignal('f1')
  const [selection, setSelection] = createSignal<Selection | null>(null, { equals: false })
  const [view, setView] = createSignal<StudioView>({ grid: true, tileMode: false, onion: false })
  const [playing, setPlaying] = createSignal(false)
  const [sprite, setSprite] = createSignal<Sprite | null>(null, { equals: false })
  const [redraw, setRedrawSignal] = createSignal<StudioRedraw>(
    { dirty: undefined },
    { equals: false }
  )
  /**
   * What the renderer has not drawn yet. Requests in one batch merge, so an
   * overlay-only redraw (a selection change) cannot hide pixels changed just
   * before it, as a cancelled stroke followed by a deselect would.
   */
  let pendingDirty: PixelRect | null | undefined = undefined
  function setRedraw(next: StudioRedraw) {
    pendingDirty = mergeDirty(pendingDirty, next.dirty)
    setRedrawSignal({ dirty: pendingDirty })
  }
  /** A color filter preview is open, for the dialog to close when something else ends it. */
  const [filtering, setFiltering] = createSignal(false)
  let playTimer: ReturnType<typeof setTimeout> | undefined

  const palettes = createStudioPalettes({
    store: () => options.context()?.paletteStore ?? null,
    textureColors,
    setTextureColors
  })
  const palette = palettes.colors
  const recent = createRecentColors()

  const biome = createStudioBiomeTint({
    path: options.path,
    context: options.context,
    changed: () => setRedraw({ dirty: undefined })
  })
  const uv = createStudioUvOverlay({
    path: options.path,
    context: options.context,
    size: createMemo(
      () => {
        const current = sprite()
        return current && { width: current.width, height: current.height }
      },
      {
        equals: (before, next) => before?.width === next?.width && before?.height === next?.height
      }
    )
  })
  /** The biome tint, then the TGA layer: both change how pixels look, never the pixels. */
  const displayFilter = createMemo<DisplayFilter | null>(() => {
    const tint = biome.filter()
    const layer = tgaView.filter()
    if (!tint || !layer) return tint ?? layer
    return (pixels, rect) => {
      tint(pixels, rect)
      layer(pixels, rect)
    }
  })
  /** Set a paint color, kept on the TGA layer being shown. */
  function setColor(button: ToolButton, color: PackedColor) {
    const fitted = tgaView.fit(color)
    if (button === 'primary') setPrimary(fitted)
    else setSecondary(fitted)
  }

  const studioDocument = createStudioDocument({
    path: options.path,
    context: options.context,
    resource: options.resource,
    previewUpdated: options.previewUpdated,
    replaced: next => {
      const image = next.cels.values().next().value?.image
      const colors = image
        ? extractPalette(
            { data: image.toRgba(), width: image.width, height: image.height } as ImageData,
            64,
            65_536
          )
        : []
      // A new or near-empty texture starts from a general-purpose ramp palette.
      setTextureColors(
        (colors.length > 1 ? colors : STARTER_PALETTE).flatMap(hex => packHex(hex) ?? [])
      )
      setLayerId(next.layers.at(-1)!.id)
      setFrameId(next.frames[0]!.id)
      setSelection(null)
      publish(next, undefined)
    },
    changed: change => {
      // A history step can move pixels a selection was shaped to (a flip, a rotate).
      setSelection(null)
      afterChange(change)
    },
    settle: () => settle()
  })

  function publish(next: Sprite, dirty: PixelRect | null | undefined, live = false) {
    // Keep the active layer and frame valid after structural changes.
    if (!next.layers.some(layer => layer.id === untrack(layerId)))
      setLayerId(next.layers.at(-1)!.id)
    if (!next.frames.some(frame => frame.id === untrack(frameId))) setFrameId(next.frames[0]!.id)
    // A selection is sized to the canvas; rotating, resizing or undoing either leaves it stale.
    const selected = untrack(selection)
    if (selected && (selected.width !== next.width || selected.height !== next.height))
      setSelection(null)
    // A gesture in progress only redraws its pixels; views of the sprite (layer and
    // frame thumbnails) recomposite once it commits, not on every pointer move.
    if (!live || next !== untrack(sprite)) setSprite(next)
    setRedraw({ dirty })
  }

  function afterChange(change: SpriteChange) {
    publish(change.sprite, change.structure ? undefined : unionOf(change))
  }

  const host: ToolHost = {
    get document() {
      return untrack(studioDocument.document)!
    },
    layerId: () => untrack(layerId),
    frameId: () => untrack(frameId),
    settings: () => untrack(settings),
    color: button => tgaView.fit(untrack(button === 'primary' ? primary : secondary)),
    palette: () => untrack(palette),
    selection: () => untrack(selection),
    setSelection: next => {
      setSelection(next)
      setRedraw({ dirty: null })
    },
    picked: (color, button) => setColor(button, color),
    // Blending a stroke over opaque pixels would move it off the colorable mask.
    painted: (blended, color) => tgaView.paint(blended, color)
  }
  const tools = new ToolSession(host)
  /** The document's sprite right now; the `sprite` signal publishes after settling. */
  const live = () => untrack(studioDocument.document)?.sprite ?? null

  const image = createStudioImageCommands({
    document: () => untrack(studioDocument.document),
    layerId: () => untrack(layerId),
    frameId: () => untrack(frameId),
    selection: () => untrack(selection),
    setSelection: next => host.setSelection(next),
    committed: change => {
      if (!change) return
      afterChange(change)
      studioDocument.commit(change)
    },
    preview: dirty => {
      const current = live()
      if (current) publish(current, dirty)
    }
  })

  /**
   * Whether a gesture can start now. The color filter dialog is not modal and
   * keeps its gesture open while it previews; the document allows one at a time.
   * A texture-set resize being written must not be painted over either.
   */
  function idle(): boolean {
    // A slider skips its commit when it ends where it started (or on Escape), so
    // a preview still open when something else starts changed nothing: end it.
    cancelLayerPreview()
    return (
      !image.adjusting && !tools.active && !studioDocument.resizing() && !studioDocument.restoring()
    )
  }

  /**
   * A layer setting being dragged (opacity): the canvas shows each value live
   * inside one gesture, which records one undo step on release.
   */
  let layerPreview: { gesture: Gesture; layerId: string; before: Sprite } | null = null

  function previewLayer(layerId: string, props: LayerProps) {
    const document = untrack(studioDocument.document)
    if (!document) return
    if (!layerPreview) {
      if (!idle()) return
      const before = document.sprite
      const name = before.layers.find(layer => layer.id === layerId)?.name ?? ''
      layerPreview = { gesture: document.begin(`Layer ${name}`), layerId, before }
    }
    if (layerPreview.layerId !== layerId) return
    if (layerPreview.gesture.apply({ kind: 'updateLayer', layerId, props }))
      publish(document.sprite, undefined)
  }

  /** End a layer preview with `props`, or apply them as one step when nothing previewed. */
  function commitLayer(layerId: string, props: LayerProps, label: string) {
    const preview = layerPreview
    if (!preview || preview.layerId !== layerId)
      return edit({ kind: 'updateLayer', layerId, props }, label)
    layerPreview = null
    const { gesture, before } = preview
    gesture.apply({ kind: 'updateLayer', layerId, props })
    const original = before.layers.find(layer => layer.id === layerId)
    const current = gesture.sprite.layers.find(layer => layer.id === layerId)
    // Dragged back to where it started: no step to record.
    const unchanged =
      !!original &&
      !!current &&
      (Object.keys(props) as (keyof LayerProps)[]).every(key => original[key] === current[key])
    if (unchanged) {
      gesture.cancel()
      publish(untrack(studioDocument.document)!.sprite, undefined)
      return false
    }
    const change = gesture.commit()
    if (!change) return false
    afterChange(change)
    studioDocument.commit(change)
    return true
  }

  function cancelLayerPreview() {
    const preview = layerPreview
    if (!preview) return
    layerPreview = null
    preview.gesture.cancel()
    const current = live()
    if (current) publish(current, undefined)
  }

  /** Run a structural edit as one undo step and save it. */
  function edit(change: SpriteEdit, label: string = change.kind): boolean {
    const document = untrack(studioDocument.document)
    if (!document || !idle()) return false
    const result = document.apply(change, label)
    if (!result) return false
    afterChange(result)
    studioDocument.commit(result)
    return true
  }

  /** Clear or fill the selected pixels of the active cel. */
  function paintSelection(color: PackedColor, label: string) {
    const document = untrack(studioDocument.document)
    const selected = untrack(selection)
    if (!document || !selected || !idle()) return
    const gesture = document.begin(label)
    const pixels = gesture.pixels(untrack(layerId), untrack(frameId))
    if (!pixels) return gesture.cancel()
    const { bounds } = selected
    for (let y = bounds.y; y < bounds.y + bounds.height; y++)
      for (let x = bounds.x; x < bounds.x + bounds.width; x++)
        if (selected.contains(x, y)) pixels.set(x, y, color)
    const change = gesture.commit()
    if (change) {
      afterChange(change)
      studioDocument.commit(change)
    }
  }

  function flip(axis: 'x' | 'y') {
    const document = untrack(studioDocument.document)
    if (!document || !idle()) return
    const current = document.sprite
    const selected = untrack(selection)
    const label = axis === 'x' ? 'Flip horizontally' : 'Flip vertically'
    if (selected)
      return transformSelection(label, selected, (x, y, area) => ({
        x: area.x + (axis === 'x' ? area.width - 1 - x : x),
        y: area.y + (axis === 'y' ? area.height - 1 - y : y)
      }))
    const area = { x: 0, y: 0, width: current.width, height: current.height }
    const gesture = document.begin(label)
    const pixels = gesture.pixels(untrack(layerId), untrack(frameId))
    if (!pixels) return gesture.cancel()
    const source = getCel(document.sprite, untrack(layerId), untrack(frameId))!.image.readPixels(
      area
    )
    const flipped = new Uint32Array(source.length)
    for (let y = 0; y < area.height; y++)
      for (let x = 0; x < area.width; x++) {
        const tx = axis === 'x' ? area.width - 1 - x : x
        const ty = axis === 'y' ? area.height - 1 - y : y
        flipped[ty * area.width + tx] = source[y * area.width + x]!
      }
    pixels.writePixels(area, flipped)
    const change = gesture.commit()
    if (change) {
      afterChange(change)
      studioDocument.commit(change)
    }
  }

  /** Rotate the selected pixels around their centre, or the whole sprite without a selection. */
  function rotate(turns: 1 | 2 | 3) {
    const selected = untrack(selection)
    if (!selected) return edit({ kind: 'rotate', turns }, 'Rotate')
    if (!untrack(studioDocument.document) || !idle()) return false
    const { bounds } = selected
    // A quarter turn swaps the box's sides; keep it centred on the same spot.
    const swap = turns % 2 === 1
    const left = bounds.x + (swap ? Math.floor((bounds.width - bounds.height) / 2) : 0)
    const top = bounds.y + (swap ? Math.floor((bounds.height - bounds.width) / 2) : 0)
    transformSelection('Rotate', selected, (x, y, area) =>
      turns === 1
        ? { x: left + area.height - 1 - y, y: top + x }
        : turns === 2
          ? { x: left + area.width - 1 - x, y: top + area.height - 1 - y }
          : { x: left + y, y: top + area.width - 1 - x }
    )
    return true
  }

  /**
   * Move only the selected pixels of the active cel to where `map` puts them
   * (relative to the selection's bounds), and move the selection with them.
   * Unselected pixels stay; pixels landing outside the canvas drop out.
   */
  function transformSelection(
    label: string,
    selected: Selection,
    map: (x: number, y: number, area: PixelRect) => { x: number; y: number }
  ) {
    const document = untrack(studioDocument.document)
    if (!document) return
    const { width, height } = document.sprite
    const area = selected.bounds
    const gesture = document.begin(label)
    const pixels = gesture.pixels(untrack(layerId), untrack(frameId))
    if (!pixels) return gesture.cancel()
    const source = getCel(document.sprite, untrack(layerId), untrack(frameId))!.image.readPixels(
      area
    )
    const mask = new Uint8Array(width * height)
    for (let y = 0; y < area.height; y++)
      for (let x = 0; x < area.width; x++)
        if (selected.contains(area.x + x, area.y + y)) pixels.set(area.x + x, area.y + y, 0)
    for (let y = 0; y < area.height; y++)
      for (let x = 0; x < area.width; x++) {
        if (!selected.contains(area.x + x, area.y + y)) continue
        const target = map(x, y, area)
        if (target.x < 0 || target.y < 0 || target.x >= width || target.y >= height) continue
        pixels.set(target.x, target.y, source[y * area.width + x]!)
        mask[target.y * width + target.x] = 1
      }
    const change = gesture.commit()
    host.setSelection(Selection.fromMask(width, height, mask))
    if (change) {
      afterChange(change)
      studioDocument.commit(change)
    }
  }

  /** Record a finished tool gesture and write it to the file. */
  function commit(change: SpriteChange | null): boolean {
    // A selection tool's release changes no pixels but its outline still redraws.
    const dirty = tools.takeDirty()
    if (!change) {
      const current = live()
      if (dirty && current) publish(current, dirty, true)
      return false
    }
    afterChange(change)
    studioDocument.commit(change)
    return true
  }

  /** Commit a pointer gesture the tool session finished, pressed with `button`. */
  function committed(change: SpriteChange | null, button?: ToolButton) {
    if (!commit(change)) return
    if (button && COLOR_TOOLS.has(untrack(tool)))
      recent.remember(untrack(button === 'primary' ? primary : secondary))
  }

  /** End any open gesture: a drag in progress or a color filter preview. */
  function settle() {
    tools.cancel()
    const dirty = tools.takeDirty()
    const current = live()
    if (dirty && current) publish(current, dirty, true)
    cancelLayerPreview()
    if (image.adjusting) {
      image.cancelAdjust()
      setFiltering(false)
    }
  }

  function stepFrame(delta: number) {
    const current = live()
    if (!current) return
    const index = current.frames.findIndex(frame => frame.id === untrack(frameId))
    const count = current.frames.length
    setFrameId(current.frames[(index + delta + count) % count]!.id)
    setRedraw({ dirty: undefined })
  }

  function play(next: boolean) {
    clearTimeout(playTimer)
    setPlaying(next)
    if (!next) return
    const tick = () => {
      stepFrame(1)
      playTimer = setTimeout(
        tick,
        flipbookIntervalMs(untrack(studioDocument.flipbook)?.entry.ticks_per_frame)
      )
    }
    playTimer = setTimeout(
      tick,
      flipbookIntervalMs(untrack(studioDocument.flipbook)?.entry.ticks_per_frame)
    )
  }

  const layers = createMemo(() => [...(sprite()?.layers ?? [])].reverse())
  const frames = createMemo(() => sprite()?.frames ?? [])
  const activeLayer = createMemo(
    () => sprite()?.layers.find(layer => layer.id === layerId()) ?? null
  )
  /**
   * Frames are saved as a vertical strip, which only square block textures
   * animate in game (as flipbooks). Anything else keeps one frame.
   */
  const canAnimate = createMemo(() => {
    const current = sprite()
    if (!current) return false
    if (current.frames.length > 1) return true
    const resolved = studioDocument.flipbook()
    if (resolved && !resolved.heuristic) return true
    return current.width === current.height && /(^|\/)textures\/blocks\//.test(options.path())
  })
  /**
   * A texture set's maps resize together as single images. An animated map
   * resizes per frame, which would leave it a different size from the others.
   */
  const canResizeCanvas = createMemo(() => !options.textureSet?.() || frames().length <= 1)
  const onionFrames = createMemo(() => {
    const all = frames()
    if (!view().onion || all.length < 2 || playing()) return { before: null, after: null }
    const index = all.findIndex(frame => frame.id === frameId())
    return { before: all[index - 1]?.id ?? null, after: all[index + 1]?.id ?? null }
  })

  return {
    tool,
    settings,
    primary,
    secondary,
    palette,
    palettes,
    recentColors: recent.colors,
    layerId,
    frameId,
    selection,
    view,
    playing,
    sprite,
    redraw,
    /** Take what must be redrawn since the last take; the renderer calls it as it draws. */
    takeRedraw(): PixelRect | null | undefined {
      const dirty = pendingDirty
      pendingDirty = null
      return dirty
    },
    layers,
    frames,
    activeLayer,
    onionFrames,
    canAnimate,
    canResizeCanvas,
    /** A texture-set resize is being written. */
    resizing: studioDocument.busy,
    tools,
    biome,
    uv,
    tgaView,
    displayFilter,
    loading: studioDocument.loading,
    error: studioDocument.error,
    flipbook: studioDocument.flipbook,
    document: studioDocument.document,
    commands: {
      setTool(next: ToolId | string) {
        const resolved = (LEGACY_TOOLS[next] ?? next) as ToolId
        // A shortcut pressed mid-drag keeps what the drag drew, as a release would.
        const button = tools.button
        if (button) committed(tools.up(), button)
        setToolSignal(resolved)
      },
      /** Discard the press in progress (Escape) and redraw what it had painted. */
      cancelGesture() {
        tools.cancel()
        const dirty = tools.takeDirty()
        const current = live()
        if (dirty && current) publish(current, dirty, true)
      },
      setting<K extends keyof ToolSettings>(key: K, value: ToolSettings[K]) {
        setSettings(current => ({ ...current, [key]: value }))
      },
      /** Grow or shrink the brush; reads the latest size even between settles. */
      adjustSize(delta: number) {
        setSettings(current => ({
          ...current,
          size: Math.max(1, Math.min(64, current.size + delta))
        }))
      },
      setColor,
      /** Show one layer of a colorable TGA; paint colors move onto that layer. */
      setTgaView(mode: TgaViewMode) {
        const shown = tgaView.setMode(mode)
        setPrimary(tgaView.fit(untrack(primary), shown))
        setSecondary(tgaView.fit(untrack(secondary), shown))
      },
      swapColors() {
        const first = untrack(primary)
        setPrimary(untrack(secondary))
        setSecondary(first)
      },
      addSwatch: palettes.add,
      removeSwatch: palettes.remove,
      moveSwatch: palettes.move,
      updateSwatch: palettes.update,
      setView(patch: Partial<StudioView>) {
        setView(current => ({ ...current, ...patch }))
        setRedraw({ dirty: null })
      },
      selectLayer(id: string) {
        setLayerId(id)
      },
      selectFrame(id: string) {
        play(false)
        setFrameId(id)
        setRedraw({ dirty: undefined })
      },
      stepFrame,
      play,
      edit,
      previewLayer,
      commitLayer,
      addLayer() {
        const current = live()
        if (!current) return
        const index = current.layers.findIndex(layer => layer.id === untrack(layerId)) + 1
        // Signals publish after settling; the document holds the new sprite now.
        if (edit({ kind: 'addLayer', index }, 'New layer'))
          setLayerId(untrack(studioDocument.document)!.sprite.layers[index]!.id)
      },
      addFrame(mode: 'empty' | 'copy' | 'linked') {
        const current = live()
        if (!current) return
        const index = current.frames.findIndex(frame => frame.id === untrack(frameId)) + 1
        const done = edit(
          mode === 'empty'
            ? { kind: 'addFrame', index }
            : { kind: 'addFrame', index, copyFrom: untrack(frameId), linked: mode === 'linked' },
          'New frame'
        )
        if (done) {
          setFrameId(untrack(studioDocument.document)!.sprite.frames[index]!.id)
          setRedraw({ dirty: undefined })
        }
      },
      committed,
      /** Show live pixels of a gesture in progress. */
      live() {
        const dirty = tools.takeDirty()
        const current = untrack(studioDocument.document)
        if (dirty && current) publish(current.sprite, dirty, true)
      },
      selectAll() {
        const current = live()
        if (current) host.setSelection(Selection.all(current.width, current.height))
      },
      deselect: () => host.setSelection(null),
      invertSelection() {
        const current = untrack(selection)
        const all = live()
        if (all)
          host.setSelection(current ? current.invert() : Selection.all(all.width, all.height))
      },
      deleteSelection: () => paintSelection(0, 'Delete'),
      // Fitted like a stroke, so a fill lands on the shown TGA layer.
      fillSelection: () => paintSelection(host.color('primary'), 'Fill selection'),
      flip,
      rotate,
      resizeCanvas(width: number, height: number, anchor: ResizeAnchorPoint) {
        host.setSelection(null)
        // Texture-set maps must keep one size, so they resize together.
        const set = options.textureSet?.()
        if (set) {
          if (!canResizeCanvas() || !idle()) return
          // The document resizes its own layers; the set publishes its pixels with the other maps.
          const padding = textureSetMapPadding(set.activeLayer.value ?? '')
          return void studioDocument.resizeAlongside(
            width,
            height,
            anchor,
            padding,
            async resized => {
              const written = await set.resizeAllLayers(width, height, anchor, resized)
              if (!written) {
                for (const name of set.layerNames.value) {
                  const error = set.errorForLayer(name)
                  if (error) throw new Error(error)
                }
              }
              return written
            }
          )
        }
        return edit({ kind: 'resizeCanvas', width, height, anchor }, 'Resize canvas')
      },
      editFlipbook: (patch: Partial<FlipbookEntry>) => studioDocument.editFlipbook(patch),
      registerFlipbook: () => studioDocument.registerFlipbook(),
      copy: image.copy,
      cut: () => {
        if (idle()) image.cut()
      },
      paste() {
        if (!idle() || !image.paste()) return
        tools.cancel()
        setToolSignal('move')
      },
      canPaste: image.canPaste,
      beginAdjust: () => {
        // Ends a drag and redraws what it had painted.
        settle()
        const started = image.beginAdjust()
        setFiltering(started)
        return started
      },
      /** A color filter is previewing or a resize is being written; canvas presses wait. */
      adjusting: () => {
        cancelLayerPreview()
        return image.adjusting || studioDocument.resizing() || studioDocument.restoring()
      },
      previewAdjust: image.previewAdjust,
      applyAdjust: () => {
        image.applyAdjust()
        setFiltering(false)
      },
      cancelAdjust: () => {
        image.cancelAdjust()
        setFiltering(false)
      },
      undo: () => {
        // A resize being written has not reached history yet.
        if (studioDocument.resizing()) return
        // History cannot step while a gesture is open; end it first.
        settle()
        const set = options.textureSet?.()
        return set ? set.undo() : studioDocument.undo()
      },
      redo: () => {
        if (studioDocument.resizing()) return
        settle()
        const set = options.textureSet?.()
        return set ? set.redo() : studioDocument.redo()
      },
      flush: studioDocument.flush
    },
    /** Whether a color filter preview is open; undo, redo and outside changes end it. */
    filtering,
    dispose() {
      clearTimeout(playTimer)
      // A retained document must not keep an open gesture, or the next mount cannot begin one.
      settle()
      recent.dispose()
      uv.dispose()
      void palettes.flush()
      studioDocument.dispose()
    }
  }
}

export type TextureStudio = ReturnType<typeof createTextureStudio>

/** `undefined` redraws everything, `null` only overlays, a rect those pixels. */
function mergeDirty(
  left: PixelRect | null | undefined,
  right: PixelRect | null | undefined
): PixelRect | null | undefined {
  if (left === undefined || right === undefined) return undefined
  if (!left) return right
  if (!right) return left
  return unionRect(left, right)
}

function unionRect(left: PixelRect, right: PixelRect): PixelRect {
  const x = Math.min(left.x, right.x)
  const y = Math.min(left.y, right.y)
  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y
  }
}

function unionOf(change: SpriteChange): PixelRect | null {
  let rect: PixelRect | null = null
  for (const { bounds } of change.pixels) rect = rect ? unionRect(rect, bounds) : { ...bounds }
  return rect
}
