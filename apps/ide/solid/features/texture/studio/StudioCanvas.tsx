import { frameLoop } from '@salplabs/pyrosome/orbit'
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
import {
  Icon,
  Menu,
  SegmentedControl,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportSlot,
  ViewportToolRail,
  ViewShown
} from '@salplabs/ui'
import {
  DARK_RENDER_THEME,
  LIGHT_RENDER_THEME,
  packedToHex,
  SpriteRenderer,
  type Camera,
  type ToolButton,
  type ToolId,
  type ToolPointer
} from '@salplabs/editor-texture/sprite'
import { isTgaViewMode, TGA_VIEW_MODES } from '@salplabs/editor-texture'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'
import { MissingAssetsNotice } from '../../../vanillaPacks/MissingAssetsNotice'
import { StudioToolOptions } from './StudioToolOptions'

export const STUDIO_TOOLS = [
  { id: 'pencil', label: 'Pencil', icon: 'pencil', shortcut: 'b' },
  { id: 'eraser', label: 'Eraser', icon: 'eraser', shortcut: 'e' },
  { id: 'bucket', label: 'Fill', icon: 'paint-bucket', shortcut: 'g' },
  { id: 'pick', label: 'Pick color', icon: 'pipette', shortcut: 'i' },
  { id: 'line', label: 'Line', icon: 'slash', shortcut: 'l' },
  { id: 'rectangle', label: 'Rectangle', icon: 'square', shortcut: 'u' },
  { id: 'ellipse', label: 'Ellipse', icon: 'circle', shortcut: 'o' },
  { id: 'gradient', label: 'Gradient', icon: 'blend', shortcut: 'Shift+G' },
  { id: 'marquee', label: 'Select', icon: 'square-dashed', shortcut: 'm' },
  { id: 'lasso', label: 'Lasso', icon: 'lasso', shortcut: 'q' },
  { id: 'wand', label: 'Magic wand', icon: 'wand-sparkles', shortcut: 'w' },
  { id: 'move', label: 'Move', icon: 'move', shortcut: 'v' }
] as const satisfies readonly { id: ToolId; label: string; icon: string; shortcut: string }[]

export type CanvasControls = {
  zoomBy(direction: number): void
  fit(): void
  actualSize(): void
}

type Hover = { x: number; y: number; color: number | null }

