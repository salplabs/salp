/**
 * Feature thumbnails: what shows a feature (the layered index's
 * `FeatureVisual`), drawn by the renderers the model, block and structure
 * features register. Create Feature cards, agent tools and any other view
 * share one service, so every thumbnail reads buffer → project → vanilla.
 *
 * Caching follows what a drawing actually read: the visual's files plus
 * every file and identifier lookup the drawer made through its context
 * (render controllers, animation controllers, parent geometries found later).
 * - Only vanilla files (`__vanilla__/` paths, which name their release):
 *   an app-level store keyed by a hash of the visual, the release revision
 *   and {@link RENDERER_VERSION}, holding the lookups the drawing made. A
 *   stored image is used only while those lookups still answer the same, so
 *   a project definition overriding one by identifier draws again.
 * - Any project file: memory only, valid for one index revision and dropped
 *   when a file it read changes, also while it is still drawing.
 */
import type { FeatureVisual, ModelAssetOwner, VanillaVersion } from '@salplabs/ide-runtime/protocol'
import type {
  BlockTextureBatch,
  BlockTextureTiles,
  WorldBlocks
} from '@salplabs/ide-runtime/browser'
import { isVanillaResourcePath, vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { createSlots } from '~/utils/concurrencySlots'
import type { MissingAsset } from './missingAssets'

/** Bump when any drawer changes its output, so stored images are drawn again. */
const RENDERER_VERSION = 3
const CONCURRENCY = 3
const MODEL_SIZE = 256
const BLOCK_SIZE = 128

/** A feature to show: a project path, or a canonical vanilla pack path. */
export type ThumbnailRef = { source: 'project' | 'vanilla'; path: string }
/** PNG bytes; sprites are pixel art and draw without smoothing. */
export type Thumbnail = { png: Uint8Array; pixelated: boolean }

/** The layered preview context thumbnails resolve and read through (Model Studio's). */
export type ThumbnailContext = {
  requestFeatureVisual?(path: string): Promise<FeatureVisual>
  /** Buffer → project → vanilla; `__vanilla__/` paths read vanilla. */
  readBytes(path: string): Promise<Uint8Array>
  readText(path: string): Promise<string>
  parseJsonc(text: string): Promise<unknown>
  requestLightningFind(params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }): Promise<string[]>
  listFiles?(): Promise<string[]>
  /** The layered index's image for each texture reference (`textures/blocks/stone`). */
  requestTextureFiles?(references: string[]): Promise<Array<string | null>>
  /** The layered index's world block library, with the files each block came from. */
  requestWorldBlocks?(): Promise<WorldBlocks>
  /** Block texture tiles for a batch of references, decoded by the service. */
  requestBlockTextures?(batch: BlockTextureBatch): Promise<BlockTextureTiles>
  packRoots?(): Readonly<Record<string, string>>
  /** The index revision; project thumbnails are valid for one. */
  revision?(): number
}

/** What the model, block and structure features draw thumbnails with. */
export type ThumbnailDrawers = {
  /** A model owner from Model Studio's renderer; null when it has no renderable model. */
  model?(input: {
    context: ThumbnailContext
    owner: ModelAssetOwner
    size: number
  }): Promise<ImageData | null>
  /** A model owner in Model Studio's viewport on `canvas`, for interactive views. */
  modelView?(input: {
    canvas: HTMLCanvasElement
    context: ThumbnailContext
    owner: ModelAssetOwner
  }): Promise<{ dispose(): void; missing: readonly MissingAsset[] } | null>
  /** A block's inventory icon as PNG bytes. */
  block?(input: {
    context: ThumbnailContext
    release: VanillaVersion | null
    identifier: string
    size: number
  }): Promise<Uint8Array | null>
  /** An isometric view of structure bytes. */
  structure?(input: { bytes: Uint8Array }): Promise<ImageData | null>
}

/** An identifier lookup a drawing made, with what it answered. */
type ThumbnailFind = {
  params: Parameters<ThumbnailContext['requestLightningFind']>[0]
  paths: string[]
}
/** A texture-file lookup a drawing made, with what it answered. */
type ThumbnailTextureFind = { references: string[]; paths: Array<string | null> }
/** A stored thumbnail with what its drawing read, to check it still holds. */
export type StoredThumbnail = Thumbnail & {
  reads?: readonly string[]
  finds?: readonly ThumbnailFind[]
  textures?: readonly ThumbnailTextureFind[]
}

