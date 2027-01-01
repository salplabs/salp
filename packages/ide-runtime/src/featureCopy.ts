/**
 * Copy a feature group under a new identifier, by the seed kind's
 * `duplicate` rule and the shared records the language service reports.
 * Pure: callers fetch the group, supply file reads and write the result.
 */

import type { FeatureGroup, FeatureGroupMember, FeatureGroupRecord } from '@salplabs/protocol'
import {
  Jsonc,
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  blankJsoncComments,
  hasJsoncValue,
  isJsonObject as isObject,
  isPointerWithin,
  jsoncNodeLocations,
  jsoncNodeValue,
  jsoncObjectKeys,
  jsoncValueKind,
  lastPointerSegmentOf,
  parentPointerOf,
  replaceJsoncValue,
  uniqueKey,
  valueAtPointer
} from '@salplabs/json-source'
import { mapConcurrent } from '@salplabs/task-queue'
import { langValues } from './langFile'
import { isTextFilePath } from './paths'
import {
  classifyFeatureMembers,
  featureCopyTargets,
  numbered,
  swapName,
  type FeatureCopySource,
  type FeatureMemberChoices,
  type FeatureMemberClass
} from './featureMembers'

export {
  classifyFeatureMembers,
  featureCopyTargets,
  projectFeatureSource,
  type FeatureCopySource,
  type FeatureFileChoice,
  type FeatureMemberRole,
  type FeatureMemberClass
} from './featureMembers'

/** Independent files read at once while copying. */
const CONCURRENT_READS = 8
const REFERENCE_PREFIXES = [
  'controller.animation.',
  'controller.render.',
  'animation.',
  'geometry.'
]

type FeatureCopyOptions = FeatureMemberChoices & {
  base: string
  /** The new identifier's name, without its namespace. */
  id: string
  featureId: string
  displayName: string
  /** The project's current text of a path, or null when it has none. */
  readProjectText(path: string): Promise<string | null>
  /** The project's language file, for names the original already has (its spawn egg's). */
  languageText?: string | null
  /**
   * The original's display name as the feature catalog shows it, swapped
   * for `displayName` in related names. Defaults to its `en_US` name in
   * `languageText`.
   */
  baseName?: string
  /**
   * Edit an owned JSON member as the base has it, before the copy's renames,
   * such as Create Feature's settings. Pointers found in the base still apply.
   * Values at the returned `keep` pointers (and inside them) are written as
   * the edit left them: the copy's renames never change what a person entered.
   */
  editOwned?(
    member: FeatureMemberClass,
    text: string
  ): string | { text: string; keep?: readonly string[] }
}

export type FeatureCopyOperation = {
  path: string
  kind: 'text' | 'binary'
  content?: string
  bytes?: Uint8Array
  /** `merge` updates a shared file the project already has (or starts it). */
  policy: 'create' | 'merge'
  label: string
  /** The base file a created file copies, so a draft can be shown in its place. */
  source?: string
}

type FeatureCopy = {
  baseIdentifier: string
  primaryPath: string
  operations: FeatureCopyOperation[]
  /** Translations to add for the copy, as `[key, text]`. */
  names: Array<[string, string]>
}

/**
 * Rewrite every string key and value in place. Only the string tokens change,
 * so comments, formatting and member order stay as written. Null for a text
 * that is not JSON.
 */
function rewriteJsoncStrings(
  file: Jsonc,
  rewrite: (value: string) => string,
  /** Pointers whose keys and values, and everything inside them, stay as written. */
  keep: readonly string[] = []
): string | null {
  const { source } = file
  const locations = jsoncNodeLocations(file)
  if (!locations.size) return null
  const strings: { start: number; end: number }[] = []
  for (const [pointer, { start, end, valueStart, keyEnd }] of locations) {
    if (keep.some(scope => isPointerWithin(pointer, scope))) continue
    if (keyEnd !== undefined) strings.push({ start, end: keyEnd })
    if (source[valueStart] === '"') strings.push({ start: valueStart, end })
  }
  let result = ''
  let at = 0
  for (const { start, end } of strings.sort((left, right) => left.start - right.start)) {
    const value = JSON.parse(source.slice(start, end)) as string
    const next = rewrite(value)
    if (next === value) continue
    result += source.slice(at, start) + JSON.stringify(next)
    at = end
  }
  return result + source.slice(at)
}

