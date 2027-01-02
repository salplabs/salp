import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const EXTENSION_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/
const JS_TS_EXTENSION = /\.[cm]?[jt]sx?$/
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const EXCLUDED_DIRS = new Set(['node_modules', 'target', '.git', 'dist', '.cache', '.vite'])
const EXCLUDED_FILES = new Set([
  'package.json',
  'tsconfig.json',
  'listing.json',
  'Cargo.toml',
  'Cargo.lock'
])
const ROOT_METADATA_FILES = ['README.md', 'LICENSE', 'LICENSE.txt', 'LICENSE.md', 'icon.svg']

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']
const TS_JS_SWAP = [
  [/\.js$/, ['.ts', '.tsx', '.js']],
  [/\.jsx$/, ['.tsx', '.jsx']],
  [/\.mjs$/, ['.mts', '.mjs']],
  [/\.cjs$/, ['.cts', '.cjs']]
]

export function toPosixPath(path) {
  return path.split(sep).join('/')
}

export function validContributionPath(path) {
  if (typeof path !== 'string') return false
  const stripped = path.startsWith('./') ? path.slice(2) : path
  if (!stripped || /[\\:\0]/.test(stripped)) return false
  return stripped.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function normalizeRelativePath(path) {
  return path.startsWith('./') ? path.slice(2) : path
}

/** Reads and validates an extension's `manifest.json`. */
export function readManifest(sourceDir) {
  const manifestPath = join(sourceDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${sourceDir}`)
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (cause) {
    throw new Error(
      `Invalid JSON in ${manifestPath}: ${cause instanceof Error ? cause.message : cause}`
    )
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Invalid manifest.json in ${sourceDir}: expected a JSON object`)
  }
  if (typeof manifest.id !== 'string' || !EXTENSION_ID.test(manifest.id)) {
    throw new Error(`Invalid manifest.json in ${sourceDir}: id must match ${EXTENSION_ID}`)
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    throw new Error(`Invalid manifest.json in ${sourceDir}: name must be non-empty`)
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error(`Invalid manifest.json in ${sourceDir}: version must be non-empty`)
  }

  const contributes = manifest.contributes ?? {}
  const paths = [
    ...(contributes.themes ?? []).map(entry => entry.path),
    ...(contributes.languages ?? []).map(entry => entry.path).filter(Boolean),
    ...(contributes.loaders ?? []).map(entry => entry.path).filter(Boolean),
    ...(contributes.transformers ?? []).map(entry => entry.path),
    ...(contributes.finalizers ?? []).map(entry => entry.path),
    ...(contributes.rules ?? []).map(entry => entry.path),
    ...(contributes.ui ? [contributes.ui.path] : [])
  ]
  for (const path of paths) {
    if (!validContributionPath(path)) {
      throw new Error(`Invalid package-relative contribution path "${path}" in ${manifestPath}`)
    }
  }
  return manifest
}

function isSameOrInside(candidate, container) {
  const rel = relative(container, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function canonicalPath(path) {
  return existsSync(path) ? realpathSync(path) : resolve(path)
}

/**
 * Verifies that `outDir` can be safely emptied: it must be missing, empty, or contain a
 * `manifest.json` with the same extension `id`. Refuses if `outDir` equals or contains `sourceDir`.
 */
export function validateOutputDir(sourceDir, outDir, extensionId) {
  const resolvedSource = canonicalPath(sourceDir)
  const resolvedOut = canonicalPath(outDir)
  if (isSameOrInside(resolvedSource, resolvedOut)) {
    throw new Error(
      `Refusing to empty output directory "${outDir}" because it contains the source directory "${sourceDir}"`
    )
  }
  if (!existsSync(outDir)) return { exists: false, entries: [] }
  const info = lstatSync(outDir)
  if (!info.isDirectory()) {
    throw new Error(`Output path "${outDir}" exists and is not a directory`)
  }
  const entries = readdirSync(outDir)
  if (entries.length === 0) return { exists: true, entries: [] }

  const existingManifestPath = join(outDir, 'manifest.json')
  if (!existsSync(existingManifestPath)) {
    throw new Error(
      `Refusing to empty non-empty output directory "${outDir}": missing manifest.json with id "${extensionId}"`
    )
  }
  let existing
  try {
    existing = JSON.parse(readFileSync(existingManifestPath, 'utf8'))
  } catch (cause) {
    throw new Error(
      `Refusing to empty output directory "${outDir}": unreadable manifest.json (${cause instanceof Error ? cause.message : cause})`
    )
  }
  if (existing?.id !== extensionId) {
    throw new Error(
      `Refusing to empty output directory "${outDir}": manifest.json id "${existing?.id ?? ''}" does not match "${extensionId}"`
    )
  }
  return { exists: true, entries }
}

/** Empties `outDir` after validating safety, or creates it if missing. */
export function prepareOutputDir(sourceDir, outDir, extensionId) {
  const state = validateOutputDir(sourceDir, outDir, extensionId)
  if (!state.exists) {
    mkdirSync(outDir, { recursive: true })
    return
  }
  for (const entry of state.entries) {
    rmSync(join(outDir, entry), { recursive: true, force: true })
  }
}

function relativeSpecifiers(filePath, source) {
  const tree = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const specifiers = []
  function add(node) {
    if (
      node &&
      ts.isStringLiteralLike(node) &&
      (node.text.startsWith('./') || node.text.startsWith('../'))
    ) {
      specifiers.push(node.text)
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier)
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        add(node.arguments[0])
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length >= 1
      ) {
        add(node.arguments[0])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return specifiers
}

function resolveLocalModule(fromFile, specifier, canonicalSourceDir) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = []

  const swap = TS_JS_SWAP.find(([pattern]) => pattern.test(base))
  if (swap) {
    for (const ext of swap[1]) candidates.push(base.replace(swap[0], ext))
  } else {
    candidates.push(base)
    for (const ext of RESOLVE_EXTENSIONS) candidates.push(base + ext)
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (ext !== '.json') candidates.push(join(base, `index${ext}`))
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    const stat = lstatSync(candidate)
    if (!stat.isFile()) continue
    const canonical = realpathSync(candidate)
    if (!isSameOrInside(canonical, canonicalSourceDir)) {
      throw new Error(
        `Hook import "${specifier}" in "${relative(canonicalSourceDir, fromFile)}" resolves outside the extension directory`
      )
    }
    return canonical
  }
  throw new Error(
    `Cannot resolve local hook import "${specifier}" from "${relative(canonicalSourceDir, fromFile)}"`
  )
}

function isExcludedPath(relPosix) {
  const parts = relPosix.split('/')
  if (parts.some(part => EXCLUDED_DIRS.has(part))) return true
  const base = parts.at(-1) ?? ''
  if (EXCLUDED_FILES.has(base)) return true
  if (base.endsWith('.rs')) return true
  if (TEST_FILE.test(base)) return true
  return false
}

function findWasmFiles(dir, rootDir, outDir, result) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const path = join(dir, entry.name)
      if (!EXCLUDED_DIRS.has(entry.name) && path !== outDir)
        findWasmFiles(path, rootDir, outDir, result)
    } else if (entry.isFile() && entry.name.endsWith('.wasm')) {
      result.add(toPosixPath(relative(rootDir, join(dir, entry.name))))
    }
  }
}

