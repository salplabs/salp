import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'
import { hostErrorFromUnknown, isHostError } from './protocol'
import type { HostError } from '@salplabs/protocol'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function collectStaticImports(entryRelative: string, seen = new Set<string>()): string[] {
  const absolute = join(root, entryRelative)
  if (seen.has(absolute)) return []
  seen.add(absolute)
  const source = readFileSync(absolute, 'utf8')
  const imports: string[] = []
  const ast = ts.createSourceFile(absolute, source, ts.ScriptTarget.Latest, true)
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
    if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly) continue
      const bindings = node.importClause?.namedBindings
      if (
        !node.importClause?.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every(item => item.isTypeOnly)
      )
        continue
    } else {
      if (node.isTypeOnly) continue
      if (
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every(item => item.isTypeOnly)
      )
        continue
    }
    let spec = node.moduleSpecifier.text
    if (!spec.startsWith('.')) continue
    if (!spec.endsWith('.ts') && !spec.endsWith('.json')) spec = `${spec}.ts`
    const child = join(dirname(absolute), spec)
    const relative = child.slice(root.length + 1)
    imports.push(relative)
    imports.push(...collectStaticImports(relative, seen))
  }
  return imports
}

/** Session / LSP / WASM adapters that Library and shell chrome must not load. */
const DEEP_ADAPTER_MODULES = new Set([
  'src/webAdapter.ts',
  'src/languageOps.ts',
  'src/lsp.ts',
  'src/mcstructure.ts',
  'src/worldPreview.ts',
  'src/browserWasmService.ts',
  'src/projectBuildWorker.ts',
  'src/jigsawPreview.ts'
])

describe('protocol HostError helpers', () => {
  it('preserves typed host errors across unknown payloads', () => {
    const wire: HostError = {
      code: 'stale-revision',
      message: 'revision 3 is stale',
      paths: ['pack/a.json'],
      causes: ['newer edit']
    }
    expect(isHostError(wire)).toBe(true)
    expect(hostErrorFromUnknown(wire)).toEqual(wire)
  })
})

describe('package entry points', () => {
  it('keeps the protocol entry free of framework and host service dependencies', () => {
    const graph = ['src/protocolEntry.ts', ...collectStaticImports('src/protocolEntry.ts')]
    for (const file of graph) {
      const source = readFileSync(join(root, file), 'utf8')
      expect(source, file).not.toMatch(/@tauri-apps\//)
      expect(source, file).not.toMatch(/@salplabs\/salp-wasm/)
      expect(source, file).not.toMatch(/new Worker\(/)
      expect(source, file).not.toMatch(/from ['"](?:solid-js|@solidjs\/[^'"]+)['"]/)
    }
  })

  it('keeps the browser entry free of static Tauri imports', () => {
    const graph = ['src/browser.ts', ...collectStaticImports('src/browser.ts')]
    for (const file of graph) {
      const source = readFileSync(join(root, file), 'utf8')
      expect(source, file).not.toMatch(/from ['"]@tauri-apps\//)
      expect(source, file).not.toMatch(/import ['"]@tauri-apps\//)
    }
  })

  it('keeps local native transport outside the browser static dependency graph', () => {
    const graph = ['src/browser.ts', ...collectStaticImports('src/browser.ts')]
    const nativeTransport = graph.filter(file =>
      /^src\/(?:desktop|tauri[^/]*|native[^/]*)\.ts$/.test(file)
    )
    expect([...new Set(nativeTransport)]).toEqual([])
  })

  it('keeps browser operation implementations and language worker clients behind separate demand imports', () => {
    const browserGraph = collectStaticImports('src/browser.ts')
    expect(browserGraph).not.toContain('src/webAdapter.ts')
    expect(browserGraph).not.toContain('src/localCi.ts')
    expect(browserGraph).not.toContain('src/languageOps.ts')
    const adapterGraph = collectStaticImports('src/webAdapter.ts')
    expect(adapterGraph).not.toContain('src/languageOps.ts')
  })

  it('keeps the browser hub entry free of session, LSP, and WASM adapter graphs', () => {
    const graph = [...new Set(['src/browserHub.ts', ...collectStaticImports('src/browserHub.ts')])]
    const heavy = graph.filter(file => DEEP_ADAPTER_MODULES.has(file))
    expect(heavy).toEqual([])
  })

  it('keeps the browser shell entry free of session, LSP, and WASM adapter graphs', () => {
    const graph = [
      ...new Set(['src/browserShell.ts', ...collectStaticImports('src/browserShell.ts')])
    ]
    const heavy = graph.filter(file => DEEP_ADAPTER_MODULES.has(file))
    expect(heavy).toEqual([])
    expect(graph.length).toBeLessThan(25)
  })
})