/** Pack text as UTF-8; invalid bytes throw rather than turn into replacement characters. */
export const decodeUtf8 = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes)
/** Set a value by pointer in a JSON value; returns false when its parent is missing. */
function setAt(root: unknown, pointer: string, next: unknown): boolean {
  if (!pointer) return false
  const last = lastPointerSegmentOf(pointer)
  const parent = valueAtPointer(root, parentPointerOf(pointer))
  if (Array.isArray(parent)) parent[Number(last)] = next
  else if (isObject(parent)) parent[last] = next
  else return false
  return true
}

/** Create the objects along `pointer` that do not exist yet. */
function ensureJsoncObject(file: Jsonc, pointer: string): Jsonc | null {
  if (!pointer || hasJsoncValue(file, pointer)) return file
  const parent = parentPointerOf(pointer)
  const withParent = ensureJsoncObject(file, parent)
  const key = lastPointerSegmentOf(pointer)
  return withParent && appendJsoncObjectProperty(withParent, parent, key, {})
}

/**
 * Copy `group`, rooted at `options.base`: owned members take the new
 * identifier; with `copyLinkedFiles`, linked assets receive their own names
 * and references, otherwise the copy keeps referencing the base's. Shared
 * files are never copied: the records the group reports in them are, under
 * new keys, when they change for the copy, and always when they are keyed by
 * the base's identifier.
 */
