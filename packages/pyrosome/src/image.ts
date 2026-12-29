type TextureImageEventTarget = {
  complete?: boolean
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

export function waitForTextureImage(image: unknown): Promise<void> {
  if (
    !image ||
    typeof image !== 'object' ||
    (image as TextureImageEventTarget).complete !== false
  ) {
    return Promise.resolve()
  }
  const target = image as TextureImageEventTarget
  if (!target.addEventListener || !target.removeEventListener) {
    return Promise.reject(
      new Error('Texture image is incomplete and cannot report decode completion.')
    )
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener?.('load', onLoad)
      target.removeEventListener?.('error', onError)
    }
    const onLoad = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error('Texture image could not be decoded.'))
    }
    target.addEventListener?.('load', onLoad)
    target.addEventListener?.('error', onError)
  })
}

export async function loadImage(url: string) {
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = url
  await waitForTextureImage(image)
  if (image.naturalWidth === 0) throw new Error('Empty image')
  return image
}
