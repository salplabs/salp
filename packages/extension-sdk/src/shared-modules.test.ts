import { describe, expect, it } from 'vite-plus/test'
import * as solidJs from 'solid-js'
import * as solidWeb from '@solidjs/web'
import * as solidSignals from '@solidjs/signals'
import * as extensionApi from '@salplabs/ide-extension-api'
import * as ui from '@salplabs/ui'
import * as graphTheme from '@salplabs/ui/graph-theme'
import sharedModules from '../shared-modules.json'

const REAL_MODULES: Record<string, Record<string, unknown>> = {
  'solid-js': solidJs,
  '@solidjs/web': solidWeb,
  '@solidjs/signals': solidSignals,
  '@salplabs/ide-extension-api': extensionApi,
  '@salplabs/ui': ui,
  '@salplabs/ui/graph-theme': graphTheme
}

const FULLY_SHARED = [
  'solid-js',
  '@solidjs/web',
  '@solidjs/signals',
  '@salplabs/ide-extension-api',
  '@salplabs/ui/graph-theme'
]

function runtimeExportNames(mod: Record<string, unknown>) {
  return Object.keys(mod)
    .filter(name => name !== '__esModule')
    .sort()
}

describe('shared-modules.json', () => {
  it('declares apiVersion 1 and exact module keys', () => {
    expect(sharedModules.apiVersion).toBe(1)
    expect(Object.keys(sharedModules.modules).sort()).toEqual(Object.keys(REAL_MODULES).sort())
  })

  it('lists only exports that exist on each real module', () => {
    for (const [moduleName, names] of Object.entries(sharedModules.modules)) {
      const real = REAL_MODULES[moduleName]
      expect(real, `missing real module ${moduleName}`).toBeDefined()
      expect(names).toEqual([...new Set(names)].sort())
      const missing = names.filter(name => !Object.hasOwn(real!, name))
      expect(missing, `${moduleName} lists non-existent exports`).toEqual([])
    }
  })

  it('lists every runtime export of the fully shared modules', () => {
    for (const moduleName of FULLY_SHARED) {
      const listed = sharedModules.modules[moduleName as keyof typeof sharedModules.modules]
      const actual = runtimeExportNames(REAL_MODULES[moduleName]!)
      expect(listed, `${moduleName} export list mismatch`).toEqual(actual)
    }
  })

  it('includes Solid JSX compiler helpers in @solidjs/web', () => {
    const webExports = new Set(sharedModules.modules['@solidjs/web'])
    for (const helper of [
      'template',
      'insert',
      'spread',
      'effect',
      'delegateEvents',
      'memo',
      'createComponent',
      'setAttribute',
      'setProperty',
      'className',
      'style',
      'addEvent',
      'ref',
      'Portal'
    ]) {
      expect(webExports.has(helper), `@solidjs/web missing compiler helper ${helper}`).toBe(true)
    }
  })

  it('keeps editors, terminals and app shells out of the curated @salplabs/ui list', () => {
    const uiExports = new Set(sharedModules.modules['@salplabs/ui'])
    for (const excluded of [
      'Terminal',
      'loadXterm',
      'EditorPanelHost',
      'CommandPalette',
      'AgentPanel',
      'AgentWorkspace',
      'LogViewport',
      'Window',
      'UiProvider',
      'IconProvider',
      'ToastViewport',
      'GuidedTour'
    ]) {
      expect(uiExports.has(excluded), `@salplabs/ui must not expose ${excluded}`).toBe(false)
    }
  })
})
