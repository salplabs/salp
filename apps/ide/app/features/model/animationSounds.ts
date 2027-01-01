import { mapConcurrent } from '@salplabs/task-queue'
import {
  isVanillaResourcePath,
  parseVanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import { prepareAudioPreview } from '~/workbench/audio/audioPreview'
import type { AnimationDocument } from '@salplabs/editor-model'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { MissingAsset } from '~/shared/preview/missingAssets'

type SoundContext = Pick<
  ModelPreviewContext,
  'readBytes' | 'readText' | 'parseJsonc' | 'requestLightningFind' | 'listFiles' | 'assetStore'
>
type SoundRange = number | [number, number]
export type AnimationSoundSample = {
  path: string
  weight: number
  volume: SoundRange
  pitch: SoundRange
}
export type AnimationSoundPlayer = {
  play: (effect: string, clip: object) => void
  stop: (clip?: object) => void
  dispose: () => void
}
type AudioElement = Pick<
  HTMLAudioElement,
  | 'src'
  | 'volume'
  | 'playbackRate'
  | 'preservesPitch'
  | 'play'
  | 'pause'
  | 'load'
  | 'removeAttribute'
  | 'onended'
  | 'onerror'
>
type SoundVoice = { clip: object; cancelled: boolean; audio?: AudioElement; url?: string }
type SoundPlayerOptions = {
  readBytes: SoundContext['readBytes']
  onError?: (message: string) => void
  /** Called each time the last voice ends or is stopped. */
  onIdle?: () => void
  createAudio?: () => AudioElement
  createUrl?: (blob: Blob) => string
  revokeUrl?: (url: string) => void
  random?: () => number
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function collectSoundEffectNames(document: AnimationDocument): string[] {
  const names = new Set<string>()
  for (const clip of Object.values(document.animations)) {
    for (const value of Object.values(record(clip.extras?.sound_effects) ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) {
        const effect = record(item)?.effect
        if (typeof effect === 'string' && effect.trim()) names.add(effect.trim())
      }
    }
  }
  return [...names]
}

function range(value: unknown, fallback = 1): SoundRange {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(item => typeof item === 'number' && Number.isFinite(item) && item >= 0)
  ) {
    return [Math.min(value[0], value[1]), Math.max(value[0], value[1])]
  }
  const bounds = record(value)
  if (typeof bounds?.min === 'number' && typeof bounds.max === 'number')
    return range([bounds.min, bounds.max], fallback)
  return fallback
}

async function readJson(context: SoundContext, path: string) {
  return context.assetStore
    ? (await context.assetStore.readAssetJson(path)).source
    : record(await context.parseJsonc(await context.readText(path)))
}

export function soundDefinitionPathForOwner(path: string): string | null {
  const match = path.replace(/\\/g, '/').match(/^(.*\/)?(?:entity|attachables)\//i)
  return match ? `${match[1] ?? ''}sounds/sound_definitions.json` : null
}

const SOUND_RESOLVE_CONCURRENCY = 8

/** Resolve these sound short names through the owners' aliases, then their packs' definitions. */
export async function resolveSoundEffects(
  context: SoundContext,
  names: readonly string[],
  ownerPaths: readonly string[],
  seedPath?: string
) {
  const sounds = new Map<string, AnimationSoundSample[]>()
  const unresolved: string[] = []
  /** The unresolved names whose sound no file has, unlike one only the game itself holds. */
  const missing = new Map<string, MissingAsset>()
  const [owners, files] = await Promise.all([
    Promise.all(
      ownerPaths.map(async path => {
        try {
          const root = await readJson(context, path)
          const owner = record(root?.['minecraft:client_entity'] ?? root?.['minecraft:attachable'])
          const geometry = root?.['minecraft:geometry']
          const isGeometry =
            !owner &&
            (Array.isArray(geometry) ||
              record(geometry) !== null ||
              Object.entries(root ?? {}).some(
                ([key, value]) => key.startsWith('geometry.') && record(value) !== null
              ))
          return { path, isGeometry, aliases: record(record(owner?.description)?.sound_effects) }
        } catch {
          return { path, isGeometry: false, aliases: null }
        }
      })
    ),
    context.listFiles ? context.listFiles().catch(() => null) : Promise.resolve(null)
  ])
  // Explicit client-entity/attachable previews keep their own alias namespace,
  // even when several owners share the same animation or geometry identifiers.
  // Invalid or unavailable owners keep that isolation. A recognized geometry
  // document beneath an entity folder can still infer its client-entity owner.
  const seedOwner = owners.find(owner => !owner.isGeometry && owner.path === seedPath)
  const eligibleOwners = seedOwner ? [seedOwner] : owners
  const fileSet = files ? new Set(files) : null
  const jsonCache = new Map<string, Promise<Awaited<ReturnType<typeof readJson>> | null>>()
  const readCachedJson = (path: string) => {
    let pending = jsonCache.get(path)
    if (!pending) {
      pending = readJson(context, path).catch(() => null)
      jsonCache.set(path, pending)
    }
    return pending
  }
  const resolveSample = async (
    value: unknown,
    root: string
  ): Promise<AnimationSoundSample | null> => {
    const entry = record(value)
    const reference = typeof value === 'string' ? value : entry?.name
    if (typeof reference !== 'string') return null
    const relative = reference.trim().replace(/\\/g, '/')
    if (
      !relative ||
      relative.startsWith('/') ||
      relative.includes(':') ||
      relative.split('/').some(part => part === '..' || part === '.')
    )
      return null
    const weight = entry?.weight === undefined ? 1 : entry.weight
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) return null
    const candidates = /\.(?:ogg|wav|fsb|mp3|m4a|flac)$/i.test(relative)
      ? [`${root}${relative}`]
      : ['ogg', 'wav', 'fsb', 'mp3'].map(extension => `${root}${relative}.${extension}`)
    let asset = fileSet ? candidates.find(candidate => fileSet.has(candidate)) : undefined
    if (!asset) {
      // A file the project does not list can still be vanilla's, whose samples are all FSB banks.
      const unlisted = candidates.filter(candidate => !fileSet || candidate.endsWith('.fsb'))
      for (const candidate of unlisted) {
        try {
          await context.readBytes(candidate)
          asset = candidate
          break
        } catch {
          /* Try the next format. */
        }
      }
    }
    return asset
      ? {
          path: asset,
          weight,
          volume: range(entry?.volume),
          pitch: range(entry?.pitch)
        }
      : null
  }
  // Bounded: each name asks the index, and without a file list every sample
  // variant probes its formats with full asset reads.
  const resolved = await mapConcurrent(names, SOUND_RESOLVE_CONCURRENCY, async name => {
    const owner = eligibleOwners.find(entry => typeof entry.aliases?.[name] === 'string')
    // Bedrock event short names are owner aliases, not filenames or global IDs.
    if (!owner && (owners.length > 0 || !/[.:]/.test(name)))
      return { name, samples: null, missing: name }
    const identifier = owner ? String(owner.aliases![name]).trim() : name
    const ownerDefinition = owner ? soundDefinitionPathForOwner(owner.path) : null
    const packRoot = ownerDefinition?.slice(0, -'sounds/sound_definitions.json'.length)
    const paths = [
      ...(packRoot !== undefined ? [`${packRoot}sounds/sound_definitions.json`] : []),
      ...(await context
        .requestLightningFind({
          fileType: 'soundDefinition',
          cacheKey: 'identifier',
          matches: [identifier],
          fetchAll: true
        })
        .catch(() => []))
    ]
    const definitions: Array<{ path: string; root: string }> = []
    for (const path of new Set(paths)) {
      // An owner's alias belongs to its own resource pack, over vanilla's. Never borrow a
      // same-named definition from another pack when the local asset is absent.
      const normalizedPath = path.replace(/\\/g, '/')
      if (
        packRoot !== undefined &&
        normalizedPath !== `${packRoot}sounds/sound_definitions.json` &&
        !parseVanillaResourcePath(normalizedPath)
      )
        continue
      const root = normalizedPath.match(/^(.*)sounds\/sound_definitions\.json$/i)?.[1]
      if (root === undefined) continue
      definitions.push({ path, root })
    }
    const sources = await Promise.all(definitions.map(({ path }) => readCachedJson(path)))
    let inGame = false
    for (let index = 0; index < definitions.length; index++) {
      const { path, root } = definitions[index]!
      const source = sources[index]
      const definition = record(record(source?.sound_definitions)?.[identifier])
      if (!Array.isArray(definition?.sounds)) continue
      const samples = (
        await mapConcurrent(definition.sounds, SOUND_RESOLVE_CONCURRENCY, value =>
          resolveSample(value, root)
        )
      ).filter((sample): sample is AnimationSoundSample => sample !== null)
      if (samples.length) return { name, samples }
      inGame ||= isVanillaResourcePath(path)
    }
    return { name, samples: null, missing: inGame ? undefined : identifier }
  })
  for (const { name, samples, missing: identifier } of resolved) {
    if (samples) sounds.set(name, samples)
    else unresolved.push(name)
    if (identifier) missing.set(name, { kind: 'sound', name: identifier })
  }
  return { sounds, unresolved, missing }
}

/** Own each voice and pending read so transport changes cannot leave audio playing. */
export function createAnimationSoundPlayer(
  sounds: ReadonlyMap<string, AnimationSoundSample[]>,
  options: SoundPlayerOptions
): AnimationSoundPlayer {
  const createAudio = options.createAudio ?? (() => new Audio())
  const createUrl = options.createUrl ?? (blob => URL.createObjectURL(blob))
  const revokeUrl = options.revokeUrl ?? (url => URL.revokeObjectURL(url))
  const random = options.random ?? Math.random
  const voices = new Set<SoundVoice>()
  let disposed = false
  const failed = new Set<string>()
  const report = (effect: string, error: unknown) => {
    if (failed.has(effect)) return
    failed.add(effect)
    const blocked = error instanceof Error && error.name === 'NotAllowedError'
    options.onError?.(
      blocked
        ? 'Sound playback was blocked. Press Play after allowing audio in your browser.'
        : `Sound preview unavailable for "${effect}": ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const release = (voice: SoundVoice) => {
    if (voice.cancelled) return
    voice.cancelled = true
    if (voice.audio) {
      voice.audio.onended = null
      voice.audio.onerror = null
      voice.audio.pause()
      voice.audio.removeAttribute('src')
      voice.audio.load()
    }
    if (voice.url) revokeUrl(voice.url)
    voices.delete(voice)
    if (voices.size === 0) options.onIdle?.()
  }
  const stop = (clip?: object) => {
    for (const voice of voices) if (!clip || voice.clip === clip) release(voice)
    // Stopping everything ends a playback; the next one reports its failures again.
    if (!clip) failed.clear()
  }
  const onVisibilityChange = () => {
    if (document.hidden) stop()
  }
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', onVisibilityChange)
  return {
    play(effect, clip) {
      if (disposed) return
      const samples = sounds.get(effect)
      if (!samples?.length) return
      const totalWeight = samples.reduce((total, sample) => total + sample.weight, 0)
      let selection = random() * totalWeight
      const sample =
        samples.find(sample => {
          selection -= sample.weight
          return selection < 0
        }) ?? samples.at(-1)!
      const sampleRange = (value: SoundRange) =>
        typeof value === 'number' ? value : value[0] + random() * (value[1] - value[0])
      // Bedrock permits up to 32 concurrent sounds, including pending voices.
      if (voices.size >= 32) release(voices.values().next().value!)
      const voice: SoundVoice = { clip, cancelled: false }
      voices.add(voice)
      void (async () => {
        try {
          const bytes = await options.readBytes(sample.path)
          if (voice.cancelled || disposed) return
          const blob = prepareAudioPreview(bytes, sample.path)
          if (voice.cancelled || disposed) return
          voice.url = createUrl(blob)
          const audio = (voice.audio = createAudio())
          audio.src = voice.url
          audio.volume = Math.min(1, Math.max(0, sampleRange(sample.volume)))
          audio.playbackRate = Math.min(16, Math.max(0.0625, sampleRange(sample.pitch)))
          audio.preservesPitch = false
          audio.onended = () => release(voice)
          audio.onerror = () => {
            if (!voice.cancelled) {
              report(effect, new Error(`Could not decode ${sample.path}`))
              release(voice)
            }
          }
          await audio.play()
        } catch (error) {
          if (!voice.cancelled && !disposed) report(effect, error)
          release(voice)
        }
      })()
    },
    stop,
    dispose() {
      if (disposed) return
      disposed = true
      stop()
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }
}
