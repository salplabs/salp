import pngUrl from '@jsquash/png/codec/pkg/squoosh_png_bg.wasm?url'
import { makeImageData } from '@salpland/asset-source/imageData'

export function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? path
  const dot = base.lastIndexOf('.')
  if (dot < 0) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function isTgaPath(path: string): boolean {
  return extensionOf(path) === 'tga'
}

export function mimeForImagePath(path: string): string {
  switch (extensionOf(path)) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'gif':
      return 'image/gif'
    case 'bmp':
      return 'image/bmp'
    case 'svg':
      return 'image/svg+xml'
    case 'tga':
      return 'image/x-tga'
    default:
      return 'image/png'
  }
}

const tgaCodec = () => import('@lunapaint/tga-codec')

async function decodeTgaBytes(bytes: Uint8Array): Promise<ImageData> {
  const { decodeTga } = await tgaCodec()
  const decoded = await decodeTga(bytes)
  const { data, width, height } = decoded.image
  return makeImageData(
    width,
    height,
    new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
  )
}

async function decodeBrowserImage(bytes: Uint8Array, mime: string): Promise<ImageData> {
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mime })
  const url = URL.createObjectURL(blob)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('Could not decode image.'))
      img.src = url
    })
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      throw new Error('Image has no pixel dimensions.')
    }
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas is not ready.')
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0)
    return context.getImageData(0, 0, canvas.width, canvas.height)
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function pngCodec() {
  const png = await import('@jsquash/png/codec/pkg/squoosh_png.js')
  await png.default(pngUrl)
  return png
}

export async function decodeImageBytes(path: string, bytes: Uint8Array): Promise<ImageData> {
  if (isTgaPath(path)) {
    return decodeTgaBytes(bytes)
  }
  if (extensionOf(path) === 'png') {
    // Canvas premultiplies alpha, losing transparent colors and rounding translucent ones.
    const image = (await pngCodec()).decode(bytes)
    if (!image) throw new Error('Could not decode PNG.')
    return image
  }
  return decodeBrowserImage(bytes, mimeForImagePath(path))
}

export async function encodeImageBytes(path: string, imageData: ImageData): Promise<Uint8Array> {
  if (isTgaPath(path)) {
    const { encodeTga } = await tgaCodec()
    const encoded = await encodeTga({
      data: new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength
      ),
      width: imageData.width,
      height: imageData.height
    })
    return encoded.data
  }
  const extension = extensionOf(path)
  if (extension !== 'png' && extension !== 'jpg' && extension !== 'jpeg') {
    throw new Error(`Editing .${extension || 'unknown'} textures is not supported.`)
  }
  if (extension === 'png') return imageDataToPngBytes(imageData)
  const temp = document.createElement('canvas')
  temp.width = imageData.width
  temp.height = imageData.height
  const ctx = temp.getContext('2d')
  if (!ctx) throw new Error('Canvas is not ready.')
  ctx.putImageData(imageData, 0, 0)
  const blob = await new Promise<Blob | null>(resolve => {
    temp.toBlob(resolve, 'image/jpeg', 0.92)
  })
  if (!blob) throw new Error('Could not encode JPEG.')
  return new Uint8Array(await blob.arrayBuffer())
}

export async function imageDataToPngBytes(imageData: ImageData): Promise<Uint8Array> {
  const { width, height, data } = imageData
  const pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  const bytes = (await pngCodec()).encode(pixels, width, height, 8)
  if (!bytes) throw new Error('Could not encode PNG.')
  return bytes
}

export async function imageDataToPreviewUrl(imageData: ImageData): Promise<string> {
  const bytes = await imageDataToPngBytes(imageData)
  return URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'image/png' }))
}

export async function imageBytesToPreviewUrl(path: string, bytes: Uint8Array): Promise<string> {
  if (isTgaPath(path)) {
    const imageData = await decodeTgaBytes(bytes)
    return imageDataToPreviewUrl(imageData)
  }
  const copy = new Uint8Array(bytes)
  return URL.createObjectURL(
    new Blob([copy.buffer as ArrayBuffer], { type: mimeForImagePath(path) })
  )
}
