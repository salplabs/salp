/**
 * One effect set per open entity: the particle documents and sound samples
 * for every short name the entity's clips and controller states can fire,
 * plus the open animation document's. Names are resolved once and kept
 * across document reloads; only names that are new, or whose owner or files
 * changed, are resolved again. The timeline and Play read the same documents
 * and samples but keep their own particle runtimes and sound players, because
 * their clocks differ.
 */
import type { AssetChange, AssetChangeListener } from '@salplabs/asset-source'
import { captureOwnedOperation, type CapturedOperation } from '@salplabs/ide-core/workspace'
import type { ParticleDocument } from '@salplabs/particle-renderer/core'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import { assetPathsMatch } from '~/shared/preview/assetStore'
import type { MissingAsset } from '~/shared/preview/missingAssets'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  particleIdentifierFromJson,
  particleTexturePath,
  readParticleEffect
} from './animationEffects'
import {
  createAnimationSoundPlayer,
  resolveSoundEffects,
  soundDefinitionPathForOwner,
  type AnimationSoundPlayer,
  type AnimationSoundSample
} from './animationSounds'

export type EffectNames = { particles: readonly string[]; sounds: readonly string[] }

/** The client entities or attachables whose short names resolve the effects. */
export type EffectOwners = { paths: readonly string[]; seed?: string }

/** Who asks for names (and owners): the entity Play runs, or the open animation document. */
type EffectSource = 'entity' | 'document'

export type EntityEffectSetContext = Pick<
  ModelPreviewContext,
  | 'readText'
  | 'readBytes'
  | 'parseJsonc'
  | 'requestLightningFind'
  | 'listFiles'
  | 'assetStore'
  | 'subscribeAssetChanges'
  | 'captureOperation'
>

/** A viewer layer the set feeds: the editor's (timeline) or the entity's (Play). */
export type EffectLayer = 'editor' | 'entity'

/** What a viewer exposes for a layer to read the set's effects. */
export type EffectLayerViewer = {
  setParticleEffects?: (effects: ReadonlyMap<string, ParticleDocument>) => void
  particleEffectsLoaded?: (names: readonly string[]) => void
  /**
   * Spawn `layer`'s particles into `runtime` and play its sounds through
   * `player`; the viewer owns both. False when the viewer is gone.
   */
  setEffectLayer?: (layer: EffectLayer, effects: EffectLayerParts) => boolean
  /** Detach `layer`'s parts while they are still these; reports which it detached and disposed. */
  clearEffectLayer?: (
    layer: EffectLayer,
    expected: EffectLayerParts
  ) => { runtime: boolean; player: boolean }
}

type EffectLayerParts = { runtime?: ParticleRuntime; player?: AnimationSoundPlayer }

export type EntityEffectSet = {
  /** Particle documents by short name, and by the identifier each declares. */
  readonly particles: ReadonlyMap<string, ParticleDocument>
  /** Sound samples by short name. */
  readonly sounds: ReadonlyMap<string, AnimationSoundSample[]>
  /** False once disposed or its project retired; create a new set then. */
  isCurrent(): boolean
  /** Set `source`'s owners; the entity's win over the document's. Changing them re-resolves every name. */
  setOwners(source: EffectSource, owners: EffectOwners | null): Promise<void>
  /** Whether the entity named its owner, so the document's owners are not used. */
  hasEntityOwner(): boolean
  /** The owner files whose short names resolve the effects now. */
  owners(): EffectOwners
  /** Replace the names `source` needs; resolves once they loaded or failed to. */
  require(source: EffectSource, names: EffectNames): Promise<void>
  /** What the needed names stand for and no file has. */
  missing(): MissingAsset[]
  /** Call `listener` after each pass over the needed names, including ones a file change started. */
  onResolved(listener: () => void): () => void
  /**
   * Feed `viewer`'s `layer` from this set: a particle runtime and a sound
   * player of its own over the shared documents and samples. Attaching an
   * attached layer again keeps the first attachment.
   */
  attach(
    viewer: EffectLayerViewer,
    layer: EffectLayer,
    options?: { onSoundError?: (message: string) => void; createSoundPlayer?: SoundPlayerFactory }
  ): () => void
  /** Detach every layer attached to `viewer`, as it goes away. */
  detachViewer(viewer: EffectLayerViewer): void
  /** Silence `layer`'s voices on every viewer, playing or still loading. */
  stopSounds(layer: EffectLayer): void
  dispose(): void
}

