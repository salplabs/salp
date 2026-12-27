/**
 * The one way studios, previews and thumbnails read files, in the order the
 * game layers packs: an unsaved buffer, then the project file, then the
 * vanilla release's file at the same pack path. `__vanilla__/` resource
 * paths, which the index answers with for files only vanilla has, read
 * vanilla directly.
 *
 * What to read comes from the layered index (`salp_bedrock::Layers`), which
 * resolves the same order in Rust; this module only reads bytes.
 */
import {
  hostErrorFromUnknown,
  IMAGE_EXTENSIONS,
  type VanillaVersion
} from '@salpland/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { canonicalVanillaPath } from '~/shared/vanillaPackPaths'
import { vanillaPacks } from '~/shared/vanillaPacks'
import { readVanillaFile } from '~/shared/vanillaSource'

/**
 * The vanilla release previews layer under the project: the installed
 * release the Vanilla Packs settings select, or null when none is.
 */
export async function previewRelease(): Promise<VanillaVersion | null> {
  return vanillaPacks.installedRelease()
}

/** Whether a read failed because the file does not exist, not for another reason. */
export function isNotFound(cause: unknown): boolean {
  if (cause && typeof cause === 'object') {
    if ('name' in cause && cause.name === 'NotFoundError') return true
    if ('code' in cause && (cause.code === 'not-found' || cause.code === 'ENOENT')) return true
  }
  return hostErrorFromUnknown(cause).code === 'not-found'
}

/** The vanilla release an index request answers over: a vanilla path's own, else the selected one. */
export function releaseFor(
  path: string | undefined,
  release: () => Promise<VanillaVersion | null> = previewRelease
): Promise<VanillaVersion | null> {
  const vanilla = path ? parseVanillaResourcePath(path) : null
  return vanilla ? Promise.resolve(vanilla.version) : release().catch(() => null)
}

const IMAGE_PATH = new RegExp(`^(.*)\\.(${IMAGE_EXTENSIONS.join('|')})$`, 'i')

/**
 * `path`, then for an image the same stem in the other formats, in the
 * order `salp_bedrock::PackLayer::existing` tries them.
 */
function imageCandidates(path: string): string[] {
  const match = IMAGE_PATH.exec(path)
  if (!match) return [path]
  const extension = match[2]!.toLowerCase()
  return [
    path,
    ...IMAGE_EXTENSIONS.filter(other => other !== extension).map(other => `${match[1]}.${other}`)
  ]
}

/** Readers a layered reader falls back from. */
type LayeredSources = {
  /** An unsaved buffer, else the project file; rejects as not found when neither exists. */
  readBytes?: (path: string) => Promise<Uint8Array>
  readText?: (path: string) => Promise<string>
  /** The project's pack folders, to find vanilla's file at a project pack path. */
  packRoots?: () => Readonly<Record<string, string>>
}

/**
 * The first of `paths` that `read` finds, in their order. All reads start at
 * once; an error that is not a missing file surfaces when every path before
 * it is missing.
 */
async function firstExisting<R>(
  paths: readonly string[],
  read: (path: string) => Promise<R>
): Promise<{ value: R } | null> {
  const probes = paths.map(path =>
    read(path).then(
      value => ({ value }),
      (cause: unknown) => ({ cause })
    )
  )
  for (const probe of probes) {
    const outcome = await probe
    if ('value' in outcome) return outcome
    if (!isNotFound(outcome.cause)) throw outcome.cause
  }
  return null
}

/** Readers that already fall back to vanilla, so layers do not ask twice. */
const layered = new WeakSet<object>()

/**
 * `sources` with reads layered over vanilla: buffer, project, then vanilla
 * at the same pack path. Only a missing file falls back; any other project
 * read error surfaces. A file vanilla lacks too rejects with the project's
 * not-found error.
 */
export function layeredFiles<T extends LayeredSources>(
  sources: T,
  release: () => Promise<VanillaVersion | null> = previewRelease,
  readVanilla: (version: VanillaVersion, path: string) => Promise<Uint8Array> = readVanillaFile
): T {
  if (sources.readBytes && layered.has(sources.readBytes)) return sources
  /** Vanilla's bytes for a canonical path; any failed vanilla read counts as missing. */
  const vanilla = async (
    canonical: string,
    version: VanillaVersion
  ): Promise<Uint8Array | null> => {
    const read = (path: string) => readVanilla(version, path).catch(() => null)
    const [exact, ...siblings] = imageCandidates(canonical)
    const bytes = await read(exact!)
    if (bytes) return bytes
    for (const probe of siblings.map(read)) {
      const sibling = await probe
      if (sibling) return sibling
    }
    return null
  }
  const read = <R>(
    own: ((path: string) => Promise<R>) | undefined,
    decode: (bytes: Uint8Array) => R
  ) =>
    own &&
    (async (path: string): Promise<R> => {
      const virtual = parseVanillaResourcePath(path)
      if (virtual) return readVanilla(virtual.version, virtual.path).then(decode)
      // Index answers are final and read at once; a pack path the index did
      // not give falls back as `Layers::asset` resolves one.
      const [exact, ...siblings] = imageCandidates(path)
      let missing: unknown
      try {
        return await own(exact!)
      } catch (cause) {
        if (!isNotFound(cause)) throw cause
        missing = cause
      }
      const canonical = sources.packRoots ? canonicalVanillaPath(path, sources.packRoots()) : null
      const selected = canonical ? release().catch(() => null) : null
      const sibling = await firstExisting(siblings, own)
      if (sibling) return sibling.value
      const version = await selected
      const bytes = canonical && version ? await vanilla(canonical, version) : null
      if (!bytes) throw missing
      return decode(bytes)
    })
  const readBytes = read(sources.readBytes, bytes => bytes)
  const readText = read(sources.readText, bytes => new TextDecoder().decode(bytes))
  if (readBytes) layered.add(readBytes)
  return { ...sources, ...(readBytes ? { readBytes } : {}), ...(readText ? { readText } : {}) }
}
