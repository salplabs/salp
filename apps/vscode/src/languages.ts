import type {
  DocumentSelector,
  ServerCapabilities,
  StaticFeature,
  TextDocumentRegistrationOptions,
  TextDocumentSyncOptions
} from 'vscode-languageclient/node'
import { allowTrigger } from './completion'
import { selectorGroups } from './project'

const TEXT_DOCUMENT_CAPABILITIES = [
  ['hoverProvider', 'textDocument/hover'],
  ['signatureHelpProvider', 'textDocument/signatureHelp'],
  ['declarationProvider', 'textDocument/declaration'],
  ['definitionProvider', 'textDocument/definition'],
  ['typeDefinitionProvider', 'textDocument/typeDefinition'],
  ['implementationProvider', 'textDocument/implementation'],
  ['referencesProvider', 'textDocument/references'],
  ['documentHighlightProvider', 'textDocument/documentHighlight'],
  ['documentSymbolProvider', 'textDocument/documentSymbol'],
  ['codeActionProvider', 'textDocument/codeAction'],
  ['codeLensProvider', 'textDocument/codeLens'],
  ['documentLinkProvider', 'textDocument/documentLink'],
  ['colorProvider', 'textDocument/documentColor'],
  ['documentFormattingProvider', 'textDocument/formatting'],
  ['documentRangeFormattingProvider', 'textDocument/rangeFormatting'],
  ['documentOnTypeFormattingProvider', 'textDocument/onTypeFormatting'],
  ['renameProvider', 'textDocument/rename'],
  ['foldingRangeProvider', 'textDocument/foldingRange'],
  ['selectionRangeProvider', 'textDocument/selectionRange'],
  ['callHierarchyProvider', 'textDocument/prepareCallHierarchy'],
  ['semanticTokensProvider', 'textDocument/semanticTokens'],
  ['linkedEditingRangeProvider', 'textDocument/linkedEditingRange'],
  ['typeHierarchyProvider', 'textDocument/prepareTypeHierarchy'],
  ['inlineValueProvider', 'textDocument/inlineValue'],
  ['inlayHintProvider', 'textDocument/inlayHint']
] as const

type SyncMethod =
  | 'textDocument/didOpen'
  | 'textDocument/didClose'
  | 'textDocument/didChange'
  | 'textDocument/didSave'
  | 'textDocument/willSave'
  | 'textDocument/willSaveWaitUntil'

export type FeatureMethod =
  | SyncMethod
  | 'textDocument/completion'
  | (typeof TEXT_DOCUMENT_CAPABILITIES)[number][1]

export type DynamicRegistration = {
  register(data: { id: string; registerOptions: TextDocumentRegistrationOptions }): void
  unregister(id: string): void
}

export type FeatureHost = {
  getFeature(method: FeatureMethod): DynamicRegistration | undefined
}

type ResolvedCapabilities = ServerCapabilities & {
  resolvedTextDocumentSync?: TextDocumentSyncOptions
}

function resolveSync(capabilities: ResolvedCapabilities): TextDocumentSyncOptions | undefined {
  if (capabilities.resolvedTextDocumentSync) return capabilities.resolvedTextDocumentSync
  const sync = capabilities.textDocumentSync
  if (typeof sync === 'number') {
    if (sync === 0) return { openClose: false, change: 0 }
    return { openClose: true, change: sync, save: { includeText: false } }
  }
  return sync
}

function contributedTriggers(
  base: readonly string[] | undefined,
  languages: unknown
): string[] | undefined {
  const triggers = new Set<string>(base?.filter(char => allowTrigger('contributed', char)) ?? [])
  if (Array.isArray(languages)) {
    for (const language of languages) {
      if (!Array.isArray(language?.completionTriggers)) continue
      for (const trigger of language.completionTriggers) {
        if (typeof trigger === 'string' && trigger.length > 0) triggers.add(trigger)
      }
    }
  }
  return triggers.size > 0 || base ? [...triggers] : undefined
}

function registrationKey(
  documentSelector: DocumentSelector,
  triggerCharacters?: readonly string[]
): string {
  const filters = documentSelector.map(filter => JSON.stringify(filter)).sort()
  const triggers = triggerCharacters ? [...triggerCharacters].sort() : []
  return JSON.stringify({ filters, triggers })
}

/**
 * Registers built-in completion filters up front and dynamically registers and
 * unregisters text-document sync and language providers as `salp/languages`
 * updates the project's contributed extension languages.
 */
export class LanguageRegistrations implements StaticFeature {
  private readonly host: FeatureHost
  private readonly root?: string
  private capabilities?: ResolvedCapabilities
  private completion?: ServerCapabilities['completionProvider']
  private ready = false
  private pendingLanguages: unknown
  private hasPendingLanguages = false
  private generation = 0
  private active?: { id: string; key: string; features: DynamicRegistration[] }

  constructor(host: FeatureHost, root?: string) {
    this.host = host
    this.root = root
  }

  fillClientCapabilities() {}

