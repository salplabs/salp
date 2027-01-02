import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { build } from 'vite'
import solid from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import ts from 'typescript'
import { extensionTailwindTheme, scopeCss } from './css.mjs'
import {
  collectPackageFiles,
  copyPackageFiles,
  prepareOutputDir,
  readManifest,
  toPosixPath,
  validateOutputDir
} from './files.mjs'
import { collectExtensionIcons } from './icons.mjs'

import sharedModulesData from '../shared-modules.json' with { type: 'json' }

const require = createRequire(
  import.meta.url.startsWith('file:') ? import.meta.url : join(process.cwd(), 'package.json')
)

const VIRTUAL_ENTRY_ID = '\0salp-extension-entry'
const VIRTUAL_RUNTIME_ID = '\0salp-shared-runtime'
const VIRTUAL_SHARED_PREFIX = '\0salp-shared:'
const STYLES_SENTINEL = '__SALP_EXTENSION_STYLES_SENTINEL_7d4e9a__'
const ICONS_SENTINEL = '__SALP_EXTENSION_ICONS_SENTINEL_7d4e9a__'
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** Subpaths emitted by JSX runtimes that resolve to the same module as `@solidjs/web`. */
const COMPILER_SUBPATH_ALIASES = {
  '@solidjs/web/jsx-runtime': '@solidjs/web',
  '@solidjs/web/jsx-dev-runtime': '@solidjs/web'
}

export function loadSharedModules() {
  return sharedModulesData
}

function isSameOrInside(candidate, container) {
  const rel = relative(container, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function generateSharedModule(canonicalName, exportsList) {
  const lines = [
    `import { __salpShared } from ${JSON.stringify(VIRTUAL_RUNTIME_ID)};`,
    `const __m = /* @__PURE__ */ __salpShared(${JSON.stringify(canonicalName)});`
  ]
  for (let i = 0; i < exportsList.length; i++) {
    const name = exportsList[i]
    if (name === 'default') {
      lines.push(`export default /* @__PURE__ */ (() => __m.default)();`)
    } else if (VALID_IDENTIFIER.test(name)) {
      lines.push(`export const ${name} = /* @__PURE__ */ (() => __m[${JSON.stringify(name)}])();`)
    } else {
      lines.push(
        `const __e${i} = /* @__PURE__ */ (() => __m[${JSON.stringify(name)}])(); export { __e${i} as ${JSON.stringify(name)} };`
      )
    }
  }
  return lines.join('\n')
}

function checkSharedImports(code, fileLabel, resolveCanonicalShared, allowedByModule) {
  const tree = ts.createSourceFile(
    fileLabel,
    code,
    ts.ScriptTarget.Latest,
    true,
    fileLabel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const errors = []
  let hasExportAll = false
  const directExports = new Set()

  for (const stmt of tree.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const clause = stmt.importClause
      if (!clause || clause.isTypeOnly) continue
      const raw = stmt.moduleSpecifier.text
      const canonical = resolveCanonicalShared(raw)
      if (!canonical) continue
      const allowed = allowedByModule.get(canonical)
      if (clause.name && !allowed.has('default')) {
        errors.push(`Unlisted import "default" from shared module "${raw}" in ${fileLabel}`)
      }
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const elem of clause.namedBindings.elements) {
          if (elem.isTypeOnly) continue
          const imported = (elem.propertyName ?? elem.name).text
          if (!allowed.has(imported)) {
            errors.push(`Unlisted import "${imported}" from shared module "${raw}" in ${fileLabel}`)
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue
      if (stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const raw = stmt.moduleSpecifier.text
        const canonical = resolveCanonicalShared(raw)
        if (!stmt.exportClause) {
          hasExportAll = true
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const elem of stmt.exportClause.elements) {
            if (elem.isTypeOnly) continue
            directExports.add(elem.name.text)
            if (canonical) {
              const allowed = allowedByModule.get(canonical)
              const imported = (elem.propertyName ?? elem.name).text
              if (!allowed.has(imported)) {
                errors.push(
                  `Unlisted export "${imported}" from shared module "${raw}" in ${fileLabel}`
                )
              }
            }
          }
        }
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const elem of stmt.exportClause.elements) {
          if (!elem.isTypeOnly) directExports.add(elem.name.text)
        }
      }
    } else if (
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        directExports.add(stmt.name.text)
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) directExports.add(decl.name.text)
        }
      }
    }
  }
  return { errors, hasExportAll, directExports }
}

