import { validateLexer, type LexerSpec } from '@salplabs/pegea/lexer/spec'
import type { FsEntry, ProjectFileSystem } from './contracts'
import { blankJsoncComments } from '@salplabs/json-source'
import { STORAGE_AREAS } from '@salplabs/protocol'
import { createHandleFileSystem, getOpfsRoot } from './handleFs'
import { joinProjectPath } from './paths'
import { detectRuntimeKind } from './runtimeKind'

export const EXTENSION_ROOT_PATH = 'salp/extensions'
export const EXTENSION_JSON_LIMIT = 1024 * 1024

export type ExtensionScope = 'global' | 'workspace'

export type ExtensionFileStore = Pick<ProjectFileSystem, 'list' | 'readText' | 'remove'>

export type ExtensionThemeContribution = {
  id: string
  label: string
  path: string
}

export type ExtensionLanguageIndentation = {
  /** A space-based indentation width. */
  width: number
  increaseAfter?: string[]
  onEnter?: {
    continuePrefix: string
    literalBlockMarkers?: string[]
    literalBlockModifiers?: string
    literalIndentDigits?: boolean
    multilineQuotes?: ('single' | 'double')[]
    flowBrackets?: string[]
    valuePrefixes?: string[]
  }
}

export type ExtensionLanguageContribution = {
  id: string
  extensions: string[]
  /** The WebAssembly guest that reads the language. */
  path?: string
  lexer?: LexerSpec
  lineComment?: string
  completionTriggers?: string[]
  indentation?: ExtensionLanguageIndentation
  quickFixes?: boolean
}

type Hook = { name: string; path: string }

export type ExtensionManifest = {
  $schema?: string
  id: string
  name: string
  version: string
  description?: string
  icon?: string
  projectGlobal?: boolean
  contributes?: {
    themes?: ExtensionThemeContribution[]
    ui?: { path: string }
    languages?: ExtensionLanguageContribution[]
    loaders?: {
      name: string
      path?: string
      language?: string
      format?: string
      /** The files it reads when a project lists it by name. */
      include?: string[]
      /** Files it never reads. */
      exclude?: string[]
      encode?: boolean
    }[]
    transformers?: (Hook & {
      /** The loader formats the transformer accepts. */
      formats: string[]
      contains?: string[]
      reads?: string[]
      argumentsSchema?: boolean | Record<string, unknown>
      optionsSchema?: boolean | Record<string, unknown>
      editor?: {
        description?: string
        snippet?: string
        options?: Record<string, { description?: string; values?: string[] }>
        arguments?: {
          kind?: 'path' | 'text' | 'none'
          label?: string
          description?: string
          required?: boolean
        }
      }
    })[]
    finalizers?: (Hook & { files?: string[] })[]
    rules?: (Hook & {
      files?: string[]
      severity?: 'off' | 'warning' | 'error'
      description?: string
    })[]
  }
}

export type ThemeColorValue = string | Record<string, string>

export type ThemeDocument = {
  schemaVersion: 1
  mode: 'light' | 'dark'
  ui: Record<string, ThemeColorValue>
  editor: {
    background: string
    foreground: string
    selection: string
    activeLine: string
    cursor: string
    gutter: string
    /** Underline of clickable document links; defaults to the UI accent. */
    link?: string
    syntax: Record<string, string>
    /** Bracket pair colors by nesting depth, outermost first; deeper pairs cycle. */
    brackets?: string[]
  }
  /** Soft light behind the workbench chrome: `glow` sits top-left, `glowFar` bottom-right. `transparent` turns one off. */
  chrome?: { glow?: string; glowFar?: string }
}

export type ExtensionTheme = {
  id: string
  label: string
  path: string
  extensionId: string
  extensionName: string
  scope: ExtensionScope
  document: ThemeDocument
}

export type ExtensionError = {
  message: string
  path?: string
}

