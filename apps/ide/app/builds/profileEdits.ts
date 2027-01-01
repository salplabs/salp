import type {
  MinecraftEdition,
  BuildMode,
  ExportFormat,
  ProfileExportSummary,
  ProfileSummary
} from '@salplabs/protocol'
import { Jsonc, isJsonObject, setJsoncPath } from '@salplabs/json-source'
import { BUILT_IN_PROFILES, LABEL, PER_PACK_TARGETS } from './buildProfiles'

// The ci profile inherits release and has no separate defaults.
export const builtInProfileNames: ReadonlySet<string> = new Set([
  ...BUILT_IN_PROFILES.map(profile => profile.name),
  'ci'
])

const NAMED_TARGETS = ['minecraft', 'minecraftPreview', 'server', 'device'] as const
export type NamedTarget = (typeof NAMED_TARGETS)[number]

/** One entry of a profile's `target`. */
export type TargetDraft =
  | { kind: 'named'; name: NamedTarget }
  | { kind: 'folder'; path: string }
  /** A folder per pack id; packs it leaves out aren't published there. */
  | { kind: 'perPack'; folders: Record<string, string> }

/** An export channel; `false` turns off one that would be inherited. */
type ChannelDraft = string | false | null

/** One export of a profile; null fields use the profile's, else the defaults. */
export type ProfileExportDraft = {
  format: ExportFormat | null
  /** Pack ids; every pack when null. */
  packs: string[] | null
  channel: ChannelDraft
  /** Empty leaves out the profile's label. */
  label: string | null
  /** For `.mcworld` and `.mctemplate`: the project world folder. */
  world: string | null
  /** Template for the archives' names, without their extension. */
  fileName: string | null
}

/**
 * A `salp.profiles` entry as the editor holds it. Null fields aren't written,
 * so they come from what the profile extends.
 */
export type ProfileDraft = {
  name: string
  extends: string | null
  mode: BuildMode | null
  targets: TargetDraft[] | null
  packFolder: string | null
  strict: boolean | null
  channel: ChannelDraft
  /** Empty turns off a label the profile would inherit. */
  label: string | null
  exports: ProfileExportDraft[] | null
  /** Even a one-entry list replaces the parent export instead of merging its fields. */
  exportList?: boolean
  serverEdition: MinecraftEdition | null
  serverVersion: string | null
}

/** Placeholders of `packFolder` and `fileName`, as `salp_project_config` checks them. */
export const PACK_PLACEHOLDERS = ['project', 'pack', 'packType', 'profile', 'label'] as const
const ARCHIVE_PLACEHOLDERS = [...PACK_PLACEHOLDERS, 'world', 'version'] as const
export type NamePlaceholder = (typeof ARCHIVE_PLACEHOLDERS)[number]

/** The placeholders that have a value in the names of `format`'s archives. */
export function archivePlaceholders(format: ExportFormat | null): readonly NamePlaceholder[] {
  if (isWorldFormat(format)) return ['world', 'project', 'profile', 'label', 'version']
  if (format === 'mcpack') return ['project', 'pack', 'packType', 'profile', 'label', 'version']
  return ['project', 'profile', 'label', 'version']
}

const FORMATS: readonly ExportFormat[] = ['mcaddon', 'mcpack', 'mcworld', 'mctemplate']

/** What export channels may be named, as `salp_export::validate_label` checks. */
export const CHANNEL = /^[a-z0-9._-]{1,31}$/

export const isWorldFormat = (format: ExportFormat | null) =>
  format === 'mcworld' || format === 'mctemplate'

const text = (value: unknown) => (typeof value === 'string' ? value : null)

const channelDraft = (value: unknown): ChannelDraft => (value === false ? false : text(value))

/** What `channel` is written as; undefined leaves it out. */
export const channelValue = (channel: ChannelDraft): string | false | undefined =>
  channel === false ? false : channel?.trim() || undefined

/**
 * What `draft` extends once saved: its own choice, else what the service says
 * a profile of its name follows, such as `ci` following `release`.
 */
