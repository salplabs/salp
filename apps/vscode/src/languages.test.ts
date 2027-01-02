import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import type { DocumentSelector, ServerCapabilities } from 'vscode-languageclient/node'
import {
  LanguageRegistrations,
  type DynamicRegistration,
  type FeatureHost,
  type FeatureMethod
} from './languages'

const ROOT = 'file:///projects/demo'

type Event =
  | {
      kind: 'register'
      method: FeatureMethod
      id: string
      registerOptions: Record<string, unknown>
    }
  | { kind: 'unregister'; method: FeatureMethod; id: string }

function mockHost() {
  const events: Event[] = []
  const active = new Map<FeatureMethod, Map<string, Record<string, unknown>>>()
  const features = new Map<FeatureMethod, DynamicRegistration>()
  const host: FeatureHost = {
    getFeature(method) {
      let feature = features.get(method)
      if (!feature) {
        const registrations = new Map<string, Record<string, unknown>>()
        active.set(method, registrations)
        feature = {
          register({ id, registerOptions }) {
            const options = registerOptions as Record<string, unknown>
            registrations.set(id, options)
            events.push({ kind: 'register', method, id, registerOptions: options })
          },
          unregister(id) {
            registrations.delete(id)
            events.push({ kind: 'unregister', method, id })
          }
        }
        features.set(method, feature)
      }
      return feature
    }
  }
  return {
    host,
    events,
    active,
    clearEvents() {
      events.length = 0
    },
    clearFeatures() {
      for (const registrations of active.values()) registrations.clear()
    }
  }
}

function serverCapabilities(salpLanguages?: unknown): ServerCapabilities {
  return {
    textDocumentSync: 2,
    completionProvider: {
      resolveProvider: true,
      triggerCharacters: ['"', '.', ':', ' ', ',']
    },
    hoverProvider: true,
    definitionProvider: true,
    renameProvider: { prepareProvider: true },
    semanticTokensProvider: {
      legend: { tokenTypes: ['keyword'], tokenModifiers: [] },
      full: { delta: true },
      range: true
    },
    ...(salpLanguages !== undefined ? { experimental: { salpLanguages } } : {})
  }
}