export type ExtensionRecord = {
  manifest: ExtensionManifest | null
  directory: string
  scope: ExtensionScope
  enabled: boolean
  themes: ExtensionTheme[]
  errors: ExtensionError[]
}

export type ExtensionSnapshot = {
  records: ExtensionRecord[]
  effective: ExtensionRecord[]
  themes: ExtensionTheme[]
}

export type ExtensionSource = {
  scope: ExtensionScope
  store: ExtensionFileStore
}

const EXTENSION_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/
const THEME_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const COLOR_NAME = /^[a-z]+$/i
const COLOR_FUNCTION = /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\([^{};]+\)$/i
const HEX_COLOR = /^#[0-9a-f]{3,8}$/i
const PALETTE_KEY = /^(?:50|100|200|300|400|500|600|700|800|900|950)$/

export const UI_THEME_ROLES = [
  'background',
  'backgroundMuted',
  'backgroundElevated',
  'backgroundAccented',
  'backgroundInverted',
  'border',
  'borderMuted',
  'borderAccented',
  'borderInverted',
  'text',
  'textMuted',
  'textToned',
  'textHighlighted',
  'textInverted',
  'primary',
  'secondary',
  'success',
  'info',
  'warning',
  'error'
] as const

export type UiThemeRole = (typeof UI_THEME_ROLES)[number]

export const EDITOR_SYNTAX_ROLES = [
  'comment',
  'name',
  'type',
  'property',
  'function',
  'string',
  'number',
  'keyword',
  'operator',
  'punctuation',
  'meta',
  'invalid'
] as const

/** Bracket pair colors a theme sets, one per depth before the colors cycle. */
export const EDITOR_BRACKET_COLOR_COUNT = 3