function draftParent(draft: ProfileDraft, profiles: readonly ProfileSummary[]): string | null {
  if (draft.extends) return draft.extends
  const named = profiles.find(profile => profile.name === draft.name.trim())
  const own = named && isJsonObject(named.config) ? named.config.extends : undefined
  if (own === undefined && named?.extends) return named.extends
  return draft.name.trim() === 'ci' ? 'release' : null
}

function isNamedTarget(value: string): value is NamedTarget {
  return (NAMED_TARGETS as readonly string[]).includes(value)
}

function destination(value: string): TargetDraft {
  return isNamedTarget(value) ? { kind: 'named', name: value } : { kind: 'folder', path: value }
}

function targetDraft(value: unknown): TargetDraft[] {
  if (typeof value === 'string') return [destination(value)]
  if (!isJsonObject(value)) return []
  const folders: Record<string, string> = {}
  for (const [pack, folder] of Object.entries(value))
    if (typeof folder === 'string') folders[pack] = folder
  return [{ kind: 'perPack', folders }]
}

function exportDraft(value: unknown): ProfileExportDraft {
  const entry = isJsonObject(value) ? value : {}
  return {
    format: FORMATS.find(format => format === entry.format) ?? null,
    packs: Array.isArray(entry.packs)
      ? entry.packs.filter((pack): pack is string => typeof pack === 'string')
      : null,
    channel: channelDraft(entry.channel),
    label: text(entry.label),
    world: text(entry.world),
    fileName: text(entry.fileName)
  }
}

/** A new export that makes `format` with the profile's settings. */
export const exportFormatDraft = (format: ExportFormat): ProfileExportDraft => ({
  format,
  packs: null,
  channel: null,
  label: null,
  world: null,
  fileName: null
})

const listOf = (value: unknown) => (Array.isArray(value) ? value : [value])

/** The draft of `profile`'s own entry; a built-in profile without one inherits everything. */
export function draftFromSummary(profile: ProfileSummary): ProfileDraft {
  const entry = isJsonObject(profile.config) ? profile.config : {}
  const server = isJsonObject(entry.server) ? entry.server : {}
  return {
    name: profile.name,
    extends: text(entry.extends),
    mode: entry.mode === 'debug' || entry.mode === 'production' ? entry.mode : null,
    targets: entry.target === undefined ? null : listOf(entry.target).flatMap(targetDraft),
    packFolder: text(entry.packFolder),
    strict: typeof entry.strict === 'boolean' ? entry.strict : null,
    channel: channelDraft(entry.channel),
    label: text(entry.label),
    exports: entry.export === undefined ? null : listOf(entry.export).map(exportDraft),
    ...(Array.isArray(entry.export) ? { exportList: true } : {}),
    serverEdition:
      server.edition === 'stable' || server.edition === 'preview' ? server.edition : null,
    serverVersion: text(server.version)
  }
}

/**
 * A new profile beside `existing`: development builds into Minecraft,
 * exporting a `.mcaddon`, on a channel named after it (see [`renameDraft`]).
 */
export function newProfileDraft(existing: readonly ProfileSummary[]): ProfileDraft {
  const taken = new Set(existing.map(profile => profile.name))
  let name = 'profile'
  for (let index = 2; taken.has(name); index++) name = `profile-${index}`
  return {
    name,
    extends: null,
    mode: 'debug',
    targets: [{ kind: 'named', name: 'minecraft' }],
    packFolder: null,
    strict: null,
    channel: name,
    label: null,
    exports: [exportFormatDraft('mcaddon')],
    serverEdition: null,
    serverVersion: null
  }
}

/** `draft` renamed; a new profile's channel stays named after it. */
export function renameDraft(draft: ProfileDraft, name: string, isNew: boolean): ProfileDraft {
  const follows = isNew && draft.channel === draft.name.trim()
  return { ...draft, name, channel: follows ? name.trim() : draft.channel }
}

const DEFAULTS: ProfileSummary = {
  name: '',
  mode: 'debug',
  targets: [],
  preview: false,
  configured: false,
  exports: [{}],
  server: {},
  strict: false
}

