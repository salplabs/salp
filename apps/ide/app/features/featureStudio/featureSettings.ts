/**
 * Data-driven values Create Feature can change while copying a feature
 * (`crates/bedrock/bedrock_data/studio/feature/settings.json`), per member
 * kind: a feature's settings are those of every member it owns.
 *
 * A setting is found wherever its component appears: base components,
 * component groups, permutations, or any other scope the data lists. Keys:
 * - `<setting>` (`health`) sets every occurrence, and adds the setting to the
 *   base components when the base has none;
 * - `<setting>@<scope>` (`health@minecraft:pig_baby`) sets the occurrence in
 *   one scope, named by the component group or permutation itself, not an
 *   index, and adds it there when that scope lacks it.
 * Edits replace values in place, so comments and formatting stay as written.
 */
import {
  appendJsoncObjectProperty,
  blankJsoncComments,
  childPointer,
  decodePointerSegment,
  hasJsoncValue,
  isJsonObject as isObject,
  jsoncNodeValue,
  lastPointerSegmentOf,
  parentPointerOf,
  pointerSegments,
  replaceJsoncValue,
  valueAtPointer as valueAt
} from '@salpland/json-source'
import settingsData from '../../../../../crates/bedrock/bedrock_data/studio/feature/settings.json'
import type {
  FeatureKindSettings,
  FeatureSetting,
  FeatureSettingDefinition,
  FeatureSettingIssue,
  FeatureSettingOccurrence,
  FeatureSettingScope,
  FeatureSettingType,
  FeatureSettingValue
} from '~/shared/featurePlanning'

const kinds = (settingsData as unknown as { kinds: Record<string, FeatureKindSettings> }).kinds

/** The settings data of a member kind, such as `entity`. */
export function featureKindSettings(kind: string): FeatureKindSettings | null {
  return kinds[kind] ?? null
}

const COLOR = /^#[0-9a-f]{6}$/i

const matches = (type: FeatureSettingType, value: unknown): value is FeatureSettingValue =>
  type === 'number'
    ? typeof value === 'number' && Number.isFinite(value)
    : type === 'boolean'
      ? typeof value === 'boolean'
      : typeof value === 'string'

type ScopeMatch = { id: string; pointer: string; label: string }

/** The objects a scope pattern matches, with ids and labels from its `*`. */
function expandScope(root: unknown, scope: FeatureSettingScope): ScopeMatch[] {
  let found: Array<{ pointer: string; value: unknown; key: string | null; parent: unknown }> = [
    { pointer: '', value: root, key: null, parent: null }
  ]
  for (const raw of scope.pointer.slice(1).split('/')) {
    const next: typeof found = []
    for (const entry of found) {
      if (raw === '*') {
        const children = Array.isArray(entry.value)
          ? entry.value.map((child, index) => [String(index), child] as const)
          : isObject(entry.value)
            ? Object.entries(entry.value)
            : []
        for (const [key, child] of children)
          next.push({ pointer: childPointer(entry.pointer, key), value: child, key, parent: child })
      } else {
        const segment = decodePointerSegment(raw)
        const child = isObject(entry.value) ? entry.value[segment] : undefined
        if (child !== undefined)
          next.push({
            pointer: childPointer(entry.pointer, segment),
            value: child,
            key: entry.key,
            parent: entry.parent
          })
      }
    }
    found = next
  }
  const fill = (template: string, entry: (typeof found)[number]) => {
    const from =
      scope.labelFrom && isObject(entry.parent) ? entry.parent[scope.labelFrom] : undefined
    return template
      .replaceAll('{key}', entry.key ?? '')
      .replace(/\{([^}]+)\}/g, (match, name: string) =>
        name === scope.labelFrom && typeof from === 'string' ? from : match
      )
  }
  return found
    .filter(entry => isObject(entry.value))
    .map(entry => ({
      id: fill(scope.id, entry),
      pointer: entry.pointer,
      label: fill(scope.label, entry)
    }))
}

/** JSONC parsed once with its comments blanked, so offsets and values agree. */
function parse(text: string): unknown {
  return jsoncNodeValue(blankJsoncComments(text), '')
}

/** Every scope of a parsed definition; ids repeated by two scopes get `#2`. */
function scopesOf(root: unknown, kind: FeatureKindSettings): ScopeMatch[] {
  const seen = new Map<string, number>()
  return kind.scopes
    .flatMap(scope => expandScope(root, scope))
    .map(scope => {
      const count = (seen.get(scope.id) ?? 0) + 1
      seen.set(scope.id, count)
      return count === 1 ? scope : { ...scope, id: `${scope.id}#${count}` }
    })
}