/** The studio's canvas: camera pan and zoom, tool input, overlays and readouts. */
export function StudioCanvas(props: {
  studio: TextureStudio
  spaceHeld: boolean
  controls(controls: CanvasControls): void
}) {
  const studio = untrack(() => props.studio)
  const damage = studio.views.open()
  onCleanup(damage.dispose)
  let pixelsPending = false
  let previewPending = true
  let host!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let preview!: HTMLCanvasElement
  let renderer: SpriteRenderer | null = null
  const [camera, setCamera] = createSignal<Camera>({ x: 0, y: 0, zoom: 1 })
  const [hover, setHover] = createSignal<Hover | null>(null)
  const [panning, setPanning] = createSignal(false)
  let fitted = false
  let pan: { x: number; y: number; camera: Camera } | null = null
  let pointerId: number | null = null
  /** The button of the press in progress, so its color becomes a recent color. */
  let pressed: ToolButton = 'primary'

  const dark = () =>
    typeof document !== 'undefined' &&
    getComputedStyle(document.documentElement).colorScheme.includes('dark')

  const frames = frameLoop(() => {
    paint()
    return false
  })
  const draw = frames.request

  /** Draw now; `draw` batches to the next frame. A camera just set is passed, as its signal reads stale until settled. */
  function paint(view: Camera = untrack(camera)) {
    if (!renderer) return
    if (pixelsPending) {
      pixelsPending = false
      const sprite = untrack(studio.sprite)
      const id = untrack(studio.frameId)
      const dirty = damage.take(id)
      if (sprite) renderer.setFrame(sprite, id, dirty, untrack(studio.onionFrames))
      if (dirty !== null) previewPending = true
    }
    renderer.camera = view
    renderer.theme = dark() ? DARK_RENDER_THEME : LIGHT_RENDER_THEME
    const point = untrack(hover)
    const tool = untrack(studio.tool)
    const paints = point && !pan && !studio.tools.active && brushTool(tool)
    renderer.draw({
      grid: untrack(studio.view).grid,
      uv: untrack(studio.uv.regions),
      tileMode: untrack(studio.view).tileMode,
      selection: untrack(studio.selection),
      marquee: studio.tools.marqueePreview,
      lasso: studio.tools.lassoPreview,
      gradient: studio.tools.gradientPreview,
      brush: paints
        ? {
            points: studio.tools.footprint(point),
            color: untrack(studio.primary),
            erase: tool === 'eraser'
          }
        : null,
      mirrorX: untrack(studio.settings).mirrorX,
      mirrorY: untrack(studio.settings).mirrorY
    })
    if (previewPending) {
      previewPending = false
      drawPreview()
    }
  }

  /** The preview has its size from the start, before its first drawing. */
  const previewSize = createMemo(
    () => {
      const { width, height } = studio.sprite() ?? { width: 1, height: 1 }
      const scale = Math.max(1, Math.min(4, Math.floor(96 / Math.max(width, height))))
      return {
        width: Math.max(1, Math.round(width * Math.min(scale, 96 / width))),
        height: Math.max(1, Math.round(height * Math.min(scale, 96 / height)))
      }
    },
    { equals: (before, next) => before.width === next.width && before.height === next.height }
  )

  function drawPreview() {
    const source = renderer?.frameCanvas
    if (!source) return
    const { width, height } = untrack(previewSize)
    const context = preview.getContext('2d')
    if (!context) return
    context.imageSmoothingEnabled = false
    context.clearRect(0, 0, width, height)
    context.drawImage(source, 0, 0, width, height)
  }

  function setView(next: Camera) {
    setCamera(next)
    draw()
  }

  function fit() {
    if (renderer) setView(renderer.fit())
  }

  props.controls({
    zoomBy: direction => controlsZoom(direction),
    fit,
    actualSize() {
      if (renderer) setView(renderer.centered(1))
    }
  })

  onSettled(() => {
    try {
      renderer = new SpriteRenderer(canvas)
    } catch {
      renderer = null
      return
    }
    /** The last size the canvas was shown at; a hidden pane reports 0×0. */
    let shown = { width: 0, height: 0 }
    const observer = new ResizeObserver(() => {
      if (!renderer) return
      const rect = host.getBoundingClientRect()
      const before = shown
      if (rect.width > 0 && rect.height > 0) shown = { width: rect.width, height: rect.height }
      let view = untrack(camera)
      // Resizing clears the canvas, so it is drawn again before this frame paints.
      if (!renderer.resize(rect.width, rect.height, window.devicePixelRatio || 1)) return
      if (!fitted && untrack(studio.sprite) && rect.width > 0) {
        fitted = true
        renderer.camera = view
        view = renderer.fit()
        setCamera(view)
      } else if (fitted && before.width > 0 && rect.width > 0 && rect.height > 0) {
        // Panels opening or closing keep the texture where it was in the view's centre.
        const current = view
        const ratio = window.devicePixelRatio || 1
        const shift = (delta: number) => Math.round((delta / 2) * ratio) / ratio
        view = {
          ...current,
          x: current.x + shift(rect.width - before.width),
          y: current.y + shift(rect.height - before.height)
        }
        setCamera(view)
      }
      frames.rest()
      paint(view)
    })
    observer.observe(host)
    renderer.setDisplayFilter(untrack(studio.displayFilter))
    // The sprite may have loaded before the renderer existed.
    const current = untrack(studio.sprite)
    if (current) {
      // A full draw covers whatever was waiting.
      damage.take(untrack(studio.frameId))
      renderer.setFrame(current, untrack(studio.frameId), undefined, untrack(studio.onionFrames))
      draw()
    }
    return () => {
      observer.disconnect()
      renderer = null
    }
  })

  // Pixels: recomposite the dirty region, or everything after structural changes.
  createEffect(
    () => ({
      sprite: studio.sprite(),
      frameId: studio.frameId(),
      redraw: studio.redraw(),
      onion: studio.onionFrames()
    }),
    ({ sprite, frameId, onion }) => {
      if (!sprite || !renderer) return
      pixelsPending = true
      if (!fitted) {
        renderer.setFrame(sprite, frameId, damage.take(frameId), onion)
        pixelsPending = false
        previewPending = true
      }
      if (!fitted && renderer.viewport.width) {
        fitted = true
        renderer.camera = untrack(camera)
        setCamera(renderer.fit())
      }
      draw()
    }
  )
  // A biome tint or TGA layer view changes how pixels look, never the pixels.
  createEffect(studio.displayFilter, filter => {
    if (!renderer) return
    renderer.setDisplayFilter(filter)
    previewPending = true
    draw()
  })
  createEffect(
    () => [
      studio.uv.regions(),
      studio.view(),
      studio.selection(),
      studio.settings(),
      studio.tool(),
      studio.primary()
    ],
    () => draw()
  )

  // Marching ants walk while a selection shows.
  const isShown = useContext(ViewShown)
  createEffect(
    () => isShown() && studio.selection(),
    selection => {
      if (!selection) return
      const timer = setInterval(() => {
        if (!renderer) return
        renderer.antsPhase = (renderer.antsPhase + 1) % 8
        draw()
      }, 90)
      return () => clearInterval(timer)
    }
  )
  onCleanup(frames.dispose)
  // Switching windows mid-press never delivers the release.
  const onBlur = () => {
    pan = null
    setPanning(false)
    finishPress()
  }
  window.addEventListener('blur', onBlur)
  onCleanup(() => window.removeEventListener('blur', onBlur))

  function local(
    event: PointerEvent | WheelEvent | MouseEvent,
    rect = canvas.getBoundingClientRect()
  ) {
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function toolPointer(event: PointerEvent, rect?: DOMRect): ToolPointer {
    const point = local(event, rect)
    const texel = renderer!.toTexel(point.x, point.y)
    const button: ToolButton =
      event.button === 2 || (event.buttons & 2) !== 0 ? 'secondary' : 'primary'
    return { x: texel.x, y: texel.y, button, shift: event.shiftKey, alt: event.altKey }
  }

  function updateHover(event: PointerEvent) {
    if (!renderer) return
    const point = local(event)
    const texel = renderer.toTexel(point.x, point.y)
    const x = Math.floor(texel.x)
    const y = Math.floor(texel.y)
    const sprite = untrack(studio.sprite)
    const inside = !!sprite && x >= 0 && y >= 0 && x < sprite.width && y < sprite.height
    const previous = untrack(hover)
    if (previous?.x === x && previous.y === y) return
    setHover({ x, y, color: inside ? (renderer.pixelAt(x, y) ?? null) : null })
    draw()
  }

  /**
   * Commit the press in progress with what it drew so far. A press that ends
   * without a pointerup (a cancel, lost capture, a release the canvas never
   * saw) keeps its pixels instead of leaving the gesture open, where nothing
   * reaches the file and the next press would discard it.
   */
  function finishPress() {
    pointerId = null
    if (!studio.tools.active) return
    studio.commands.committed(studio.tools.up(), pressed)
    draw()
  }

  function onPointerDown(event: PointerEvent) {
    if (!renderer) return
    // Another finger or a palm while a held pointer still draws: keep drawing with the first.
    if (pointerId !== null && pointerId !== event.pointerId && holdsCapture(pointerId)) return
    // A press whose release never arrived still holds its gesture.
    finishPress()
    canvas.focus({ preventScroll: true })
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic or already released pointers cannot be captured.
    }
    pointerId = event.pointerId
    if (event.button === 1 || props.spaceHeld) {
      event.preventDefault()
      pan = { x: event.clientX, y: event.clientY, camera: untrack(camera) }
      setPanning(true)
      return
    }
    if (event.button !== 0 && event.button !== 2) return
    // Nothing to paint until a texture loaded; the color filter's preview
    // holds the document's one open gesture.
    if (!untrack(studio.document) || studio.commands.adjusting()) return
    renderer.camera = untrack(camera)
    const pointer = toolPointer(event)
    pressed = pointer.button
    studio.tools.down(untrack(studio.tool), pointer)
    studio.commands.live()
    draw()
  }

  function holdsCapture(id: number): boolean {
    try {
      return canvas.hasPointerCapture(id)
    } catch {
      return false
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (pan) {
      setView({
        ...pan.camera,
        x: pan.camera.x + event.clientX - pan.x,
        y: pan.camera.y + event.clientY - pan.y
      })
      return
    }
    updateHover(event)
    if (!studio.tools.active || event.pointerId !== pointerId) return
    // The button came up where the canvas could not see it.
    if (event.pointerType === 'mouse' && event.buttons === 0) return finishPress()
    const tool = untrack(studio.tool)
    // Coalesced events keep fast strokes from skipping the samples the browser merged.
    const samples = event.getCoalescedEvents?.()
    if (samples?.length) {
      const rect = canvas.getBoundingClientRect()
      for (const sample of samples) studio.tools.move(tool, toolPointer(sample, rect))
    } else studio.tools.move(tool, toolPointer(event))
    studio.commands.live()
    draw()
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerId !== pointerId) return
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    if (pan) {
      pointerId = null
      pan = null
      setPanning(false)
      return
    }
    finishPress()
  }

  /**
   * The browser ended the pointer stream (a Force Touch on a trackpad, the
   * window losing the pointer): keep what the press drew, as a release would.
   */
  function onPointerCancel(event: PointerEvent) {
    if (event.pointerId !== pointerId) return
    if (pan) {
      pointerId = null
      pan = null
      setPanning(false)
      return
    }
    finishPress()
  }

  function onWheel(event: WheelEvent) {
    if (!renderer) return
    event.preventDefault()
    renderer.camera = untrack(camera)
    if (event.ctrlKey || event.metaKey) {
      // Pinch gestures and Ctrl+wheel zoom around the cursor.
      const point = local(event)
      const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.01))
      const target = untrack(camera).zoom * factor
      const next = renderer.zoomAt(point.x, point.y, target)
      // Small pinch steps can round to the same crisp zoom; step at least once.
      if (next.zoom === untrack(camera).zoom && Math.abs(event.deltaY) > 0)
        setView(
          renderer.zoomAt(
            point.x,
            point.y,
            untrack(camera).zoom + Math.sign(-event.deltaY) / (window.devicePixelRatio || 1)
          )
        )
      else setView(next)
      return
    }
    const current = untrack(camera)
    setView({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY })
  }

  const cursor = () => {
    if (panning()) return 'grabbing'
    if (props.spaceHeld) return 'grab'
    const tool = studio.tool()
    if (tool === 'move') return 'move'
    if (tool === 'pick') return 'copy'
    return 'crosshair'
  }

  return (
    <section
      class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      aria-label="Texture canvas"
    >
      <div
        ref={element => {
          host = element
        }}
        class="absolute inset-0"
      >
        <canvas
          ref={element => {
            canvas = element
          }}
          tabindex={-1}
          aria-label="Editable texture canvas"
          class="block size-full touch-none select-none outline-none"
          style={{ cursor: cursor() }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          onPointerLeave={() => {
            if (!studio.tools.active) {
              setHover(null)
              draw()
            }
          }}
          onWheel={onWheel}
          onContextMenu={event => event.preventDefault()}
        />
      </div>
      <ViewportToolRail
        ariaLabel="Tools"
        tools={STUDIO_TOOLS}
        value={studio.tool()}
        onValueChange={tool => studio.commands.setTool(tool as ToolId)}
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
            onClick={() => controlsZoom(-1)}
          />
          <span
            class="min-w-12 text-center font-mono text-3xs tabular-nums text-[var(--salp-text-muted)]"
            aria-label="Zoom"
          >{`${Math.round(camera().zoom * 100)}%`}</span>
          <ToolbarButton size="xs" icon="zoom-in" label="Zoom in" onClick={() => controlsZoom(1)} />
          <ToolbarButton size="xs" icon="scan" label="Fit" onClick={fit} />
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
      <ViewportSlot position="bottom-center" class="bottom-10!">
        <MissingAssetsNotice missing={studio.uv.missing()} />
      </ViewportSlot>
      <div
        class="pointer-events-none absolute bottom-2 left-12 flex items-center gap-2 rounded-md bg-[var(--salp-surface)]/90 px-2 py-1 font-mono text-3xs tabular-nums text-[var(--salp-text-muted)]"
        aria-live="off"
      >
        <Show when={hover()} fallback={<span>{sizeLabel(studio)}</span>}>
          {point => (
            <>
              <span>{`${point().x}, ${point().y}`}</span>
              <Show when={point().color !== null}>
                <span
                  class="inline-block size-2.5 rounded-sm border border-[var(--salp-border)]"
                  style={{ background: cssColor(point().color!) }}
                />
                <span>{packedToHex(point().color!)}</span>
              </Show>
              <span class="opacity-60">{sizeLabel(studio)}</span>
              <Show when={studio.uv.labelAt(point().x, point().y)}>
                {face => <span class="max-w-80 truncate">{face()}</span>}
              </Show>
            </>
          )}
        </Show>
        <Show when={studio.selection()}>
          {selected => <span>{`sel ${selected().bounds.width}×${selected().bounds.height}`}</span>}
        </Show>
      </div>
      <div class="pointer-events-none absolute right-2 bottom-2 grid min-h-14 min-w-14 place-items-center rounded-lg border border-[var(--salp-border)]/60 bg-[var(--salp-surface)]/94 p-2 shadow-[0_4px_16px_-6px_rgb(0_0_0/0.35)]">
        <canvas
          ref={element => {
            preview = element
          }}
          width={previewSize().width}
          height={previewSize().height}
          aria-label="Actual size preview"
          class="block [image-rendering:pixelated]"
        />
      </div>
    </section>
  )

  function controlsZoom(direction: number) {
    if (!renderer) return
    const { width, height } = renderer.viewport
    renderer.camera = untrack(camera)
    setView(
      renderer.zoomAt(width / 2, height / 2, untrack(camera).zoom * (direction > 0 ? 2 : 0.5))
    )
  }
}

function brushTool(tool: ToolId): boolean {
  return (
    tool === 'pencil' ||
    tool === 'eraser' ||
    tool === 'line' ||
    tool === 'rectangle' ||
    tool === 'ellipse'
  )
}

function sizeLabel(studio: TextureStudio): string {
  const sprite = studio.sprite()
  return sprite ? `${sprite.width}×${sprite.height}` : ''
}

export function cssColor(color: number): string {
  return `rgba(${color & 0xff},${(color >>> 8) & 0xff},${(color >>> 16) & 0xff},${((color >>> 24) / 255).toFixed(3)})`
}