type SoundPlayerFactory = typeof createAnimationSoundPlayer

export const NO_NAMES: EffectNames = { particles: [], sounds: [] }
const SOUND_PATH = /(?:^|\/)sounds\//i

/** `listen` lets a view that is hidden wait with the changes. */
export function createEntityEffectSet(
  context: EntityEffectSetContext,
  listen = (listener: AssetChangeListener) => listener
): EntityEffectSet {
  let disposed = false
  const lifetime: CapturedOperation =
    context.captureOperation?.(() => !disposed) ??
    captureOwnedOperation({ owner: context, generation: 0, isCurrent: () => !disposed })

  const sources = new Map<EffectSource, EffectNames>()
  const ownersBySource = new Map<EffectSource, EffectOwners>()
  let owners: EffectOwners = { paths: [] }
  /** The simulation, loaded with the first particle: most entities have none. */
  let particleRuntime: typeof import('./particleEffectRuntime') | undefined

  const particles = new Map<string, ParticleDocument>()
  /**
   * Each resolved particle name's document and the identifier it declares.
   * `particles` is derived from these: every short name, and every identifier
   * no short name claims (`refill`).
   */
  const particleEntries = new Map<
    string,
    { path: string; document: ParticleDocument; identifier: string | null }
  >()
  const sounds = new Map<string, AnimationSoundSample[]>()
  const missingParticles = new Map<string, MissingAsset>()
  const missingSounds = new Map<string, MissingAsset>()

  let allDirty = false
  let soundsDirty = false
  let epoch = 0

  const runtimes = new Set<ParticleRuntime>()
  const loadedListeners = new Set<(names: readonly string[]) => void>()
  const resolvedListeners = new Set<() => void>()
  type Attachment = {
    detach: () => void
    parts: EffectLayerParts
    /** Read when a sound fails, so a later attach can point errors elsewhere. */
    onSoundError?: (message: string) => void
  }
  const attachments = new Map<EffectLayerViewer, Map<EffectLayer, Attachment>>()

  // Per-path subscriptions, only when the context has no project-wide change stream.
  const watched = new Map<string, () => void>()
  /** Texture paths each particle document renders, for per-path watching. */
  const texturePaths = new Map<string, string>()
  let subscribed = false

  let queue: Promise<void> = Promise.resolve()
  let pending: Promise<void> | null = null

  function wanted(kind: keyof EffectNames): Set<string> {
    const names = new Set<string>()
    for (const source of sources.values()) for (const name of source[kind]) names.add(name)
    return names
  }

  function schedule(): Promise<void> {
    if (pending) return pending
    const next = queue.then(() => {
      pending = null
      return sync()
    })
    // Callers wait for the effects, never for a failure: what failed stays unresolved.
    pending = next.catch(() => undefined)
    queue = pending
    return pending
  }

  /**
   * Fill `key` from the entry that owns it: the short name itself, else the
   * first entry whose document declares it as identifier. A short name always
   * wins, and an alias it shadowed comes back once that name goes.
   */
  function refill(key: string | null) {
    if (!key) return
    const owner =
      particleEntries.get(key) ??
      [...particleEntries.values()].find(entry => entry.identifier === key)
    if (owner) particles.set(key, owner.document)
    else particles.delete(key)
  }

  function setParticle(name: string, document: ParticleDocument & { path: string }) {
    const previous = particleEntries.get(name)
    const identifier = particleIdentifierFromJson(document.source)
    particleEntries.set(name, { path: document.path, document, identifier })
    refill(name)
    refill(identifier)
    if (previous?.identifier !== identifier) refill(previous?.identifier ?? null)
  }

  function removeParticle(name: string) {
    const entry = particleEntries.get(name)
    if (!entry) return
    particleEntries.delete(name)
    refill(name)
    refill(entry.identifier)
  }

  /** Run passes until one finishes with the owners it started with. */
  async function sync(): Promise<void> {
    while (await syncPass()) {
      // The owners changed during the pass: resolve every name again.
    }
  }

  /** One resolution pass; true when the owners changed meanwhile and it must run again. */
  async function syncPass(): Promise<boolean> {
    if (!lifetime.isCurrent()) return false
    subscribe()
    const neededParticles = wanted('particles')
    const neededSounds = wanted('sounds')
    for (const name of [...particleEntries.keys()])
      if (!neededParticles.has(name)) removeParticle(name)
    for (const name of [...sounds.keys()]) if (!neededSounds.has(name)) sounds.delete(name)
    for (const name of [...missingParticles.keys()])
      if (!neededParticles.has(name)) missingParticles.delete(name)
    for (const name of [...missingSounds.keys()])
      if (!neededSounds.has(name)) missingSounds.delete(name)

    const everything = allDirty
    allDirty = false
    // Unresolved names are tried again: the file they name may exist by now.
    const particleTodo = [...neededParticles].filter(
      name => everything || !particleEntries.has(name)
    )
    const soundTodo = [...neededSounds].filter(
      name => everything || soundsDirty || !sounds.has(name)
    )
    soundsDirty = false
    if (particleTodo.length === 0 && soundTodo.length === 0) {
      refreshWatches()
      for (const listener of [...resolvedListeners]) listener()
      return false
    }

    const started = epoch
    const { paths, seed } = owners
    const [particleResults, soundResult, simulation] = await Promise.all([
      Promise.all(particleTodo.map(name => readParticleEffect(context, name, paths))),
      soundTodo.length
        ? resolveSoundEffects(context, soundTodo, paths, seed).catch(() => null)
        : Promise.resolve(null),
      // Without it only the particles are missing, and the next pass tries again.
      neededParticles.size ? import('./particleEffectRuntime').catch(() => undefined) : undefined
    ])
    if (!lifetime.isCurrent()) return false
    if (simulation && !particleRuntime) {
      particleRuntime = simulation
      addMissingRuntimes()
    }
    // Owners changed meanwhile: callers wait for the pass that uses the new ones.
    if (started !== epoch) return true

    const loaded: string[] = []
    particleTodo.forEach((name, index) => {
      if (!wanted('particles').has(name)) return
      removeParticle(name)
      const result = particleResults[index]!
      if ('kind' in result) {
        missingParticles.set(name, result)
        return
      }
      missingParticles.delete(name)
      setParticle(name, result)
      loaded.push(name)
    })
    for (const name of soundTodo) {
      if (!wanted('sounds').has(name)) continue
      const samples = soundResult?.sounds.get(name)
      if (samples) sounds.set(name, samples)
      else sounds.delete(name)
      const missing = soundResult?.missing.get(name)
      if (missing) missingSounds.set(name, missing)
      else missingSounds.delete(name)
    }
    await refreshTextures(loaded)
    if (!lifetime.isCurrent()) return false
    refreshWatches()
    if (loaded.length) for (const listener of [...loadedListeners]) listener(loaded)
    for (const listener of [...resolvedListeners]) listener()
    return false
  }

  async function refreshTextures(names: readonly string[]) {
    if (context.subscribeAssetChanges || !context.assetStore) return
    for (const name of names) {
      const entry = particleEntries.get(name)
      if (!entry) continue
      const texture = particleTexturePath(entry.document.source)
      if (!texture) {
        texturePaths.delete(entry.path)
        continue
      }
      try {
        const asset = await context.assetStore.resolveAssetReference(texture, entry.path)
        if (!asset) continue
        texturePaths.set(entry.path, asset.resolvedPath)
        asset.release()
      } catch {
        // An unreadable texture leaves the particle without that watch.
      }
    }
  }

  function subscribe() {
    if (subscribed || !context.subscribeAssetChanges) return
    subscribed = true
    lifetime.own(context.subscribeAssetChanges(changed))
  }

  /** Without a change stream, watch each file the set's effects come from. */
  function refreshWatches() {
    if (context.subscribeAssetChanges || !context.assetStore || !lifetime.isCurrent()) return
    const paths = new Set<string>()
    for (const path of owners.paths) {
      paths.add(path)
      const definitions = soundDefinitionPathForOwner(path)
      if (definitions) paths.add(definitions)
    }
    for (const { path } of particleEntries.values()) {
      paths.add(path)
      const texture = texturePaths.get(path)
      if (texture) paths.add(texture)
    }
    for (const samples of sounds.values()) for (const sample of samples) paths.add(sample.path)
    for (const [path, release] of [...watched])
      if (!paths.has(path)) {
        watched.delete(path)
        release()
      }
    for (const path of paths) {
      if (watched.has(path)) continue
      const store = context.assetStore
      const release = lifetime.own(
        store.subscribeAsset([path], change => {
          const isParticle = [...particleEntries.values()].some(entry =>
            assetPathsMatch(entry.path, change.path)
          )
          changed(isParticle ? { ...change, kind: 'particle' } : change)
        })
      )
      watched.set(path, release)
    }
  }

  const changed = listen(change => void onAssetChange(change))
  async function onAssetChange(change: AssetChange) {
    if (!lifetime.isCurrent()) return
    const path = change.path.replace(/\\/g, '/')
    if (owners.paths.some(owner => sameDocumentPath(owner, path))) {
      // The owner's mappings may name other files now.
      allDirty = true
      void schedule()
      return
    }
    if (SOUND_PATH.test(path) && wanted('sounds').size) {
      soundsDirty = true
      void schedule()
    }
    if (change.kind !== 'texture' && change.kind !== 'particle') return
    if (change.kind === 'texture') context.assetStore?.invalidateAsset(change.path)
    let content = change.kind === 'particle' && change.parseDraft ? undefined : change.content
    if (change.kind === 'particle' && (change.parseDraft || typeof content === 'string')) {
      try {
        content = await (change.parseDraft?.() ?? context.parseJsonc(content as string))
      } catch {
        return
      }
      if (!lifetime.isCurrent()) return
    }
    if (change.kind === 'particle') updateParticleSource(change.path, content)
    const updates = [...runtimes].map(runtime =>
      runtime.sourceUpdated({
        path: change.path,
        kind: change.kind,
        revision: change.revision,
        content
      })
    )
    await Promise.all(updates)
    if (change.kind === 'particle') {
      const names = [...particleEntries]
        .filter(([, entry]) => assetPathsMatch(entry.path, change.path))
        .map(([name]) => name)
      await refreshTextures(names)
      refreshWatches()
    }
  }

  /** Point every name whose document is `path` at its new source. */
  function updateParticleSource(path: string, content: unknown) {
    const source =
      content && typeof content === 'object' && 'source' in content
        ? (content as { source: unknown }).source
        : content
    if (!source || typeof source !== 'object' || !('particle_effect' in source)) return
    for (const [name, entry] of [...particleEntries]) {
      if (!assetPathsMatch(entry.path, path)) continue
      // An edited identifier moves its alias too.
      setParticle(name, { path: entry.path, source: source as Record<string, unknown> })
    }
  }

  function createRuntime({ createParticleRuntime }: NonNullable<typeof particleRuntime>) {
    const runtime = createParticleRuntime(context)
    const dispose = runtime.dispose.bind(runtime)
    let released = false
    runtime.dispose = () => {
      if (released) return
      released = true
      runtimes.delete(runtime)
      dispose()
    }
    runtimes.add(runtime)
    return runtime
  }

  /** Give the layers that were attached before the simulation loaded a runtime. */
  function addMissingRuntimes() {
    for (const [viewer, layers] of attachments)
      for (const [layer, { parts }] of layers) {
        if (!viewer.setEffectLayer || !particleRuntime) continue
        parts.runtime = createRuntime(particleRuntime)
        viewer.setEffectLayer(layer, { runtime: parts.runtime })
      }
  }

  function attach(
    viewer: EffectLayerViewer,
    layer: EffectLayer,
    options: {
      onSoundError?: (message: string) => void
      createSoundPlayer?: SoundPlayerFactory
    } = {}
  ): () => void {
    const layers = attachments.get(viewer) ?? new Map<EffectLayer, Attachment>()
    const existing = layers.get(layer)
    if (existing) {
      if (options.onSoundError) existing.onSoundError = options.onSoundError
      return existing.detach
    }
    if (!lifetime.isCurrent()) return () => {}
    viewer.setParticleEffects?.(particles)
    const attachment: Attachment = {
      detach: () => {},
      parts: {},
      onSoundError: options.onSoundError
    }
    if (viewer.setEffectLayer) {
      const create = options.createSoundPlayer ?? createAnimationSoundPlayer
      const runtime = particleRuntime && createRuntime(particleRuntime)
      attachment.parts = {
        runtime,
        player: create(sounds, {
          readBytes: context.readBytes,
          onError: message => attachment.onSoundError?.(message)
        })
      }
      const isTaken = viewer.setEffectLayer(layer, attachment.parts)
      // A viewer that is already gone disposes what it was handed: keep nothing for it.
      if (!isTaken) return () => {}
    }
    const parts = attachment.parts
    // Only the entity layer has controller states, which start their particles as they load.
    const onLoaded = (names: readonly string[]) => viewer.particleEffectsLoaded?.(names)
    if (layer === 'entity') {
      loadedListeners.add(onLoaded)
      // Names that loaded before this layer attached fire now, for states already entered.
      if (particleEntries.size) onLoaded([...particleEntries.keys()])
    }

    const detach = lifetime.own(() => {
      loadedListeners.delete(onLoaded)
      const current = attachments.get(viewer)
      current?.delete(layer)
      if (current?.size === 0) attachments.delete(viewer)
      const { runtime, player } = parts
      let cleared = { runtime: false, player: false }
      try {
        cleared = viewer.clearEffectLayer?.(layer, parts) ?? cleared
      } finally {
        try {
          if (!cleared.runtime) runtime?.dispose()
        } finally {
          if (!cleared.player) player?.dispose()
        }
      }
    })
    attachment.detach = detach
    layers.set(layer, attachment)
    attachments.set(viewer, layers)
    return detach
  }

  function sameOwners(left: EffectOwners, right: EffectOwners) {
    return (
      left.seed === right.seed &&
      left.paths.length === right.paths.length &&
      left.paths.every((path, index) => path === right.paths[index])
    )
  }

  return {
    particles,
    sounds,
    isCurrent: () => lifetime.isCurrent(),
    owners: () => owners,
    hasEntityOwner: () => (ownersBySource.get('entity')?.paths.length ?? 0) > 0,
    setOwners(source, next) {
      if (next && next.paths.length) ownersBySource.set(source, next)
      else ownersBySource.delete(source)
      const effective = ownersBySource.get('entity') ??
        ownersBySource.get('document') ?? { paths: [] }
      if (sameOwners(effective, owners)) return pending ?? Promise.resolve()
      owners = effective
      epoch++
      allDirty = true
      return schedule()
    },
    require(source, names) {
      sources.set(source, names)
      return schedule()
    },
    onResolved(listener) {
      resolvedListeners.add(listener)
      return lifetime.own(() => resolvedListeners.delete(listener))
    },
    missing: () => [...missingParticles.values(), ...missingSounds.values()],
    attach,
    detachViewer(viewer) {
      for (const { detach } of [...(attachments.get(viewer)?.values() ?? [])]) detach()
    },
    stopSounds(layer) {
      for (const layers of attachments.values()) layers.get(layer)?.parts.player?.stop()
    },
    dispose() {
      if (disposed) return
      disposed = true
      sources.clear()
      lifetime.dispose()
    }
  }
}
