import { mapConcurrent } from '@salpland/task-queue'
import type { AssetChange, AssetChangeListener } from '@salpland/asset-source'
import { valueOf } from '@salpland/json-source/tape'
import type { EditorDocument } from '@salpland/pegea/document'
import type { TextureSource } from '@salpland/particle-renderer'
import type { WorkspaceSources, WorkspaceAssetDocument } from '@salpland/ide-core/workspace'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

export type AssetDocument = WorkspaceAssetDocument

type PreviewAssetContext = {
  sources: WorkspaceSources
  readText: (path: string) => Promise<string>
  readBytes: (path: string) => Promise<Uint8Array>
  parseJsonc: (text: string) => Promise<unknown>
  /** Open editor document for `path`, when available, so previews share its tape on first open. */
  getDocument?: (path: string) => EditorDocument | undefined
  subscribeAssetChanges?: (listener: AssetChangeListener) => () => void
}

type PreviewJsonDocument = {
  path: string
  text: string
  source: Record<string, unknown>
}

export type PreviewTextureAsset = TextureSource & {
  url: string
  resolvedPath: string
  /** Resolves after the browser has decoded the image dimensions. */
  ready: Promise<void>
  release: () => void
}

export type PreviewAssetListener = (change: AssetChange) => void

function withoutImageExtension(path: string): string {
  return normalizeDocumentPath(path).replace(/\.(?:png|jpe?g|tga|webp)$/i, '')
}