/**
 * The project's own default, `salp.build.packFolder`, as a profile that sets
 * none and extends nothing resolves it.
 */
function projectDefaults(profiles: readonly ProfileSummary[]) {
  const unset = profiles.find(profile => {
    const entry = isJsonObject(profile.config) ? profile.config : {}
    return entry.packFolder === undefined && !profile.extends
  })
  return { packFolder: unset?.packFolder }
}

/**
 * Where `draft`'s unset fields come from: the profile it extends, else the
 * built-in profile of its name with the project's default, else the defaults.
 * A channel or label the draft sets also replaces those of inherited exports.
 */
export function inheritedProfile(
  draft: ProfileDraft,
  profiles: readonly ProfileSummary[]
): ProfileSummary {
  const extended = draftParent(draft, profiles)
  const parent = profiles.find(profile => profile.name === extended)
  const builtIn = BUILT_IN_PROFILES.find(profile => profile.name === draft.name.trim())
  const inherited = parent
    ? { ...DEFAULTS, ...parent }
    : { ...DEFAULTS, ...builtIn, ...projectDefaults(profiles) }
  return {
    ...inherited,
    exports: inherited.exports.map(item => ({
      ...item,
      ...(channelValue(draft.channel) === undefined ? {} : { channel: undefined }),
      ...(draft.label === null ? {} : { label: undefined })
    }))
  }
}

/** Profiles that extend `name`, directly or through others. */
export function descendantsOf(name: string, profiles: readonly ProfileSummary[]): Set<string> {
  const found = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const profile of profiles) {
      const parent = profile.extends
      if (parent && (parent === name || found.has(parent)) && !found.has(profile.name)) {
        found.add(profile.name)
        grew = true
      }
    }
  }
  return found
}

/** Why `name` can't be removed: profiles still extend it. Null otherwise. */
export function profileRemovalProblem(
  name: string,
  profiles: readonly ProfileSummary[]
): string | null {
  if (builtInProfileNames.has(name)) return null
  const children = profiles.filter(profile => profile.extends === name).map(profile => profile.name)
  return children.length
    ? `${children.join(', ')} ${children.length === 1 ? 'extends' : 'extend'} it.`
    : null
}

function inheritedSetting(
  draft: ProfileDraft,
  profiles: readonly ProfileSummary[],
  key: 'target' | 'export'
) {
  const seen = new Set<string>()
  for (let name = draftParent(draft, profiles); name && !seen.has(name);) {
    seen.add(name)
    const profile = profiles.find(candidate => candidate.name === name)
    const entry = profile && isJsonObject(profile.config) ? profile.config : {}
    if (entry[key] !== undefined) return entry[key]
    name = profile?.extends ?? null
  }
}

/** Only an object overriding another object inherits individual export fields. */
export function inheritedExport(
  draft: ProfileDraft,
  profiles: readonly ProfileSummary[],
  index: number
) {
  if (draft.exportList || index !== 0 || Array.isArray(inheritedSetting(draft, profiles, 'export')))
    return undefined
  const { exports } = inheritedProfile(draft, profiles)
  return exports.length === 1 ? exports[0] : undefined
}

export function effectiveExport(
  item: ProfileExportDraft,
  parent: ReturnType<typeof inheritedExport>
): ProfileExportDraft {
  if (!parent) return item
  return {
    format: item.format ?? parent.format ?? null,
    packs: item.packs ?? parent.packs ?? null,
    world: item.world ?? parent.world ?? null,
    fileName: item.fileName ?? parent.fileName ?? null,
    label: item.label ?? parent.label ?? null,
    channel: item.channel ?? parent.channel ?? null
  }
}

// Keep the original object editable if the user removes the extra exports.
// Only a list sent to preview or save needs the fields its first entry inherited.
export function submittedDraft(
  draft: ProfileDraft,
  profiles: readonly ProfileSummary[]
): ProfileDraft {
  if (!draft.exports || draft.exports.length < 2 || draft.exportList) return draft
  const [first, ...rest] = draft.exports
  return {
    ...draft,
    exports: [effectiveExport(first!, inheritedExport(draft, profiles, 0)), ...rest]
  }
}

