import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import * as solidJs from 'solid-js'
import * as solidWeb from '@solidjs/web'
import * as solidSignals from '@solidjs/signals'
import * as extensionApi from '@salplabs/ide-extension-api'
import * as ui from '@salplabs/ui'
import * as graphTheme from '@salplabs/ui/graph-theme'
import sharedModules from '../shared-modules.json'
import { assertNoImports, buildExtension } from './build.mjs'
import type { IconGlyphData } from './icons.d.mts'

const SDK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(SDK_ROOT, '../..')
const SHARED_SYMBOL = Symbol.for(`salp.ui-extension/${sharedModules.apiVersion}`)

const tempDirs: string[] = []
function makeTempDir(prefix = 'salp-ext-sdk-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[SHARED_SYMBOL]
  document.body.innerHTML = ''
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildSharedTable() {
  const allowedUi = Object.fromEntries(
    sharedModules.modules['@salplabs/ui'].map(name => [name, (ui as Record<string, unknown>)[name]])
  )
  return {
    'solid-js': solidJs,
    '@solidjs/web': solidWeb,
    '@solidjs/signals': solidSignals,
    '@salplabs/ide-extension-api': extensionApi,
    '@salplabs/ui': allowedUi,
    '@salplabs/ui/graph-theme': graphTheme
  }
}

type BuiltExtensionModule = {
  apiVersion: number
  styles: string
  icons: Record<string, IconGlyphData>
  activate: () => void | (() => void) | Promise<void | (() => void)>
}

async function importBuiltExtension(filePath: string): Promise<BuiltExtensionModule> {
  const code = readFileSync(filePath, 'utf8')
  assertNoImports(code, filePath)
  ;(globalThis as Record<symbol, unknown>)[SHARED_SYMBOL] = buildSharedTable()
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  return (await import(/* @vite-ignore */ url)) as BuiltExtensionModule
}

function registerExtensionIcons(icons: Record<string, IconGlyphData>) {
  const byPrefix = new Map<string, Record<string, IconGlyphData>>()
  for (const [key, data] of Object.entries(icons)) {
    const match = /^i-(lucide|mdi|simple-icons)-(.+)$/.exec(key)
    expect(match, `unexpected icon key ${key}`).not.toBeNull()
    const prefix = match![1]!
    const name = match![2]!
    const bucket = byPrefix.get(prefix) ?? {}
    bucket[name] = data
    byPrefix.set(prefix, bucket)
  }
  return ui.createIconRegistry(
    [...byPrefix].map(([prefix, entries]) => ({ prefix, icons: entries }))
  )
}

function flushRender() {
  solidJs.flush()
}

async function settleAsync(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
    solidJs.flush()
  }
}

