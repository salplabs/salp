/**
 * A Create Feature draft as one plain object, and what Configure shows of
 * it, without Solid: the request it makes, whether it differs from where it
 * started, values grouped by section with changed markers and per-scope
 * overrides, file choices and issues by field.
 */
import {
  featureFileRole,
  suggestFeatureIdentity,
  type FeatureBase,
  type FeatureCreateRequest,
  type FeatureFile,
  type FeatureFileChoice,
  type FeatureInspection,
  type FeatureIssue,
  type FeatureMemberRole,
  type FeatureSetting,
  type FeatureSettingDefinition,
  type FeatureSettingValue
} from '~/shared/featurePlanning'

export type FeatureDraft = {
  /** The base, with `path` naming the chosen variant. */
  base: FeatureBase
  identifier: string
  name: string
  /** Values by setting key: `<setting>` everywhere, `<setting>@<scope>` in one scope. */
  settings: Readonly<Record<string, FeatureSettingValue>>
  /** Choices for linked files by base path; files it does not name are shared. */
  files: Readonly<Record<string, FeatureFileChoice>>
  /** Identity as suggested, for `dirty` and for adopting the planner's suggestion. */
  suggested: { identifier: string; name: string }
}

/** A first suggestion before the base is inspected; the planner's replaces it. */
export const suggestIdentity = (base: FeatureBase, namespace: string) =>
  suggestFeatureIdentity(base, namespace)

export function startDraft(base: FeatureBase, namespace: string): FeatureDraft {
  const suggested = suggestIdentity(base, namespace)
  return { base, ...suggested, settings: {}, files: {}, suggested }
}

/** Take the planner's suggestion for fields the person has not edited. */
export function adoptSuggestion(
  draft: FeatureDraft,
  suggested: FeatureInspection['suggested']
): FeatureDraft {
  return {
    ...draft,
    identifier:
      draft.identifier === draft.suggested.identifier ? suggested.identifier : draft.identifier,
    name: draft.name === draft.suggested.name ? suggested.name : draft.name,
    suggested
  }
}

/** The request a draft makes; kinds without display names take none. */
export function draftRequest(draft: FeatureDraft, named: boolean): FeatureCreateRequest {
  return {
    kind: draft.base.kind,
    source: draft.base.source,
    path: draft.base.path,
    identifier: draft.identifier.trim(),
    ...(named ? { name: draft.name.trim() } : {}),
    settings: draft.settings,
    files: draft.files
  }
}

/** What the user has entered: the identity if it isn't the suggested one, values and file choices. */
export function enteredIn(draft: FeatureDraft | null) {
  if (!draft) return {}
  const { identifier, name, suggested, settings, files } = draft
  return {
    ...(identifier !== suggested.identifier && { identifier }),
    ...(name !== suggested.name && { name }),
    ...(Object.keys(settings).length > 0 && { settings }),
    ...(Object.keys(files).length > 0 && { files })
  }
}

/** Whether closing would lose anything that the user has entered. */
export const draftDirty = (draft: FeatureDraft | null): boolean =>
  Object.keys(enteredIn(draft)).length > 0

/** The first message per field, for showing each beside its control. */
export function issuesByField(issues: readonly FeatureIssue[]): Map<string, string> {
  const fields = new Map<string, string>()
  for (const issue of issues) if (!fields.has(issue.field)) fields.set(issue.field, issue.message)
  return fields
}

// Values

const settingId = (key: string) => (key.includes('@') ? key.slice(0, key.indexOf('@')) : key)

export type SettingScopeRow = {
  key: string
  label: string
  original: FeatureSettingValue
  value: FeatureSettingValue
  /** This scope has its own value, over the everywhere one. */
  overridden: boolean
  changed: boolean
}

export type SettingRow = {
  setting: FeatureSetting
  /** What the main control shows and sets everywhere. */
  value: FeatureSettingValue
  /** The base's value; null when the draft adds the setting. */
  original: FeatureSettingValue | null
  changed: boolean
  /** Scopes the base sets it in; more than one offers per-scope overrides. */
  scopes: SettingScopeRow[]
  /** The base sets different values in different scopes. */
  varies: boolean
  added: boolean
}

export type SettingGroup = { group: string; rows: SettingRow[] }

const same = (a: unknown, b: unknown) => a === b

/** A value the base lacks starts here: the template's, else a sensible one for the type. */
export function initialValue(definition: FeatureSettingDefinition): FeatureSettingValue {
  const path = definition.paths?.[0]
  if (path && definition.template && typeof definition.template === 'object') {
    let value: unknown = definition.template
    for (const segment of path.slice(1).split('/'))
      value =
        value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string')
      return value
  }
  switch (definition.type) {
    case 'number':
      return definition.min !== undefined && definition.min > 0 ? definition.min : 1
    case 'boolean':
      return true
    case 'color':
      return '#808080'
    default:
      return ''
  }
}

