import { bundledNotices } from './build/bundledNotices.mjs'
import { defineConfig } from 'vite-plus'
import { defaultClientConditions, type Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'
import { vueFreeIdeGraph } from './build/vueFreeGraph.mjs'
import tailwindcss from '@tailwindcss/vite'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentServer } from './build/agentServer.ts'
import { solidIcons } from './build/solidIcons.mjs'
import { inlineStartupScripts } from './build/inlineStartupAssets.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const packages = join(root, '../../packages')
const workspacePackages = readdirSync(packages)
  .filter(name => existsSync(join(packages, name, 'package.json')))
  .map(
    name => JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8')).name as string
  )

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
      const boot = [...this.getModuleIds()].find(id => id.endsWith('/solid/loadWorkbench.ts'))
      const imports = boot ? (this.getModuleInfo(boot)?.dynamicallyImportedIds ?? []) : []
      bootImports = new Set(imports.filter(id => !id.includes('/node_modules/')))
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        // The device page boots none of the workbench.
        if (!ctx.bundle || !bootImports.size || ctx.path.startsWith('/sidecar/')) return html
        const hrefs = new Set<string>()
        const visited = new Set<string>()
        // Modulepreload does not guarantee recursive fetching. Include only
        // static dependencies of the known boot roots, never lazy features.
        const visit = (file: string) => {
          if (visited.has(file)) return
          visited.add(file)
          const chunk = ctx.bundle?.[file]
          if (chunk?.type !== 'chunk') return
          if (chunk.moduleIds.some(id => /\/packages\/pegea\/src\/view\//.test(id)))
            throw new Error(`Pegea editor UI reached web startup through ${file}`)
          const href = `${base}${file}`
          if (!html.includes(href)) hrefs.add(href)
          chunk.imports.forEach(visit)
        }
        for (const chunk of Object.values(ctx.bundle)) {
          if (chunk.type !== 'chunk' || !chunk.moduleIds.some(id => bootImports.has(id))) continue
          visit(chunk.fileName)
        }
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
// Set by apps/desktop/scripts/build-frontend.mjs for the bundle embedded in Tauri.
const desktopBuild = process.env.SALP_DESKTOP_BUILD === '1'

export default defineConfig(({ mode, command }) => ({
  plugins: [
    // Icon literals must be owned before the Solid compiler lowers their JSX props.
    solidIcons({ root }),
    bundledNotices({ root: join(root, '../..') }),
    solid({
      performanceTracks:
        command === 'serve' && mode === 'attribution'
          ? { attribution: { log: false, values: 'none' } }
          : false
    }),
    tailwindcss(),
    vueFreeIdeGraph(),
    {
      name: 'salp-check-production-chunks',
      apply: 'build',
      generateBundle(_, bundle) {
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
    !desktopBuild && bootChunkPreloads(),
    {
      name: 'salp-app-entry',
      apply: 'build',
      buildEnd(error) {
        if (error) return
        const target = desktopBuild ? 'desktop' : 'web'
        for (const id of this.getModuleIds()) {
          if (/pegea\/src\/extensions\/(peek|suggestions)\.ts/.test(id))
            this.error('Demo-only code in the IDE: ' + id)
          const host = id
            .replaceAll('\\', '/')
            .match(/\/solid\/host\/(desktop|web|development)\//)?.[1]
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
      // A module dependency makes the compiler ready before the first
      // synchronous expression, including in ES workers.
      './previewCompilerModule': join(packages, 'molang/src/streamCompiler.ts'),
      '~': join(root, 'app'),
      '@': join(root, 'app')
    },
    dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
  },
  server: { strictPort: true },
  build: {
    assetsDir: 'assets',
    manifest: true,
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
        solid: join(root, 'solid/index.html'),
        // The page phones open from Send to Device; the desktop app serves it.
        sidecar: join(root, 'sidecar/index.html')
      },
      output: {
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
                    // Pure entry modules can disappear before chunking. Match the
                    // implementations shared by the workbench and lazy editors.
                    name: 'pegeaText',
                    test: /\/packages\/pegea\/src\/(document|model\/(document|selection))\.ts$/,
                    priority: 3
                  },
                  {
                    name: 'pegeaView',
                    test: /\/packages\/pegea\/src\/(view\/editorView|model\/editorModel|index|commands)\.ts$/,
                    priority: 1,
                    includeDependenciesRecursively: true
                  },
                  {
                    name: 'workbench',
                    test: /\/solid\/loadWorkbench\.static\.ts$/
                  }
                ]
              : [
                  // Share extension manifests and language lookup between startup and highlighting.
                  { name: 'editorLanguage', test: /\/workbench\/codeEditor\/editorLanguage\.ts$/ },
                  // Recovery needs documents synchronously. Claim them before the editor graph.
                  {
                    name: 'pegeaDocument',
                    test: /\/packages\/pegea\/src\/document\.ts$/,
                    priority: 3
                  },
                  // Share commands with panels and rendering helpers with diff and search.
                  {
                    name: 'pegea',
                    test: /\/packages\/pegea\/src\/(index|commands|features\/(staticCode|visibleMarks)|extensions\/(overviewSources|pause))\.ts$/,
                    priority: 2
                  },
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
            // Collapse dozens of tiny icon modules into one chunk.
            { name: 'salp-icons', test: /virtual:salp-solid-glyph\// },
            { name: 'markdown', test: /\/node_modules\/marked\// }
          ],
          // Only the web build duplicates small shared chunks into importers.
          ...(desktopBuild ? {} : { experimentalInlineCommonChunks: { maxSize: 64 * 1024 } })
        }
      }
    }
  },
  worker: { format: 'es' },
  optimizeDeps: {
    noDiscovery: true,
    exclude: ['@tauri-apps/plugin-opener', '@ui-sdk/core', ...workspacePackages],
    include: [
      '@lunapaint/tga-codec',
      '@salpland/pegea-lsp > marked',
      'vscode-languageserver-protocol',
      '@tauri-apps/api/core',
      '@tauri-apps/api/event',
      '@tauri-apps/api/window'
    ]
  }
}))
