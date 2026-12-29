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
  bootImports: Set<string>
) {
  const hrefs = new Set<string>()
  const visited = new Set<string>()
  const visit = (file: string, preload: boolean) => {
    if (visited.has(file)) return
    visited.add(file)
    const chunk = bundle[file]
    if (chunk?.type !== 'chunk') return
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
  // Preload only the loader's imports and their static dependencies.
  for (const chunk of Object.values(bundle)) {
    if (chunk.type === 'chunk' && chunk.moduleIds.some(id => bootImports.has(id)))
      visit(chunk.fileName, true)
  }
  // Also check scripts and preloads emitted by Vite, including the native workbench.
  for (const file of htmlModuleFiles(html)) visit(file, false)
  return hrefs
}