test('starts cleanly with an empty or absent initial language list and registers on salp/languages', () => {
  for (const initial of [undefined, []]) {
    const { host, events, active, clearEvents } = mockHost()
    const registrations = new LanguageRegistrations(host, ROOT)
    const capabilities = serverCapabilities(initial)
    const selector: DocumentSelector = []
    registrations.preInitialize(capabilities, selector)
    assert.equal(capabilities.completionProvider, undefined)
    assert.deepEqual([...active.get('textDocument/completion')!.keys()].sort(), [
      'salp-json',
      'salp-mcfunction',
      'salp-molang',
      'salp-salp-lang'
    ])
    registrations.initialize()
    assert.equal(active.get('textDocument/didOpen'), undefined)
    assert.equal(active.get('textDocument/hover'), undefined)

    clearEvents()
    registrations.update([{ id: 'notes', extensions: ['.notes'], completionTriggers: ['$'] }])

    const expectedSelector = [
      { scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[nN][oO][tT][eE][sS]' } }
    ]
    assert.deepEqual(active.get('textDocument/didOpen')?.get('salp-languages-1'), {
      documentSelector: expectedSelector
    })
    assert.deepEqual(active.get('textDocument/didClose')?.get('salp-languages-1'), {
      documentSelector: expectedSelector
    })
    assert.deepEqual(active.get('textDocument/didChange')?.get('salp-languages-1'), {
      documentSelector: expectedSelector,
      syncKind: 2
    })
    assert.deepEqual(active.get('textDocument/didSave')?.get('salp-languages-1'), {
      documentSelector: expectedSelector,
      includeText: false
    })
    assert.deepEqual(active.get('textDocument/hover')?.get('salp-languages-1'), {
      documentSelector: expectedSelector
    })
    assert.deepEqual(active.get('textDocument/definition')?.get('salp-languages-1'), {
      documentSelector: expectedSelector
    })
    assert.deepEqual(active.get('textDocument/rename')?.get('salp-languages-1'), {
      documentSelector: expectedSelector,
      prepareProvider: true
    })
    assert.deepEqual(active.get('textDocument/semanticTokens')?.get('salp-languages-1'), {
      legend: { tokenTypes: ['keyword'], tokenModifiers: [] },
      full: { delta: true },
      range: true,
      documentSelector: expectedSelector
    })
    assert.deepEqual(active.get('textDocument/completion')?.get('salp-languages-1'), {
      resolveProvider: true,
      documentSelector: expectedSelector,
      triggerCharacters: ['"', '.', ':', ' ', ',', '$']
    })
    // didOpen registers last so already-open documents sync after all handlers and providers exist.
    assert.equal(events.at(-1)?.method, 'textDocument/didOpen')
  }
})

test('registers replacements before unregistering old ids and removes all when extensions unload', () => {
  const { host, events, active, clearEvents } = mockHost()
  const registrations = new LanguageRegistrations(host, ROOT)
  registrations.preInitialize(serverCapabilities([]), [])
  registrations.initialize()

  registrations.update([{ id: 'notes', extensions: ['.notes'] }])
  clearEvents()

  // Identical or reordered notifications do not churn registrations.
  registrations.update([{ id: 'notes', extensions: ['.NOTES'] }])
  assert.equal(events.length, 0)

  // Non-array updates (e.g. error-only payloads) keep current registrations.
  registrations.update(undefined)
  assert.equal(events.length, 0)

  // Adding a second extension registers the new generation before unregistering the old one.
  registrations.update([
    { id: 'notes', extensions: ['.notes'] },
    { id: 'story', extensions: ['.story'] }
  ])
  const kinds = events.map(event => event.kind)
  const lastRegister = kinds.lastIndexOf('register')
  const firstUnregister = kinds.indexOf('unregister')
  assert.ok(lastRegister >= 0 && firstUnregister > lastRegister)
  assert.deepEqual([...active.get('textDocument/didOpen')!.keys()], ['salp-languages-2'])
  assert.deepEqual(active.get('textDocument/hover')?.get('salp-languages-2'), {
    documentSelector: [
      { scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[nN][oO][tT][eE][sS]' } },
      { scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[sS][tT][oO][rR][yY]' } }
    ]
  })

  // Removing all extensions unregisters dynamic features while preserving built-in completions.
  clearEvents()
  registrations.update([])
  assert.ok(events.every(event => event.kind === 'unregister' && event.id === 'salp-languages-2'))
  assert.equal(active.get('textDocument/didOpen')?.size, 0)
  assert.equal(active.get('textDocument/hover')?.size, 0)
  assert.deepEqual([...active.get('textDocument/completion')!.keys()].sort(), [
    'salp-json',
    'salp-mcfunction',
    'salp-molang',
    'salp-salp-lang'
  ])
})

test('queues salp/languages notifications received before initialize and resets cleanly across restarts', () => {
  const { host, active, clearFeatures } = mockHost()
  const registrations = new LanguageRegistrations(host, ROOT)

  // Notification arrives before preInitialize/initialize.
  registrations.update([{ id: 'yaml', extensions: ['.yml'] }])
  assert.equal(active.get('textDocument/didOpen'), undefined)

  registrations.preInitialize(serverCapabilities([]), [])
  assert.equal(active.get('textDocument/didOpen'), undefined)

  registrations.initialize()
  assert.deepEqual(active.get('textDocument/didOpen')?.get('salp-languages-1'), {
    documentSelector: [{ scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[yY][mM][lL]' } }]
  })

  // Server restart clears state and re-registers on the next notification.
  registrations.clear()
  clearFeatures()
  registrations.preInitialize(serverCapabilities(), [])
  registrations.initialize()
  assert.equal(active.get('textDocument/didOpen')?.size, 0)
  registrations.update([{ id: 'yaml', extensions: ['.yaml'] }])
  assert.deepEqual(active.get('textDocument/didOpen')?.get('salp-languages-2'), {
    documentSelector: [
      { scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[yY][aA][mM][lL]' } }
    ]
  })
})

test('still registers experimental salpLanguages if provided during initialize', () => {
  const { host, active } = mockHost()
  const registrations = new LanguageRegistrations(host, ROOT)
  registrations.preInitialize(serverCapabilities([{ id: 'yaml', extensions: ['.yml'] }]), [])
  registrations.initialize()
  assert.deepEqual(active.get('textDocument/didOpen')?.get('salp-languages-1'), {
    documentSelector: [{ scheme: 'file', pattern: { baseUri: ROOT, pattern: '**/*.[yY][mM][lL]' } }]
  })
})

test('standalone sessions ignore contributed extension languages', () => {
  const { host, active } = mockHost()
  const registrations = new LanguageRegistrations(host)
  registrations.preInitialize(serverCapabilities([{ id: 'notes', extensions: ['.notes'] }]), [])
  registrations.initialize()
  registrations.update([{ id: 'notes', extensions: ['.notes'] }])
  assert.equal(active.get('textDocument/didOpen'), undefined)
  assert.deepEqual([...active.get('textDocument/completion')!.keys()].sort(), [
    'salp-mcfunction',
    'salp-molang'
  ])
})
