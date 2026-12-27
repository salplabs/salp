import type { PreviewOverlay, PreviewScene } from './textureTools'

/**
 * Draws previews the model can read precisely: nearest-neighbour scaling, a checkerboard under
 * transparency, an optional one-cell-per-pixel grid with stronger lines every 8 pixels, UV face
 * outlines with labels, and numbered cells for contact sheets. Returns base64 PNG.
 */
export async function renderTexturePreview(scene: PreviewScene): Promise<string> {
  const sheet = scene.tiles.length > 1 || scene.cell !== undefined
  const canvas = sheet ? drawSheet(scene) : drawSingle(scene)
  return toBase64(canvas)
}

/** A plain image at the given size: smooth when shrinking, nearest-neighbour when enlarging. Returns base64 PNG. */
export async function renderImage(
  image: ImageData,
  width: number,
  height: number
): Promise<string> {
  const { canvas, context } = createCanvas(width, height)
  context.imageSmoothingEnabled = width < image.width
  context.drawImage(imageCanvas(image) as CanvasImageSource, 0, 0, width, height)
  return toBase64(canvas)
}

type Canvas = HTMLCanvasElement | OffscreenCanvas
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

function createCanvas(width: number, height: number): { canvas: Canvas; context: Context } {
  const canvas: Canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height })
  const context = canvas.getContext('2d') as Context | null
  if (!context) throw new Error('Canvas is not available for texture previews.')
  context.imageSmoothingEnabled = false
  return { canvas, context }
}

function imageCanvas(image: ImageData): Canvas {
  const { canvas, context } = createCanvas(image.width, image.height)
  // Crops and test shims are plain objects; the canvas needs a real ImageData.
  context.putImageData(
    new ImageData(new Uint8ClampedArray(image.data), image.width, image.height),
    0,
    0
  )
  return canvas
}

function checkerboard(
  context: Context,
  x: number,
  y: number,
  width: number,
  height: number,
  cell: number
) {
  context.fillStyle = '#d6d6d6'
  context.fillRect(x, y, width, height)
  context.fillStyle = '#f4f4f4'
  for (let row = 0; row * cell < height; row++) {
    for (let column = 0; column * cell < width; column++) {
      if ((row + column) % 2 === 0)
        context.fillRect(
          x + column * cell,
          y + row * cell,
          Math.min(cell, width - column * cell),
          Math.min(cell, height - row * cell)
        )
    }
  }
}

function drawSingle(scene: PreviewScene): Canvas {
  const image = scene.tiles[0]!.image
  const scale = Math.max(1, Math.floor(scene.scale))
  const width = image.width * scale
  const height = image.height * scale
  const { canvas, context } = createCanvas(width, height)
  checkerboard(context, 0, 0, width, height, Math.max(4, Math.min(16, scale)))
  context.drawImage(imageCanvas(image) as CanvasImageSource, 0, 0, width, height)
  if (scene.grid && scale >= 4) drawGrid(context, image.width, image.height, scale)
  for (const overlay of scene.overlays ?? []) drawOverlay(context, overlay, scale)
  return canvas
}

function drawGrid(context: Context, columns: number, rows: number, scale: number) {
  for (let column = 0; column <= columns; column++) {
    context.fillStyle = column % 8 === 0 ? 'rgba(0, 0, 0, 0.45)' : 'rgba(0, 0, 0, 0.16)'
    context.fillRect(column * scale - (column === columns ? 1 : 0), 0, 1, rows * scale)
  }
  for (let row = 0; row <= rows; row++) {
    context.fillStyle = row % 8 === 0 ? 'rgba(0, 0, 0, 0.45)' : 'rgba(0, 0, 0, 0.16)'
    context.fillRect(0, row * scale - (row === rows ? 1 : 0), columns * scale, 1)
  }
}

function drawOverlay(context: Context, overlay: PreviewOverlay, scale: number) {
  const x = overlay.x * scale
  const y = overlay.y * scale
  const width = overlay.w * scale
  const height = overlay.h * scale
  context.strokeStyle = overlay.color
  context.lineWidth = Math.max(1, Math.min(3, Math.floor(scale / 4)))
  context.strokeRect(x + 0.5, y + 0.5, width - 1, height - 1)
  if (!overlay.label) return
  const size = Math.max(9, Math.min(13, Math.floor(scale * 0.9)))
  context.font = `600 ${size}px ui-sans-serif, system-ui, sans-serif`
  const text = overlay.label
  const metrics = context.measureText(text)
  // Labels only where they fit, so they never cover a neighbouring face.
  if (metrics.width + 6 > width || size + 4 > height) return
  context.fillStyle = 'rgba(0, 0, 0, 0.72)'
  context.fillRect(x + 1, y + 1, metrics.width + 6, size + 4)
  context.fillStyle = '#ffffff'
  context.textBaseline = 'top'
  context.fillText(text, x + 4, y + 3)
}

function drawSheet(scene: PreviewScene): Canvas {
  const cell = scene.cell ?? 96
  const gap = 8
  const columns = Math.min(scene.tiles.length, Math.max(1, Math.floor(768 / (cell + gap))))
  const rows = Math.ceil(scene.tiles.length / columns)
  const { canvas, context } = createCanvas(columns * (cell + gap) + gap, rows * (cell + gap) + gap)
  context.fillStyle = '#2b2b2b'
  context.fillRect(0, 0, canvas.width, canvas.height)
  scene.tiles.forEach((tile, index) => {
    const x = gap + (index % columns) * (cell + gap)
    const y = gap + Math.floor(index / columns) * (cell + gap)
    const scale = Math.min(cell / tile.image.width, cell / tile.image.height)
    const fit = scale >= 1 ? Math.floor(scale) : scale
    const width = Math.max(1, Math.round(tile.image.width * fit))
    const height = Math.max(1, Math.round(tile.image.height * fit))
    const left = x + Math.floor((cell - width) / 2)
    const top = y + Math.floor((cell - height) / 2)
    checkerboard(context, left, top, width, height, 6)
    context.drawImage(imageCanvas(tile.image) as CanvasImageSource, left, top, width, height)
    if (tile.label) {
      context.font = '600 12px ui-sans-serif, system-ui, sans-serif'
      const metrics = context.measureText(tile.label)
      context.fillStyle = 'rgba(0, 0, 0, 0.75)'
      context.fillRect(x, y, metrics.width + 8, 17)
      context.fillStyle = '#ffffff'
      context.textBaseline = 'top'
      context.fillText(tile.label, x + 4, y + 3)
    }
  })
  return canvas
}

async function toBase64(canvas: Canvas): Promise<string> {
  const blob =
    'convertToBlob' in canvas
      ? await canvas.convertToBlob({ type: 'image/png' })
      : await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            result =>
              result ? resolve(result) : reject(new Error('Could not encode the preview.')),
            'image/png'
          )
        )
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(binary)
}
