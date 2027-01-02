import { untilAborted } from '@salplabs/task-queue'
import { isTextFilePath } from '@salplabs/ide-runtime/browser'
import {
  classifyFeatureMembers,
  decodeUtf8,
  featureCopyTargets,
  projectFeatureSource,
  type FeatureCopySource,
  type FeatureMemberClass
} from '@salplabs/ide-runtime/browser/feature-copy'
import type {
  FeatureCatalogEntry,
  FeatureDuplicateRule,
  FeatureGroup,
  OpenedProject,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { readableName } from '@salplabs/json-source'
import {
  featureBaseOf,
  featureKindPlural,
  featureKinds,
  type FeatureBase,
  type FeatureBaseRef,
  type FeatureCreateRequest,
  type FeatureGenerator,
  type FeatureInspection,
  type FeatureSource,
  type FeatureVanillaSource,
  suggestFeatureIdentity
} from '~/project/featurePlanning'
import {
  isVanillaSourcePath,
  vanillaPackRelativePath,
  vanillaProjectPath,
  vanillaProjectPathUnavailableReason
} from '~/vanillaPacks/vanillaPackPaths'
import { createFilePlan } from '~/files/filePlan'
import { type ProjectFilePublisher } from '~/files/projectFiles'
import type { ProjectOperation } from '~/project/projectOperation'
import { type featureRoots } from './featureOrigins'
import { featureKindSettings, mergeFeatureSettings, scanFeatureSettings } from './featureSettings'

export type FeaturePlannerOptions = {
  project(): OpenedProject | null
  documents: Pick<
    WorkspaceDocuments,
    'controller' | 'getResource' | 'readResourceSource' | 'resources'
  >
  /** The project's pack roots by type; a pack the project lacks is absent. */
  packRoots(): Readonly<Record<string, string | undefined>>
  /** The project namespace for suggested identifiers, such as `demo`. */
  namespace(): string
  /**
   * Bases of a kind in the project, from the language session's index (it
   * follows unsaved buffers).
   */
  projectCatalog(kind: string): Promise<FeatureCatalogEntry[]>
  /** Files connected to a project path, from the same index. */
  projectFeatureGroup(path: string): Promise<FeatureGroup>
  vanilla: FeatureVanillaSource
  publish: ProjectFilePublisher
  generators?: readonly FeatureGenerator[]
}

export const encode = (text: string) => new TextEncoder().encode(text)
export const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
export const capitalized = (text: string) => text.replace(/^./, letter => letter.toUpperCase())

/** A base that cannot be used, reported as an issue on `base`. */
export class BaseIssue extends Error {}

/** A definition file's name as words: `entities/pig_v2.json` reads as `Pig`. */
const fileName = (path: string) =>
  readableName(
    path
      .replace(/^.*\//, '')
      .replace(/(\.[a-z0-9]+)+$/i, '')
      .replace(/_v\d+$/, '')
  )

export type Target = {
  operation: ProjectOperation
  packs: ReturnType<typeof featureRoots>
  namespace: string
}

/** One awaited read; an abort settles it at once and stops every later step. */
export const step = async <T>(signal: AbortSignal | undefined, work: () => Promise<T>) => {
  signal?.throwIfAborted()
  return untilAborted(work(), signal)
}

/** Paths of `targets` that are one of `originals`. */
export const landsOnBase = (originals: readonly string[], targets: Iterable<string>) => {
  const own = new Set(originals.map(path => path.toLowerCase()))
  return [...targets].filter(path => own.has(path.toLowerCase()))
}

export type Capture = ReturnType<typeof createFilePlan>

export function createFeatureBases(options: FeaturePlannerOptions) {
  const generators = options.generators ?? []
  const generatorFor = (kind: string) => generators.find(generator => generator.kind.id === kind)
  /** Vanilla catalogs by release and kind; a failed listing is asked again. */
  const vanillaCatalogs = new Map<string, Promise<FeatureCatalogEntry[]>>()
  function vanillaCatalog(version: VanillaVersion, kind: string) {
    const key = `${version.edition}:${version.version}:${version.revision}:${kind}`
    let entries = vanillaCatalogs.get(key)
    if (!entries) {
      entries = options.vanilla.catalog(version, kind)
      entries.catch(() => vanillaCatalogs.delete(key))
      vanillaCatalogs.set(key, entries)
    }
    return entries
  }

  function list(kind: string, source: FeatureSource, signal?: AbortSignal) {
    return listIn(kind, source, () => options.vanilla.version(), signal)
  }

  /** Bases of a kind, vanilla's from the release `release` settles. */
  async function listIn(
    kind: string,
    source: FeatureSource,
    release: () => Promise<VanillaVersion | null>,
    signal?: AbortSignal
  ) {
    const generator = generatorFor(kind)
    if (generator) return source === 'template' ? step(signal, () => generator.list(signal)) : []
    if (!featureKinds().some(entry => entry.id === kind))
      throw new Error(`Unknown feature kind ${kind}.`)
    if (source === 'template') return []
    if (source === 'project') {
      if (!options.project()) return []
      const entries = await step(signal, () => options.projectCatalog(kind))
      return entries.map(entry => featureBaseOf(kind, 'project', entry))
    }
    const version = await step(signal, release)
    if (!version) return []
    const entries = await step(signal, () => vanillaCatalog(version, kind))
    return entries.map(entry => ({
      ...featureBaseOf(kind, 'vanilla', entry),
      openPath: openablePath(version, entry.path)
    }))
  }

  /**
   * Where a base's files are read: project (unsaved edits first) or a
   * vanilla release. For a vanilla base, `release` paths (its definition and
   * the shared files the release's index has records in) are the release's
   * own files; every other member reads the project's file at its pack path
   * first (buffer, then disk), then the release's.
   */
  function sourceFor(
    packs: Target['packs'],
    source: FeatureSource,
    capture: Capture,
    version: VanillaVersion | null,
    release: ReadonlySet<string>
  ): FeatureCopySource {
    const readProject = async (path: string) => {
      const text = isTextFilePath(path) ? await capture.readText(path) : null
      return text === null ? await capture.readBytes(path) : encode(text)
    }
    if (source === 'project')
      return projectFeatureSource(packs, async path => {
        const bytes = await readProject(path)
        if (bytes === null) throw new Error(`Missing project file: ${path}`)
        return bytes
      })
    const target = (path: string) => vanillaProjectPath(path, packs)
    const reads = new Map<string, Promise<Uint8Array>>()
    const read = async (path: string) => {
      const project = release.has(path) ? null : target(path)
      const own = project ? await readProject(project) : null
      return own ?? options.vanilla.readBytes(version!, path)
    }
    return {
      label: 'vanilla',
      readBytes(path) {
        let bytes = reads.get(path)
        if (!bytes) reads.set(path, (bytes = read(path)))
        return bytes
      },
      target,
      relative: vanillaPackRelativePath
    }
  }

  const openablePath = (version: VanillaVersion | null, path: string) => {
    if (!version) return path
    try {
      return vanillaResourcePath(version, path)
    } catch {
      return path
    }
  }

  /** Identifiers of a kind the project already defines, with where. */
  async function projectIdentifiers(kind: string) {
    const taken = new Map<string, string>()
    if (!options.project()) return taken
    for (const entry of await options.projectCatalog(kind))
      for (const variant of entry.variants) taken.set(variant.identifier, variant.path)
    return taken
  }

  /**
   * A suggested identity for a copy of `base`: free in the project, and one
   * whose files would not land on the base's own (for a vanilla base, the
   * project's files at its members' pack paths).
   */
  const suggest = (
    namespace: string,
    base: FeatureBase,
    taken: ReadonlyMap<string, string>,
    classified?: {
      files: FeatureCopySource
      baseIdentifier: string
      members: FeatureMemberClass[]
      occupied: readonly string[]
    }
  ) =>
    suggestFeatureIdentity(base, namespace, {
      has: identifier =>
        taken.has(identifier) ||
        (!!classified &&
          landsOnBase(
            classified.occupied,
            featureCopyTargets(
              classified.members,
              classified.files,
              classified.baseIdentifier,
              identifier.slice(identifier.indexOf(':') + 1)
            ).values()
          ).length > 0)
    })

  /**
   * Project paths a copy must not create: a project base's members, or the
   * project's own versions of a vanilla base's members (its definition
   * included) at their pack paths.
   */
  const originals = (
    source: FeatureSource,
    members: readonly FeatureMemberClass[],
    files: Pick<FeatureCopySource, 'target'>,
    capture: Capture
  ) => {
    if (source === 'project') return Promise.resolve(members.map(member => member.path))
    const paths = members.flatMap(member => files.target(member.path) ?? [])
    return capture.conflicts(paths)
  }

  /** Read, group and classify a base; settings come from its owned members. */
  async function resolve(
    { operation, packs, namespace }: Target,
    ref: FeatureBaseRef,
    choices: Pick<FeatureCreateRequest, 'files' | 'copyLinkedFiles'>,
    signal?: AbortSignal
  ) {
    const kind = featureKinds().find(entry => entry.id === ref.kind)
    if (!kind) throw new BaseIssue(`Unknown feature kind ${ref.kind}.`)
    if (ref.source === 'template')
      throw new BaseIssue(`${capitalized(featureKindPlural(kind))} have no templates yet.`)
    const capture = createFilePlan(operation, options.documents, options.publish)
    const version =
      ref.source === 'vanilla'
        ? await step(signal, () => operation.run(options.vanilla.version))
        : null
    if (ref.source === 'vanilla' && !version)
      throw new BaseIssue(
        'No vanilla packs are downloaded yet. Download them in Settings > Vanilla Packs, or start from a project feature.'
      )
    if (
      ref.source === 'vanilla' &&
      isVanillaSourcePath(ref.path) &&
      !vanillaProjectPath(ref.path, packs)
    )
      throw new BaseIssue(vanillaProjectPathUnavailableReason(ref.path))
    let group: FeatureGroup
    try {
      group = await step(signal, () =>
        operation.run(() =>
          ref.source === 'project'
            ? options.projectFeatureGroup(ref.path)
            : options.vanilla.featureGroup(version!, ref.path)
        )
      )
    } catch (cause) {
      operation.assertCurrent()
      if (signal?.aborted) throw cause
      throw new BaseIssue(message(cause))
    }
    const files = sourceFor(
      packs,
      ref.source,
      capture,
      version,
      new Set([
        ref.path,
        ...group.members.filter(member => member.records !== undefined).map(member => member.path)
      ])
    )
    const seed = group.members.find(member => member.path === ref.path)
    if (seed && seed.kind !== ref.kind)
      throw new BaseIssue(
        `${ref.path} is not a ${kind.label.toLowerCase()} definition (its kind is ${seed.kind}).`
      )
    let classified: ReturnType<typeof classifyFeatureMembers>
    try {
      classified = classifyFeatureMembers(group, files, ref.path, choices)
    } catch (cause) {
      throw new BaseIssue(message(cause))
    }
    signal?.throwIfAborted()
    const scanMembers = classified.members.filter(
      member =>
        member.role === 'copied' &&
        member.owned &&
        /\.jsonc?$/i.test(member.path) &&
        Boolean(featureKindSettings(member.kind))
    )
    const [scans, bases, taken, occupied] = await Promise.all([
      Promise.all(
        scanMembers.map(async member => {
          const text = decodeUtf8(
            await step(signal, () => operation.run(() => files.readBytes(member.path)))
          )
          return { member, settings: scanFeatureSettings(text, member.kind, member.path) }
        })
      ),
      listIn(ref.kind, ref.source, async () => version, signal).catch(() => [] as FeatureBase[]),
      step(signal, () => projectIdentifiers(ref.kind)),
      step(signal, () => originals(ref.source, classified.members, files, capture))
    ])
    const listed = bases.find(base => base.variants.some(variant => variant.path === ref.path))
    const variant = listed?.variants.find(entry => entry.path === ref.path)
    const base: FeatureBase = {
      kind: ref.kind,
      source: ref.source,
      path: ref.path,
      identifier: variant?.identifier ?? classified.baseIdentifier,
      displayName: listed?.displayName ?? fileName(ref.path),
      folder:
        listed?.folder ??
        ref.path.slice(0, Math.max(0, ref.path.lastIndexOf('/'))).replace(/^[^/]+\/?/, ''),
      variants: listed?.variants ?? [{ path: ref.path, identifier: classified.baseIdentifier }]
    }
    const rule = group.duplicate as FeatureDuplicateRule
    const inspection: FeatureInspection = {
      base,
      named: !!rule.nameKey,
      files: classified.members.map(member => ({
        path: member.path,
        openPath: openablePath(version, member.path),
        kind: member.kind,
        role: member.role,
        owned: member.owned,
        choosable: member.choosable
      })),
      settings: mergeFeatureSettings(scans.map(scan => scan.settings)),
      suggested: suggest(namespace, base, taken, { files, ...classified, occupied })
    }
    return {
      operation,
      capture,
      files,
      group,
      classified,
      scans,
      inspection,
      taken,
      occupied,
      kind,
      catalogName: listed?.displayName
    }
  }

  async function inspect(
    target: Target,
    ref: FeatureBaseRef,
    signal?: AbortSignal
  ): Promise<FeatureInspection> {
    target.operation.assertCurrent()
    const generator = generatorFor(ref.kind)
    if (generator) {
      const base = (await list(ref.kind, 'template', signal)).find(entry => entry.path === ref.path)
      if (!base) throw new Error(`${ref.path} is not a ${generator.kind.label} template.`)
      return {
        base,
        named: true,
        files: [],
        settings: [],
        suggested: suggest(target.namespace, base, new Map())
      }
    }
    return (await resolve(target, ref, {}, signal)).inspection
  }

  return { list, inspect, resolve, generatorFor, projectIdentifiers }
}
