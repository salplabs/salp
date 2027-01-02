import { deviceLiterals } from '../../packages/pyrosome/deviceLiterals.mjs'
import { dataDirectory } from '@salplabs/data'
import { bundledNotices } from './build/bundledNotices.mjs'
import { defineConfig } from 'vite-plus'
import { defaultClientConditions, searchForWorkspaceRoot, type Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentServer } from './build/agentServer.ts'
import { checkPegeaRegistrations, startupPreloads } from './build/pegeaChunks.ts'
import { webAssetName, webWasm, webWasmPreview } from './build/webWasm.ts'
import { webVersion } from './build/webVersion.ts'
import { withStaticImports } from './build/startupModules.ts'
import { iconPlugin } from './build/iconPlugin.mjs'
import { sharedModulesPlugin } from './build/sharedModules.mjs'
import { inlineStartupScripts } from './build/inlineStartupAssets.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const packages = join(root, '../../packages')
const workspacePackages = readdirSync(packages)
  .filter(name => existsSync(join(packages, name, 'package.json')))
  .map(
    name => JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8')).name as string
  )

/** Everything the app loads before it shows. */
let startupModules = new Set<string>()
/** What the workbench adds to the entry, which runs before it. */
let workbenchModules = new Set<string>()
/** The files that run before the app shows. */
let startupFiles = new Set<string>()
const iconGlyph = /virtual:salp-glyph\//
const isStartupIcon = (id: string) => iconGlyph.test(id) && startupModules.has(id)

/**
 * Preload only the dynamic loader's direct imports and their static dependencies.
 * Desktop links the workbench statically, so Vite handles its preloads directly.
 */
function bootChunkPreloads(): Plugin {
  let base = '/'
  let bootImports = new Set<string>()
  return {
    name: 'salp-preload-boot-chunks',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    buildEnd() {
      const ids = [...this.getModuleIds()]
      if (!desktopBuild) {
        const boot = ids.find(id => id.endsWith('/app/boot/loadWorkbench.ts'))
        const imports = boot ? (this.getModuleInfo(boot)?.dynamicallyImportedIds ?? []) : []
        bootImports = new Set(imports.filter(id => !id.includes('/node_modules/')))
      }
      const entry = ids.filter(id => id.endsWith('/app/boot/main.tsx'))
      const entryModules = withStaticImports(entry, id => this.getModuleInfo(id))
      startupModules = withStaticImports([...entry, ...bootImports], id => this.getModuleInfo(id))
      workbenchModules = startupModules.difference(entryModules)
    },
    generateBundle(_, bundle) {
      const chunkOf = (file: string) => {
        const output = bundle[file]
        return output?.type === 'chunk' ? output : null
      }
      const first = Object.keys(bundle).filter(file =>
        chunkOf(file)?.moduleIds.some(
          id => id.endsWith('/app/boot/main.tsx') || bootImports.has(id)
        )
      )
      startupFiles = withStaticImports(first, file => {
        const chunk = chunkOf(file)
        return chunk && { importedIds: chunk.imports }
      })
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        // The device page boots none of the workbench.
        if (!ctx.bundle || ctx.path.startsWith('/sidecar/')) return html
        const hrefs = startupPreloads(
          ctx.bundle,
          html,
          base,
          desktopBuild ? undefined : bootImports
        )
        if (!hrefs.size) return html
        const tags = [...hrefs]
          .map(href => `    <link rel="modulepreload" crossorigin href="${href}">`)
          .join('\n')
        return html.replace('</head>', `${tags}\n  </head>`)
      }
    }
  }
}

const binaryResource = /\/workbench\/resources\/binaryResource\.ts$/
const pegeaText = /\/packages\/pegea\/src\/model\/(document|selection)\.ts$/
const pegeaView = /\/packages\/pegea\/src\/(view\/editorView|model\/editorModel)\.ts$/

const buildReport = process.env.SALP_BUILD_REPORT === '1'
// Set by build-frontend.mjs and dev-frontend.mjs in apps/desktop/scripts.
const desktopBuild = process.env.SALP_DESKTOP_BUILD === '1'