describe('building workspace extensions', () => {
  it('builds and runs packages/example-ui-extension', async () => {
    const outDir = join(makeTempDir(), 'out')
    const result = await buildExtension({
      sourceDir: join(REPO_ROOT, 'packages/example-ui-extension'),
      outDir
    })

    expect(result.manifest.id).toBe('example-ui-extension')
    expect(result.manifest.contributes?.ui?.path).toBe('extension.js')
    expect(result.extensionJsBytes).toBeGreaterThan(0)
    console.log(
      `[size] example-ui-extension: ${result.extensionJsBytes} B (styles: ${result.stylesBytes} B, icons: ${result.iconCount})`
    )

    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true)
    expect(existsSync(join(outDir, 'extension.js'))).toBe(true)
    expect(existsSync(join(outDir, 'README.md'))).toBe(true)
    expect(existsSync(join(outDir, 'LICENSE'))).toBe(true)
    expect(existsSync(join(outDir, 'package.json'))).toBe(false)
    expect(existsSync(join(outDir, 'tsconfig.json'))).toBe(false)
    expect(existsSync(join(outDir, 'src'))).toBe(false)

    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(mod.apiVersion).toBe(1)
    expect(typeof mod.activate).toBe('function')
    expect(mod.styles).toContain('@scope([data-extension=example-ui-extension])')
    expect(mod.styles).toContain('.flex{')
    expect(mod.styles).not.toContain(':root')
    expect(mod.styles).not.toContain('box-sizing:border-box')

    expect(Object.keys(mod.icons).sort()).toEqual([
      'i-lucide-eraser',
      'i-lucide-notebook-pen',
      'i-lucide-panel-top'
    ])
    const registry = registerExtensionIcons(mod.icons)
    expect(registry.resolve('i-lucide-eraser')?.body).toBeTruthy()

    const host = extensionApi.createUiExtensionHost()
    host.install(result.manifest as extensionApi.UiExtensionManifest, mod.activate)
    await host.enable(result.manifest.id)

    const snap = host.getSnapshot()
    expect(snap.extensions[0]?.enabled).toBe(true)
    expect(snap.extensions[0]?.error).toBeNull()
    expect(snap.sidebars.map(s => s.id)).toEqual(['extension.example-ui-extension.notes'])
    expect(snap.windows.map(w => w.id)).toEqual(['extension.example-ui-extension.notes'])
    expect(snap.commands.map(c => c.id)).toEqual([
      'extension.example-ui-extension.show',
      'extension.example-ui-extension.window'
    ])

    const renderSidebar = host.sidebarRenderer('extension.example-ui-extension.notes')!
    const container = document.createElement('div')
    container.dataset.extension = result.manifest.id
    document.body.append(container)
    const dispose = solidWeb.render(() => renderSidebar({ close() {} }), container)
    flushRender()
    expect(container.textContent).toContain('Example Notes')
    expect(container.textContent).toContain('Clear notes')
    dispose()
    host.dispose()
  })

  it('builds and runs extensions/feature-dependencies (with lazy() and bundled packages)', async () => {
    const outDir = join(makeTempDir(), 'out')
    const result = await buildExtension({
      sourceDir: join(REPO_ROOT, 'extensions/feature-dependencies'),
      outDir
    })

    expect(result.manifest.id).toBe('feature-dependencies')
    expect(result.manifest.contributes?.ui?.path).toBe('extension.js')
    console.log(
      `[size] feature-dependencies: ${result.extensionJsBytes} B (styles: ${result.stylesBytes} B, icons: ${result.iconCount})`
    )

    expect(existsSync(join(outDir, 'package.json'))).toBe(false)
    expect(existsSync(join(outDir, 'tsconfig.json'))).toBe(false)
    expect(existsSync(join(outDir, 'extension.tsx'))).toBe(false)

    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(mod.apiVersion).toBe(1)
    expect(mod.styles).toContain('@scope([data-extension=feature-dependencies])')
    expect(mod.styles).toContain('.text-ui{')
    expect(mod.styles).not.toContain(':root')

    for (const icon of [
      'i-lucide-network',
      'i-lucide-list-tree',
      'i-lucide-bookmark-check',
      'i-lucide-circle-alert',
      'i-lucide-rotate-cw',
      'i-lucide-search'
    ]) {
      expect(mod.icons[icon]?.body, `missing ${icon}`).toBeTruthy()
    }
    registerExtensionIcons(mod.icons)

    const openedTabs: Array<{ tab: extensionApi.TabContribution; path: string }> = []
    const host = extensionApi.createUiExtensionHost()
    host.bind({
      showSidebar: () => true,
      tabs: {
        open(tab, path) {
          openedTabs.push({ tab, path })
          return true
        },
        close() {}
      },
      files: {
        icon: () => ({ icon: 'i-lucide-file' }),
        read: async () => null,
        write: async () => {},
        editText: async () => false,
        remove: async () => {},
        open: async () => {}
      },
      featureGroups: {
        get: async () => null
      },
      references: {
        get: async path => ({
          path,
          kind: 'entity',
          incoming: [],
          outgoing: [],
          complete: true,
          coverage: 'All files indexed'
        })
      }
    })
    host.install(result.manifest as extensionApi.UiExtensionManifest, mod.activate)
    await host.enable(result.manifest.id)

    const snap = host.getSnapshot()
    expect(snap.extensions[0]?.enabled).toBe(true)
    expect(snap.extensions[0]?.error).toBeNull()
    expect(host.fileActionsFor('BP/entities/cow.json').map(a => a.id)).toEqual([
      'extension.feature-dependencies.view',
      'extension.feature-dependencies.usages'
    ])

    await host.runFileAction('extension.feature-dependencies.view', 'BP/entities/cow.json')
    expect(openedTabs).toHaveLength(1)

    const container = document.createElement('div')
    container.dataset.extension = result.manifest.id
    document.body.append(container)
    const dispose = solidWeb.render(
      () => openedTabs[0]!.tab.render({ path: 'BP/entities/cow.json' }),
      container
    )
    await settleAsync()
    expect(container.textContent).toContain('No connected files')
    dispose()
    host.dispose()
  })

  it('builds and runs extensions/salp-vanilla-packs (with lazy() and mdi icon)', async () => {
    const outDir = join(makeTempDir(), 'out')
    const result = await buildExtension({
      sourceDir: join(REPO_ROOT, 'extensions/salp-vanilla-packs'),
      outDir
    })

    expect(result.manifest.id).toBe('salp-vanilla-packs')
    expect(result.manifest.contributes?.ui?.path).toBe('extension.js')
    console.log(
      `[size] salp-vanilla-packs: ${result.extensionJsBytes} B (styles: ${result.stylesBytes} B, icons: ${result.iconCount})`
    )

    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(mod.apiVersion).toBe(1)
    expect(mod.styles).toContain('@scope([data-extension=salp-vanilla-packs])')
    expect(mod.icons['i-mdi-minecraft']?.body).toBeTruthy()
    expect(mod.icons['i-lucide-package']?.body).toBeTruthy()
    expect(mod.icons['i-lucide-download']?.body).toBeTruthy()
    registerExtensionIcons(mod.icons)

    const host = extensionApi.createUiExtensionHost()
    host.bind({
      showSidebar: () => true,
      resources: {
        listPacks: async () => [],
        listFiles: async () => [],
        openFile: async () => {},
        importFiles: async () => {},
        importFile: async () => {},
        packsStatus: () => 'installed',
        PacksNotice: () => null
      }
    })
    host.install(result.manifest as extensionApi.UiExtensionManifest, mod.activate)
    await host.enable(result.manifest.id)

    const snap = host.getSnapshot()
    expect(snap.extensions[0]?.enabled).toBe(true)
    expect(snap.extensions[0]?.error).toBeNull()

    const renderSidebar = host.sidebarRenderer('extension.salp-vanilla-packs.explorer')!
    const container = document.createElement('div')
    container.dataset.extension = result.manifest.id
    document.body.append(container)
    const dispose = solidWeb.render(() => renderSidebar({ close() {} }), container)
    await settleAsync()
    expect(container.textContent).toContain('Vanilla packs')
    dispose()
    host.dispose()
  })

  it('builds and runs extensions/blockbench and copies loader hook + local import', async () => {
    const outDir = join(makeTempDir(), 'out')
    const result = await buildExtension({
      sourceDir: join(REPO_ROOT, 'extensions/blockbench'),
      outDir
    })

    expect(result.manifest.id).toBe('blockbench')
    expect(result.manifest.contributes?.ui?.path).toBe('extension.js')
    console.log(
      `[size] blockbench: ${result.extensionJsBytes} B (styles: ${result.stylesBytes} B, icons: ${result.iconCount})`
    )

    expect(result.copiedFiles).toEqual(['bbmodel.ts', 'loaders/bbmodel.ts'])
    expect(existsSync(join(outDir, 'loaders/bbmodel.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'bbmodel.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'Cargo.toml'))).toBe(false)
    expect(existsSync(join(outDir, 'src'))).toBe(false)
    expect(existsSync(join(outDir, 'package.json'))).toBe(false)
    expect(existsSync(join(outDir, 'tsconfig.json'))).toBe(false)
    expect(existsSync(join(outDir, 'unwrap.ts'))).toBe(false)
    expect(existsSync(join(outDir, 'extension.ts'))).toBe(false)

    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(mod.apiVersion).toBe(1)
    expect(Object.keys(mod.icons).sort()).toEqual(['i-lucide-box', 'i-lucide-package-open'])

    const host = extensionApi.createUiExtensionHost()
    host.install(result.manifest as extensionApi.UiExtensionManifest, mod.activate)
    await host.enable(result.manifest.id)

    expect(host.fileActionsFor('RP/models/entity/cow.bbmodel').map(a => a.id)).toEqual([
      'extension.blockbench.unwrap'
    ])
    expect(host.defaultFileOpener('RP/models/entity/cow.bbmodel')?.id).toBe(
      'extension.blockbench.model-studio'
    )
    host.dispose()
  })
})