function error(message: string, path?: string): ExtensionError {
  return path ? { message, path } : { message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validColor(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('{') || trimmed.includes('}') || trimmed.includes(';')) {
    return false
  }
  return (
    HEX_COLOR.test(trimmed) ||
    COLOR_FUNCTION.test(trimmed) ||
    COLOR_NAME.test(trimmed) ||
    trimmed.toLowerCase() === 'transparent'
  )
}

function validateColorValue(value: unknown, path: string): ExtensionError[] {
  if (typeof value === 'string') {
    return validColor(value) ? [] : [error('Invalid CSS color.', path)]
  }
  if (!isRecord(value)) {
    return [error('Expected a CSS color or palette object.', path)]
  }
  const errors: ExtensionError[] = []
  for (const [key, color] of Object.entries(value)) {
    if (!PALETTE_KEY.test(key)) {
      errors.push(error(`Invalid palette key '${key}'.`, `${path}.${key}`))
      continue
    }
    if (typeof color !== 'string' || !validColor(color)) {
      errors.push(error('Invalid CSS color.', `${path}.${key}`))
    }
  }
  return errors
}

function validateTheme(
  value: unknown,
  path: string
): { document: ThemeDocument | null; errors: ExtensionError[] } {
  if (!isRecord(value)) {
    return { document: null, errors: [error('Theme must be a JSON object.', path)] }
  }
  const errors: ExtensionError[] = []
  if (value.schemaVersion !== 1) {
    errors.push(error('Theme schemaVersion must be 1.', `${path}.schemaVersion`))
  }
  if (value.mode !== 'light' && value.mode !== 'dark') {
    errors.push(error("Theme mode must be 'light' or 'dark'.", `${path}.mode`))
  }
  if (!isRecord(value.ui)) {
    errors.push(error('Theme ui must be an object.', `${path}.ui`))
  } else {
    for (const [role, color] of Object.entries(value.ui)) {
      if (!(UI_THEME_ROLES as readonly string[]).includes(role)) {
        errors.push(error(`Unsupported UI theme role '${role}'.`, `${path}.ui.${role}`))
        continue
      }
      errors.push(...validateColorValue(color, `${path}.ui.${role}`))
    }
  }

  const editor = value.editor
  if (!isRecord(editor)) {
    errors.push(error('Theme editor must be an object.', `${path}.editor`))
  } else {
    for (const key of ['background', 'foreground', 'selection', 'activeLine', 'cursor', 'gutter']) {
      if (typeof editor[key] !== 'string' || !validColor(editor[key])) {
        errors.push(error(`Editor ${key} must be a CSS color.`, `${path}.editor.${key}`))
      }
    }
    if (
      editor.link !== undefined &&
      (typeof editor.link !== 'string' || !validColor(editor.link))
    ) {
      errors.push(error('Editor link must be a CSS color.', `${path}.editor.link`))
    }
    if (!isRecord(editor.syntax)) {
      errors.push(error('Theme editor.syntax must be an object.', `${path}.editor.syntax`))
    } else {
      for (const [role, color] of Object.entries(editor.syntax)) {
        if (!(EDITOR_SYNTAX_ROLES as readonly string[]).includes(role)) {
          errors.push(
            error(`Unsupported editor syntax role '${role}'.`, `${path}.editor.syntax.${role}`)
          )
        } else if (typeof color !== 'string' || !validColor(color)) {
          errors.push(error('Invalid CSS color.', `${path}.editor.syntax.${role}`))
        }
      }
    }
    if (editor.brackets !== undefined) {
      if (
        !Array.isArray(editor.brackets) ||
        editor.brackets.length !== EDITOR_BRACKET_COLOR_COUNT
      ) {
        errors.push(
          error(
            `Theme editor.brackets must list ${EDITOR_BRACKET_COLOR_COUNT} CSS colors.`,
            `${path}.editor.brackets`
          )
        )
      } else {
        editor.brackets.forEach((color: unknown, index) => {
          if (typeof color !== 'string' || !validColor(color))
            errors.push(error('Invalid CSS color.', `${path}.editor.brackets.${index}`))
        })
      }
    }
  }

  const chrome = value.chrome
  if (chrome !== undefined) {
    if (!isRecord(chrome)) {
      errors.push(error('Theme chrome must be an object.', `${path}.chrome`))
    } else {
      for (const [key, color] of Object.entries(chrome)) {
        if (key !== 'glow' && key !== 'glowFar')
          errors.push(error(`Unsupported chrome role '${key}'.`, `${path}.chrome.${key}`))
        else if (typeof color !== 'string' || !validColor(color))
          errors.push(error('Invalid CSS color.', `${path}.chrome.${key}`))
      }
    }
  }

  if (errors.length > 0) {
    return { document: null, errors }
  }
  return {
    document: value as unknown as ThemeDocument,
    errors: []
  }
}

function validRelativePath(value: unknown, prefix: string): value is string {
  return (
    isPackagePath(value) && value.startsWith(`${prefix}/`) && value.toLowerCase().endsWith('.json')
  )
}

function parseJson(
  text: string,
  path: string,
  allowComments = false
): { value: unknown; errors: ExtensionError[] } {
  // A UTF-16 code unit needs at most three UTF-8 bytes.
  if (
    text.length > EXTENSION_JSON_LIMIT ||
    (text.length * 3 > EXTENSION_JSON_LIMIT &&
      new TextEncoder().encode(text).byteLength > EXTENSION_JSON_LIMIT)
  ) {
    return {
      value: null,
      errors: [error(`JSON file exceeds the ${EXTENSION_JSON_LIMIT} byte limit.`, path)]
    }
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  try {
    return {
      value: JSON.parse(allowComments ? blankJsoncComments(text, 'strict') : text) as unknown,
      errors: []
    }
  } catch (cause) {
    return {
      value: null,
      errors: [error(cause instanceof Error ? cause.message : 'Invalid JSON.', path)]
    }
  }
}

function isPackagePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !/[\\:\0]/u.test(value) &&
    value
      .replace(/^\.\//u, '')
      .split('/')
      .every(part => part !== '' && part !== '.' && part !== '..')
  )
}

/** As the build decides: the file name's extension is `wasm`. */
function isWasmPath(path: unknown): boolean {
  if (typeof path !== 'string') return false
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 && name.slice(dot + 1) === 'wasm'
}

function validateContributions(
  contributes: Record<string, unknown>,
  path: string,
  errors: ExtensionError[]
) {
  const ui = contributes.ui
  if (ui !== undefined && (!isRecord(ui) || !isPackagePath(ui.path))) {
    errors.push(error('Expected a package-relative UI entry path.', `${path}.contributes.ui`))
  }
  for (const field of ['transformers', 'rules', 'finalizers']) {
    const entries = contributes[field]
    if (entries === undefined) continue
    const location = `${path}.contributes.${field}`
    if (!Array.isArray(entries)) {
      errors.push(error(`${field} must be an array.`, location))
      continue
    }
    for (const [index, entry] of entries.entries()) {
      const entryPath = `${location}.${index}`
      if (!isRecord(entry) || !isString(entry.name) || !isPackagePath(entry.path)) {
        errors.push(error('Expected a name and a package-relative path.', entryPath))
      } else if (
        field === 'transformers' &&
        (!Array.isArray(entry.formats) ||
          entry.formats.length === 0 ||
          !entry.formats.every(isString))
      ) {
        errors.push(
          error('Expected the loader formats the transformer accepts.', `${entryPath}.formats`)
        )
      } else if (field === 'transformers') {
        for (const key of ['argumentsSchema', 'optionsSchema'] as const) {
          const schema = entry[key]
          if (schema !== undefined && typeof schema !== 'boolean' && !isRecord(schema)) {
            errors.push(error('Expected a schema object or boolean.', `${entryPath}.${key}`))
          }
        }
      } else if (
        field === 'finalizers' &&
        entry.files !== undefined &&
        (!Array.isArray(entry.files) || !entry.files.every(glob => typeof glob === 'string'))
      ) {
        errors.push(error('Expected a list of file globs.', `${entryPath}.files`))
      }
    }
  }
}

/** Local editor rules can run before a guest or the server has read the manifest. */
function validEditorRules(entry: Record<string, unknown>) {
  const short = (value: unknown) =>
    typeof value === 'string' && value.length > 0 && value.length <= 64
  const list = (value: unknown) =>
    value === undefined || (Array.isArray(value) && value.length <= 32 && value.every(short))
  if (entry.lineComment !== undefined && !short(entry.lineComment)) return false
  const indentation = entry.indentation
  if (indentation === undefined) return true
  if (
    !isRecord(indentation) ||
    typeof indentation.width !== 'number' ||
    !Number.isInteger(indentation.width) ||
    indentation.width < 1 ||
    indentation.width > 16 ||
    !list(indentation.increaseAfter)
  )
    return false
  const rule = indentation.onEnter
  return (
    rule === undefined ||
    (isRecord(rule) &&
      short(rule.continuePrefix) &&
      list(rule.literalBlockMarkers) &&
      list(rule.valuePrefixes) &&
      list(rule.flowBrackets) &&
      list(rule.multilineQuotes) &&
      (rule.literalBlockModifiers === undefined ||
        (typeof rule.literalBlockModifiers === 'string' &&
          rule.literalBlockModifiers.length <= 64)))
  )
}

function validateLanguages(
  contributes: Record<string, unknown>,
  path: string,
  errors: ExtensionError[]
) {
  const languages = contributes.languages
  const ids = new Set<string>()
  if (languages !== undefined && !Array.isArray(languages)) {
    errors.push(error('languages must be an array.', `${path}.contributes.languages`))
  }
  for (const [index, entry] of (Array.isArray(languages) ? languages : []).entries()) {
    const isSuffix = (value: unknown) =>
      typeof value === 'string' && /^\.[A-Za-z0-9._-]+$/u.test(value)
    if (
      !isRecord(entry) ||
      !isString(entry.id) ||
      (entry.path === undefined ? entry.lexer === undefined : !isPackagePath(entry.path)) ||
      !Array.isArray(entry.extensions) ||
      entry.extensions.length === 0 ||
      !entry.extensions.every(isSuffix)
    ) {
      errors.push(
        error(
          'Expected an id, file extensions and a package-relative path or lexer.',
          `${path}.contributes.languages.${index}`
        )
      )
      continue
    }
    if (entry.lexer !== undefined) {
      try {
        validateLexer(entry.lexer)
        if (!validEditorRules(entry)) throw new Error('Invalid comment or indentation rules')
      } catch (cause) {
        errors.push(error(String(cause), `${path}.contributes.languages.${index}.lexer`))
      }
    }
    if (entry.path !== undefined) ids.add(entry.id)
  }
  const loaders = contributes.loaders
  if (loaders !== undefined && !Array.isArray(loaders)) {
    errors.push(error('loaders must be an array.', `${path}.contributes.loaders`))
  }
  for (const [index, entry] of (Array.isArray(loaders) ? loaders : []).entries()) {
    const hook = isRecord(entry) && entry.language == null && isPackagePath(entry.path)
    const language =
      isRecord(entry) && entry.path == null && isString(entry.language) && ids.has(entry.language)
    if (!isRecord(entry) || !isString(entry.name) || (!hook && !language)) {
      errors.push(
        error(
          'Expected a name and either a package-relative path or a contributed language.',
          `${path}.contributes.loaders.${index}`
        )
      )
    }
    if (isRecord(entry) && ![entry.include, entry.exclude].every(isGlobList)) {
      errors.push(
        error('include and exclude must be lists of globs.', `${path}.contributes.loaders.${index}`)
      )
    }
    if (
      isRecord(entry) &&
      ((entry.encode !== undefined && typeof entry.encode !== 'boolean') ||
        (entry.encode === true && !isWasmPath(entry.path)))
    ) {
      errors.push(
        error(
          'Only WebAssembly loaders can enable an encoder.',
          `${path}.contributes.loaders.${index}.encode`
        )
      )
    }
  }
}

const isGlobList = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every(isString))