/** Ensures the final `extension.js` contains no static or dynamic import statements. */
export function assertNoImports(code, label = 'extension.js') {
  const tree = ts.createSourceFile(label, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found = []
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      found.push(`import from ${node.moduleSpecifier.getText(tree)}`)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      found.push(`re-export from ${node.moduleSpecifier.getText(tree)}`)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      found.push(`dynamic import(${node.arguments[0]?.getText(tree) ?? ''})`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (found.length) {
    throw new Error(`Built ${label} must not contain imports, found: ${found.join(', ')}`)
  }
}

async function compileExtensionStyles({ sourceDir, extensionId, bundledFiles, importedCss }) {
  const twTheme = require.resolve('tailwindcss/theme.css')
  const twUtils = require.resolve('tailwindcss/utilities.css')
  const uiTheme = extensionTailwindTheme()
  const virtualCssId = join(sourceDir, '__salp-extension-tailwind__.css')
  const sourceDirectives = [...bundledFiles]
    .sort()
    .map(file => `@source ${JSON.stringify(file)};`)
    .join('\n')

  const rawCss = [
    `@import ${JSON.stringify(twTheme)} reference;`,
    `@import ${JSON.stringify(twUtils)} layer(utilities) source(none);`,
    uiTheme,
    sourceDirectives
  ].join('\n')

  const result = await build({
    configFile: false,
    root: sourceDir,
    logLevel: 'silent',
    plugins: [
      {
        name: 'salp-extension-tailwind-source',
        enforce: 'pre',
        resolveId(id) {
          if (id === virtualCssId) return virtualCssId
        },
        load(id) {
          if (id === virtualCssId) return rawCss
        }
      },
      tailwindcss(),
      {
        name: 'salp-extension-scope-css',
        transform(code, id) {
          if (id !== virtualCssId) return
          const parts = []
          const scopedTailwind = scopeCss(code, extensionId)
          if (scopedTailwind) parts.push(scopedTailwind)
          for (const extra of importedCss) {
            const scopedExtra = scopeCss(extra, extensionId)
            if (scopedExtra) parts.push(scopedExtra)
          }
          return { code: parts.join('\n'), map: null }
        }
      }
    ],
    build: {
      write: false,
      cssMinify: true,
      rolldownOptions: {
        input: virtualCssId
      }
    }
  })

  const output = Array.isArray(result) ? result.flatMap(item => item.output) : result.output
  const cssAssets = output
    .filter(item => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map(item =>
      typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8')
    )
    .join('')
    .trim()

  // Empty stylesheet produces empty string (never bare comment or whitespace).
  if (!cssAssets || /^\/\*[\s\S]*?\*\/$/.test(cssAssets)) return ''
  return cssAssets
}

async function buildUiBundle({ sourceDir, uiEntryPath, manifest, sharedModules }) {
  const canonicalSourceDir = realpathSync(sourceDir)
  const canonicalUiEntry = realpathSync(uiEntryPath)
  const { apiVersion, modules } = sharedModules
  const allowedByModule = new Map(
    Object.entries(modules).map(([name, names]) => [name, new Set(names)])
  )
  const resolveCanonicalShared = specifier => {
    if (allowedByModule.has(specifier)) return specifier
    return Object.hasOwn(COMPILER_SUBPATH_ALIASES, specifier)
      ? COMPILER_SUBPATH_ALIASES[specifier]
      : null
  }

  const bundledFiles = new Set()
  const extensionSourceFiles = new Map()
  const moduleExports = new Map()
  const moduleExportAll = new Set()

  function recordFile(id) {
    const clean = id.split('?')[0]
    if (!clean || clean.startsWith('\0') || !SOURCE_FILE.test(clean) || !existsSync(clean)) return
    const canonical = realpathSync(clean)
    bundledFiles.add(canonical)
    if (isSameOrInside(canonical, canonicalSourceDir) && !extensionSourceFiles.has(canonical)) {
      extensionSourceFiles.set(canonical, readFileSync(canonical, 'utf8'))
    }
  }

  const displayFile = id => {
    const clean = id.split('?')[0]
    if (clean && existsSync(clean)) {
      const canonical = realpathSync(clean)
      if (isSameOrInside(canonical, canonicalSourceDir)) {
        return toPosixPath(relative(canonicalSourceDir, canonical))
      }
    }
    return clean || id
  }

  const result = await build({
    configFile: false,
    root: sourceDir,
    logLevel: 'silent',
    define: {
      'import.meta.dev': 'false'
    },
    resolve: {
      conditions: ['browser'],
      dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
    },
    plugins: [
      {
        name: 'salp-extension-shared',
        enforce: 'pre',
        resolveId(source) {
          if (source === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID
          if (source === VIRTUAL_RUNTIME_ID) return VIRTUAL_RUNTIME_ID
          const canonical = resolveCanonicalShared(source)
          if (canonical) return `${VIRTUAL_SHARED_PREFIX}${canonical}`
        },
        load(id) {
          if (id === VIRTUAL_ENTRY_ID) {
            return [
              `import { activate } from ${JSON.stringify(canonicalUiEntry)};`,
              `export const apiVersion = ${JSON.stringify(apiVersion)};`,
              `export const styles = ${STYLES_SENTINEL};`,
              `export const icons = ${ICONS_SENTINEL};`,
              `export { activate };`
            ].join('\n')
          }
          if (id === VIRTUAL_RUNTIME_ID) {
            const symbolKey = `salp.ui-extension/${apiVersion}`
            return [
              `export function __salpShared(name) {`,
              `  const mod = globalThis[Symbol.for(${JSON.stringify(symbolKey)})]?.[name];`,
              `  if (!mod) throw new Error(\`Salp shared module "\${name}" is unavailable (apiVersion ${apiVersion})\`);`,
              `  return mod;`,
              `}`
            ].join('\n')
          }
          if (id.startsWith(VIRTUAL_SHARED_PREFIX)) {
            const mod = id.slice(VIRTUAL_SHARED_PREFIX.length)
            return generateSharedModule(mod, modules[mod])
          }
          recordFile(id)
        }
      },
      solid({ performanceTracks: false, dev: false, refresh: false }),
      tailwindcss(),
      {
        name: 'salp-extension-validate',
        moduleParsed(info) {
          if (
            info.id === VIRTUAL_ENTRY_ID ||
            info.id === VIRTUAL_RUNTIME_ID ||
            info.id.startsWith(VIRTUAL_SHARED_PREFIX)
          ) {
            return
          }
          recordFile(info.id)

          const clean = info.id.split('?')[0]
          if (typeof info.code !== 'string' || !info.code) return
          const { errors, hasExportAll, directExports } = checkSharedImports(
            info.code,
            displayFile(info.id),
            resolveCanonicalShared,
            allowedByModule
          )
          if (errors.length) {
            this.error(errors.join('\n'))
          }
          const key = clean && existsSync(clean) ? realpathSync(clean) : info.id
          moduleExports.set(key, directExports)
          if (hasExportAll) moduleExportAll.add(key)
        },
        buildEnd(error) {
          if (error) return
          const visited = new Set()
          const hasExport = (id, name) => {
            if (visited.has(id)) return false
            visited.add(id)
            if (moduleExports.get(id)?.has(name)) return true
            const info = this.getModuleInfo(id)
            if (!info) return false
            if (info.exports?.includes(name)) return true
            if (moduleExportAll.has(id)) {
              for (const dep of info.importedIds ?? []) {
                const depClean = dep.split('?')[0]
                const depKey = depClean && existsSync(depClean) ? realpathSync(depClean) : dep
                if (hasExport(depKey, name)) return true
              }
            }
            return false
          }
          if (!hasExport(canonicalUiEntry, 'activate')) {
            this.error(
              `Extension UI entry "${toPosixPath(relative(canonicalSourceDir, canonicalUiEntry))}" must export "activate"`
            )
          }
        }
      }
    ],
    build: {
      write: false,
      minify: true,
      cssCodeSplit: false,
      modulePreload: false,
      assetsInlineLimit: Number.POSITIVE_INFINITY,
      rolldownOptions: {
        input: VIRTUAL_ENTRY_ID,
        preserveEntrySignatures: 'strict',
        onwarn(warning) {
          if (warning.code === 'MISSING_EXPORT') {
            throw new Error(warning.message)
          }
        },
        output: {
          format: 'es',
          codeSplitting: false,
          entryFileNames: 'extension.js',
          exports: 'named'
        }
      }
    }
  })

  const output = Array.isArray(result) ? result.flatMap(item => item.output) : result.output
  const chunks = output.filter(item => item.type === 'chunk')
  if (chunks.length !== 1) {
    throw new Error(`Expected 1 JS chunk for extension.js, got ${chunks.length}`)
  }
  const chunk = chunks[0]
  if (chunk.imports.length || chunk.dynamicImports.length) {
    throw new Error(
      `Built extension.js contains unresolved imports: ${[...chunk.imports, ...chunk.dynamicImports].join(', ')}`
    )
  }

  const importedCss = output
    .filter(item => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map(item =>
      typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8')
    )

  const icons = collectExtensionIcons({
    files: [...extensionSourceFiles].map(([file, source]) => ({ file, source })),
    manifestIcon: manifest.icon
  })

  const styles = await compileExtensionStyles({
    sourceDir: canonicalSourceDir,
    extensionId: manifest.id,
    bundledFiles,
    importedCss
  })

  let code = chunk.code
  if (!code.includes(STYLES_SENTINEL) || !code.includes(ICONS_SENTINEL)) {
    throw new Error('Internal error: missing styles or icons export sentinel in built extension.js')
  }
  code = code.replace(STYLES_SENTINEL, () => JSON.stringify(styles))
  code = code.replace(ICONS_SENTINEL, () => JSON.stringify(icons))

  assertNoImports(code)

  return { code, styles, icons }
}

/**
 * Builds an extension directory into a self-contained installable package at `outDir`.
 */
export async function buildExtension({ sourceDir, outDir }) {
  const resolvedSource = resolve(sourceDir)
  const resolvedOut = resolve(outDir)

  const manifest = readManifest(resolvedSource)
  validateOutputDir(resolvedSource, resolvedOut, manifest.id)
  const copiedFiles = collectPackageFiles(resolvedSource, manifest, resolvedOut)

  const outManifest = structuredClone(manifest)
  let uiResult = null

  if (manifest.contributes?.ui?.path) {
    const uiEntryPath = resolve(resolvedSource, manifest.contributes.ui.path)
    if (!existsSync(uiEntryPath) || !lstatSync(uiEntryPath).isFile()) {
      throw new Error(
        `Missing UI entry file "${manifest.contributes.ui.path}" in ${resolvedSource}`
      )
    }
    const sharedModules = loadSharedModules()
    uiResult = await buildUiBundle({
      sourceDir: resolvedSource,
      uiEntryPath,
      manifest,
      sharedModules
    })
    outManifest.contributes.ui.path = 'extension.js'
  }

  prepareOutputDir(resolvedSource, resolvedOut, manifest.id)
  writeFileSync(join(resolvedOut, 'manifest.json'), JSON.stringify(outManifest, null, 2) + '\n')
  if (uiResult) {
    writeFileSync(join(resolvedOut, 'extension.js'), uiResult.code)
  }
  copyPackageFiles(resolvedSource, resolvedOut, copiedFiles)

  return {
    outDir: resolvedOut,
    manifest: outManifest,
    copiedFiles,
    extensionJsPath: uiResult ? join(resolvedOut, 'extension.js') : null,
    extensionJsBytes: uiResult ? Buffer.byteLength(uiResult.code, 'utf8') : 0,
    stylesBytes: uiResult ? Buffer.byteLength(uiResult.styles, 'utf8') : 0,
    iconCount: uiResult ? Object.keys(uiResult.icons).length : 0
  }
}
