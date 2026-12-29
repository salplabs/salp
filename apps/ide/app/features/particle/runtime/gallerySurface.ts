import { batch, connectGpu, connected } from '@salpland/gpu'
import { createBillboardSurface, createTarget } from '@salpland/pyrosome/gpu'

interface Tile {
  canvas: HTMLCanvasElement
  visible: boolean
  region?: { x: number; y: number; width: number; height: number }
}

/** One transparent surface in the same scrolling and clipping container as the controls.
 * Only intersection and layout changes visit the DOM. The canvases underneath still
 * define the hit targets and can take over presentation after device loss. */
export async function gallerySurface(root: HTMLElement, lost: () => void) {
  const gpu = await connectGpu()
  if (!gpu) return
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  canvas.style.cssText = 'position:absolute;pointer-events:none;z-index:1'
  let pass: GPURenderPassEncoder
  const renderer = await createBillboardSurface(1, 1, lost, undefined, canvas, () => pass, 1)
  if (!renderer) return
  const target =
    connected === gpu && createTarget(canvas, gpu.device, gpu.format, lost, undefined, 1)
  if (!target) {
    renderer.dispose()
    return
  }
  root.appendChild(canvas)
  let live = false
  function layout(tiles: Iterable<Tile>) {
    const rect = root.getBoundingClientRect()
    let x = Infinity,
      y = Infinity,
      right = 0,
      bottom = 0,
      scale = 2
    for (const tile of tiles) {
      tile.region = undefined
      if (!tile.visible) continue
      const box = tile.canvas.getBoundingClientRect()
      if (!box.width || !box.height) continue
      const left = box.left - rect.left,
        top = box.top - rect.top
      tile.region = { x: left, y: top, width: box.width, height: box.height }
      x = Math.min(x, left)
      y = Math.min(y, top)
      right = Math.max(right, left + box.width)
      bottom = Math.max(bottom, top + box.height)
      scale = Math.min(scale, 320 / box.width)
    }
    live = x !== Infinity
    canvas.hidden = !live
    if (!live) return
    const width = right - x,
      height = bottom - y
    // Bound the depth and color attachments even when the sidebar is very tall.
    scale = Math.min(scale, 2048 / width, 2048 / height)
    const w = Math.ceil(width * scale),
      h = Math.ceil(height * scale)
    batch?.flush(canvas)
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    let clip = ''
    for (const { region: r } of tiles) {
      if (!r) continue
      const left = r.x - x,
        top = r.y - y,
        end = left + r.width,
        base = top + r.height
      const corner = Math.min(7, r.width / 2, r.height)
      clip +=
        'M' +
        left +
        ' ' +
        base +
        'V' +
        (top + corner) +
        'Q' +
        left +
        ' ' +
        top +
        ' ' +
        (left + corner) +
        ' ' +
        top +
        'H' +
        (end - corner) +
        'Q' +
        end +
        ' ' +
        top +
        ' ' +
        end +
        ' ' +
        (top + corner) +
        'V' +
        base +
        'Z'
      r.x = Math.round((left * w) / width)
      r.y = Math.round((top * h) / height)
      r.width = Math.round((end * w) / width) - r.x
      r.height = Math.round((base * h) / height) - r.y
    }
    Object.assign(canvas.style, {
      left: x + 'px',
      top: y + 'px',
      width: width + 'px',
      height: height + 'px',
      clipPath: 'path("' + clip + '")'
    })
  }
  return {
    renderer,
    layout,
    begin() {
      if (live) pass = target.begin()
    },
    select(tile: Tile) {
      const r = tile.region
      if (!live || !r || !r.width || !r.height) return false
      pass.setViewport(r.x, r.y, r.width, r.height, 0, 1)
      pass.setScissorRect(r.x, r.y, r.width, r.height)
      return true
    },
    end() {
      if (live) target.end(pass, true)
    },
    dispose() {
      target.dispose()
      canvas.remove()
    }
  }
}
