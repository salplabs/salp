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

/** Loaded with the first image that needs it. */
const codec = () => import('@salpland/image-codec')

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

export async function decodeImageBytes(path: string, bytes: Uint8Array): Promise<ImageData> {
  const extension = extensionOf(path)
  // Canvas premultiplies alpha, losing transparent colors and rounding translucent ones.
  if (extension === 'png' || extension === 'tga')
    return (await codec()).decodeImage(extension, bytes)
  return decodeBrowserImage(bytes, mimeForImagePath(path))
}

export async function encodeImageBytes(path: string, imageData: ImageData): Promise<Uint8Array> {
  const extension = extensionOf(path)
  if (extension === 'png' || extension === 'tga')
    return (await codec()).encodeImage(extension, imageData)
  if (extension !== 'jpg' && extension !== 'jpeg') {
    throw new Error(`Editing .${extension || 'unknown'} textures is not supported.`)
  }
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

export async function imageDataToPngBytes(imageData: ImageData): Promise<Uint8Array<ArrayBuffer>> {
  return (await codec()).encodeImage('png', imageData)
}

export async function imageDataToPreviewUrl(imageData: ImageData): Promise<string> {
  const bytes = await imageDataToPngBytes(imageData)
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
}

export async function imageBytesToPreviewUrl(path: string, bytes: Uint8Array): Promise<string> {
  if (isTgaPath(path)) {
    return imageDataToPreviewUrl(await decodeImageBytes(path, bytes))
  }
  const copy = new Uint8Array(bytes)
  return URL.createObjectURL(
    new Blob([copy.buffer as ArrayBuffer], { type: mimeForImagePath(path) })
  )
}