export default defineConfig(({ mode, command }) => ({
  plugins: [
    deviceLiterals,
    !desktopBuild && webWasm(),
    !desktopBuild && webWasmPreview(),
    !desktopBuild && webVersion({ root }),
    // Icon literals must be owned before the Solid compiler lowers their JSX props.
    iconPlugin({ root }),
    sharedModulesPlugin(),
    bundledNotices({ root: join(root, '../..') }),
    solid({
      performanceTracks:
        command === 'serve' && mode === 'attribution'
          ? { attribution: { log: false, values: 'none' } }
          : false
    }),
    tailwindcss(),
    {
      name: 'salp-check-production-chunks',
      apply: 'build',
      generateBundle(_, bundle) {
        checkPegeaRegistrations(bundle)
        const shared = new Set<string>()
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue
          for (const id of chunk.moduleIds) {
            if (
              !desktopBuild &&
              (/\/packages\/pegea\/src\/(text|view|extensions\/diff)\//.test(id) ||
                pegeaText.test(id) ||
                pegeaView.test(id) ||
                binaryResource.test(id))
            ) {
              if (shared.has(id)) this.error('Duplicate shared module in web build: ' + id)
              shared.add(id)
            }
            if (id.includes('/node_modules/three/'))
              this.error(
                'Three.js entered the IDE bundle. Use Pyrosome and model-viewer primitives.'
              )
          }
        }
      }
    },
    agentServer(),
    inlineStartupScripts({ root }),
    bootChunkPreloads(),
    {
      name: 'salp-app-entry',
      apply: 'build',
      buildEnd(error) {
        if (error) return
        const target = desktopBuild ? 'desktop' : 'web'
        for (const id of this.getModuleIds()) {
          if (id.endsWith('/pegea/src/extensions/peek.ts')) {
            for (const importer of this.getModuleInfo(id)?.importers ?? []) {
              const entry = this.getModuleInfo(importer)
              if (!entry?.dynamicImporters.length || entry.importers.length)
                this.error('Definition peek must load on demand: ' + importer)
            }
          }
          if (/pegea\/src\/extensions\/suggestions\.ts/.test(id))
            this.error('Demo-only code in the IDE: ' + id)
          const host = id
            .replaceAll('\\', '/')
            .match(/\/app\/boot\/host\/(desktop|web|development)\//)?.[1]
          if (host && host !== target)
            this.error(`Unexpected ${host} module in ${target} build: ${id}`)
        }
      }
    }
  ],
  define: {
    'import.meta.env.VITE_SALP_APP_VERSION': JSON.stringify(
      JSON.parse(readFileSync(join(root, '../desktop/src-tauri/tauri.conf.json'), 'utf8')).version
    ),
    'import.meta.dev': String(mode !== 'production')
  },
  envPrefix: ['VITE_', 'TAURI_'],
  cacheDir:
    mode === 'production' ? 'node_modules/.cache/vite-build' : 'node_modules/.cache/vite-dev',
  clearScreen: false,
  assetsInclude: ['**/*.bin', '**/*.wasm'],
  resolve: {
    conditions:
      command === 'build'
        ? [...defaultClientConditions, desktopBuild ? 'salp-desktop' : 'salp-web']
        : undefined,
    alias: {
      // A module dependency makes these ready before the first synchronous
      // call, including in ES workers.
      './previewCompilerModule': join(packages, 'molang/src/streamCompiler.ts'),
      './codecModule': join(packages, 'image-codec/src/streamModule.ts'),
      // The desktop app works before these are built.
      ...(desktopBuild &&
        Object.fromEntries(
          ['workspace', 'world', 'bedrock-data', 'wasm-urls'].map(name => [
            `@salplabs/salp-wasm/${name}`,
            join(root, 'build/noEngines.ts')
          ])
        )),
      '~': join(root, 'app'),
      '@': join(root, 'app')
    },
    dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
  },
  server: {
    strictPort: true,
    // Salp's data lies outside the repository.
    ...(command === 'serve'
      ? { fs: { allow: [searchForWorkspaceRoot(root), dataDirectory()] } }
      : {})
  },
  build: {
    assetsDir: 'assets',
    manifest: true,
    modulePreload: {
      // The page runs these already. WebKit would fetch them again for a late chunk, and in the
      // desktop app that holds up every request behind them.
      resolveDependencies: (_file, dependencies, { hostType }) =>
        hostType === 'js' ? dependencies.filter(file => !startupFiles.has(file)) : dependencies
    },
    // Desktop loads its workbench from the app bundle as one deliberate chunk,
    // about 2 MB; warn only when it grows well past that.
    ...(desktopBuild ? { chunkSizeWarningLimit: 2500 } : {}),
    // `SALP_BUILD_REPORT=1` adds sourcemaps and the Rolldown build report that
    // `@rolldown/perf-kit` reads (`graph`, `why`, `cut`) to explain the initial load.
    sourcemap: buildReport,
    rollupOptions: {
      ...(buildReport ? { devtools: { mode: 'report' as const } } : {}),
      input: {
        app: join(root, 'index.html'),
        // The page phones open from Send to Device; the desktop app serves it.
        sidecar: join(root, 'sidecar/index.html')
      },
      output: {
        ...(!desktopBuild && { assetFileNames: webAssetName }),
        codeSplitting: {
          groups: [
            // Capture the phone page first, so merging small workbench chunks
            // never pulls the desktop UI into its shared dependencies.
            ...(desktopBuild
              ? [
                  {
                    name: 'sidecar',
                    test: /\/sidecar\/main\.tsx$/,
                    entriesAware: true,
                    priority: 10
                  },
                  {
                    // style reads TOKEN_CSS from painter, which calls palette at module load.
                    // Keep all three together so the language client can load first.
                    name: 'pegeaPaint',
                    test: /\/packages\/pegea\/src\/(view\/(element|labels|painter|palette|style)|marks\/markSet)\.ts$/,
                    includeDependenciesRecursively: false
                  },
                  {
                    name: 'workbench',
                    test: /\/app\/boot\/loadWorkbench\.static\.ts$/
                  }
                ]
              : [
                  // Keep one copy of the editor across startup, recovery, panels
                  // and the lazy code editor. Share diff internals only between
                  // Git and split diff. Keep their UI and the language helpers separate.
                  { name: 'pegea', test: /\/packages\/pegea\/src\/index\.ts$/, priority: 2 },
                  {
                    name: 'lineChanges',
                    test: /\/packages\/pegea\/src\/extensions\/diff\/(?!index\.|diffView\.)[^/]+\.ts$/,
                    includeDependenciesRecursively: false,
                    priority: 1
                  },
                  // Share the binary adapter across lazy previews without moving its dependencies.
                  {
                    name: 'binaryResource',
                    test: binaryResource,
                    includeDependenciesRecursively: false,
                    priority: 1
                  },
                  // Pure entry points can disappear before chunking. Share the implementations
                  // directly so inlining never duplicates the text tree or the palette.
                  {
                    name: 'pegeaText',
                    test: pegeaText,
                    priority: 3
                  },
                  {
                    name: 'pegeaView',
                    test: pegeaView,
                    priority: 2
                  }
                ]),
            // Collapse hundreds of tiny icon modules into two chunks. Startup only needs the first.
            { name: 'salp-icons', test: isStartupIcon, priority: 1 },
            { name: 'more-icons', test: iconGlyph },
            { name: 'markdown', test: /\/node_modules\/marked\// },
            // Startup loads all of it anyway, and separate chunks would each inline a copy of
            // what they share.
            ...(desktopBuild
              ? []
              : [
                  {
                    name: 'startup',
                    test: (id: string) => workbenchModules.has(id) && !id.endsWith('.css'),
                    includeDependenciesRecursively: false
                  }
                ])
          ],
          // Only the web build duplicates small shared chunks into importers.
          ...(desktopBuild ? {} : { experimentalInlineCommonChunks: { maxSize: 64 * 1024 } })
        }
      }
    }
  },
  worker: {
    format: 'es',
    ...(!desktopBuild && { rollupOptions: { output: { assetFileNames: webAssetName } } })
  },
  optimizeDeps: {
    noDiscovery: true,
    exclude: ['@tauri-apps/plugin-opener', '@ui-sdk/core', ...workspacePackages],
    include: [
      '@salplabs/pegea-lsp > marked',
      'vscode-languageserver-protocol',
      '@tauri-apps/api/core',
      '@tauri-apps/api/event',
      '@tauri-apps/api/window'
    ]
  }
}))