function validateManifest(
  value: unknown,
  path: string
): { manifest: ExtensionManifest | null; errors: ExtensionError[] } {
  if (!isRecord(value)) {
    return { manifest: null, errors: [error('Manifest must be a JSON object.', path)] }
  }
  const errors: ExtensionError[] = []
  if (typeof value.id !== 'string' || !EXTENSION_ID.test(value.id)) {
    errors.push(error('Manifest id must be 2–64 lowercase path-safe characters.', `${path}.id`))
  }
  for (const key of ['name', 'version']) {
    if (!isString(value[key])) {
      errors.push(error(`Manifest ${key} must be a non-empty string.`, `${path}.${key}`))
    }
  }
  if (value.description !== undefined && typeof value.description !== 'string') {
    errors.push(error('Manifest description must be a string.', `${path}.description`))
  }
  if (value.icon !== undefined && typeof value.icon !== 'string') {
    errors.push(error('Manifest icon must be a string.', `${path}.icon`))
  }
  if (value.projectGlobal !== undefined && typeof value.projectGlobal !== 'boolean') {
    errors.push(error('Manifest projectGlobal must be a boolean.', `${path}.projectGlobal`))
  }
  const contributes = value.contributes
  if (contributes !== undefined && !isRecord(contributes)) {
    errors.push(error('Manifest contributes must be an object.', `${path}.contributes`))
  }
  if (isRecord(contributes)) {
    validateContributions(contributes, path, errors)
    validateLanguages(contributes, path, errors)
  }
  const themes = isRecord(contributes) ? contributes.themes : undefined
  if (themes !== undefined && !Array.isArray(themes)) {
    errors.push(
      error('Manifest contributes.themes must be an array.', `${path}.contributes.themes`)
    )
  }
  if (Array.isArray(themes)) {
    const ids = new Set<string>()
    themes.forEach((entry, index) => {
      const entryPath = `${path}.contributes.themes.${index}`
      if (!isRecord(entry)) {
        errors.push(error('Theme contribution must be an object.', entryPath))
        return
      }
      if (typeof entry.id !== 'string' || !THEME_ID.test(entry.id)) {
        errors.push(error('Theme id must be lowercase and path-safe.', `${entryPath}.id`))
      } else if (ids.has(entry.id)) {
        errors.push(error(`Duplicate theme id '${entry.id}'.`, `${entryPath}.id`))
      } else {
        ids.add(entry.id)
      }
      if (!isString(entry.label)) {
        errors.push(error('Theme label must be a non-empty string.', `${entryPath}.label`))
      }
      if (!validRelativePath(entry.path, 'themes')) {
        errors.push(
          error("Theme path must be a normalized .json path under 'themes/'.", `${entryPath}.path`)
        )
      }
    })
  }
  if (errors.length > 0) {
    return { manifest: null, errors }
  }
  return { manifest: value as unknown as ExtensionManifest, errors: [] }
}

