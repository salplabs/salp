/**
 * Create Feature's contracts: what the planner
 * (`app/features/featureStudio/featurePlanner.ts`) lists, inspects and plans,
 * shared by the Create Feature tab, the agent's feature tools, Explorer
 * Duplicate and previews without reaching into the feature module.
 */
import { duplicatableFileTypes, identifierSlug } from '@salplabs/ide-runtime/browser/shell'
import type {
  FeatureCopyOperation,
  FeatureFileChoice,
  FeatureMemberRole
} from '@salplabs/ide-runtime/browser/feature-copy'
import type {
  FeatureCatalogEntry,
  FeatureGroup,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'

export type { FeatureCopyOperation, FeatureFileChoice, FeatureMemberRole }

export type FeatureKind = {
  id: string
  /** What one is called, such as `Entity`. */
  label: string
  icon: string
  /** The pack its definitions live in. */
  packType: string
  /** The sources its bases come from; project and vanilla when absent. */
  sources?: readonly FeatureSource[]
}

/**
 * Where a base comes from: the project, the vanilla release chosen in
 * settings, or a template a planner generator offers.
 */
export type FeatureSource = 'project' | 'vanilla' | 'template'
/** What the browser lists: one source, or project and vanilla, project first. */
export type FeatureBrowseSource = FeatureSource | 'both'

/** One base of a kind. */
export type FeatureBase = {
  kind: string
  source: FeatureSource
  /** The definition a copy starts from: a project path or a vanilla pack path. */
  path: string
  identifier: string
  /** The name the game shows, such as `Zombie Villager`. */
  displayName: string
  /** Its folder inside its pack, such as `entities/chemistry`. */
  folder: string
  /** Every definition of the feature, newest first, `path` included. */
  variants: ReadonlyArray<{ path: string; identifier: string }>
  /** What opens a vanilla base: its `__vanilla__/` resource path, which names the release. */
  openPath?: string
}

/** Feature kinds in catalog order. */
export function featureKinds(): FeatureKind[] {
  return duplicatableFileTypes().map(type => ({
    id: type.id,
    label: type.label,
    icon: type.icon,
    packType: type.packType
  }))
}

/** A count with its word, plural unless one: `1 file`, `3 files`. */
export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** Lowercase plural of a kind for prose: `entities`, `blocks`. */
export function featureKindPlural(kind: Pick<FeatureKind, 'label'> | null): string {
  if (!kind) return 'features'
  const label = kind.label.toLowerCase()
  return /[^aeiou]y$/.test(label) ? `${label.slice(0, -1)}ies` : `${label}s`
}

/** A catalog entry as a base of `kind` from `source`. */
export function featureBaseOf(
  kind: string,
  source: FeatureSource,
  entry: FeatureCatalogEntry
): FeatureBase {
  return {
    kind,
    source,
    path: entry.path,
    identifier: entry.identifier,
    displayName: entry.displayName,
    folder: entry.folder,
    variants: entry.variants
  }
}

/**
 * What a copy of `base` is called unless the person changes it: the
 * original's name, and its identifier's name in `namespace`, numbered
 * (`_2`, `_3`) only when `taken` has it or it is the original's own. A
 * suffix such as `Copy` would only be more to delete. The planner's `taken`
 * also holds identifiers whose files would land on the base's own.
 */
export function suggestFeatureIdentity(
  base: Pick<FeatureBase, 'identifier' | 'displayName' | 'path'>,
  namespace: string,
  taken: { has(identifier: string): boolean } = new Set<string>()
): { identifier: string; name: string } {
  const short =
    identifierSlug(
      (
        base.identifier.slice(base.identifier.indexOf(':') + 1) || base.path.replace(/^.*\//, '')
      ).replace(/(\.[a-z0-9]+)+$/i, '')
    ) || 'feature'
  const stem = `${namespace}:${short}`
  let identifier = stem
  for (let suffix = 2; taken.has(identifier) || identifier === base.identifier; suffix++)
    identifier = `${stem}_${suffix}`
  return { identifier, name: base.displayName }
}

/** Case-insensitive match on every word, against name, identifier and path. */
export function filterFeatureBases(bases: readonly FeatureBase[], query: string): FeatureBase[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return [...bases]
  return bases.filter(base => {
    const text =
      `${base.displayName} ${base.identifier} ${base.variants.map(variant => variant.path).join(' ')}`.toLowerCase()
    return words.every(word => text.includes(word))
  })
}

export type FeatureSettingType = 'number' | 'boolean' | 'text' | 'resource' | 'color'
export type FeatureSettingValue = number | boolean | string

export type FeatureSettingDefinition = {
  id: string
  label: string
  /** The section it is shown in, such as `Combat` or `Movement`. */
  group: string
  description?: string
  type: FeatureSettingType
  /** A component looked up in every scope, read at the first matching path. */
  component?: string
  paths?: string[]
  /** Paths in the same component that follow the value, such as a maximum. */
  linked?: string[]
  /** The component a copy gets when the base lacks it. */
  template?: unknown
  /** An absolute pointer outside components. */
  pointer?: string
  /** `resource`: the file type the path names, such as `lootTable`. */
  resource?: { fileType: string }
  min?: number
  max?: number
  step?: number
  unit?: string
}

export type FeatureSettingScope = {
  id: string
  pointer: string
  label: string
  labelFrom?: string
}
export type FeatureKindSettings = {
  scopes: FeatureSettingScope[]
  settings: FeatureSettingDefinition[]
}

/** One place a setting's value was found. */
export type FeatureSettingOccurrence = {
  /** `<setting>@<scope>`, stable across the copy's renames and member order. */
  key: string
  /** The scope's id, such as `components` or `minecraft:pig_baby`. */
  scope: string
  /** Where it was found, as shown: `Components`, `When q.block_state(…)`. */
  scopeLabel: string
  /** The member file it is in, as the base has it. */
  member: string
  pointer: string
  value: FeatureSettingValue
}

export type FeatureSetting = {
  /** The key that sets every occurrence: the setting's id. */
  key: string
  definition: FeatureSettingDefinition
  /** Every occurrence in the base's owned members; empty when it lacks the setting. */
  occurrences: FeatureSettingOccurrence[]
  /** Scopes the setting can be added to, by `<setting>@<scope>` or `<setting>` for the first. */
  addable: Array<{ key: string; scope: string; scopeLabel: string }>
}

/** A value Create Feature or the agent cannot use, by request field. */
export type FeatureSettingIssue = { field: `setting:${string}`; message: string }

/** A base to start from: its kind, where it comes from and its definition path. */
export type FeatureBaseRef = { kind: string; source: FeatureSource; path: string }

/** A request problem, by the field it belongs to. */
export type FeatureIssue = {
  field: 'identifier' | 'name' | 'base' | `setting:${string}` | `file:${string}`
  message: string
}

/** A file of the base, and what a copy does with it. */
export type FeatureFile = {
  /** Its path in the base's source: a project path or a vanilla pack path. */
  path: string
  /** What opens it: the project path, or a vanilla file's `__vanilla__` resource path. */
  openPath: string
  /** Its file type, such as `clientEntity`. */
  kind: string
  role: FeatureMemberRole
  /** Takes the copy's identifier. */
  owned: boolean
  /** A linked file the request may copy or share (`files`). */
  choosable: boolean
}

export type FeatureInspection = {
  base: FeatureBase
  /** Whether copies get a display name (the kind has a translation key). */
  named: boolean
  /** The definition first, then what it connects, each once. */
  files: FeatureFile[]
  /** Settings of every owned member, with the keys `settings` takes. */
  settings: FeatureSetting[]
  /** A free identifier and a name for a copy. */
  suggested: { identifier: string; name: string }
}

/** What to create: a copy of one base under a new identifier. */
export type FeatureCreateRequest = FeatureBaseRef & {
  /** Namespaced identifier of the copy, such as `demo:mud_pig`. */
  identifier: string
  /** Display name written to the language file; kinds without one take none. */
  name?: string
  /** Values by setting key: `health` everywhere, `health@minecraft:pig_baby` in one scope. */
  settings?: Readonly<Record<string, unknown>>
  /** Per linked file (by its path in the base): its own copy or the base's. */
  files?: Readonly<Record<string, FeatureFileChoice>>
  /** The choice for linked files `files` does not name. Defaults to sharing. */
  copyLinkedFiles?: boolean
}

type FeatureNextStep = { label: string; command?: string; path?: string }

export type CreatedFeature = {
  identifier: string
  displayName: string
  primaryPath: string
  /** Every path written or updated. */
  files: string[]
  /** Commands to try it in game, and the files worth opening. */
  nextSteps: FeatureNextStep[]
}

export type FeatureCommitOptions = {
  /** Replace files that already exist (`conflicts`), once the person confirmed it. */
  overwrite?: boolean
  /** Write the files somewhere else than into the project, such as an agent's draft. */
  write?: (operations: readonly FeatureCopyOperation[]) => Promise<void>
  /** Additional admission, such as an agent turn still running. */
  isCurrent?: () => boolean
}

/** A validated request with its files; it owns the project operation it read under. */
export interface FeaturePlan {
  readonly request: FeatureCreateRequest
  /** The base as this plan classified it, with the request's file choices. */
  readonly inspection: FeatureInspection
  readonly identifier: string
  readonly displayName: string
  readonly primaryPath: string
  readonly operations: readonly FeatureCopyOperation[]
  /** Paths a create would replace: on disk or open in an editor. */
  readonly conflicts: readonly string[]
  /**
   * Paths it writes that are open with unsaved editor changes. Create Feature
   * merges into them; the agent refuses to write them.
   */
  readonly unsaved: readonly string[]
  /** Whether the project and its documents are still the ones planned against. */
  isCurrent(): boolean
  commit(options?: FeatureCommitOptions): Promise<CreatedFeature>
}

export type FeaturePlanResult =
  | { ok: true; plan: FeaturePlan }
  | { ok: false; issues: FeatureIssue[] }

export interface FeaturePlanner {
  kinds(): FeatureKind[]
  /** Bases of a kind from one source, named; vanilla lists the release chosen in settings. */
  list(kind: string, source: FeatureSource, signal?: AbortSignal): Promise<FeatureBase[]>
  inspect(base: FeatureBaseRef, signal?: AbortSignal): Promise<FeatureInspection>
  plan(request: FeatureCreateRequest, signal?: AbortSignal): Promise<FeaturePlanResult>
  /** Whether a vanilla release is installed to start from. */
  vanillaAvailable(): Promise<boolean>
  /** The source a base path names (`__vanilla__/` or a vanilla pack path outside the project's packs), or null. */
  sourceOf?(path: string): FeatureSource | null
}

/** A vanilla release: what lists, groups and reads its files. */
export type FeatureVanillaSource = {
  /** The release chosen in settings; null when none is downloaded. */
  version(): Promise<VanillaVersion | null>
  catalog(version: VanillaVersion, kind: string): Promise<FeatureCatalogEntry[]>
  featureGroup(version: VanillaVersion, path: string): Promise<FeatureGroup>
  readBytes(version: VanillaVersion, path: string): Promise<Uint8Array>
}

/** Context a generator writes its files with. */
export type FeatureGeneratorContext = {
  namespace: string
  /** The project's pack roots; a pack it lacks is absent. */
  packRoots: { behaviorPack?: string; resourcePack?: string }
  /** A project file's current text (unsaved edits first), or null. */
  readProjectText(path: string): Promise<string | null>
}

/**
 * A kind whose files are generated rather than copied, such as an authored
 * template. Its bases have source `template`.
 */
export interface FeatureGenerator {
  kind: FeatureKind
  list(signal?: AbortSignal): Promise<FeatureBase[]>
  generate(
    request: FeatureCreateRequest,
    context: FeatureGeneratorContext,
    signal?: AbortSignal
  ): Promise<
    | {
        primaryPath: string
        operations: FeatureCopyOperation[]
        /** Translations as `[key, text]`. */
        names?: Array<[string, string]>
      }
    | { issues: FeatureIssue[] }
  >
}

/** A file's role once `choices` apply, for showing a choice before planning it. */
export function featureFileRole(
  file: Pick<FeatureFile, 'path' | 'role' | 'choosable'>,
  choices: Pick<FeatureCreateRequest, 'files' | 'copyLinkedFiles'>
): FeatureMemberRole {
  if (!file.choosable) return file.role
  return (choices.files?.[file.path] ?? (choices.copyLinkedFiles ? 'copy' : 'share')) === 'copy'
    ? 'copied'
    : 'linked'
}
