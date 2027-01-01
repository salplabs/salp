import { validateLexer, type LexerSpec } from '@salplabs/pegea/lexer/spec'
import { isJsonObject as isRecord } from '@salplabs/json-source'
import { error, type ExtensionError } from './extensionJson'

type ExtensionThemeContribution = {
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

const EXTENSION_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/
const THEME_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
function isString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validRelativePath(value: unknown, prefix: string): value is string {
  return (
    isPackagePath(value) && value.startsWith(`${prefix}/`) && value.toLowerCase().endsWith('.json')
  )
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

export function validateManifest(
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