async function readManifest(source: ExtensionSource, directory: string): Promise<ExtensionRecord> {
  const record: ExtensionRecord = {
    manifest: null,
    directory,
    scope: source.scope,
    enabled: true,
    themes: [],
    errors: []
  }
  const manifestPath = joinProjectPath(directory, 'manifest.json')
  let text: string
  try {
    text = await source.store.readText(manifestPath)
  } catch (cause) {
    record.errors.push(
      error(cause instanceof Error ? cause.message : 'Manifest could not be read.', manifestPath)
    )
    return record
  }
  const parsed = parseJson(text, manifestPath, true)
  record.errors.push(...parsed.errors)
  if (parsed.errors.length) return record
  const validated = validateManifest(parsed.value, manifestPath)
  record.errors.push(...validated.errors)
  if (!validated.manifest) return record
  if (validated.manifest.id !== directory) {
    record.errors.push(
      error(
        `Manifest id '${validated.manifest.id}' must match directory '${directory}'.`,
        manifestPath
      )
    )
    return record
  }
  record.manifest = validated.manifest
  const themeContributions = validated.manifest.contributes?.themes ?? []
  const loadedThemes = await Promise.all(
    themeContributions.map(async contribution => {
      const themePath = joinProjectPath(directory, contribution.path)
      try {
        const themeText = await source.store.readText(themePath)
        const parsedTheme = parseJson(themeText, themePath)
        const errors = [...parsedTheme.errors]
        if (errors.length) return { errors, theme: null }
        const validatedTheme = validateTheme(parsedTheme.value, themePath)
        errors.push(...validatedTheme.errors)
        if (!validatedTheme.document) return { errors, theme: null }
        return {
          errors,
          theme: {
            ...contribution,
            path: contribution.path,
            extensionId: validated.manifest!.id,
            extensionName: validated.manifest!.name,
            scope: source.scope,
            document: validatedTheme.document
          }
        }
      } catch (cause) {
        return {
          errors: [
            error(cause instanceof Error ? cause.message : 'Theme could not be read.', themePath)
          ],
          theme: null
        }
      }
    })
  )
  for (const item of loadedThemes) {
    record.errors.push(...item.errors)
    if (item.theme) record.themes.push(item.theme)
  }
  return record
}

