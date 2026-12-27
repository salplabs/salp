import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const ideRoot = join(appRoot, '..')
const compositionRoot = relative(appRoot, join(appRoot, 'features/composeIdeContributions.ts'))
const EDITOR_PACKAGE = /@salpland\/editor-[a-z0-9-]+/
const FEATURES_IMPORT = /(?:from|import)\s*(?:\(\s*)?['"]~\/features\//

/** Shell may only reach the composition factory; never concrete feature modules. */
const COMPOSITION_ENTRY_IMPORT = /['"]~\/features\/composeIdeContributions['"]/
/** Texture creation owns `@salpland/editor-texture`; the index page is the sole shell admission. */
const TEXTURE_CREATION_HOST_IMPORT = /['"]~\/features\/texture\/useIdeTextureCreation['"]/
/** Create Feature's planner, tab and Explorer Duplicate; shell code uses `~/shared/featurePlanning`. */
const FEATURE_STUDIO_HOST_IMPORT = /['"]~\/features\/featureStudio\/featureStudioWiring['"]/
const COMPOSITION_WIRE_FILES = new Set([
  // App context wiring uses the same composition entry point as feature registration.
  'pages/useIdeIndexPage.ts',
  // Test harness installs the same native composition entry point.
  '../test/installIdeComposition.ts'
])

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

function isUnderFeatures(relFromApp: string): boolean {
  return relFromApp === 'features' || relFromApp.startsWith('features/')
}

describe('IDE composition boundary', () => {
  it('imports @salpland/editor-* only from the composition root or feature packages', () => {
    const offenders: string[] = []
    for (const file of walk(appRoot)) {
      const rel = relative(appRoot, file)
      if (rel === compositionRoot) continue
      // Feature modules may import their editor packages while migrating ownership.
      if (isUnderFeatures(rel)) continue
      const source = readFileSync(file, 'utf8')
      if (EDITOR_PACKAGE.test(source)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('forbids ~/features/ imports outside features/ (except composition wiring)', () => {
    const offenders: string[] = []
    for (const file of [...walk(appRoot), ...walk(join(ideRoot, 'test'))]) {
      const relFromApp = relative(appRoot, file)
      if (isUnderFeatures(relFromApp)) continue
      if (COMPOSITION_WIRE_FILES.has(relFromApp)) {
        const source = readFileSync(file, 'utf8')
        // Composition wiring may import only the composition entry point.
        const lines = source.split('\n').filter(line => FEATURES_IMPORT.test(line))
        const bad = lines.filter(
          line =>
            !(
              COMPOSITION_ENTRY_IMPORT.test(line) ||
              TEXTURE_CREATION_HOST_IMPORT.test(line) ||
              FEATURE_STUDIO_HOST_IMPORT.test(line)
            )
        )
        if (bad.length > 0) offenders.push(relFromApp)
        continue
      }
      const source = readFileSync(file, 'utf8')
      if (FEATURES_IMPORT.test(source)) offenders.push(relFromApp)
    }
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
        'ideTabs.ts',
        'ideGroups.ts',
        'tabHost.ts',
        'editorRegistry.ts',
        'localActionSources.ts',
        'useIdeWorkspace.ts',
        'useSalpEditorGroup.ts'
      ].map(name => join(appRoot, 'workbench/editor', name)),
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
it('keeps lazy contribution bodies off the cold composition import graph', () => {
  const visited = new Set<string>()
  const pending = [join(appRoot, 'features/composeIdeContributions.ts')]
  const bodies: string[] = []
  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    if (/features\/[^/]+\/[^/]+FeatureContribution\.ts$/.test(file))
      bodies.push(relative(appRoot, file))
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
  const main = join(ideRoot, 'solid/main.tsx')
  // The desktop entry links the workbench that the web entry imports before mounting the IDE.
  // Component examples have a separate entry outside the IDE graph.
  const pending = [main, join(ideRoot, 'solid/loadWorkbench.static.ts')]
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
  for (const file of [main, join(ideRoot, 'solid/loadWorkbench.ts')]) collectStartup(file)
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
      /^apps\/ide\/solid\/features\/(?:model|particle|texture|flow|json-form|spatial|dialogue|serverPreview|biome)\//.test(
        rel
      ) ||
      /^apps\/ide\/solid\/runtime\/editor\/(?:model|texture|flow|json-form|spatial)\//.test(rel) ||
      /\/features\/[^/]+\/(?:native|[^/]+FeatureContribution)\.ts$/.test(rel)
    )
      forbidden.push(rel)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    for (const specifier of runtimeImports(source)) {
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule
        ?.resolvedFileName
      if (resolved) pending.push(resolved)
    }
  }
  expect(visited.has(join(ideRoot, 'solid/runtime/editor/pane.ts'))).toBe(true)
  expect(visited.has(join(ideRoot, 'solid/editor/NativeFeatureEditor.tsx'))).toBe(true)
  expect(forbidden).toEqual([])
})
