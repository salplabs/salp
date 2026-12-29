import { htmlModuleFiles } from './inlineStartupAssets.mjs'

type Bundle = Record<
  string,
  | { type: 'chunk'; fileName: string; moduleIds: readonly string[]; imports: readonly string[] }
  | { type: 'asset' }
>

// Marks store numeric IDs in the shared palette. Check the implementations,
// since a pure re-export can disappear before Rolldown assigns chunks.
const registrations = [
  'pegea/src/view/palette.ts',
  'pegea/src/extensions/selectionMatches.ts',
  'pegea/src/extensions/search.ts',
  'pegea/src/extensions/split.ts',
  'pegea/src/extensions/diff/changeMarkers.ts',
  'pegea/src/extensions/diff/diffView.ts',
  'pegea-lsp/src/diagnostics.ts',
  'pegea-lsp/src/links.ts',
  'pegea-lsp/src/local.ts',
  'pegea-lsp/src/snippet.ts'
]

function sourceOf(id: string) {
  return id.replaceAll('\\', '/').match(/\/packages\/(pegea(?:-lsp)?\/src\/[^?]+)/)?.[1]
}

export function checkPegeaRegistrations(bundle: Bundle) {
  const owners = new Map<string, string>()
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== 'chunk') continue
    for (const id of chunk.moduleIds) {
      const source = sourceOf(id)
      if (!source || !registrations.includes(source)) continue
      const owner = owners.get(source)
      if (owner)
        throw new Error(`Duplicate registration ${source} in ${owner} and ${chunk.fileName}`)
      owners.set(source, chunk.fileName)
    }
  }
  for (const source of registrations) {
    if (!owners.has(source)) throw new Error(`Missing registration ${source}`)
  }
}

export function startupPreloads(
  bundle: Bundle,
  html: string,
  base: string,
  bootImports?: ReadonlySet<string>
) {
  const hrefs = new Set<string>()
  const visited = new Set<string>()
  const visit = (file: string, preload: boolean) => {
    if (visited.has(file)) return
    visited.add(file)
    const chunk = bundle[file]
    if (chunk?.type !== 'chunk') throw new Error(`Missing startup chunk: ${file}`)
    for (const id of chunk.moduleIds) {
      const source = sourceOf(id)
      if (
        source &&
        (/^pegea\/src\/(view\/|model\/editorModel\.ts|commands\.ts)/.test(source) ||
          registrations.includes(source))
      )
        throw new Error(`Pegea editor UI reached startup through ${file}: ${source}`)
    }
    const href = `${base}${file}`
    if (preload && !html.includes(href)) hrefs.add(href)
    for (const dependency of chunk.imports) visit(dependency, preload)
  }
  // Only web has a dynamic loader. Check every import, even when several share a chunk.
  if (bootImports) {
    if (!bootImports.size) throw new Error('No web boot imports found')
    const missing = new Set(bootImports)
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue
      for (const id of chunk.moduleIds) {
        if (!bootImports.has(id)) continue
        missing.delete(id)
        visit(chunk.fileName, true)
      }
    }
    if (missing.size) throw new Error(`Missing boot module: ${[...missing].join(', ')}`)
  }
  // Also check scripts and preloads emitted by Vite, including the native workbench.
  const prefix = base.replace(/^\//, '')
  for (const file of htmlModuleFiles(html))
    visit(file.startsWith(prefix) ? file.slice(prefix.length) : file, false)
  return hrefs
}