export async function discoverExtensions(sources: ExtensionSource[]): Promise<ExtensionSnapshot> {
  const sourceGroups = await Promise.all(
    sources.map(async source => {
      let entries: FsEntry[]
      try {
        entries = await source.store.list('')
      } catch {
        entries = []
      }
      const directories = entries
        .filter(entry => entry.kind === 'directory')
        .sort((a, b) => a.name.localeCompare(b.name))
      return Promise.all(directories.map(entry => readManifest(source, entry.name)))
    })
  )
  const records: ExtensionRecord[] = sourceGroups.flat()
  return buildExtensionSnapshot(records)
}

export function mergeExtensionSnapshots(
  ...snapshots: readonly (ExtensionSnapshot | null | undefined)[]
): ExtensionSnapshot {
  const nonEmpty = snapshots.filter(
    (snapshot): snapshot is ExtensionSnapshot => !!snapshot && snapshot.records.length > 0
  )
  if (nonEmpty.length === 1) return nonEmpty[0]!
  return buildExtensionSnapshot(nonEmpty.flatMap(snapshot => snapshot.records))
}

function buildExtensionSnapshot(recordsInput: ExtensionRecord[]): ExtensionSnapshot {
  const records = [...recordsInput].sort((a, b) => {
    const aName = a.manifest?.name ?? a.directory
    const bName = b.manifest?.name ?? b.directory
    return (
      aName.localeCompare(bName) ||
      a.directory.localeCompare(b.directory) ||
      a.scope.localeCompare(b.scope)
    )
  })

  const effectiveById = new Map<string, ExtensionRecord>()
  for (const record of records) {
    if (!record.manifest || record.errors.length > 0) continue
    const id = record.manifest.id
    const existing = effectiveById.get(id)
    if (!existing || (record.scope === 'workspace' && existing.scope === 'global')) {
      effectiveById.set(id, record)
    }
  }
  const effective = [...effectiveById.values()].sort((a, b) => {
    const aName = a.manifest?.name ?? a.directory
    const bName = b.manifest?.name ?? b.directory
    return aName.localeCompare(bName) || a.directory.localeCompare(b.directory)
  })
  return {
    records,
    effective,
    themes: effective
      .flatMap(record => (record.enabled ? record.themes : []))
      .sort((a, b) => a.label.localeCompare(b.label) || a.extensionId.localeCompare(b.extensionId))
  }
}

