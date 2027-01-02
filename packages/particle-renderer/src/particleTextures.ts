import { loadImage, waitForTextureImage } from '@salplabs/pyrosome/image'
import type { SpriteImage } from '@salplabs/pyrosome/billboards'
import { isPromise } from './particleDocuments'
import type { ParticleAssetResolver, ParticleTextureStatus, TextureSource } from './types'

export type TextureLoadResult = { texture: SpriteImage; status: ParticleTextureStatus }

// Pyrosome owns nearest sampling and the GPU lifetime. Borrow immutable
// decoded pixels by identity so all missing sprites share a single upload.
const checker = {
  width: 2,
  height: 2,
  data: new Uint8Array([255, 0, 255, 255, 24, 24, 24, 255, 24, 24, 24, 255, 255, 0, 255, 255])
}

async function loadTexture(
  source: TextureSource | null | undefined,
  reference?: string,
  sourcePath?: string
): Promise<TextureLoadResult> {
  const resolvedPath =
    source && typeof source !== 'string' && !(source instanceof Uint8Array) && !('image' in source)
      ? source.resolvedPath
      : undefined
  const fallback = () => ({
    texture: checker,
    status: {
      state: 'fallback',
      reference,
      sourcePath,
      resolvedPath,
      missing: source == null,
      reason: resolvedPath
        ? `Texture ${resolvedPath} could not be decoded.`
        : source == null
          ? 'Particle texture file could not be resolved.'
          : 'Particle texture bytes could not be decoded.'
    } satisfies ParticleTextureStatus
  })

  if (!source) return fallback()
  let texture: SpriteImage
  try {
    if (typeof source !== 'string' && 'image' in source) {
      texture = source.image as SpriteImage
      if (!texture) return fallback()
      await waitForTextureImage(texture)
    } else if (typeof source !== 'string' && 'imageData' in source && source.imageData) {
      texture = source.imageData
    } else {
      if (typeof Image === 'undefined') return fallback()
      const asset =
        typeof source === 'string'
          ? { url: source }
          : source instanceof Uint8Array
            ? { bytes: source }
            : source
      if (asset.ready) await asset.ready
      const bytes = asset.bytes
      // Blob snapshots ordinary views itself. Shared buffers need a copy.
      const objectUrl = bytes
        ? URL.createObjectURL(
            new Blob(
              [
                bytes.buffer instanceof ArrayBuffer
                  ? (bytes as Uint8Array<ArrayBuffer>)
                  : bytes.slice()
              ],
              { type: asset.mime ?? 'image/png' }
            )
          )
        : undefined
      try {
        const url = objectUrl ?? asset.url
        if (!url) return fallback()
        texture = await loadImage(url)
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl)
      }
    }
    const { width, height } = texture
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
      return fallback()
    if (
      'data' in texture &&
      (!(texture.data instanceof Uint8Array) || texture.data.length < width * height * 4)
    )
      return fallback()
    return {
      texture,
      status: { state: 'ready', reference, sourcePath, resolvedPath, width, height }
    }
  } catch {
    return fallback()
  }
}

/** Texture sources shared by effects in one runtime until the next texture edit. */
export class ParticleTextureSources {
  #generation = 0
  readonly #sources = new Map<string, TextureSource | null>()
  readonly resolver?: ParticleAssetResolver

  constructor(private readonly assets?: ParticleAssetResolver) {
    this.resolver = assets?.resolveTexture
      ? {
          ...assets,
          resolveTexture: (reference, sourcePath) => this.#resolve(reference, sourcePath)
        }
      : assets
  }

  clear() {
    this.#generation++
    this.#sources.clear()
  }

  #resolve(
    reference: string,
    sourcePath?: string
  ): TextureSource | null | Promise<TextureSource | null> {
    const resolver = this.assets?.resolveTexture
    if (!resolver) return null
    const key = `${sourcePath ?? ''}\u0000${reference}`
    if (this.#sources.has(key)) return this.#sources.get(key) ?? null
    const generation = this.#generation
    const source = resolver(reference, sourcePath)
    if (isPromise(source)) {
      return Promise.resolve(source).then(value =>
        generation === this.#generation ? this.#cache(key, value) : value
      )
    }
    return this.#cache(key, source)
  }

  #cache(key: string, source: TextureSource | null | undefined): TextureSource | null {
    // Only retain sources whose lifetime is owned by the runtime. Host-provided
    // release callbacks may be one-shot and must never be shared by children.
    if (source === null || typeof source === 'string' || source instanceof Uint8Array) {
      this.#sources.set(key, source)
    }
    return source ?? null
  }
}

/** A single emitter can have overlapping decodes, each with its own release. */
export class ParticleTexture {
  generation = 0
  status: ParticleTextureStatus = { state: 'loading' }
  #pending?: Set<() => void>

  constructor(
    private readonly assets?: ParticleAssetResolver,
    private readonly sourcePath?: string
  ) {}

  dispose() {
    if (!this.#pending) return
    for (const release of this.#pending) release()
    this.#pending.clear()
  }

  #trackTextureSource(source: TextureSource | null | undefined): (() => void) | undefined {
    if (
      !source ||
      typeof source === 'string' ||
      source instanceof Uint8Array ||
      'image' in source ||
      !source.release
    ) {
      return undefined
    }
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.#pending?.delete(release)
      source.release?.()
    }
    ;(this.#pending ??= new Set()).add(release)
    return release
  }

  async load(reference: string | undefined, source?: TextureSource): Promise<TextureLoadResult> {
    // The resolver Promise is the pending state. A resolver that is waiting for
    // an asset replacement must remain unresolved; null is a confirmed miss.
    let resolvedSource: TextureSource | null | undefined = source
    if (resolvedSource === undefined && this.assets?.resolveTexture && reference) {
      try {
        resolvedSource = await this.assets.resolveTexture(reference, this.sourcePath)
      } catch {
        resolvedSource = null
      }
    }
    const releaseSource = this.#trackTextureSource(resolvedSource)
    try {
      return await loadTexture(resolvedSource, reference, this.sourcePath)
    } finally {
      releaseSource?.()
    }
  }

  markLoading(reference?: string) {
    this.status = {
      state: 'loading',
      reference,
      sourcePath: this.sourcePath
    }
  }
}