/** Match logical asset references against concrete project paths. */
export function assetPathsMatch(left: string, right: string): boolean {
  const a = withoutImageExtension(left)
  const b = withoutImageExtension(right)
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

const IMAGE_PATH = /\.(?:png|jpe?g|tga|webp)$/i

export function assetPathCandidates(path: string): string[] {
  if (/\.(?:png|jpe?g|tga|webp)$/i.test(path)) return [path]
  return [path, `${path}.tga`, `${path}.png`, `${path}.jpg`, `${path}.jpeg`, `${path}.webp`]
}

/** Resolve logical texture references within one activation's effective source store. */
export function getAssetDocument(
  sources: WorkspaceSources,
  path: string
): AssetDocument | undefined {
  for (const candidate of assetPathCandidates(path)) {
    const document = sources.get(normalizeDocumentPath(candidate))
    if (document) return document
  }
  return undefined
}

export function getAssetDocumentBytes(sources: WorkspaceSources, path: string): Uint8Array | null {
  const document = getAssetDocument(sources, path)
  return document?.source ?? null
}

export function subscribeAssetDocumentCandidates(
  sources: WorkspaceSources,
  path: string,
  listener: () => void
): () => void {
  const stops = assetPathCandidates(path).map(candidate =>
    sources.subscribe(normalizeDocumentPath(candidate), listener)
  )
  return () => stops.forEach(stop => stop())
}

function contentFingerprint(source: Uint8Array): string {
  let hash = 2166136261
  for (let index = 0; index < source.length; index++) {
    hash ^= source[index]!
    hash = Math.imul(hash, 16777619)
  }
  return `${source.length}:${hash >>> 0}`
}

function imagePathVariants(path: string): string[] {
  const base = path.replace(/\.(?:png|jpg|jpeg|tga|webp)$/i, '')
  return [...new Set(assetPathCandidates(base))]
}

const ASSET_PROBE_CONCURRENCY = 16

/**
 * The first candidate that resolves, in order. The first usually exists, so
 * only a miss fans out to the rest; `discard` releases matches that lost.
 */
async function findFirstResolved<T, R>(
  candidates: readonly T[],
  probe: (candidate: T) => Promise<R | null>,
  discard?: (match: R) => void
): Promise<R | null> {
  const attempt = (candidate: T) => probe(candidate).catch(() => null)
  const [first, ...rest] = candidates
  if (first === undefined) return null
  const match = await attempt(first)
  if (match !== null) return match
  let winner = Infinity
  const found = await mapConcurrent(rest, ASSET_PROBE_CONCURRENCY, async (candidate, index) => {
    if (index > winner) return null
    const value = await attempt(candidate)
    if (value !== null) winner = Math.min(winner, index)
    return value
  })
  const matches = found.filter(value => value !== null)
  for (const loser of matches.slice(1)) discard?.(loser)
  return matches[0] ?? null
}

function previewTextureCandidates(
  reference: string,
  sourcePath?: string,
  preferredPath?: string | null,
  extraPaths: string[] = []
): string[] {
  const key = reference.trim()
  if (!key) return []
  const relative = resolveRelativePath(key, sourcePath)
  const packRoot = sourcePath
    ? (normalizeDocumentPath(sourcePath).match(/^(.*)\/particles\//i)?.[1] ?? '')
    : ''
  const candidates = [
    preferredPath,
    ...extraPaths,
    relative,
    packRoot ? `${packRoot}/${relative}` : null,
    packRoot && !key.includes('/') ? `${packRoot}/textures/particle/${key}` : null,
    key,
    key.includes('/') ? null : `textures/particle/${key}`,
    relative.startsWith('RP/') ? null : `RP/${relative}`,
    key.startsWith('RP/') ? null : `RP/${key}`
  ]
    .filter((value): value is string => Boolean(value))
    .flatMap(imagePathVariants)
  return [...new Set(candidates)]
}

async function resolvePreviewTextureBytes(
  context: Pick<PreviewAssetContext, 'readBytes'>,
  reference: string,
  sourcePath?: string,
  preferredPath?: string | null,
  extraPaths: string[] = []
): Promise<{ resolvedPath: string; bytes: Uint8Array } | null> {
  const candidates = previewTextureCandidates(reference, sourcePath, preferredPath, extraPaths)
  return findFirstResolved(candidates, async candidate => {
    const bytes = await context.readBytes(candidate)
    return { resolvedPath: candidate, bytes }
  })
}

/** Resolve a texture path through the project byte reader when no live store exists. */
export async function resolvePreviewTexturePath(
  context: Pick<PreviewAssetContext, 'readBytes'>,
  reference: string,
  sourcePath?: string,
  preferredPath?: string | null,
  extraPaths: string[] = []
): Promise<string | null> {
  const resolved = await resolvePreviewTextureBytes(
    context,
    reference,
    sourcePath,
    preferredPath,
    extraPaths
  )
  return resolved?.resolvedPath ?? null
}

/** Resolve and prepare a preview texture through the project byte reader. */
export async function resolvePreviewTextureSource(
  context: Pick<PreviewAssetContext, 'readBytes'>,
  reference: string,
  sourcePath?: string,
  preferredPath?: string | null,
  extraPaths: string[] = []
): Promise<{ url: string; resolvedPath: string; release: () => void } | null> {
  const resolved = await resolvePreviewTextureBytes(
    context,
    reference,
    sourcePath,
    preferredPath,
    extraPaths
  )
  if (!resolved) return null
  try {
    const bytes = new Uint8Array(resolved.bytes)
    const url = await imageBytesToPreviewUrl(resolved.resolvedPath, bytes)
    return {
      url,
      resolvedPath: resolved.resolvedPath,
      release: () => {
        if (typeof URL !== 'undefined') URL.revokeObjectURL(url)
      }
    }
  } catch {
    return null
  }
}

function pathDirectory(path: string): string {
  const normalized = normalizeDocumentPath(path)
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(0, slash) : ''
}

function resolveRelativePath(reference: string, sourcePath?: string): string {
  if (!sourcePath || !/^(?:\.\.?(?:\/|$))/.test(reference)) return reference
  const parts = `${pathDirectory(sourcePath)}/${reference}`.split('/')
  const resolved: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') resolved.pop()
    else resolved.push(part)
  }
  return resolved.join('/')
}

function jsonPathVariants(path: string): string[] {
  const normalized = normalizeDocumentPath(path)
  const withoutJsonExtension = normalized.replace(/\.(?:particle\.)?jsonc?$/i, '')
  return [
    ...new Set([
      normalized,
      `${withoutJsonExtension}.particle.json`,
      `${withoutJsonExtension}.json`,
      `${withoutJsonExtension}.jsonc`
    ])
  ]
}

/**
 * Resolve both ordinary relative JSON references and Bedrock particle
 * identifiers such as `namespace:smoke`. Particle identifiers are normally
 * stored below the resource-pack `particles` directory, with the identifier's
 * namespace becoming the next path segment and `.particle.json` as the file
 * suffix. Keep the direct candidates first so legacy projects continue to
 * win when they use a custom layout.
 */
export function assetJsonPathCandidates(reference: string, sourcePath?: string): string[] {
  const key = reference.trim()
  if (!key) return []
  const relative = resolveRelativePath(key, sourcePath)
  const candidates = [...jsonPathVariants(relative), ...jsonPathVariants(key)]

  const packRoot = sourcePath
    ? (normalizeDocumentPath(sourcePath).match(/^(.*)\/particles\//i)?.[1] ?? '')
    : ''
  const particleRoots = [
    packRoot ? `${packRoot}/particles` : null,
    'particles',
    packRoot === 'RP' ? null : 'RP/particles'
  ].filter((value): value is string => Boolean(value))

  const namespaceSeparator = key.indexOf(':')
  if (namespaceSeparator > 0 && namespaceSeparator < key.length - 1) {
    const namespace = key.slice(0, namespaceSeparator)
    const resourcePath = key.slice(namespaceSeparator + 1).replace(/^\/+/, '')
    for (const root of particleRoots) {
      candidates.push(...jsonPathVariants(`${root}/${namespace}/${resourcePath}`))
      // A number of existing packs use the identifier only as a logical
      // namespace and keep the file directly below particles/.
      candidates.push(...jsonPathVariants(`${root}/${resourcePath}`))
    }
  }

  return [...new Set(candidates)]
}

function waitForImage(url: string): Promise<void> {
  if (typeof Image === 'undefined') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const image = new Image()
    image.onload = () => {
      if (image.naturalWidth > 0 && image.naturalHeight > 0) resolve()
      else reject(new Error('Image has no pixel dimensions.'))
    }
    image.onerror = () => reject(new Error('Texture image could not be decoded.'))
    image.src = url
  })
}

type CachedTexture = {
  key: string
  path: string
  url: string
  ready: Promise<void>
  references: number
  invalidated: boolean
}

/** Single source of truth for editor documents and model/particle preview assets. */
export class PreviewAssetStore {
  private readonly reads = new Map<string, Promise<Uint8Array>>()
  private readonly textures = new Map<string, CachedTexture>()
  private readonly loads = new Map<string, Promise<CachedTexture | null>>()
  private readonly resolutions = new Set<{ path: string; valid: boolean }>()
  private readonly subscriptions = new Set<() => void>()
  private disposed = false
  private syntheticRevision = 0

  constructor(private readonly context: PreviewAssetContext) {}

  async readAssetText(path: string, liveText?: string | null): Promise<string> {
    return liveText != null ? liveText : this.context.readText(path)
  }

  async readAssetJson(path: string, liveText?: string | null): Promise<PreviewJsonDocument> {
    const open = liveText == null ? this.context.getDocument?.(path) : undefined
    if (open && open.text.length) {
      const parsed = valueOf(open, open)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Preview source ${path} must contain a JSON object.`)
      }
      let flattened: string | undefined
      return {
        path,
        get text() {
          return (flattened ??= open.text.toString())
        },
        source: parsed as Record<string, unknown>
      }
    }
    const text = await this.readAssetText(path, liveText)
    let parsed: unknown
    try {
      parsed = await this.context.parseJsonc(text)
    } catch {
      parsed = JSON.parse(text)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Preview source ${path} must contain a JSON object.`)
    }
    return { path, text, source: parsed as Record<string, unknown> }
  }

  async resolveAssetJsonReference(
    reference: string,
    sourcePath?: string
  ): Promise<PreviewJsonDocument | null> {
    return findFirstResolved(assetJsonPathCandidates(reference, sourcePath), candidate =>
      this.readAssetJson(candidate)
    )
  }

  async resolveAsset(path: string): Promise<PreviewTextureAsset | null> {
    if (this.disposed) return null
    const document = getAssetDocument(this.context.sources, path)
    const concretePath = document?.path ?? path
    const resolution = { path: concretePath, valid: true }
    this.resolutions.add(resolution)
    try {
      let source: Uint8Array
      if (document) {
        source = document.source
      } else {
        try {
          source = await this.readBytesOnce(path)
        } catch {
          return null
        }
      }

      if (!resolution.valid || this.disposed) return null

      const key = `${normalizeDocumentPath(concretePath)}\0${contentFingerprint(source)}`
      const existing = this.textures.get(key)
      if (existing && !existing.invalidated) return this.retain(existing)

      let loading = this.loads.get(key)
      if (!loading) {
        loading = (async () => {
          const url = await imageBytesToPreviewUrl(concretePath, source)
          if (!resolution.valid || this.disposed) {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url)
            return null
          }
          const entry: CachedTexture = {
            key,
            path: concretePath,
            url,
            ready: waitForImage(url),
            references: 0,
            invalidated: false
          }
          this.textures.set(key, entry)
          void entry.ready.catch(() => {
            if (this.textures.get(key) !== entry) return
            entry.invalidated = true
            this.textures.delete(key)
            this.revokeIfUnused(entry)
          })
          return entry
        })()
        this.loads.set(key, loading)
      }

      let entry: CachedTexture | null
      try {
        entry = await loading
      } finally {
        if (this.loads.get(key) === loading) this.loads.delete(key)
      }
      return entry && resolution.valid && !this.disposed ? this.retain(entry) : null
    } finally {
      this.resolutions.delete(resolution)
    }
  }

  async resolveAssetReference(
    reference: string,
    sourcePath?: string,
    preferredPath?: string | null,
    extraPaths: string[] = []
  ): Promise<PreviewTextureAsset | null> {
    const key = reference.trim()
    if (!key) return null
    const relative = resolveRelativePath(key, sourcePath)
    const packRoot = sourcePath
      ? (normalizeDocumentPath(sourcePath).match(/^(.*)\/particles\//i)?.[1] ?? '')
      : ''
    const candidates = [
      ...new Set(
        [
          preferredPath,
          ...extraPaths,
          relative,
          packRoot ? `${packRoot}/${relative}` : null,
          key,
          key.includes('/') ? null : `textures/particle/${key}`,
          relative.startsWith('RP/') ? null : `RP/${relative}`,
          key.startsWith('RP/') ? null : `RP/${key}`
        ]
          .filter((value): value is string => Boolean(value))
          .flatMap(imagePathVariants)
      )
    ]

    return findFirstResolved(
      candidates,
      candidate => this.resolveAsset(candidate),
      asset => asset.release()
    )
  }

  invalidateAsset(path?: string): void {
    for (const resolution of this.resolutions) {
      if (!path || assetPathsMatch(resolution.path, path)) resolution.valid = false
    }
    for (const key of this.reads.keys()) {
      if (!path || assetPathsMatch(key, path)) this.reads.delete(key)
    }
    for (const key of this.loads.keys()) {
      if (!path || assetPathsMatch(key.split('\0')[0]!, path)) this.loads.delete(key)
    }
    for (const [key, entry] of this.textures) {
      if (path && !assetPathsMatch(entry.path, path)) continue
      entry.invalidated = true
      this.textures.delete(key)
      this.revokeIfUnused(entry)
    }
  }

  /**
   * Follow changes to `paths`, or with none, to every asset. Watching
   * everything follows image buffers as they appear; `match` widens that to
   * other buffers a watcher reads, such as block definitions.
   */
  subscribeAsset(
    paths: string[],
    listener: PreviewAssetListener,
    options: { match?: (path: string) => boolean } = {}
  ): () => void {
    if (this.disposed) return () => undefined
    let active = true
    const watched = [...new Set(paths.filter(Boolean))]
    const accepts = (path: string) =>
      watched.length === 0 || watched.some(candidate => assetPathsMatch(candidate, path))
    const onChange = (change: AssetChange) => {
      if (!active || this.disposed || !accepts(change.path)) return
      if (change.kind === 'texture') this.invalidateAsset(change.path)
      listener(change)
    }
    const unsubProject = this.context.subscribeAssetChanges?.(onChange)
    const document = (path: string, kind: AssetChange['kind']) => {
      if (!active || this.disposed) return
      this.invalidateAsset(path)
      listener({ path, kind, revision: `asset-document-${++this.syntheticRevision}` })
    }
    const unsubs = watched.length
      ? watched.map(path =>
          subscribeAssetDocumentCandidates(this.context.sources, path, () =>
            document(path, 'texture')
          )
        )
      : // Watching everything includes image buffers that appear later, such
        // as a new texture replacing the vanilla one a preview fell back to.
        // Definition edits reach previews through the index, so a keystroke
        // in a JSON buffer never invalidates every preview.
        [
          this.context.sources.subscribeAll(path => {
            const image = IMAGE_PATH.test(path)
            if (image || options.match?.(path)) document(path, image ? 'texture' : 'unknown')
          })
        ]
    const unsubscribe = () => {
      if (!active) return
      active = false
      this.subscriptions.delete(unsubscribe)
      const errors: unknown[] = []
      for (const stop of [unsubProject, ...unsubs]) {
        try {
          stop?.()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Asset subscription cleanup failed')
    }
    this.subscriptions.add(unsubscribe)
    return unsubscribe
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const errors: unknown[] = []
    for (const unsubscribe of this.subscriptions) {
      try {
        unsubscribe()
      } catch (error) {
        errors.push(error)
      }
    }
    this.subscriptions.clear()
    this.invalidateAsset()
    if (errors.length) throw new AggregateError(errors, 'Preview asset cleanup failed')
  }

  private async readBytesOnce(path: string): Promise<Uint8Array> {
    const key = normalizeDocumentPath(path)
    const existing = this.reads.get(key)
    if (existing) return existing
    const pending = Promise.resolve(this.context.readBytes(path)).then(
      bytes => new Uint8Array(bytes)
    )
    this.reads.set(key, pending)
    try {
      return await pending
    } finally {
      if (this.reads.get(key) === pending) this.reads.delete(key)
    }
  }

  private retain(entry: CachedTexture): PreviewTextureAsset {
    entry.references++
    let released = false
    return {
      url: entry.url,
      resolvedPath: entry.path,
      ready: entry.ready,
      release: () => {
        if (released) return
        released = true
        entry.references = Math.max(0, entry.references - 1)
        this.revokeIfUnused(entry)
      }
    }
  }

  private revokeIfUnused(entry: CachedTexture): void {
    if (!entry.invalidated || entry.references > 0) return
    if (entry.url.startsWith('blob:')) URL.revokeObjectURL(entry.url)
  }
}