export function scopedExtensionStore(
  fs: ProjectFileSystem,
  root = EXTENSION_ROOT_PATH
): ExtensionFileStore {
  const scoped = (path: string) => joinProjectPath(root, path)
  return {
    list: async (path = '') =>
      (await fs.list(scoped(path))).map(entry => ({
        ...entry,
        path: entry.path.slice(root.length).replace(/^\//, '')
      })),
    readText: path => fs.readText(scoped(path)),
    remove: path => fs.remove(scoped(path))
  }
}

export async function createWebGlobalExtensionStore(): Promise<ExtensionFileStore> {
  const root = await getOpfsRoot()
  // The device `installedExtensions` area, below OPFS `salp/` like every device area.
  let directory = await root.getDirectoryHandle('salp', { create: true })
  for (const name of STORAGE_AREAS.installedExtensions.path.split('/'))
    directory = await directory.getDirectoryHandle(name, { create: true })
  return createHandleFileSystem(directory)
}

export async function createGlobalExtensionStore(): Promise<ExtensionFileStore> {
  if (detectRuntimeKind() === 'tauri') {
    const { createNativeExtensionFileSystem } = await import('./tauriAdapter')
    return createNativeExtensionFileSystem()
  }
  return createWebGlobalExtensionStore()
}

export function extensionThemeKey(
  theme: Pick<ExtensionTheme, 'scope' | 'extensionId' | 'id'>
): string {
  return `${theme.scope}:${theme.extensionId}:${theme.id}`
}

export function builtinThemeKey(mode: 'light' | 'dark'): string {
  return `builtin:${mode}`
}

export function themeRefKey(ref: {
  scope: ExtensionScope | 'builtin'
  extensionId?: string
  themeId: string
}): string {
  return ref.scope === 'builtin'
    ? `builtin:${ref.themeId}`
    : `${ref.scope}:${ref.extensionId ?? ''}:${ref.themeId}`
}