function rowOf(setting: FeatureSetting, values: FeatureDraft['settings']): SettingRow | null {
  const everywhere = values[setting.key]
  if (!setting.occurrences.length) {
    if (everywhere === undefined) return null
    return {
      setting,
      value: everywhere,
      original: null,
      changed: true,
      scopes: [],
      varies: false,
      added: true
    }
  }
  const scopes = setting.occurrences.map(occurrence => {
    const own = values[occurrence.key]
    const value = own ?? everywhere ?? occurrence.value
    return {
      key: occurrence.key,
      label: occurrence.scopeLabel,
      original: occurrence.value,
      value,
      overridden: own !== undefined,
      changed: !same(value, occurrence.value)
    }
  })
  const first = scopes[0]!
  return {
    setting,
    value: everywhere ?? first.original,
    original: first.original,
    changed: scopes.some(scope => scope.changed),
    scopes,
    varies: scopes.some(scope => !same(scope.original, first.original)),
    added: false
  }
}

/** The base's values and the draft's additions by section, in data order. */
export function settingGroups(
  settings: readonly FeatureSetting[],
  draft: Pick<FeatureDraft, 'settings'>
): SettingGroup[] {
  const groups = new Map<string, SettingRow[]>()
  for (const setting of settings) {
    const row = rowOf(setting, draft.settings)
    if (!row) continue
    const group = setting.definition.group || 'Other'
    groups.set(group, [...(groups.get(group) ?? []), row])
  }
  return [...groups].map(([group, rows]) => ({ group, rows }))
}

/** Settings the base lacks that a draft can add, not yet added. */
export function addableSettings(
  settings: readonly FeatureSetting[],
  draft: Pick<FeatureDraft, 'settings'>
): FeatureSetting[] {
  return settings.filter(
    setting =>
      !setting.occurrences.length &&
      setting.addable.some(entry => entry.key === setting.key) &&
      draft.settings[setting.key] === undefined
  )
}

type Values = Record<string, FeatureSettingValue>

/**
 * Set a value everywhere: every scope takes it, per-scope overrides go.
 * A value that equals the base's everywhere leaves no edit behind.
 */
export function setEverywhere(
  draft: FeatureDraft,
  setting: FeatureSetting,
  value: FeatureSettingValue
): FeatureDraft {
  const next: Values = {}
  for (const [key, entry] of Object.entries(draft.settings))
    if (settingId(key) !== setting.key) next[key] = entry
  const unchanged =
    setting.occurrences.length > 0 &&
    setting.occurrences.every(occurrence => same(occurrence.value, value))
  if (!unchanged) next[setting.key] = value
  return { ...draft, settings: next }
}

/** Set one scope's own value; a value equal to what it would get anyway leaves no edit. */
export function setScope(
  draft: FeatureDraft,
  setting: FeatureSetting,
  key: string,
  value: FeatureSettingValue
): FeatureDraft {
  const occurrence = setting.occurrences.find(entry => entry.key === key)
  const next: Values = { ...draft.settings }
  delete next[key]
  const inherited = next[setting.key] ?? occurrence?.value
  if (!same(inherited, value)) next[key] = value
  return { ...draft, settings: next }
}

/** Back to the base's value everywhere, or remove an added setting. */
export function resetSetting(draft: FeatureDraft, setting: FeatureSetting): FeatureDraft {
  const next: Values = {}
  for (const [key, entry] of Object.entries(draft.settings))
    if (settingId(key) !== setting.key) next[key] = entry
  return { ...draft, settings: next }
}

/** Drop one scope's own value; it follows the everywhere value again. */
export function resetScope(draft: FeatureDraft, key: string): FeatureDraft {
  const next: Values = { ...draft.settings }
  delete next[key]
  return { ...draft, settings: next }
}

export function addSetting(draft: FeatureDraft, setting: FeatureSetting): FeatureDraft {
  return {
    ...draft,
    settings: { ...draft.settings, [setting.key]: initialValue(setting.definition) }
  }
}

// Files

/** A file's role with the draft's choices applied. */
export function fileRole(file: FeatureFile, draft: Pick<FeatureDraft, 'files'>): FeatureMemberRole {
  return featureFileRole(file, { files: draft.files })
}

/** Copy or share one linked file; sharing is the default, so it leaves no edit. */
export function chooseFile(
  draft: FeatureDraft,
  path: string,
  choice: FeatureFileChoice
): FeatureDraft {
  const files: Record<string, FeatureFileChoice> = { ...draft.files }
  if (choice === 'share') delete files[path]
  else files[path] = choice
  return { ...draft, files }
}

/** Copy or share every choosable file at once. */
export function chooseAllFiles(
  draft: FeatureDraft,
  files: readonly FeatureFile[],
  choice: FeatureFileChoice
): FeatureDraft {
  let next = draft
  for (const file of files) if (file.choosable) next = chooseFile(next, file.path, choice)
  return next
}