export async function copyFeature(
  group: FeatureGroup,
  source: FeatureCopySource,
  options: FeatureCopyOptions
): Promise<FeatureCopy> {
  const { label } = source
  const rule = group.duplicate!
  const { baseIdentifier, members } = classifyFeatureMembers(group, source, options.base, options)
  if (baseIdentifier === options.featureId)
    throw new Error(`Choose an identifier other than ${baseIdentifier}.`)
  const baseNamespace = baseIdentifier.includes(':')
    ? baseIdentifier.slice(0, baseIdentifier.indexOf(':'))
    : ''
  const shortName = baseIdentifier.slice(baseIdentifier.indexOf(':') + 1)
  const namespace = options.featureId.split(':')[0]!
  const shared = members.filter(entry => entry.role === 'shared').map(entry => entry.member)
  const copied = members.filter(entry => entry.role === 'copied')
  // Shared records change for the copy only when some linked file is copied.
  const copiesLinked = copied.some(entry => !entry.owned)
  const nameKey = (template: string, identifier: string) =>
    template.replaceAll('{identifier}', identifier)
  const renames = new Map<string, string>([[baseIdentifier, options.featureId]])
  for (const template of [rule.nameKey ?? [], rule.relatedNameKeys].flat())
    renames.set(nameKey(template, baseIdentifier), nameKey(template, options.featureId))
  // Names usually contain the feature's (`demo_sword`); swap it for the copy's.
  const local = (name: string) => swapName(name, shortName, options.id) ?? `${options.id}_${name}`
  const identifier = (from: string) => {
    if (from === baseIdentifier) return options.featureId
    if (from.includes(':')) return `${namespace}:${local(from.slice(from.indexOf(':') + 1))}`
    const prefix = REFERENCE_PREFIXES.find(prefix => from.startsWith(prefix)) ?? ''
    let tail = from.slice(prefix.length)
    // Project identifiers usually carry the base's namespace (`geometry.demo.pig`).
    if (baseNamespace && tail.startsWith(`${baseNamespace}.`))
      tail = tail.slice(baseNamespace.length + 1)
    return `${prefix}${namespace}.${swapName(tail, shortName, options.id) ?? `${options.id}.${tail}`}`
  }
  const targets = featureCopyTargets(members, source, baseIdentifier, options.id)
  for (const { member } of copied) {
    const path = targets.get(member.path)!
    const relative = source.relative(member.path)
    const renamedRelative =
      relative.slice(0, relative.lastIndexOf('/') + 1) + path.slice(path.lastIndexOf('/') + 1)
    renames.set(relative, renamedRelative)
    // Textures, sounds and structure references commonly omit their extension.
    if (!/\.jsonc?$/i.test(relative))
      renames.set(relative.replace(/\.[^.]+$/, ''), renamedRelative.replace(/\.[^.]+$/, ''))
    for (const id of member.identifiers) renames.set(id, identifier(id))
  }
  const rename = (value: string) => renames.get(value) ?? value
  // A model that inherits is written `name:parent`.
  const renameInModel = (value: string) =>
    renames.get(value) ?? value.split(':').map(rename).join(':')

  // Shared records. A key names the same thing in every shared file (a
  // block's texture key is both a terrain and a flipbook key), so a key gets
  // one new name, and all its records are copied, when any of them changes.
  const documents = new Map<string, Jsonc>()
  const recordsByKey = new Map<
    string,
    Array<{ member: FeatureGroupMember; record: FeatureGroupRecord }>
  >()
  const recorded = shared.filter(member => member.records?.length)
  const recordedBytes = await mapConcurrent(recorded, CONCURRENT_READS, member =>
    source.readBytes(member.path)
  )
  for (const [index, member] of recorded.entries()) {
    const text = new Jsonc(blankJsoncComments(decodeUtf8(recordedBytes[index]!)))
    for (const record of member.records!) {
      // The index may lag behind unsaved edits; never copy the wrong record.
      const key = record.keyPointer
        ? jsoncNodeValue(text, record.keyPointer)
        : lastPointerSegmentOf(record.pointer)
      if (key !== record.key || !hasJsoncValue(text, record.pointer))
        throw new Error(`${member.path} changed since it was indexed. Try again in a moment.`)
      const records = recordsByKey.get(record.key)
      if (records) records.push({ member, record })
      else recordsByKey.set(record.key, [{ member, record }])
    }
    documents.set(member.path, text)
  }
  const recordValue = (member: FeatureGroupMember, record: FeatureGroupRecord) =>
    jsoncNodeValue(documents.get(member.path)!, record.pointer)
  const isIdentity = (key: string) =>
    key === baseIdentifier || (baseNamespace === 'minecraft' && key === shortName)
  const keyRenames = new Map<string, string>()
  /** A reference's new value, also for one naming its record by full identifier. */
  const renamedReference = (value: string) => {
    const renamed = keyRenames.get(value)
    if (renamed || !value.includes(':')) return renamed
    const short = keyRenames.get(value.slice(value.indexOf(':') + 1))
    // A vanilla record keyed by short name (`dirt`) is renamed to the full
    // identifier (`demo:dirt`), which keeps its namespace as it is.
    if (!short || short.includes(':')) return short
    return `${namespace}:${short}`
  }
  const takenKeys = new Map<string, Set<string>>()
  /** The project's text of each shared file the copy may add records to, once read below. */
  const projectTexts = new Map<string, Jsonc | null>()
  const projectKeys = (member: FeatureGroupMember, container: string) => {
    const path = source.target(member.path)
    const id = `${path}\0${container}`
    let keys = takenKeys.get(id)
    if (!keys) {
      const text = path ? projectTexts.get(path) : null
      keys = new Set(text ? jsoncObjectKeys(text, container) : [])
      takenKeys.set(id, keys)
    }
    return keys
  }
  const unique = (candidate: string, taken: Array<Set<string>>) => {
    const name = uniqueKey(candidate, key => taken.some(keys => keys.has(key)), numbered)
    for (const keys of taken) keys.add(name)
    return name
  }
  /** A record's value as the copy would write it, before its own key changes. */
  const copiedRecord = (member: FeatureGroupMember, record: FeatureGroupRecord) => {
    const box = { value: recordValue(member, record) }
    for (const reference of member.references ?? []) {
      const renamed = renamedReference(reference.value)
      if (renamed && isPointerWithin(reference.pointer, record.pointer))
        setAt(box, `/value${reference.pointer.slice(record.pointer.length)}`, renamed)
    }
    const rewrite = (item: unknown): unknown => {
      if (typeof item === 'string') return rename(item)
      if (Array.isArray(item)) return item.map(rewrite)
      if (isObject(item))
        return Object.fromEntries(
          Object.entries(item).map(([key, child]) => [rename(key), rewrite(child)])
        )
      return item
    }
    return rewrite(box.value)
  }
  for (const key of recordsByKey.keys()) if (isIdentity(key)) keyRenames.set(key, options.featureId)
  // Without copied files only the identity records are written.
  const projectPaths = new Set<string>()
  for (const member of recorded) {
    const path = source.target(member.path)
    if (path && (copiesLinked || member.records!.some(record => keyRenames.has(record.key))))
      projectPaths.add(path)
  }
  await mapConcurrent([...projectPaths], CONCURRENT_READS, async path => {
    const text = await options.readProjectText(path)
    projectTexts.set(path, text === null ? null : new Jsonc(text))
  })
  // Copying one key can change records that reference it, so repeat until stable.
  for (let changed = true; changed && copiesLinked;) {
    changed = false
    for (const [key, records] of recordsByKey) {
      if (keyRenames.has(key)) continue
      const differs = records.some(
        ({ member, record }) =>
          JSON.stringify(copiedRecord(member, record)) !==
          JSON.stringify(recordValue(member, record))
      )
      if (!differs) continue
      const candidate = key.includes(':')
        ? `${namespace}:${local(key.slice(key.indexOf(':') + 1))}`
        : local(key)
      const taken = records.map(({ member, record }) =>
        projectKeys(member, parentPointerOf(record.pointer))
      )
      keyRenames.set(key, unique(candidate, taken))
      changed = true
    }
  }
  /** Writes into the project's shared files, merged into one operation per file. */
  const sharedWrites = new Map<
    string,
    {
      member: FeatureGroupMember
      entries: Array<{ container: string; key?: string; value: unknown }>
    }
  >()
  for (const [key, records] of recordsByKey) {
    const renamed = keyRenames.get(key)
    if (!renamed) continue
    for (const { member, record } of records) {
      const target = source.target(member.path)
      if (!target) continue
      const box = { value: copiedRecord(member, record) }
      const container = parentPointerOf(record.pointer)
      if (record.keyPointer)
        setAt(box, `/value${record.keyPointer.slice(record.pointer.length)}`, renamed)
      const writes = sharedWrites.get(target) ?? { member, entries: [] }
      if (Array.isArray(jsoncNodeValue(documents.get(member.path)!, container)))
        writes.entries.push({ container, value: box.value })
      else {
        // A record found by a property inside it keeps a member name of its own.
        const memberName = lastPointerSegmentOf(record.pointer)
        const name =
          memberName === record.key
            ? renamed
            : unique(local(memberName), [projectKeys(member, container)])
        writes.entries.push({ container, key: name, value: box.value })
      }
      sharedWrites.set(target, writes)
    }
  }

  const operations: FeatureCopyOperation[] = []
  const contents = await mapConcurrent(copied, CONCURRENT_READS, ({ member }) =>
    source.readBytes(member.path)
  )
  for (const [index, entry] of copied.entries()) {
    const { member, owned } = entry
    const path = targets.get(member.path)!
    const bytes = contents[index]!
    if (/\.jsonc?$/i.test(path)) {
      const original = decodeUtf8(bytes)
      const read = new Jsonc(original)
      if (jsoncValueKind(read, '') !== 'object')
        throw new Error(`${member.path} is not a JSON object.`)
      const result = owned && options.editOwned ? options.editOwned(entry, original) : original
      const edited = typeof result === 'string' ? { text: result, keep: [] } : result
      const keep = edited.keep ?? []
      const rewritten = rewriteJsoncStrings(
        edited.text === original ? read : new Jsonc(edited.text),
        member.kind === 'geometry' ? renameInModel : rename,
        keep
      )
      if (rewritten === null) throw new Error(`${member.path} could not be read as JSON.`)
      let text = new Jsonc(rewritten)
      for (const reference of member.references ?? []) {
        const renamed = renamedReference(reference.value)
        // An edit that replaced the reference keeps its own value.
        if (
          renamed &&
          !keep.some(scope => isPointerWithin(reference.pointer, scope)) &&
          renamed !== rename(reference.value) &&
          jsoncNodeValue(text, reference.pointer) === rename(reference.value)
        )
          text = replaceJsoncValue(text, reference.pointer, renamed) ?? text
      }
      operations.push({
        path,
        kind: 'text',
        content: text.source,
        policy: 'create',
        label: owned ? 'Feature definition' : 'Feature dependency',
        source: member.path
      })
    } else {
      operations.push(
        isTextFilePath(path)
          ? {
              path,
              kind: 'text',
              content: decodeUtf8(bytes),
              policy: 'create',
              label: 'Feature dependency',
              source: member.path
            }
          : {
              path,
              kind: 'binary',
              bytes,
              policy: 'create',
              label: 'Feature dependency',
              source: member.path
            }
      )
    }
  }
  for (const [path, writes] of sharedWrites)
    operations.push(
      mergeShared(
        path,
        projectTexts.get(path) ?? null,
        documents.get(writes.member.path)!,
        writes.entries
      )
    )
  const primary = targets.get(options.base)
  if (!primary) throw new Error(`The ${label} group for ${options.base} has no definition.`)

  // Names: the copy's own, and the original's related names (its spawn egg's)
  // with the original's name swapped for the copy's. Unnamed kinds (particles,
  // biomes) have none.
  const language = langValues(options.languageText)
  const baseName =
    rule.nameKey && (options.baseName || language.get(nameKey(rule.nameKey, baseIdentifier)))
  const names: Array<[string, string]> = rule.nameKey
    ? [[nameKey(rule.nameKey, options.featureId), options.displayName]]
    : []
  for (const template of rule.relatedNameKeys) {
    const text = language.get(nameKey(template, baseIdentifier))
    if (text)
      names.push([
        nameKey(template, options.featureId),
        baseName ? text.replaceAll(baseName, () => options.displayName) : text
      ])
  }
  return { baseIdentifier, primaryPath: primary, operations, names }
}