/**
 * Collects all non-UI files to copy into the built package: hook entries with their local
 * transitive imports, themes, `.wasm` files, and package metadata files (`README.md`, `LICENSE`, `icon.svg`).
 * Leaves out `outDir`, which can be inside `sourceDir` and hold an earlier build.
 */
export function collectPackageFiles(sourceDir, manifest, outDir) {
  const canonicalSourceDir = realpathSync(sourceDir)
  const files = new Set()
  const contributes = manifest.contributes ?? {}

  function requireFile(relPath, kind) {
    const normalized = normalizeRelativePath(relPath)
    const full = resolve(canonicalSourceDir, normalized)
    if (!existsSync(full) || !lstatSync(full).isFile()) {
      throw new Error(`Missing ${kind} file "${relPath}" in ${sourceDir}`)
    }
    const canonical = realpathSync(full)
    if (!isSameOrInside(canonical, canonicalSourceDir)) {
      throw new Error(`${kind} file "${relPath}" resolves outside ${sourceDir}`)
    }
    return { canonical, rel: toPosixPath(relative(canonicalSourceDir, canonical)) }
  }

  const hookPaths = [
    ...(contributes.loaders ?? []).map(entry => entry.path).filter(Boolean),
    ...(contributes.transformers ?? []).map(entry => entry.path),
    ...(contributes.finalizers ?? []).map(entry => entry.path),
    ...(contributes.rules ?? []).map(entry => entry.path),
    ...(contributes.languages ?? []).map(entry => entry.path).filter(Boolean)
  ]

  const visitedHooks = new Set()
  function crawlHook(canonicalFile) {
    if (visitedHooks.has(canonicalFile)) return
    visitedHooks.add(canonicalFile)
    const rel = toPosixPath(relative(canonicalSourceDir, canonicalFile))
    if (isExcludedPath(rel)) {
      throw new Error(`Hook file "${rel}" is in an excluded location`)
    }
    files.add(rel)
    if (!JS_TS_EXTENSION.test(canonicalFile)) return
    const source = readFileSync(canonicalFile, 'utf8')
    for (const specifier of relativeSpecifiers(canonicalFile, source)) {
      const target = resolveLocalModule(canonicalFile, specifier, canonicalSourceDir)
      crawlHook(target)
    }
  }

  for (const hookPath of hookPaths) {
    const { canonical } = requireFile(hookPath, 'hook')
    crawlHook(canonical)
  }

  for (const theme of contributes.themes ?? []) {
    const { rel } = requireFile(theme.path, 'theme')
    files.add(rel)
  }

  findWasmFiles(canonicalSourceDir, canonicalSourceDir, canonicalPath(outDir), files)

  for (const name of ROOT_METADATA_FILES) {
    const full = join(canonicalSourceDir, name)
    if (existsSync(full) && lstatSync(full).isFile()) {
      files.add(name)
    }
  }

  return [...files].sort()
}

export function copyPackageFiles(sourceDir, outDir, relPaths) {
  for (const rel of relPaths) {
    const src = join(sourceDir, rel)
    const dst = join(outDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }
}
