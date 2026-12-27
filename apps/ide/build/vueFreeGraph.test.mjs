import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import {
  developmentFrontendModules,
  legacyFrontendModules,
  vueFreeIdeGraph
} from './vueFreeGraph.mjs'

test('rejects direct and pnpm-resolved Vue runtimes, integrations, and SFC requests', () => {
  const modules = [
    'vue',
    '/repo/node_modules/vue/dist/vue.runtime.esm-bundler.js',
    '/repo/node_modules/.pnpm/@vue+reactivity@3.5.43/node_modules/@vue/reactivity/dist/reactivity.esm-bundler.js',
    '/repo/node_modules/.pnpm/@nuxt+ui@4.11.0/node_modules/@nuxt/ui/dist/runtime/vue/components/App.vue',
    '/repo/node_modules/@vueuse/core/index.mjs',
    '/repo/node_modules/@unhead/vue/dist/index.mjs',
    '/repo/node_modules/@tanstack/vue-virtual/dist/esm/index.js',
    '/repo/node_modules/motion-v/dist/index.mjs',
    '/repo/node_modules/nuxt/dist/app/nuxt.js',
    '/repo/node_modules/vue-demi/lib/index.mjs',
    'C:\\repo\\node_modules\\vue-router\\dist\\vue-router.mjs',
    '\0/repo/apps/ide/app/Retained.vue?vue&type=script&lang.ts',
    '/repo/apps/ide/app/state/index.ts'
  ]
  assert.deepEqual(legacyFrontendModules([...modules, modules[0]]), [...modules].sort())
})

test('permits Solid, neutral modules, and legacy names without a Vue dependency', () => {
  assert.deepEqual(
    legacyFrontendModules([
      '/repo/node_modules/.pnpm/solid-js@2.0.0-rc.16/node_modules/solid-js/dist/solid.js',
      '/repo/node_modules/@solidjs/web/dist/web.js',
      '/repo/apps/ide/solid/main.tsx',
      '/repo/apps/ide/app/workbench/codemirror/vueRuntimePorts.ts',
      '/repo/packages/ide-runtime/src/browser.ts'
    ]),
    []
  )
})

test('build gate fails on loaded legacy modules and permits a native graph', () => {
  const plugin = vueFreeIdeGraph()
  assert.equal(plugin.apply, 'build')
  const generateBundle = plugin.generateBundle
  const hook = typeof generateBundle === 'function' ? generateBundle : generateBundle.handler
  hook.call({ getModuleIds: () => ['/repo/apps/ide/solid/main.tsx'], error: assert.fail })
  assert.throws(
    () =>
      hook.call({
        getModuleIds: () => [
          '/repo/node_modules/@vue/runtime-core/dist/runtime-core.esm-bundler.js'
        ],
        error(message) {
          throw new Error(message)
        }
      }),
    /IDE production graph contains Vue\/Nuxt modules.*\n.*@vue\/runtime-core/
  )
})

test('rejects gallery and prototype modules even when they would be emitted lazily', () => {
  const modules = [
    '/repo/packages/ui/gallery/ComponentWorkbench.tsx',
    '/repo/packages/example-ui-extension/src/index.tsx',
    '@salpland/example-ui-extension',
    '/repo/apps/ide/solid/ComponentWorkbench.tsx',
    '/repo/apps/ide/solid/workbench/PickerExample.tsx'
  ]
  assert.deepEqual(
    developmentFrontendModules([
      ...modules,
      '/repo/packages/ui/src/index.ts',
      '/repo/packages/ide-extension-api/src/index.ts'
    ]),
    [...modules].sort()
  )
  const hook = vueFreeIdeGraph().generateBundle
  for (const id of modules)
    assert.throws(
      () =>
        hook.call({
          getModuleIds: () => [id],
          error(message) {
            throw new Error(message)
          }
        }),
      /IDE production graph contains component gallery or example modules/
    )
})