  preInitialize(capabilities: ResolvedCapabilities, selector?: DocumentSelector) {
    this.capabilities = { ...capabilities }
    this.completion = capabilities.completionProvider
    const groups = selectorGroups(this.root)
    selector?.splice(0, selector.length, ...Object.values(groups).flat())

    // VS Code can retry a triggered request as an invocation. Register only
    // meaningful triggers up front so layout characters never open the menu.
    if (this.completion) {
      delete capabilities.completionProvider
      const feature = this.host.getFeature('textDocument/completion')
      if (feature) {
        for (const [language, documentSelector] of Object.entries(groups)) {
          if (!documentSelector.length) continue
          feature.register({
            id: 'salp-' + language,
            registerOptions: {
              ...this.completion,
              documentSelector,
              triggerCharacters: this.completion.triggerCharacters?.filter(char =>
                allowTrigger(language, char)
              )
            } as TextDocumentRegistrationOptions
          })
        }
      }
    }

    if (!this.hasPendingLanguages && Array.isArray(capabilities.experimental?.salpLanguages)) {
      this.pendingLanguages = capabilities.experimental.salpLanguages
      this.hasPendingLanguages = true
    }
  }

  initialize() {
    this.ready = true
    if (this.hasPendingLanguages) this.reconcile(this.pendingLanguages)
  }

  update(languages: unknown) {
    if (!Array.isArray(languages)) return
    this.pendingLanguages = languages
    this.hasPendingLanguages = true
    if (this.ready) this.reconcile(languages)
  }

  getState() {
    return { kind: 'static' as const }
  }

  clear() {
    this.ready = false
    this.capabilities = undefined
    this.completion = undefined
    this.pendingLanguages = undefined
    this.hasPendingLanguages = false
    this.active = undefined
  }

  private reconcile(languages: unknown) {
    if (!this.root || !this.capabilities) return
    const documentSelector = selectorGroups(this.root, languages).contributed ?? []
    const triggerCharacters = this.completion
      ? contributedTriggers(this.completion.triggerCharacters, languages)
      : undefined
    const nextKey = documentSelector.length
      ? registrationKey(documentSelector, triggerCharacters)
      : ''
    if (nextKey === (this.active?.key ?? '')) return

    const previous = this.active
    let nextActive: { id: string; key: string; features: DynamicRegistration[] } | undefined
    if (documentSelector.length > 0) {
      const id = `salp-languages-${++this.generation}`
      const entries = this.buildRegistrations(documentSelector, triggerCharacters)
      // Register new selectors before unregistering old ones so documents of
      // retained languages stay synced without a didClose/didOpen bounce.
      for (const { feature, registerOptions } of entries) {
        feature.register({ id, registerOptions })
      }
      nextActive = { id, key: nextKey, features: entries.map(entry => entry.feature) }
    }
    if (previous) {
      for (const feature of previous.features) {
        feature.unregister(previous.id)
      }
    }
    this.active = nextActive
  }

  private buildRegistrations(
    documentSelector: DocumentSelector,
    triggerCharacters?: string[]
  ): { feature: DynamicRegistration; registerOptions: TextDocumentRegistrationOptions }[] {
    const capabilities = this.capabilities
    if (!capabilities) return []
    const entries: {
      feature: DynamicRegistration
      registerOptions: TextDocumentRegistrationOptions
    }[] = []
    const add = (method: FeatureMethod, registerOptions: TextDocumentRegistrationOptions) => {
      const feature = this.host.getFeature(method)
      if (feature) entries.push({ feature, registerOptions })
    }

    const sync = resolveSync(capabilities)
    if (sync?.change !== undefined && sync.change !== 0) {
      add('textDocument/didChange', {
        documentSelector,
        syncKind: sync.change
      } as TextDocumentRegistrationOptions)
    }
    if (sync?.willSave) {
      add('textDocument/willSave', { documentSelector })
    }
    if (sync?.willSaveWaitUntil) {
      add('textDocument/willSaveWaitUntil', { documentSelector })
    }
    if (sync?.save) {
      add('textDocument/didSave', {
        documentSelector,
        includeText: typeof sync.save === 'object' ? !!sync.save.includeText : false
      } as TextDocumentRegistrationOptions)
    }
    if (sync?.openClose) {
      add('textDocument/didClose', { documentSelector })
    }
    if (this.completion) {
      add('textDocument/completion', {
        ...this.completion,
        documentSelector,
        triggerCharacters
      } as TextDocumentRegistrationOptions)
    }
    for (const [key, method] of TEXT_DOCUMENT_CAPABILITIES) {
      const capability = capabilities[key]
      if (!capability) continue
      if (key === 'renameProvider' && capability === true) {
        add(method, {
          documentSelector,
          prepareProvider: false
        } as TextDocumentRegistrationOptions)
      } else {
        add(
          method,
          typeof capability === 'object'
            ? ({ ...capability, documentSelector } as TextDocumentRegistrationOptions)
            : { documentSelector }
        )
      }
    }
    // Register didOpen last so already-open documents sync after all other
    // handlers and providers are in place.
    if (sync?.openClose) {
      add('textDocument/didOpen', { documentSelector })
    }
    return entries
  }
}