/** Where vanilla-only thumbnails persist across sessions. */
export type ThumbnailStore = {
  read(key: string): Promise<StoredThumbnail | null>
  write(key: string, value: StoredThumbnail): Promise<void>
}

type FeatureThumbnailSources = {
  /** The current layered preview context, or null without a project. */
  context(): ThumbnailContext | null
  /** The vanilla release vanilla refs name. */
  release(): Promise<VanillaVersion | null>
  drawers: ThumbnailDrawers
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  encodePng(image: ImageData): Promise<Uint8Array>
  store?: ThumbnailStore
}

export type FeatureThumbnails = {
  /** The thumbnail of a feature, or null when nothing shows it. Rejects only when `signal` aborts. */
  thumbnail(ref: ThumbnailRef, signal?: AbortSignal): Promise<Thumbnail | null>
  /** Files changed: drop thumbnails that read them; without paths, every one reading a project file. */
  invalidate(paths?: readonly string[]): void
  /** Calls `listener` after each invalidation, so shown thumbnails ask again. Returns the unsubscribe. */
  onInvalidate?(listener: () => void): () => void
}

/** Every file a visual reads. */
export function visualPaths(visual: FeatureVisual): string[] {
  switch (visual.type) {
    case 'model': {
      const { owner } = visual
      return [
        owner.path,
        ...owner.geometries.flatMap(binding => (binding.path ? [binding.path] : [])),
        ...owner.texturePaths,
        ...(owner.iconTexturePath ? [owner.iconTexturePath] : []),
        ...owner.animationPaths
      ]
    }
    case 'block':
      return visual.path ? [visual.path] : []
    case 'sprite':
      return [visual.texturePath, ...(visual.frameSource ? [visual.frameSource] : [])]
    case 'structure':
      return [visual.path]
    default:
      return []
  }
}

