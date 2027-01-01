import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const ideRoot = join(appRoot, '..')
const EDITOR_PACKAGE = /@salplabs\/editor-[a-z0-9-]+/
const FEATURES_IMPORT = /(?:from|import)\s*(?:\(\s*)?['"]~\/features\//

/** The start of the app and the session of a window put the features together. */
const COMPOSITION = /^(?:features|boot|session)\//

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) walk(path, out)
    // Integration tests may exercise concrete feature factories; this guard
    // inspects production composition, including native TSX modules.
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith('.d.ts') && !entry.includes('.test.'))
      out.push(path)
  }
  return out
}

describe('IDE composition boundary', () => {
  it('imports @salplabs/editor-* only from feature packages', () => {
    const offenders: string[] = []
    for (const file of walk(appRoot)) {
      const rel = relative(appRoot, file)
      if (rel.startsWith('features/')) continue
      const source = readFileSync(file, 'utf8')
      if (EDITOR_PACKAGE.test(source)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('lets only the start and the session import features', () => {
    const offenders = walk(appRoot)
      .map(file => [relative(appRoot, file), readFileSync(file, 'utf8')] as const)
      .filter(([path, source]) => !COMPOSITION.test(path) && FEATURES_IMPORT.test(source))
      .map(([path]) => path)
    expect(offenders).toEqual([])
  })

  it.each([
    {
      name: 'keeps Flow contracts and opening policy out of the generic shell',
      folder: 'workbench/editor',
      pattern:
        /\b(?:IdeFlowTab|FlowEditorCapabilities|createFlowTab|openFlow|onOpenFlow|flowActions)\b|['"]open-flow['"]|['"]flow['"]/
    },
    {
      name: 'keeps Texture tab and pane contracts out of the generic shell',
      folder: 'workbench/editor',
      pattern:
        /\b(?:IdeTextureTab|TextureEditorCapabilities|createTextureTab|textureSetPath|imageEditContext|onTextureUpdated)\b|['"](?:open-texture|texture-updated|texture-setup)['"]|case ['"]image['"]/
    },
    {
      name: 'keeps Model and Animation tab, action and selector policy out of the generic shell',
      folder: 'workbench/editor',
      pattern:
        /\b(?:IdeModelEditTab|IdeModelPreviewTab|ModelEditorCapabilities|createModelEditTab|createModelPreviewTab|animationPath|animateLaunchId|modelSelection|onOpenModelEdit)\b|['"](?:model-edit|model-preview|open-model-edit|open-animation-edit)['"]/
    },
    {
      name: 'keeps document feature contracts and source actions out of the generic shell',
      folder: 'workbench/editor',
      pattern:
        /\b(?:IdeDialogueTab|IdeJsonFormTab|JsonFormCommandTarget|DialogueEditorCapabilities|createDialogueTab|createJsonFormTab|openDialogue|openJsonForm|onOpenJsonForm)\b|['"](?:dialogue|json-form|open-json-form)['"]/
    },
    {
      name: 'keeps Particle and coordinate preview tab and action policy out of the generic shell',
      folder: 'workbench',
      pattern:
        /\b(?:IdeParticlePreviewTab|IdeParticleEditTab|createParticlePreviewTab|createParticleEditTab|openParticlePreview|openParticleEdit|openServerEntityPreview|openServerBlockPreview|onViewParticle|onEditParticle|onViewServerEntity|onViewServerBlock)\b|['"](?:particle-preview|particle-edit|server-entity-preview|server-block-preview|view-particle|view-server-entity|view-server-block)['"]/
    },
    {
      name: 'keeps spatial tab, capability and opening policy inside the Structure and World features',
      files: [
        'tabHost.ts',
        'editorRegistry.ts',
        'localActionSources.ts',
        'useIdeWorkspace.ts',
        'groupInput.ts'
      ]
        .map(name => join(appRoot, 'workbench/editor', name))
        .concat(walk(join(appRoot, 'workbench/tabs'))),
      pattern:
        /\b(?:IdeStructureTab|IdeWorldTab|IdeSpatialTab|VoxelStudioCapabilities|createStructureTab|createWorldTab|openStructure|openWorldPreview|isIdeSpatialTab)\b|['"](?:structure|world)['"]/
    }
  ])('$name', test => {
    const files = test.files ?? walk(join(appRoot, test.folder))
    const offenders = files
      .filter(file => test.pattern.test(readFileSync(file, 'utf8')))
      .map(file => relative(appRoot, file))
    expect(offenders).toEqual([])
  })
})

function* runtimeImports(source: ts.SourceFile) {
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      if (clause?.isTypeOnly) continue
      const named = clause?.namedBindings
      if (
        !clause?.name &&
        named &&
        ts.isNamedImports(named) &&
        named.elements.every(element => element.isTypeOnly)
      )
        continue
    } else if (
      node.isTypeOnly ||
      (node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.every(element => element.isTypeOnly))
    )
      continue
    if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue
    yield node.moduleSpecifier.text
  }
}
it('keeps the parts of the studios out of the list of editors', () => {
  const visited = new Set<string>()
  const pending = [
    join(appRoot, 'features/featureComposition.ts'),
    join(ideRoot, 'app/features/editors.ts')
  ]
  const bodies: string[] = []
  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    if (/features\/[^/]+\/ui\/parts\.ts$/.test(file)) bodies.push(relative(appRoot, file))
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    for (const specifier of runtimeImports(source)) {
      const target = specifier.startsWith('.')
        ? join(dirname(file), specifier)
        : specifier.startsWith('~/')
          ? join(appRoot, specifier.slice(2))
          : null
      if (!target) continue
      const resolved = [target, `${target}.ts`, join(target, 'index.ts')].find(
        path => path.endsWith('.ts') && existsSync(path)
      )
      if (resolved) pending.push(resolved)
    }
  }
  expect(bodies).toEqual([])
})

it('keeps studio controllers and presentations outside every native startup import', () => {
  const configuration = ts.readConfigFile(join(ideRoot, 'tsconfig.json'), ts.sys.readFile)
  const options = ts.parseJsonConfigFileContent(configuration.config, ts.sys, ideRoot).options
  const cache = ts.createModuleResolutionCache(ideRoot, value => value, options)
  const main = join(ideRoot, 'app/boot/main.tsx')
  // The desktop entry links the workbench that the web entry imports before mounting the IDE.
  // Component examples have a separate entry outside the IDE graph.
  const pending = [main, join(ideRoot, 'app/boot/loadWorkbench.static.ts')]
  const collectStartup = (file: string) => {
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const resolved = ts.resolveModuleName(node.arguments[0]!.text, file, options, ts.sys, cache)
          .resolvedModule?.resolvedFileName
        if (resolved) pending.push(resolved)
      }
      ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest))
  }
  for (const file of [main, join(ideRoot, 'app/boot/loadWorkbench.ts')]) collectStartup(file)
  const visited = new Set<string>(),
    forbidden: string[] = []
  const repository = join(ideRoot, '../..')
  while (pending.length) {
    const file = pending.pop()!
    if (
      visited.has(file) ||
      file.endsWith('.d.ts') ||
      !/\.tsx?$/.test(file) ||
      !file.startsWith(repository)
    )
      continue
    visited.add(file)
    const rel = relative(repository, file)
    // Texture creation shares only pure flipbook-file metadata, never the studio barrel.
    if (
      /^packages\/(?:ui\/gallery|example-ui-extension)\//.test(rel) ||
      (/^packages\/editor-[^/]+\//.test(rel) &&
        rel !== 'packages/editor-texture/src/flipbookFile.ts') ||
      // Only the definition of a studio is there from the start.
      /^apps\/ide\/app\/features\/(?:model|particle|texture|flow|json-form|structure|world|dialogue|serverPreview|biome)\/ui\/(?!definition\.ts$)/.test(
        rel
      ) ||
      /\/features\/[^/]+\/ui\/parts\.ts$/.test(rel)
    )
      forbidden.push(rel)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    for (const specifier of runtimeImports(source)) {
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule
        ?.resolvedFileName
      if (resolved) pending.push(resolved)
    }
  }
  expect(visited.has(join(ideRoot, 'app/workbench/editor/pane.ts'))).toBe(true)
  expect(visited.has(join(ideRoot, 'app/workbench/editor/ui/FeatureEditorPane.tsx'))).toBe(true)
  expect(forbidden).toEqual([])
})