describe('build validation, styling, icons and packaging rules', () => {
  function writeExtension(files: Record<string, string>) {
    const dir = makeTempDir('salp-ext-src-')
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    return dir
  }

  it('rejects unlisted imports from shared modules with module, name and file', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'bad-import',
        name: 'Bad Import',
        version: '1.0.0',
        contributes: { ui: { path: 'src/index.tsx' } }
      }),
      'src/index.tsx': `import { Terminal } from '@salplabs/ui'\nexport function activate() { return void Terminal }`
    })
    const outDir = join(makeTempDir(), 'out')

    await expect(buildExtension({ sourceDir, outDir })).rejects.toThrow(
      /@salplabs\/ui.*src\/index\.tsx|Terminal.*@salplabs\/ui.*src\/index\.tsx/
    )
    expect(existsSync(outDir)).toBe(false)
  })

  it('rejects default import of a shared module without default export', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'bad-default',
        name: 'Bad Default',
        version: '1.0.0',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'index.ts': `import UI from '@salplabs/ui'\nexport function activate() { return void UI }`
    })
    await expect(buildExtension({ sourceDir, outDir: join(makeTempDir(), 'out') })).rejects.toThrow(
      /default.*@salplabs\/ui.*index\.ts/
    )
  })

  it('supports namespace imports and re-exports of shared modules exposing only allowlisted exports', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'ns-import',
        name: 'Namespace Import',
        version: '1.0.0',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'reexport.ts': `export * from '@salplabs/ui'`,
      'index.ts': `import * as UI from '@salplabs/ui'\nimport * as Re from './reexport'\nexport function activate() {\n  ;(globalThis as any).__nsCheck = { hasButton: typeof UI.Button === 'function', hasTerminal: 'Terminal' in UI, reButton: typeof Re.Button === 'function', reTerminal: 'Terminal' in Re }\n}`
    })
    const outDir = join(makeTempDir(), 'out')
    await buildExtension({ sourceDir, outDir })
    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    mod.activate()
    expect((globalThis as Record<string, unknown>).__nsCheck).toEqual({
      hasButton: true,
      hasTerminal: false,
      reButton: true,
      reTerminal: false
    })
    delete (globalThis as Record<string, unknown>).__nsCheck

    const badReexport = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'bad-reexport',
        name: 'Bad Reexport',
        version: '1.0.0',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'reexport.ts': `export { Terminal } from '@salplabs/ui'`,
      'index.ts': `import { Terminal } from './reexport'\nexport function activate() { return void Terminal }`
    })
    await expect(
      buildExtension({ sourceDir: badReexport, outDir: join(makeTempDir(), 'out') })
    ).rejects.toThrow(/Terminal.*@salplabs\/ui.*reexport\.ts/)
  })

  it('fails if the UI entry does not export activate', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'no-activate',
        name: 'No Activate',
        version: '1.0.0',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'index.ts': `export const other = 1`
    })
    await expect(buildExtension({ sourceDir, outDir: join(makeTempDir(), 'out') })).rejects.toThrow(
      /activate/
    )
  })

  it('fails on unknown icon names and ignores icons outside lucide/mdi/simple-icons', async () => {
    const badSource = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'bad-icon',
        name: 'Bad Icon',
        version: '1.0.0',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'index.ts': `export function activate() { return 'i-lucide-definitely-not-a-real-icon' }`
    })
    await expect(
      buildExtension({ sourceDir: badSource, outDir: join(makeTempDir(), 'out') })
    ).rejects.toThrow(/i-lucide-definitely-not-a-real-icon/)

    const otherSetSource = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'other-set',
        name: 'Other Set',
        version: '1.0.0',
        icon: 'i-simple-icons-github',
        contributes: { ui: { path: 'index.ts' } }
      }),
      'index.ts': `export function activate() { return 'i-custom-foo' }`
    })
    const outDir = join(makeTempDir(), 'out')
    await buildExtension({ sourceDir: otherSetSource, outDir })
    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(Object.keys(mod.icons)).toEqual(['i-simple-icons-github'])
  })

  it('includes imported CSS and Tailwind classes from bundled packages, all scoped', async () => {
    const pkgDir = makeTempDir('salp-bundled-pkg-')
    writeFileSync(
      join(pkgDir, 'helper.tsx'),
      `export const BadgeView = () => <span class="tracking-widest bg-default">bundled</span>`
    )
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'styled-ext',
        name: 'Styled',
        version: '1.0.0',
        contributes: { ui: { path: 'src/index.tsx' } }
      }),
      'src/extra.css': `.my-panel { color: var(--salp-accent); }`,
      'src/index.tsx': `import './extra.css'\nimport { BadgeView } from ${JSON.stringify(join(pkgDir, 'helper.tsx'))}\nexport function activate() { return () => <div class="my-panel p-4"><BadgeView /></div> }`
    })
    const outDir = join(makeTempDir(), 'out')
    await buildExtension({ sourceDir, outDir })
    const mod = await importBuiltExtension(join(outDir, 'extension.js'))
    expect(mod.styles).toContain('@scope([data-extension=styled-ext])')
    expect(mod.styles).toContain('.p-4{')
    expect(mod.styles).toContain('.tracking-widest{')
    expect(mod.styles).toContain('.bg-default{background-color:var(--salp-surface)}')
    expect(mod.styles).toContain('.my-panel{color:var(--salp-accent)}')
    expect(mod.styles).not.toContain(':root')
  })

  it('copies hooks, themes, wasm, README, LICENSE, icon.svg and excludes tests/config/cargo', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'hook-ext',
        name: 'Hook Ext',
        version: '1.0.0',
        contributes: {
          transformers: [{ name: 't', path: 'transformers/run.ts', formats: ['json'] }],
          themes: [{ id: 'dark', label: 'Dark', path: 'themes/dark.json' }]
        }
      }),
      'transformers/run.ts': `import { helper } from './lib/helper'\nexport const transform = () => helper()`,
      'transformers/lib/helper.ts': `export const helper = () => ({})`,
      'transformers/run.test.ts': `test('ignored', () => {})`,
      'themes/dark.json': `{"name":"Dark"}`,
      'guest.wasm': 'wasm-bytes',
      'README.md': '# Hook Ext',
      LICENSE: 'MIT',
      'icon.svg': '<svg/>',
      'package.json': '{"name":"ignored"}',
      'tsconfig.json': '{}',
      'listing.json': '{"author":"x"}',
      'Cargo.toml': '[package]',
      'src/lib.rs': 'pub fn x() {}',
      'node_modules/foo/index.js': 'export default 1'
    })
    const outDir = join(makeTempDir(), 'out')
    const result = await buildExtension({ sourceDir, outDir })

    expect(result.extensionJsPath).toBeNull()
    expect(result.copiedFiles).toEqual([
      'LICENSE',
      'README.md',
      'guest.wasm',
      'icon.svg',
      'themes/dark.json',
      'transformers/lib/helper.ts',
      'transformers/run.ts'
    ])
    for (const excluded of [
      'transformers/run.test.ts',
      'package.json',
      'tsconfig.json',
      'listing.json',
      'Cargo.toml',
      'src/lib.rs',
      'node_modules'
    ]) {
      expect(existsSync(join(outDir, excluded)), `${excluded} must not be copied`).toBe(false)
    }
  })

  it('empties output only when empty, missing or matching manifest id', async () => {
    const sourceDir = writeExtension({
      'manifest.json': JSON.stringify({
        id: 'safe-out',
        name: 'Safe Out',
        version: '1.0.0'
      })
    })

    // Non-empty directory without manifest.json must fail without deleting files.
    const foreignDir = makeTempDir('salp-foreign-')
    writeFileSync(join(foreignDir, 'keep.txt'), 'important')
    await expect(buildExtension({ sourceDir, outDir: foreignDir })).rejects.toThrow(/Refusing/)
    expect(existsSync(join(foreignDir, 'keep.txt'))).toBe(true)

    // Non-empty directory with another extension's manifest must fail without deleting files.
    const otherExtDir = makeTempDir('salp-other-ext-')
    writeFileSync(join(otherExtDir, 'manifest.json'), JSON.stringify({ id: 'other-ext' }))
    await expect(buildExtension({ sourceDir, outDir: otherExtDir })).rejects.toThrow(
      /does not match/
    )
    expect(existsSync(join(otherExtDir, 'manifest.json'))).toBe(true)

    // Directory with same manifest id is emptied and rebuilt cleanly.
    const sameExtDir = makeTempDir('salp-same-ext-')
    writeFileSync(join(sameExtDir, 'manifest.json'), JSON.stringify({ id: 'safe-out' }))
    writeFileSync(join(sameExtDir, 'stale.txt'), 'old')
    await buildExtension({ sourceDir, outDir: sameExtDir })
    expect(existsSync(join(sameExtDir, 'stale.txt'))).toBe(false)
    expect(existsSync(join(sameExtDir, 'manifest.json'))).toBe(true)
  })

  it('runs via the salp-extension CLI binary', () => {
    const outDir = join(makeTempDir(), 'cli-out')
    const bin = join(SDK_ROOT, 'bin/salp-extension.mjs')
    const stdout = execFileSync(
      process.execPath,
      [bin, 'build', join(REPO_ROOT, 'packages/example-ui-extension'), '--out', outDir],
      { encoding: 'utf8' }
    )
    expect(stdout).toContain('Built example-ui-extension@1.0.0')
    expect(existsSync(join(outDir, 'extension.js'))).toBe(true)
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true)
  })
})