/** A key for vanilla-only visuals: what they read, from which release, drawn by which renderers. */
export async function vanillaThumbnailKey(
  visual: FeatureVisual,
  release: VanillaVersion
): Promise<string> {
  const text = JSON.stringify([RENDERER_VERSION, release.revision, visual])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

const stem = (path: string) => path.replace(/\.(?:png|tga|jpe?g|webp)$/i, '')

/** What a recording context read, for the drawing it was made for. */
type Recording = {
  base: ThumbnailContext
  reads: Set<string>
  finds: ThumbnailFind[]
  textures: ThumbnailTextureFind[]
}
const recordings = new WeakMap<ThumbnailContext, Recording>()

/**
 * `context` recording every file it reads and every lookup it answers.
 * Drawers cache per {@link baseThumbnailContext}, never per recording.
 */
export function recordingContext(context: ThumbnailContext): {
  context: ThumbnailContext
  readonly incomplete: boolean
  reads: Set<string>
  finds: ThumbnailFind[]
  textures: ThumbnailTextureFind[]
} {
  const base = baseThumbnailContext(context)
  const recording: Recording = { base, reads: new Set(), finds: [], textures: [] }
  const requestTextureFiles = context.requestTextureFiles
  // A drawer may still show an icon after a failed read or lookup, but
  // without all its dependencies we cannot reuse it.
  let incomplete = false
  function failed(cause: unknown): never {
    incomplete = true
    throw cause
  }
  const recorded: ThumbnailContext = {
    ...context,
    readBytes: path => {
      recording.reads.add(path)
      return context.readBytes(path).catch(failed)
    },
    readText: path => {
      recording.reads.add(path)
      return context.readText(path).catch(failed)
    },
    requestLightningFind: async params => {
      const paths = await context.requestLightningFind(params).catch(failed)
      recording.finds.push({ params, paths: [...paths] })
      return paths
    },
    // The files a texture reference names are read too: an override of one
    // answers another path, so a stored image draws again.
    ...(requestTextureFiles
      ? {
          requestTextureFiles: async references => {
            const paths = await requestTextureFiles(references).catch(failed)
            recording.textures.push({ references: [...references], paths: [...paths] })
            for (const path of paths) if (path) recording.reads.add(path)
            return paths
          }
        }
      : {})
  }
  recordings.set(recorded, recording)
  return {
    context: recorded,
    get incomplete() {
      return incomplete
    },
    reads: recording.reads,
    finds: recording.finds,
    textures: recording.textures
  }
}

/** The context a recording context reads through; any other context itself. */
export function baseThumbnailContext(context: ThumbnailContext): ThumbnailContext {
  return recordings.get(context)?.base ?? context
}

/** Count files a drawer read through a cache of its own as read by this drawing. */
export function recordThumbnailReads(context: ThumbnailContext, paths: Iterable<string>) {
  const reads = recordings.get(context)?.reads
  if (reads) for (const path of paths) reads.add(path)
}

const sameAnswer = (
  paths: ReadonlyArray<string | null> | null,
  held: ReadonlyArray<string | null>
) => !!paths && paths.length === held.length && paths.every((path, index) => path === held[index])

/** Whether the lookups a stored drawing made still answer the same. */
async function findsHold(context: ThumbnailContext, stored: StoredThumbnail) {
  const finds = stored.finds ?? []
  const textures = stored.textures ?? []
  if (textures.length > 0 && !context.requestTextureFiles) return false
  if (finds.length === 0 && textures.length === 0) return true
  const [findResults, textureResults] = await Promise.all([
    Promise.all(
      finds.map(async find =>
        sameAnswer(await context.requestLightningFind(find.params).catch(() => null), find.paths)
      )
    ),
    Promise.all(
      textures.map(async find =>
        sameAnswer(
          await context.requestTextureFiles!(find.references).catch(() => null),
          find.paths
        )
      )
    )
  ])
  return findResults.every(Boolean) && textureResults.every(Boolean)
}

type Entry = {
  /** Null while rendering. */
  result: Thumbnail | null | undefined
  promise: Promise<Thumbnail | null>
  revision: number | undefined
  /** Stems of the files the drawing read, as it reads them. */
  reads: Set<string>
  /** Stems changed while drawing, or every project file (`all`). */
  changed: Set<string> | 'all' | null
  waiters: number
  controller: AbortController
  /** The drawing of a newer revision this one's waiters get instead. */
  replacedBy?: Entry
  incomplete?: boolean
}

/** The drawing an entry's waiters get: itself, or what replaced it. */
function current(entry: Entry): Entry {
  while (entry.replacedBy) entry = entry.replacedBy
  return entry
}

const abortError = (signal: AbortSignal) =>
  signal.reason ?? new DOMException('The thumbnail was no longer needed.', 'AbortError')

/**
 * A visual as the feature drawers draw it flat: a block's icon, or a
 * sprite, structure or model's item icon (pixel art, except structures).
 * Models in a viewport or a model render are the caller's; thumbnails and
 * interactive views share the rest.
 */
export async function drawFlatVisual(
  visual: FeatureVisual,
  input: {
    context: ThumbnailContext
    release: VanillaVersion | null
    drawers: ThumbnailDrawers
    decode(path: string, bytes: Uint8Array): Promise<ImageData>
    encodePng(image: ImageData): Promise<Uint8Array>
    blockSize: number
  }
): Promise<Thumbnail | null> {
  const { context, drawers } = input
  if (visual.type === 'block') {
    if (!drawers.block) return null
    const png = await drawers.block({
      context,
      release: input.release,
      identifier: visual.identifier,
      size: input.blockSize
    })
    return png ? { png, pixelated: false } : null
  }
  const structure = drawers.structure
  // The renderer (textures, Molang, model geometry) loads with the first thumbnail,
  // not with the workbench.
  const { featureVisualImage } = await import('~/shared/featureVisuals/renderFeatureVisual')
  const image = await featureVisualImage(visual, {
    readBytes: path => context.readBytes(path).catch(() => null),
    decode: input.decode,
    encodePng: input.encodePng,
    parseJsonc: text => context.parseJsonc(text),
    ...(structure ? { renderStructure: bytes => structure({ bytes }) } : {})
  })
  return image
    ? { png: await input.encodePng(image), pixelated: visual.type !== 'structure' }
    : null
}

/** Times a drawing that a change overtook is drawn again before it is kept as it is. */
const REDRAWS = 2
/** Settled thumbnails kept in memory; the least recently asked for go first. */
export const ENTRY_LIMIT = 512

export function createFeatureThumbnails(sources: FeatureThumbnailSources): FeatureThumbnails {
  /** In least recently asked for order. */
  const entries = new Map<string, Entry>()
  const slots = createSlots(CONCURRENCY)
  let currentRevision: number | undefined

  /** A new index revision: drop the drawings of older ones that finished. */
  function dropStale(revision: number) {
    for (const [key, entry] of entries)
      if (entry.revision !== revision && entry.result !== undefined) entries.delete(key)
  }

  /** Keep at most {@link ENTRY_LIMIT} entries, evicting the least recently asked for finished ones. */
  function evict() {
    if (entries.size <= ENTRY_LIMIT) return
    for (const [key, entry] of entries) {
      if (entry.result === undefined) continue
      entries.delete(key)
      if (entries.size <= ENTRY_LIMIT) return
    }
  }

  /** Whether a change since the drawing started touched what it read. */
  function overtaken(entry: Entry) {
    const changed = entry.changed
    if (!changed) return false
    if (changed === 'all') return [...entry.reads].some(read => !isVanillaResourcePath(read))
    return [...entry.reads].some(read => changed.has(read))
  }

  async function draw(
    context: ThumbnailContext,
    visual: FeatureVisual,
    release: VanillaVersion | null
  ): Promise<Thumbnail | null> {
    const { drawers } = sources
    if (visual.type === 'model') {
      const model = await drawers
        .model?.({ context, owner: visual.owner, size: MODEL_SIZE })
        .catch(() => null)
      if (model) return { png: await sources.encodePng(model), pixelated: false }
    }
    return drawFlatVisual(visual, {
      context,
      release,
      drawers,
      decode: sources.decode,
      encodePng: sources.encodePng,
      blockSize: BLOCK_SIZE
    })
  }

  async function render(
    context: ThumbnailContext,
    path: string,
    release: VanillaVersion | null,
    entry: Entry
  ): Promise<Thumbnail | null> {
    const { signal } = entry.controller
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      entry.changed = null
      entry.incomplete = false
      const thumbnail = await renderOnce(context, path, release, entry)
      if (!overtaken(entry) || attempt >= REDRAWS) return thumbnail
    }
  }

  async function renderOnce(
    context: ThumbnailContext,
    path: string,
    release: VanillaVersion | null,
    entry: Entry
  ): Promise<Thumbnail | null> {
    // Nobody waits any more, or a newer revision replaced this drawing: stop
    // between steps instead of drawing for nobody.
    const { signal } = entry.controller
    const visual = (await context.requestFeatureVisual?.(path)) ?? { type: 'none' as const }
    signal.throwIfAborted()
    const files = visualPaths(visual)
    for (const read of files) entry.reads.add(stem(read))
    if (visual.type === 'none') return null
    const store = sources.store
    const key =
      store && release && files.length && files.every(isVanillaResourcePath)
        ? await vanillaThumbnailKey(visual, release)
        : null
    if (key) {
      const stored = await store!.read(key).catch(() => null)
      signal.throwIfAborted()
      if (stored && (await findsHold(context, stored))) {
        for (const read of stored.reads ?? []) entry.reads.add(stem(read))
        return { png: stored.png, pixelated: stored.pixelated }
      }
      signal.throwIfAborted()
    }
    const recording = recordingContext(context)
    const thumbnail = await draw(recording.context, visual, release)
    signal.throwIfAborted()
    for (const read of recording.reads) entry.reads.add(stem(read))
    entry.incomplete = recording.incomplete
    if (entry.incomplete) return thumbnail
    // Kept for every project only when nothing it read or found is the project's.
    const vanillaOnly =
      [...recording.reads].every(isVanillaResourcePath) &&
      recording.finds.every(find => find.paths.every(isVanillaResourcePath)) &&
      recording.textures.every(find =>
        find.paths.every(path => !path || isVanillaResourcePath(path))
      )
    if (key && thumbnail && vanillaOnly)
      await store!
        .write(key, {
          ...thumbnail,
          reads: [...recording.reads],
          finds: recording.finds,
          textures: recording.textures
        })
        .catch(() => {})
    return thumbnail
  }

  async function thumbnail(ref: ThumbnailRef, signal?: AbortSignal): Promise<Thumbnail | null> {
    signal?.throwIfAborted()
    const context = sources.context()
    if (!context) return null
    const release = await sources.release().catch(() => null)
    signal?.throwIfAborted()
    if (ref.source === 'vanilla' && !release) return null
    const path = ref.source === 'vanilla' ? vanillaResourcePath(release!, ref.path) : ref.path
    const revision = context.revision?.()
    // A project feature reads the selected release under it (a vanilla
    // texture, geometry or parent), so a release switch is a new key too.
    const releaseKey = release ? `${release.edition}/${release.version}/${release.revision}` : ''
    const key = `${ref.source}\0${releaseKey}\0${path}`
    if (revision !== undefined && revision !== currentRevision) {
      currentRevision = revision
      dropStale(revision)
    }
    let entry = entries.get(key)
    // Another index revision draws again, also over a drawing still running:
    // that drawing stops, and whoever waits for it gets the new one.
    let replaced: Entry | undefined
    if (entry && entry.revision !== revision) {
      entries.delete(key)
      if (entry.result === undefined) replaced = entry
      entry = undefined
    }
    if (entry) {
      // Most recently asked for: last to be evicted.
      entries.delete(key)
      entries.set(key, entry)
    }
    if (!entry) {
      const controller = new AbortController()
      const created: Entry = {
        result: undefined,
        promise: Promise.resolve(null),
        revision,
        reads: new Set([stem(path)]),
        changed: null,
        waiters: 0,
        controller
      }
      created.promise = slots
        .run(() => render(context, path, release, created), controller.signal)
        .then(
          result => {
            if (created.replacedBy) return created.replacedBy.promise
            created.result = result
            if ((created.incomplete || overtaken(created)) && entries.get(key) === created)
              entries.delete(key)
            created.changed = null
            return result
          },
          cause => {
            // Failures render again on the next request; only results are kept.
            if (entries.get(key) === created) entries.delete(key)
            if (created.replacedBy) return created.replacedBy.promise
            if (controller.signal.aborted) throw cause
            return null
          }
        )
      entries.set(key, (entry = created))
      if (replaced) {
        created.waiters += replaced.waiters
        replaced.replacedBy = created
        replaced.controller.abort(
          new DOMException('A newer index revision replaced the thumbnail.', 'AbortError')
        )
      }
      evict()
    }
    if (entry.result !== undefined) return entry.result
    return wait(key, entry, signal)
  }

  /**
   * Share one render between callers. Each caller's signal releases only
   * its own wait; the render stops once nobody waits for it.
   */
  function wait(key: string, entry: Entry, signal?: AbortSignal): Promise<Thumbnail | null> {
    entry.waiters++
    if (!signal)
      return entry.promise.finally(() => {
        current(entry).waiters--
      })
    return new Promise<Thumbnail | null>((resolve, reject) => {
      const release = () => {
        signal.removeEventListener('abort', abort)
        current(entry).waiters--
      }
      const abort = () => {
        release()
        const live = current(entry)
        if (live.waiters === 0 && live.result === undefined) {
          if (entries.get(key) === live) entries.delete(key)
          live.controller.abort(abortError(signal))
        }
        reject(abortError(signal))
      }
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      entry.promise.then(
        result => {
          if (signal.aborted) return
          release()
          resolve(result)
        },
        cause => {
          if (signal.aborted) return
          release()
          reject(cause)
        }
      )
    })
  }

  function invalidate(paths?: readonly string[]) {
    const changed = paths && new Set(paths.map(stem))
    for (const [key, entry] of entries) {
      if (entry.result === undefined) {
        // Still drawing: what it reads is not all known yet, so remember the
        // change; the drawing draws again when it read a changed file.
        if (!changed || entry.changed === 'all') entry.changed = 'all'
        else {
          const pending: Set<string> = entry.changed ?? new Set()
          for (const read of changed) pending.add(read)
          entry.changed = pending
        }
        continue
      }
      const drop = changed
        ? [...entry.reads].some(read => changed.has(read))
        : [...entry.reads].some(read => !isVanillaResourcePath(read))
      if (drop) entries.delete(key)
    }
    for (const listener of [...invalidated]) listener()
  }

  const invalidated = new Set<() => void>()
  function onInvalidate(listener: () => void) {
    invalidated.add(listener)
    return () => void invalidated.delete(listener)
  }

  return { thumbnail, invalidate, onInvalidate }
}

/**
 * `context` with in-memory files over its reads, such as a draft's edited
 * JSON shown before it is written. Overrides win over buffers, project and
 * vanilla alike; the visual itself still comes from the index.
 */
export function overrideFiles(
  context: ThumbnailContext,
  files: Readonly<Record<string, string | Uint8Array>>
): ThumbnailContext {
  const bytes = (value: string | Uint8Array) =>
    typeof value === 'string' ? new TextEncoder().encode(value) : value
  const text = (value: string | Uint8Array) =>
    typeof value === 'string' ? value : new TextDecoder().decode(value)
  return {
    ...context,
    readBytes: path =>
      path in files ? Promise.resolve(bytes(files[path]!)) : context.readBytes(path),
    readText: path => (path in files ? Promise.resolve(text(files[path]!)) : context.readText(path))
  }
}