type Found = FeatureSettingOccurrence & { follow: string[] }

function occurrencesOf(
  root: unknown,
  scopes: readonly ScopeMatch[],
  definition: FeatureSettingDefinition,
  member: string
): Found[] {
  const result: Found[] = []
  const add = (
    scope: string,
    scopeLabel: string,
    pointer: string,
    value: FeatureSettingValue,
    follow: string[] = []
  ) =>
    result.push({
      key: `${definition.id}@${scope}`,
      scope,
      scopeLabel,
      member,
      pointer,
      value,
      follow
    })
  if (definition.pointer) {
    const value = valueAt(root, definition.pointer)
    if (matches(definition.type, value))
      add('description', 'Description', definition.pointer, value)
    return result
  }
  if (!definition.component) return result
  for (const scope of scopes) {
    const component = childPointer(scope.pointer, definition.component)
    const componentValue = valueAt(root, component)
    if (componentValue === undefined) continue
    for (const path of definition.paths ?? ['']) {
      const value = valueAt(componentValue, path)
      if (!matches(definition.type, value)) continue
      const follow = (definition.linked ?? [])
        .filter(other => matches(definition.type, valueAt(componentValue, other)))
        .map(other => `${component}${other}`)
      add(scope.id, scope.label, `${component}${path}`, value, follow)
      break
    }
  }
  return result
}

/** Scopes a missing setting can be added to: a scope without its component. */
function addableScopes(
  root: unknown,
  scopes: readonly ScopeMatch[],
  definition: FeatureSettingDefinition
): ScopeMatch[] {
  if (definition.pointer) {
    const parent = parentPointerOf(definition.pointer)
    return isObject(valueAt(root, parent)) && valueAt(root, definition.pointer) === undefined
      ? [{ id: 'description', pointer: parent, label: 'Description' }]
      : []
  }
  if (!definition.component) return []
  return scopes.filter(
    scope => valueAt(root, childPointer(scope.pointer, definition.component!)) === undefined
  )
}

/**
 * Every setting of `kind` in one member's text: present ones with their
 * occurrences, absent ones that can be added. `member` names the file.
 */
export function scanFeatureSettings(text: string, kind: string, member = ''): FeatureSetting[] {
  const data = featureKindSettings(kind)
  if (!data) return []
  const root = parse(text)
  const scopes = scopesOf(root, data)
  return data.settings.flatMap(definition => {
    const occurrences = occurrencesOf(root, scopes, definition, member).map(
      ({ follow: _follow, ...occurrence }) => occurrence
    )
    const addable = addableScopes(root, scopes, definition).map((scope, index) => ({
      key: index === 0 && !occurrences.length ? definition.id : `${definition.id}@${scope.id}`,
      scope: scope.id,
      scopeLabel: scope.label
    }))
    return occurrences.length || addable.length
      ? [{ key: definition.id, definition, occurrences, addable }]
      : []
  })
}

/** The settings of several members as one list, in data order, first member first. */
export function mergeFeatureSettings(lists: readonly FeatureSetting[][]): FeatureSetting[] {
  const merged = new Map<string, FeatureSetting>()
  for (const settings of lists)
    for (const setting of settings) {
      const existing = merged.get(setting.key)
      if (!existing) merged.set(setting.key, { ...setting, occurrences: [...setting.occurrences] })
      else {
        existing.occurrences.push(...setting.occurrences)
        if (!existing.addable.length) existing.addable = setting.addable
      }
    }
  return [...merged.values()].map(setting =>
    setting.occurrences.length
      ? { ...setting, addable: setting.addable.filter(entry => entry.key !== setting.key) }
      : setting
  )
}

/** Why `value` cannot be the setting's value, or null when it can. */
export function featureSettingProblem(
  definition: FeatureSettingDefinition,
  value: unknown
): string | null {
  const { type, min, max, label } = definition
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${label} takes a number.`
    if ((min !== undefined && value < min) || (max !== undefined && value > max))
      return max === undefined
        ? `${label} must be at least ${min}.`
        : min === undefined
          ? `${label} must be at most ${max}.`
          : `${label} must be between ${min} and ${max}.`
    return null
  }
  if (type === 'boolean') return typeof value === 'boolean' ? null : `${label} takes true or false.`
  if (typeof value !== 'string') return `${label} takes text.`
  if (type === 'color' && !COLOR.test(value)) return `${label} takes a color like #8a5a2b.`
  if (type === 'resource') {
    if (!value.trim()) return `${label} takes a pack path.`
    if (value.startsWith('/') || value.split('/').includes('..'))
      return `${label} takes a path inside the pack, such as loot_tables/entities/pig.json.`
  }
  return null
}

