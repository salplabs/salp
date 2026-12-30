import type * as lsp from 'vscode-languageserver-protocol'

type At = lsp.TextDocumentPositionParams

/**
 * What a list offers. A plain array is one, too. A transport can send items that share most of
 * what they say, and only make those that someone looks at.
 */
export interface CompletionItems {
  readonly length: number
  at(index: number): lsp.CompletionItem | undefined
  readonly labels?: readonly string[]
  /** What an item has besides its label, detail and text. The same object if others have it too. */
  shapeAt?(index: number): lsp.CompletionItem
  /** The texts to filter by, if they are not the labels. */
  readonly names?: readonly string[]
  /** Whether the items are in order, whatever their shapes say. */
  readonly isSorted?: boolean
}
export type CompletionList = Omit<lsp.CompletionList, 'items'> & { items: CompletionItems }

/** The requests that the client sends: what goes in, and what comes back. */
export interface Requests {
  initialize: [lsp.InitializeParams, lsp.InitializeResult]
  'textDocument/completion': [lsp.CompletionParams, lsp.CompletionItem[] | CompletionList | null]
  'completionItem/resolve': [lsp.CompletionItem, lsp.CompletionItem]
  'textDocument/hover': [At, lsp.Hover | null]
  'textDocument/signatureHelp': [lsp.SignatureHelpParams, lsp.SignatureHelp | null]
  'textDocument/definition': [At, lsp.Definition | lsp.DefinitionLink[] | null]
  'textDocument/references': [lsp.ReferenceParams, lsp.Location[] | null]
  'textDocument/documentSymbol': [lsp.DocumentSymbolParams, lsp.DocumentSymbol[] | null]
  'textDocument/codeLens': [lsp.CodeLensParams, lsp.CodeLens[] | null]
  'salp/codeLensCounts': [{ uri: string; rows: number[] }, (number | null)[]]
  'salp/lensReferences': [{ uri: string; rows: number[] }, lsp.Location[]]
  'textDocument/selectionRange': [lsp.SelectionRangeParams, lsp.SelectionRange[] | null]
  'textDocument/documentHighlight': [At, lsp.DocumentHighlight[] | null]
  'textDocument/linkedEditingRange': [At, lsp.LinkedEditingRanges | null]
  'textDocument/foldingRange': [lsp.FoldingRangeParams, lsp.FoldingRange[] | null]
  'textDocument/formatting': [lsp.DocumentFormattingParams, lsp.TextEdit[] | null]
  'textDocument/rangeFormatting': [lsp.DocumentRangeFormattingParams, lsp.TextEdit[] | null]
  'textDocument/documentLink': [lsp.DocumentLinkParams, lsp.DocumentLink[] | null]
  'textDocument/documentColor': [lsp.DocumentColorParams, lsp.ColorInformation[] | null]
  'textDocument/colorPresentation': [lsp.ColorPresentationParams, lsp.ColorPresentation[] | null]
  'textDocument/inlayHint': [lsp.InlayHintParams, lsp.InlayHint[] | null]
  'textDocument/codeAction': [lsp.CodeActionParams, (lsp.CodeAction | lsp.Command)[] | null]
  'codeAction/resolve': [lsp.CodeAction, lsp.CodeAction]
  'textDocument/prepareRename': [At, lsp.PrepareRenameResult | null]
  'textDocument/rename': [lsp.RenameParams, lsp.WorkspaceEdit | null]
  'textDocument/prepareCallHierarchy': [At, lsp.CallHierarchyItem[] | null]
  'callHierarchy/incomingCalls': [
    lsp.CallHierarchyIncomingCallsParams,
    lsp.CallHierarchyIncomingCall[] | null
  ]
  'callHierarchy/outgoingCalls': [
    lsp.CallHierarchyOutgoingCallsParams,
    lsp.CallHierarchyOutgoingCall[] | null
  ]
  'textDocument/semanticTokens/range': [
    lsp.SemanticTokensRangeParams,
    lsp.SemanticTokens | { data: Uint8Array | Uint16Array | Uint32Array } | null
  ]
  'workspace/symbol': [lsp.WorkspaceSymbolParams, lsp.SymbolInformation[] | null]
  'workspace/willRenameFiles': [lsp.RenameFilesParams, lsp.WorkspaceEdit | null]
  'workspace/executeCommand': [lsp.ExecuteCommandParams, unknown]
}
export type Method = keyof Requests
export type Params<M extends Method> = Requests[M][0]
export type Result<M extends Method> = Requests[M][1]

export interface Notifications {
  initialized: lsp.InitializedParams
  '$/cancelRequest': { readonly id: number }
  'textDocument/didOpen': lsp.DidOpenTextDocumentParams
  'textDocument/didChange': lsp.DidChangeTextDocumentParams
  'textDocument/didClose': lsp.DidCloseTextDocumentParams
  'textDocument/didSave': lsp.DidSaveTextDocumentParams
  'workspace/didChangeConfiguration': lsp.DidChangeConfigurationParams
  'workspace/didChangeWatchedFiles': lsp.DidChangeWatchedFilesParams
}

/** What the features here can do with an answer. */
export const CLIENT_CAPABILITIES: lsp.ClientCapabilities = {
  workspace: {
    symbol: { resolveSupport: { properties: [] } },
    workspaceEdit: {
      documentChanges: true,
      resourceOperations: ['create', 'rename', 'delete'],
      failureHandling: 'textOnlyTransactional'
    }
  },
  textDocument: {
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        insertReplaceSupport: true,
        labelDetailsSupport: true,
        deprecatedSupport: true,
        commitCharactersSupport: true,
        tagSupport: { valueSet: [1] },
        resolveSupport: { properties: ['documentation'] }
      },
      completionList: { itemDefaults: ['commitCharacters', 'editRange', 'insertTextFormat'] },
      contextSupport: true
    },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    formatting: {},
    selectionRange: {},
    documentHighlight: {},
    linkedEditingRange: {},
    foldingRange: { lineFoldingOnly: true },
    rename: { prepareSupport: true },
    signatureHelp: {
      contextSupport: true,
      signatureInformation: {
        documentationFormat: ['markdown', 'plaintext'],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true
      }
    },
    definition: { linkSupport: true },
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    documentLink: { tooltipSupport: true },
    codeAction: {
      dataSupport: true,
      disabledSupport: true,
      isPreferredSupport: true,
      resolveSupport: { properties: ['edit', 'command'] }
    },
    publishDiagnostics: { versionSupport: true, relatedInformation: true },
    semanticTokens: {
      dynamicRegistration: false,
      requests: { range: true },
      tokenTypes: [],
      tokenModifiers: [],
      formats: ['relative'],
      overlappingTokenSupport: false,
      multilineTokenSupport: false
    }
  },
  window: { showMessage: {}, workDoneProgress: true }
}

/** What the server hears first. A host can send it before the code of the editors has loaded. */
export const initializeParams = (
  rootUri: string | null,
  initializationOptions?: unknown,
  name = 'salp'
): lsp.InitializeParams => ({
  processId: null,
  clientInfo: { name },
  rootUri,
  capabilities: CLIENT_CAPABILITIES,
  initializationOptions
})