/**
 * The targets `draft` inherits as entries the editor can change, with the
 * folders of a per-pack target taken from the profile that sets it.
 */
export function inheritedTargets(
  draft: ProfileDraft,
  profiles: readonly ProfileSummary[]
): TargetDraft[] {
  const target = inheritedSetting(draft, profiles, 'target')
  return target === undefined
    ? targetsFromSummary(inheritedProfile(draft, profiles))
    : listOf(target).flatMap(targetDraft)
}

/** Inherited targets as entries the editor can change. */
function targetsFromSummary(profile: ProfileSummary): TargetDraft[] {
  return profile.targets.map(target =>
    target === PER_PACK_TARGETS ? { kind: 'perPack', folders: {} } : destination(target)
  )
}

/** Inherited exports as entries the editor can change. */
export function exportsFromSummary(exports: readonly ProfileExportSummary[]): ProfileExportDraft[] {
  return (exports.length ? exports : [{}]).map(item => ({
    format: item.format ?? null,
    packs: item.packs ?? null,
    channel: item.channel ?? null,
    label: item.label ?? null,
    world: item.world ?? null,
    fileName: item.fileName ?? null
  }))
}

/** Why `draft` can't be saved, or null. `previous` is the name it had. */
export function profileDraftProblem(
  draft: ProfileDraft,
  existing: readonly ProfileSummary[],
  previous: string | null
): string | null {
  const name = draft.name.trim()
  if (!name) return 'Name the profile.'
  if (/\s/.test(name)) return 'Profile names have no spaces.'
  if (name !== previous && existing.some(profile => profile.name === name && profile.configured))
    return `A profile named ${name} already exists.`
  const parent = draftParent(draft, existing)
  if (parent === name) return 'A profile can’t extend itself.'
  if (parent && previous && descendantsOf(previous, existing).has(parent))
    return `${parent} extends this profile, so this one can’t extend it.`
  for (const target of draft.targets ?? []) {
    if (target.kind === 'folder' && !target.path.trim())
      return 'Name the folder of each destination.'
    if (target.kind === 'perPack' && !Object.values(target.folders).some(folder => folder.trim()))
      return 'Give at least one pack a folder.'
  }
  for (const [index, item] of (draft.exports ?? []).entries()) {
    const inherited = inheritedExport(draft, existing, index)
    const format = item.format ?? inherited?.format ?? null
    if (isWorldFormat(format)) {
      if (item.format && !(item.world ?? inherited?.world)?.trim()) {
        // An existing world export can choose the folder at export time.
        const saved = existing.find(profile => profile.name === previous)?.exports[index]
        if (item.world !== null || saved?.format !== format || saved.world)
          return `Choose the world folder for the .${format} export.`
      }
    } else if (item.packs?.length === 0) return 'Select at least one pack for each export.'
  }
  const settings = [draft, ...(draft.exports ?? [])]
  const channels = settings.map(item => channelValue(item.channel))
  if (channels.some(channel => channel && !CHANNEL.test(channel)))
    return 'An export channel is 1–31 lowercase letters, digits, dots, underscores or hyphens.'
  if (settings.some(item => item.label?.trim() && !LABEL.test(item.label.trim())))
    return 'A label is one line of at most 31 characters, without [ ] # or =.'
  const names = [draft.packFolder, ...(draft.exports ?? []).map(item => item.fileName)]
  for (const [index, name] of names.entries()) {
    const known: readonly string[] = index ? ARCHIVE_PLACEHOLDERS : PACK_PLACEHOLDERS
    const unknown = [...(name ?? '').matchAll(/\[([^\]]*)\]/g)].find(
      match => !known.includes(match[1]!)
    )
    if (unknown)
      return `${unknown[0]} isn’t a placeholder here. Use ${known.map(name => `[${name}]`).join(', ')}.`
    const plain = (name ?? '').replace(/\[[^\]]*\]/g, '')
    const invalid = plain.match(index ? /[[\]\\/:*?"<>|]/ : /[[\]\\:*?"<>|]/)
    if (invalid) return `A ${index ? 'file' : 'folder'} name can’t contain ${invalid[0]}`
  }
  const folders = draft.packFolder?.trim().split('/') ?? []
  if (folders.length > 1 && folders.some(folder => !/[^. ]/.test(folder)))
    return 'A pack folder name can’t start or end with / or have empty, . or .. folders.'
  return null
}