/**
 * Check edits against the base's settings: known keys, types and ranges.
 * A per-scope key must name a scope the base has the setting in, or one it
 * can be added to.
 */
export function validateFeatureSettings(
  settings: readonly FeatureSetting[],
  edits: Readonly<Record<string, unknown>>
): { values: Record<string, FeatureSettingValue>; issues: FeatureSettingIssue[] } {
  const values: Record<string, FeatureSettingValue> = {}
  const issues: FeatureSettingIssue[] = []
  for (const [key, value] of Object.entries(edits)) {
    const id = key.includes('@') ? key.slice(0, key.indexOf('@')) : key
    const setting = settings.find(entry => entry.key === id)
    const issue = (message: string) => issues.push({ field: `setting:${key}`, message })
    if (!setting) {
      issue(`${key} is not a setting of this base.`)
      continue
    }
    if (
      key !== id &&
      !setting.occurrences.some(occurrence => occurrence.key === key) &&
      !setting.addable.some(entry => entry.key === key)
    ) {
      issue(
        `${setting.definition.label} has no scope ${key.slice(id.length + 1)}. Scopes: ${[
          ...setting.occurrences.map(occurrence => occurrence.scope),
          ...setting.addable.map(entry => entry.scope)
        ].join(', ')}.`
      )
      continue
    }
    const problem = featureSettingProblem(setting.definition, value)
    if (problem) issue(problem)
    else values[key] = value as FeatureSettingValue
  }
  return { values, issues }
}

/** The component a copy gets: the template with the value at its paths. */
function componentWith(definition: FeatureSettingDefinition, value: FeatureSettingValue): unknown {
  const [first = ''] = definition.paths ?? ['']
  if (!first) return value
  const component: Record<string, unknown> = isObject(definition.template)
    ? structuredClone(definition.template)
    : {}
  for (const path of [first, ...(definition.linked ?? [])]) {
    const segments = path ? pointerSegments(path) : []
    let target = component
    for (const segment of segments.slice(0, -1)) {
      if (!isObject(target[segment])) target[segment] = {}
      target = target[segment] as Record<string, unknown>
    }
    target[segments.at(-1)!] = value
  }
  return component
}

/**
 * Write validated values into one member's text (as the base has it). The
 * value of `<setting>@<scope>` wins over `<setting>` in that scope. `add`
 * names keys to add when the text lacks them: Create Feature adds an
 * everywhere key to the first member of the kind only.
 */
export function applyFeatureSettings(
  text: string,
  kind: string,
  edits: Readonly<Record<string, FeatureSettingValue>>,
  options: {
    add?: ReadonlySet<string>
    /** Collects the pointer of every value written or component added. */
    written?: string[]
  } = {}
): string {
  const data = featureKindSettings(kind)
  if (!data || !Object.keys(edits).length) return text
  let result = text
  for (const definition of data.settings) {
    const everywhere = edits[definition.id]
    // Rescan per setting: an earlier one may have added a shared component.
    const root = parse(result)
    const scopes = scopesOf(root, data)
    const found = occurrencesOf(root, scopes, definition, '')
    for (const occurrence of found) {
      const value = edits[occurrence.key] ?? everywhere
      if (value === undefined || value === occurrence.value) continue
      for (const pointer of [occurrence.pointer, ...occurrence.follow]) {
        const next = replaceJsoncValue(result, pointer, value)
        if (next === null) throw new Error(`Could not change ${definition.label} at ${pointer}.`)
        result = next
        options.written?.push(pointer)
      }
    }
    const additions = addableScopes(root, scopes, definition).flatMap((scope, index) => {
      const key = `${definition.id}@${scope.id}`
      if (edits[key] !== undefined && options.add?.has(key)) return [{ scope, value: edits[key]! }]
      if (
        index === 0 &&
        !found.length &&
        everywhere !== undefined &&
        options.add?.has(definition.id)
      )
        return [{ scope, value: everywhere }]
      return []
    })
    for (const { scope, value } of additions) {
      const key = definition.pointer
        ? lastPointerSegmentOf(definition.pointer)
        : definition.component!
      if (!hasJsoncValue(result, scope.pointer))
        throw new Error(`Could not add ${definition.label}: ${scope.label} is missing.`)
      const next = appendJsoncObjectProperty(
        result,
        scope.pointer,
        key,
        definition.pointer ? value : componentWith(definition, value)
      )
      if (next === null) throw new Error(`Could not add ${definition.label} to ${scope.label}.`)
      result = next
      options.written?.push(childPointer(scope.pointer, key))
    }
  }
  return result
}