/**
 * Append records to one of the project's shared files without reformatting
 * it. A missing file starts from the source's top-level settings (such as
 * `format_version`), with every object section left out until a record needs it.
 */
function mergeShared(
  path: string,
  existing: Jsonc | null,
  original: Jsonc,
  entries: Array<{ container: string; key?: string; value: unknown }>
): FeatureCopyOperation {
  let source = existing
  if (source === null) {
    const root = jsoncNodeValue(original, '')
    const skeleton = Array.isArray(root)
      ? []
      : Object.fromEntries(
          Object.entries(isObject(root) ? root : {}).filter(([, value]) => !isObject(value))
        )
    source = new Jsonc(`${JSON.stringify(skeleton, null, 2)}\n`)
  }
  for (const { container, key, value } of entries) {
    let next: Jsonc | null
    if (key === undefined) next = appendJsoncArrayItem(source, container, value)
    else {
      const withContainer = ensureJsoncObject(source, container)
      if (withContainer && jsoncObjectKeys(withContainer, container).includes(key))
        throw new Error(`${path} already contains ${key}.`)
      next = withContainer && appendJsoncObjectProperty(withContainer, container, key, value)
    }
    if (!next) throw new Error(`Could not update ${path} while preserving its formatting.`)
    source = next
  }
  const count = entries.length
  return {
    path,
    kind: 'text',
    content: source.source,
    policy: 'merge',
    label: `Add ${count} ${count === 1 ? 'entry' : 'entries'} to ${path.slice(path.lastIndexOf('/') + 1)}`
  }
}
