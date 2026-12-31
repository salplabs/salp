/**
 * Create Feature's headless core, shared by the Create Feature tab, the
 * agent's ListFeatures/CreateFeature and Explorer "Duplicate <Feature>…".
 * No UI state, toasts or task tracking: callers own presentation.
 *
 * - `list` names bases with the feature catalog query (project index or a
 *   vanilla release's index); `inspect` shows one base: its files with the
 *   role a copy gives each (one classifier, shared with the copier) and the
 *   settings its owned members contain.
 * - `plan` validates a request (identifier, name, file choices, settings)
 *   and returns issues by field, or a plan that owns its project operation
 *   and captured inputs; `commit` writes it through the authored-plan path.
 * - Reads layer unsaved buffers over project files over vanilla: project
 *   files are read through the plan's capture, which prefers open documents.
 *   A vanilla base's own definition and the shared files it has records in
 *   (whose records the release's index locates) are the release's files;
 *   what else it brings along (members found by path or identifier) reads
 *   the project's file at the same pack path first, as the game would.
 * - One operation settles one vanilla release: listing, grouping and reading
 *   a base never mix releases.
 * - `generators` add kinds whose files come from code or templates rather
 *   than a copied base; the planner validates, captures and commits them the
 *   same way.
 */
import { mapConcurrent } from '@salplabs/task-queue'
import {
  classifyFeatureMembers,
  copyFeature,
  decodeUtf8,
  featureCopyTargets,
  isNamespacedIdentifier,
  isProjectPathEqualOrUnder,
  isTextFilePath,
  joinProjectPath,
  normalizeProjectPath,
  projectFeatureSource,
  upsertLangEntries,
  type FeatureCopyOperation,
  type FeatureCopySource,
  type FeatureMemberClass
} from '@salplabs/ide-runtime/browser'
import type {
  FeatureCatalogEntry,
  FeatureDuplicateRule,
  FeatureGroup,
  OpenedProject,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import { projectFormatter } from '~/utils/projectFormatting'
import { readableName } from '@salplabs/json-source'
import {
  featureBaseOf,
  featureKindPlural,
  featureKinds,
  type CreatedFeature,
  type FeatureBase,
  type FeatureBaseRef,
  type FeatureCreateRequest,
  type FeatureGenerator,
  type FeatureInspection,
  type FeatureIssue,
  type FeaturePlan,
  type FeaturePlanner,
  type FeaturePlanResult,
  type FeatureSettingValue,
  type FeatureSource,
  type FeatureVanillaSource,
  plural,
  suggestFeatureIdentity
} from '~/shared/featurePlanning'
import {
  isVanillaSourcePath,
  vanillaPackRelativePath,
  vanillaProjectPath,
  vanillaProjectPathUnavailableReason
} from '~/shared/vanillaPackPaths'
import {
  applyAuthoredFeaturePlan,
  authoredPublishOptions,
  type AuthoredPlanPublisher
} from '~/utils/authoredFeaturePlan'
import {
  authoredCreateConflicts,
  createAuthoredPlanCapture,
  unsavedDocumentPaths
} from '~/utils/authoredPlanCapture'
import { captureProjectOperation, type ProjectOperation } from '~/utils/projectOperation'
import {
  applyFeatureSettings,
  featureKindSettings,
  mergeFeatureSettings,
  scanFeatureSettings,
  validateFeatureSettings
} from './featureSettings'

export * from '~/shared/featurePlanning'

type FeaturePlannerOptions = {
  project(): OpenedProject | null
  documents: Pick<
    IdeDocuments,
    'controller' | 'getResource' | 'readResourceSource' | 'resources' | 'getByPath'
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
  publish: AuthoredPlanPublisher
  generators?: readonly FeatureGenerator[]
}

const IDENTIFIER_HINT =
  'Use a namespaced identifier like demo:mud_pig, with lowercase letters, digits, _ . or -.'
/** Each capture flushes, then checks and reads the file. */
const PLAN_CAPTURE_CONCURRENCY = 16
const encode = (text: string) => new TextEncoder().encode(text)
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
const capitalized = (text: string) => text.replace(/^./, letter => letter.toUpperCase())

/** Commands to try a created feature in game, by kind. */
const COMMANDS: Record<string, Array<{ label: string; command(identifier: string): string }>> = {
  entity: [{ label: 'Summon it', command: id => `/summon ${id}` }],
  item: [{ label: 'Give it to yourself', command: id => `/give @s ${id}` }],
  block: [
    { label: 'Place it', command: id => `/setblock ~ ~ ~ ${id}` },
    { label: 'Give it to yourself', command: id => `/give @s ${id}` }
  ],
  particle: [{ label: 'Show it', command: id => `/particle ${id} ~ ~1 ~` }]
}

/** A base that cannot be used, reported as an issue on `base`. */
class BaseIssue extends Error {}

/** A definition file's name as words: `entities/pig_v2.json` reads as `Pig`. */
const fileName = (path: string) =>
  readableName(
    path
      .replace(/^.*\//, '')
      .replace(/(\.[a-z0-9]+)+$/i, '')
      .replace(/_v\d+$/, '')
  )

/** Create Feature's planner over one workspace. */
export function createFeaturePlanner(options: FeaturePlannerOptions): FeaturePlanner {
  const generators = options.generators ?? []
  const generatorFor = (kind: string) => generators.find(generator => generator.kind.id === kind)
  const kinds = () => {
    const native = featureKinds().filter(kind => !generatorFor(kind.id))
    return [
      ...native,
      ...generators.map(generator => ({ ...generator.kind, sources: ['template' as const] }))
    ]
  }
  /** The project's behavior and resource pack roots; a pack it lacks is absent. */
  const roots = () => {
    const packs = options.packRoots()
    const root = (value: string | undefined) =>
      value === undefined ? undefined : normalizeProjectPath(value)
    return { behaviorPack: root(packs.behaviorPack), resourcePack: root(packs.resourcePack) }
  }
  /** The project's language file, or null when it has no resource pack. */
  const langPath = () => {
    const pack = roots().resourcePack
    return pack === undefined ? null : joinProjectPath(pack, 'texts/en_US.lang')
  }
  /** Whether a project path is inside one of the project's packs. */
  const inPack = (path: string) =>
    Object.values(roots()).some(root => root !== undefined && isProjectPathEqualOrUnder(path, root))
  /** `[key, text]` translations merged into the project's language file, or none. */
  const translations = async (
    capture: Capture,
    names: Array<[string, string]>
  ): Promise<FeatureCopyOperation[]> => {
    const lang = langPath()
    if (!names.length || lang === null) return []
    return [
      {
        path: lang,
        kind: 'text',
        content: upsertLangEntries(await capture.readText(lang), names),
        policy: 'merge',
        label: `Add ${plural(names.length, 'translation')}`
      }
    ]
  }
  const NO_RESOURCE_PACK = 'This project has no resource pack to write the display name to.'
  /** One awaited read; an abort settles it at once and stops every later step. */
  const step = async <T>(signal: AbortSignal | undefined, work: () => Promise<T>) => {
    signal?.throwIfAborted()
    if (!signal) return work()
    let cancel = () => {}
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([work(), aborted])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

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

  function begin() {
    const operation = captureProjectOperation(options.project, options.documents)
    if (!operation) throw new Error('Open a project before creating a feature.')
    return { operation, capture: createAuthoredPlanCapture(operation, options.documents) }
  }
  type Capture = ReturnType<typeof createAuthoredPlanCapture>

  /**
   * Where a base's files are read: project (unsaved edits first) or a
   * vanilla release. For a vanilla base, `release` paths (its definition and
   * the shared files the release's index has records in) are the release's
   * own files; every other member reads the project's file at its pack path
   * first (buffer, then disk), then the release's.
   */
  function sourceFor(
    source: FeatureSource,
    capture: Capture,
    version: VanillaVersion | null,
    release: ReadonlySet<string>
  ): FeatureCopySource {
    const packs = roots()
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
    base: FeatureBase,
    taken: ReadonlyMap<string, string>,
    classified?: {
      files: FeatureCopySource
      baseIdentifier: string
      members: FeatureMemberClass[]
      occupied: readonly string[]
    }
  ) =>
    suggestFeatureIdentity(base, options.namespace(), {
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
    return authoredCreateConflicts(capture, options.documents, paths)
  }

  /** Paths of `targets` that are one of `originals`. */
  const landsOnBase = (originals: readonly string[], targets: Iterable<string>) => {
    const own = new Set(originals.map(path => path.toLowerCase()))
    return [...targets].filter(path => own.has(path.toLowerCase()))
  }

  /** Read, group and classify a base; settings come from its owned members. */
  async function resolve(
    ref: FeatureBaseRef,
    choices: Pick<FeatureCreateRequest, 'files' | 'copyLinkedFiles'>,
    signal?: AbortSignal
  ) {
    const kind = featureKinds().find(entry => entry.id === ref.kind)
    if (!kind) throw new BaseIssue(`Unknown feature kind ${ref.kind}.`)
    if (ref.source === 'template')
      throw new BaseIssue(`${capitalized(featureKindPlural(kind))} have no templates yet.`)
    const { operation, capture } = begin()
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
      !vanillaProjectPath(ref.path, roots())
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
      suggested: suggest(base, taken, { files, ...classified, occupied })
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

  async function inspect(ref: FeatureBaseRef, signal?: AbortSignal): Promise<FeatureInspection> {
    const generator = generatorFor(ref.kind)
    if (generator) {
      const base = (await list(ref.kind, 'template', signal)).find(entry => entry.path === ref.path)
      if (!base) throw new Error(`${ref.path} is not a ${generator.kind.label} template.`)
      return {
        base,
        named: true,
        files: [],
        settings: [],
        suggested: suggest(base, new Map())
      }
    }
    return (await resolve(ref, {}, signal)).inspection
  }

  function validateIdentifier(request: FeatureCreateRequest, issues: FeatureIssue[]) {
    const identifier = request.identifier.trim()
    if (!identifier)
      issues.push({ field: 'identifier', message: `Enter an identifier. ${IDENTIFIER_HINT}` })
    else if (!isNamespacedIdentifier(identifier))
      issues.push({ field: 'identifier', message: IDENTIFIER_HINT })
    return identifier
  }

  async function plan(
    request: FeatureCreateRequest,
    signal?: AbortSignal
  ): Promise<FeaturePlanResult> {
    const issues: FeatureIssue[] = []
    const identifier = validateIdentifier(request, issues)
    const generator = generatorFor(request.kind)
    if (generator) return planGenerated(generator, request, identifier, issues, signal)
    let resolved: Awaited<ReturnType<typeof resolve>>
    try {
      resolved = await resolve(request, request, signal)
    } catch (cause) {
      if (!(cause instanceof BaseIssue)) throw cause
      return { ok: false, issues: [...issues, { field: 'base', message: cause.message }] }
    }
    const {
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
      catalogName
    } = resolved
    const rule = group.duplicate as FeatureDuplicateRule
    if (identifier === classified.baseIdentifier)
      issues.push({
        field: 'identifier',
        message: `Choose an identifier other than ${identifier}.`
      })
    else if (taken.has(identifier))
      issues.push({
        field: 'identifier',
        message: `${identifier} is already used in this project by ${taken.get(identifier)}.`
      })
    // A kind without a name key takes no name; the suggested one (what a
    // form shows by default) is ignored rather than refused.
    const given = request.name?.trim() ?? ''
    const name = !rule.nameKey && given === inspection.suggested.name ? '' : given
    if (name && !rule.nameKey)
      issues.push({
        field: 'name',
        message: `${capitalized(featureKindPlural(kind))} have no display name.`
      })
    else if (name && langPath() === null) issues.push({ field: 'name', message: NO_RESOURCE_PACK })
    for (const [path, choice] of Object.entries(request.files ?? {})) {
      const file = inspection.files.find(entry => entry.path === path)
      if (choice !== 'copy' && choice !== 'share')
        issues.push({ field: `file:${path}`, message: 'Choose copy or share.' })
      else if (!file)
        issues.push({ field: `file:${path}`, message: `${path} is not a file of this base.` })
      else if (!file.choosable)
        issues.push({
          field: `file:${path}`,
          message:
            file.role === 'copied'
              ? `${path} is always copied: it is part of the ${kind.label.toLowerCase()}.`
              : file.role === 'shared'
                ? `${path} is shared: the copy adds its entries there.`
                : `${path} cannot be copied into this project.`
        })
    }
    const { values, issues: settingIssues } = validateFeatureSettings(
      inspection.settings,
      request.settings ?? {}
    )
    issues.push(...settingIssues)
    if (issues.length) return { ok: false, issues }

    // Missing settings are added once: an everywhere key to the first owned
    // member of the kind that can take it, a scoped key to its scope's member.
    const additions = new Map<string, Set<string>>()
    for (const key of Object.keys(values)) {
      const id = key.includes('@') ? key.slice(0, key.indexOf('@')) : key
      const setting = inspection.settings.find(entry => entry.key === id)!
      if (setting.occurrences.some(occurrence => key === id || occurrence.key === key)) continue
      const target = scans.find(scan =>
        scan.settings.some(entry => entry.key === id && entry.addable.some(add => add.key === key))
      )
      if (target) {
        const keys = additions.get(target.member.path) ?? new Set<string>()
        keys.add(key)
        additions.set(target.member.path, keys)
      }
    }
    const short = identifier.slice(identifier.indexOf(':') + 1)
    const displayName = name || readableName(short)
    const lang = langPath()
    const copy = await step(signal, () =>
      operation.run(async () =>
        copyFeature(group, files, {
          base: request.path,
          id: short,
          featureId: identifier,
          displayName,
          baseName: catalogName,
          files: request.files,
          copyLinkedFiles: request.copyLinkedFiles,
          readProjectText: capture.readText,
          languageText: lang === null ? null : await capture.readText(lang),
          editOwned: (member, text) => {
            if (!featureKindSettings(member.kind)) return text
            const keep: string[] = []
            const edited = applyFeatureSettings(
              text,
              member.kind,
              values as Record<string, FeatureSettingValue>,
              { add: additions.get(member.path), written: keep }
            )
            return { text: edited, keep }
          }
        })
      )
    )
    // A copy never writes over the files it was copied from: for a project
    // base its members, for a vanilla base the project's own versions of
    // its definition and what it brings along.
    const creates = copy.operations.filter(output => output.policy === 'create')
    const original = landsOnBase(
      occupied,
      creates.map(output => output.path)
    )
    if (original.length)
      return {
        ok: false,
        issues: [
          {
            field: 'identifier',
            message: `${identifier} would write over the original's ${original.join(', ')}. Choose another identifier.`
          }
        ]
      }
    // Kinds without a name key, such as particles, have no translation.
    const operations: FeatureCopyOperation[] = [
      ...copy.operations,
      ...(await translations(capture, copy.names))
    ]
    const opened = copy.operations
      .filter(output => output.label === 'Feature definition' && isTextFilePath(output.path))
      .map(output => output.path)
    return {
      ok: true,
      plan: await finish({
        operation,
        capture,
        request,
        inspection,
        identifier,
        displayName,
        primaryPath: copy.primaryPath,
        operations,
        opened: [copy.primaryPath, ...opened.filter(path => path !== copy.primaryPath)],
        signal
      })
    }
  }

  async function planGenerated(
    generator: FeatureGenerator,
    request: FeatureCreateRequest,
    identifier: string,
    issues: FeatureIssue[],
    signal?: AbortSignal
  ): Promise<FeaturePlanResult> {
    let inspection: FeatureInspection
    try {
      inspection = await inspect(request, signal)
    } catch (cause) {
      if (signal?.aborted) throw cause
      return { ok: false, issues: [...issues, { field: 'base', message: message(cause) }] }
    }
    const taken = await step(signal, () => projectIdentifiers(request.kind))
    if (identifier && taken.has(identifier))
      issues.push({
        field: 'identifier',
        message: `${identifier} is already used in this project by ${taken.get(identifier)}.`
      })
    const name = request.name?.trim() ?? ''
    if (name && langPath() === null) issues.push({ field: 'name', message: NO_RESOURCE_PACK })
    // Templates take no settings or file choices; never accept and drop them.
    for (const key of Object.keys(request.settings ?? {}))
      issues.push({ field: `setting:${key}`, message: `${key} is not a setting of this template.` })
    for (const path of Object.keys(request.files ?? {}))
      issues.push({ field: `file:${path}`, message: `${path} is not a file of this template.` })
    if (issues.length) return { ok: false, issues }
    const { operation, capture } = begin()
    const generated = await step(signal, () =>
      operation.run(() =>
        generator.generate(
          { ...request, identifier },
          { namespace: options.namespace(), packRoots: roots(), readProjectText: capture.readText },
          signal
        )
      )
    )
    if ('issues' in generated) return { ok: false, issues: generated.issues }
    const names = generated.names ?? []
    if (name && !names.length)
      return {
        ok: false,
        issues: [{ field: 'name', message: 'This template writes no display name.' }]
      }
    // Generated paths are checked and written as normalized project paths
    // inside the project's packs.
    const outside: string[] = []
    const inside = (path: string) => {
      let normalized: string
      try {
        normalized = normalizeProjectPath(path)
      } catch {
        outside.push(path)
        return path
      }
      if (!normalized || !inPack(normalized)) outside.push(path)
      return normalized
    }
    const generatedOperations = generated.operations.map(output => ({
      ...output,
      path: inside(output.path)
    }))
    const primaryPath = inside(generated.primaryPath)
    if (outside.length)
      return {
        ok: false,
        issues: [
          {
            field: 'base',
            message: `The template writes outside the project's packs: ${[...new Set(outside)].join(', ')}.`
          }
        ]
      }
    const operations = [...generatedOperations, ...(await translations(capture, names))]
    return {
      ok: true,
      plan: await finish({
        operation,
        capture,
        request,
        inspection,
        identifier,
        displayName: name || readableName(identifier),
        primaryPath,
        operations,
        opened: [primaryPath],
        signal
      })
    }
  }

  /** Capture every output, find conflicts and hand out the plan. */
  async function finish(input: {
    operation: ProjectOperation
    capture: Capture
    request: FeatureCreateRequest
    inspection: FeatureInspection
    identifier: string
    displayName: string
    primaryPath: string
    operations: FeatureCopyOperation[]
    opened: string[]
    signal?: AbortSignal
  }): Promise<FeaturePlan> {
    const { operation, capture } = input
    const format = projectFormatter(operation.fs)
    // Files the plan starts are written as the project indents its own; a
    // shared file it only adds to keeps its formatting.
    const operations = await mapConcurrent(input.operations, PLAN_CAPTURE_CONCURRENCY, output =>
      step(input.signal, async () => {
        const { disk, document, overlay } = await capture.capture(output.path)
        const starts = output.policy === 'create' || !(disk || document || overlay)
        return output.content && starts
          ? { ...output, content: await format(output.path, output.content) }
          : output
      })
    )
    await capture.validate()
    async function conflicts() {
      await capture.validate()
      const existing = await authoredCreateConflicts(
        capture,
        options.documents,
        operations.filter(output => output.policy === 'create').map(output => output.path)
      )
      operation.assertCurrent()
      return existing
    }
    const initial = await conflicts()
    const unsaved = unsavedDocumentPaths(
      options.documents,
      operations.map(output => output.path)
    )
    let committing: Promise<CreatedFeature> | null = null
    let created: CreatedFeature | null = null
    const kindCommands = COMMANDS[input.request.kind] ?? []
    const result: CreatedFeature = {
      identifier: input.identifier,
      displayName: input.displayName,
      primaryPath: input.primaryPath,
      files: operations.map(output => output.path),
      nextSteps: [
        ...kindCommands.map(entry => ({
          label: entry.label,
          command: entry.command(input.identifier)
        })),
        ...input.opened.map(path => ({
          label: `Open ${path.slice(path.lastIndexOf('/') + 1)}`,
          path
        }))
      ]
    }
    return {
      request: input.request,
      inspection: input.inspection,
      identifier: input.identifier,
      displayName: input.displayName,
      primaryPath: input.primaryPath,
      operations,
      conflicts: initial,
      unsaved,
      isCurrent: () => operation.isCurrent(),
      commit(commitOptions = {}) {
        if (created) return Promise.reject(new Error('This feature was already created.'))
        if (committing) return committing
        committing = (async () => {
          if (!operation.isCurrent())
            throw new Error('The project changed since this feature was planned. Plan it again.')
          const existing = await conflicts()
          if (existing.length && !commitOptions.overwrite)
            throw new Error(`Already in the project: ${existing.join(', ')}`)
          if (commitOptions.write) {
            await commitOptions.write(operations)
            created = result
            return result
          }
          await applyAuthoredFeaturePlan({
            operation,
            capture,
            writes: operations.map(output => ({
              path: output.path,
              bytes:
                output.kind === 'binary'
                  ? (output.bytes ?? new Uint8Array())
                  : encode(output.content ?? ''),
              ...(output.kind === 'text' ? { text: output.content ?? '' } : {})
            })),
            documents: options.documents,
            ...authoredPublishOptions(options.publish),
            isCurrent: commitOptions.isCurrent
          })
          created = result
          return result
        })().finally(() => {
          committing = null
        })
        return committing
      }
    }
  }

  /**
   * The source a base path names: a `__vanilla__/` path or a vanilla pack
   * path outside the project's packs is vanilla, a path in the project's
   * packs the project's; null when the path says neither.
   */
  function sourceOf(path: string): FeatureSource | null {
    if (parseVanillaResourcePath(path)) return 'vanilla'
    const normalized = path.replace(/^\/+/, '')
    try {
      if (inPack(normalized)) return 'project'
    } catch {
      return null
    }
    return isVanillaSourcePath(normalized) ? 'vanilla' : null
  }

  return {
    kinds,
    list,
    inspect,
    plan,
    sourceOf,
    vanillaAvailable: async () => !!(await options.vanilla.version().catch(() => null))
  }
}