function targetValue(target: TargetDraft): unknown {
  switch (target.kind) {
    case 'named':
      return target.name
    case 'folder': {
      // A bare `server` or `minecraft` names a destination, not a folder.
      const path = target.path.trim()
      return isNamedTarget(path) ? `./${path}` : path
    }
    case 'perPack':
      return Object.fromEntries(
        Object.entries(target.folders)
          .map(([pack, folder]) => [pack, folder.trim()])
          .filter(([, folder]) => folder)
      )
  }
}

function exportValue(item: ProfileExportDraft): Record<string, unknown> {
  const channel = channelValue(item.channel)
  return {
    ...(item.format ? { format: item.format } : {}),
    // The requested format can override the default and use either setting.
    ...(item.packs?.length ? { packs: item.packs } : {}),
    ...(item.world?.trim() ? { world: item.world.trim() } : {}),
    ...(channel === undefined ? {} : { channel }),
    ...(item.label === null ? {} : { label: item.label.trim() }),
    ...(item.fileName === null ? {} : { fileName: item.fileName.trim() })
  }
}

const single = <T>(values: T[]) => (values.length === 1 ? values[0] : values)

/**
 * Write `draft` under `salp.profiles` in the config `source`, whose parsed
 * value is `config`. `previous` is the profile's name before editing. Set
 * fields are written and unset ones removed; comments elsewhere survive.
 */
export function writeProfile(
  source: string,
  config: unknown,
  draft: ProfileDraft,
  previous: string | null
): string {
  const name = draft.name.trim()
  const profiles = profilesOf(config)
  let next = new Jsonc(source)
  if (previous !== null && previous !== name && profiles[previous] !== undefined) {
    next = setJsoncPath(next, ['salp', 'profiles', name], profiles[previous])
    next = setJsoncPath(next, ['salp', 'profiles', previous], undefined)
    for (const [other, entry] of Object.entries(profiles))
      if (other !== previous && isJsonObject(entry) && entry.extends === previous)
        next = setJsoncPath(next, ['salp', 'profiles', other, 'extends'], name)
  } else if (profiles[name] === undefined) {
    next = setJsoncPath(next, ['salp', 'profiles', name], {})
  }
  const set = (field: string, value: unknown) => {
    next = setJsoncPath(next, ['salp', 'profiles', name, field], value)
  }
  set('extends', draft.extends ?? undefined)
  set('mode', draft.mode ?? undefined)
  set('target', draft.targets === null ? undefined : single(draft.targets.map(targetValue)))
  set('packFolder', draft.packFolder?.trim() || undefined)
  set('strict', draft.strict ?? undefined)
  set('channel', channelValue(draft.channel))
  set('label', draft.label === null ? undefined : draft.label.trim())
  const exports = draft.exports?.map(exportValue)
  set('export', exports && !draft.exportList ? single(exports) : exports)
  const server = {
    ...(draft.serverEdition ? { edition: draft.serverEdition } : {}),
    ...(draft.serverVersion?.trim() ? { version: draft.serverVersion.trim() } : {})
  }
  set('server', Object.keys(server).length ? server : undefined)
  return next.source
}

/** Remove `name` from `salp.profiles`; built-in profiles return to their defaults. */
export function removeProfile(source: string, name: string): string {
  return setJsoncPath(new Jsonc(source), ['salp', 'profiles', name], undefined).source
}

function profilesOf(config: unknown): Record<string, unknown> {
  if (!isJsonObject(config) || !isJsonObject(config.salp)) return {}
  return isJsonObject(config.salp.profiles) ? config.salp.profiles : {}
}
